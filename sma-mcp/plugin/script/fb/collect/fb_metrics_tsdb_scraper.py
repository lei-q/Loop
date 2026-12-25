# -*- coding: utf-8 -*-
"""Facebook 数据采集

自己的主页数据（昵称 / 好友数）写 TDengine；帖子数据（点赞 / 评论 / 分享 / 查看）写 MySQL。

流程：

    登录检查 → deep link 打开自己的主页 → 取昵称 / 好友数
    → 逐个帖子读统计条（reactions / comments / shares / views）
    → 点统计条上方媒体区进帖 → Share → Copy link 复制链接 → BACK 回主页流
    → 用户指标写 TDengine（增长曲线），帖子指标写 MySQL（按 (source_type, url) upsert）

定位来自真机 App Source 与既有脚本 ``fb_profile_posts_collect.py`` / ``fb_page_search_collect.py``：
    用户     ``content-desc="Zak Goldstein's profile picture"`` / ``"2 friends"``
    主页链接 ⋯ 菜单页 ``https://`` 文本，读不到走 ``Share profile`` → ``Copy link``
    帖子统计 ``ViewGroup[content-desc 含 reactions / comments / shares / views]``
    帖子链接 ``Share button`` → ``Copy link`` → 剪贴板

统计条缺哪项就不写哪项（Facebook 0 值不展示）：只有 reactions 与 comments 时查看数记 0。
全程 fail-open：TDengine 未配置只跳过用户指标，MySQL 异常由熔断兜底，均不阻断采集。
"""
import csv
import json
import os
import re
import sys
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.platform import resolve_unique_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.models import UserInfo, PostInfo, parse_social_number
from sma_autoui.platform.fb import FacebookLoginChecker
from sma_autoui import tsdb
from sma_autoui.store import post_metrics_store


@dataclass
class FacebookMetricsTsdbParams(BaseScriptArgs):
    """Facebook 数据采集脚本业务参数"""
    analyze_n_posts: int = field(default=3, metadata={
        "help": "需要采集的帖子数量",
        "min": 1,
        "max": 20,
        "step": 1,
        "unit": "条",
    })
    max_scrolls: int = field(default=10, metadata={
        "help": "主页最多下滑屏数（帖子不足时继续找）",
        "min": 1,
        "max": 50,
        "step": 1,
        "unit": "屏",
    })


class FacebookMetricsTsdbScraper:
    """Facebook 指标采集：主页用户数据写时序库，帖子数据写 MySQL。"""

    PLATFORM = "fb"
    CONTENT_TYPE = "帖子"
    # source_type：平台 appid（写 TDengine / MySQL 标签用，与 sma_etl 契约一致）
    SOURCE_TYPE = Platform.FB.source_type or ""
    PACKAGE = Platform.FB.package

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    # 统计条上方媒体区的最小可点高度（px），小于此值说明被顶栏遮挡，放弃点进帖子
    _MIN_MEDIA_BAND_HEIGHT = 100

    # 帖子统计条：reactions / comments / shares / views 汇总在 content-desc 里
    _STATS_BAR_LOCATORS = [
        (AppiumBy.XPATH,
         '//android.view.ViewGroup[contains(@content-desc,"reaction") '
         'or contains(@content-desc,"comment") '
         'or contains(@content-desc,"share") '
         'or contains(@content-desc,"view")]'),
    ]
    # 统计条文案里每项指标的标签（英文为主，中文兜底）
    _METRIC_LABELS = {
        "like_count": r"(?:reactions?|赞)",
        "comment_count": r"(?:comments?|条评论|评论)",
        "share_count": r"(?:shares?|次分享|分享)",
        "view_count": r"(?:views?|次观看|次浏览|播放)",
    }

    # 自己的主页入口：deep link 直接打开，不依赖底部导航位置
    _OWN_PROFILE_URL = "https://www.facebook.com/me"
    _EDIT_PROFILE_LOCATORS = [
        (AppiumBy.XPATH, '//*[@text="Edit profile"]'),
        (AppiumBy.XPATH, '//*[@text="编辑主页"]'),
    ]
    # 好友数：Button content-desc 形如 "2 friends"
    _FRIENDS_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"friends")]'),
        (AppiumBy.XPATH, '//*[contains(@content-desc,"friends")]'),
        (AppiumBy.XPATH, '//*[contains(@content-desc,"好友")]'),
    ]
    _FRIENDS_RE = re.compile(r"([\d][\d.,]*\s*[KMBkmb万]?)\s*(?:friends?|位好友|好友)", re.I)
    # 昵称：头像节点的 content-desc 形如 "Zak Goldstein's profile picture"
    _NICKNAME_LOCATORS = [
        (AppiumBy.XPATH, '//*[contains(@content-desc,"profile picture")]'),
        (AppiumBy.XPATH, '//*[contains(@content-desc,"头像")]'),
    ]

    # 主页链接：⋯ 菜单页里直接有 https 文本；没有则 Share profile → Copy link 走剪贴板
    _MENU_ENTRY_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="More profile settings"]'),
        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="See options"]'),
        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"See more profile settings")]'),
        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="More options"]'),
    ]
    _PROFILE_LINK_TEXT_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.TextView[starts-with(@text,"https://")]'),
        (AppiumBy.XPATH, '//*[starts-with(@text,"https://www.facebook.com/")]'),
    ]
    _SHARE_PROFILE_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Share profile"]'),
        (AppiumBy.XPATH, '//*[contains(@content-desc,"Share profile")]'),
    ]

    # 进帖后的分享链路
    _SHARE_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share button")]'),
        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share")]'),
    ]
    _COPY_LINK_LOCATORS = [
        (AppiumBy.XPATH, '//*[@content-desc="Copy link"]'),
        (AppiumBy.XPATH, '//*[@content-desc="复制链接"]'),
        (AppiumBy.XPATH, '//*[contains(@text,"Copy link")]'),
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookMetricsTsdbParams, kwargs)
        self.account_id = self.params.account_id
        self.driver = driver
        self.device_ip = driver.device.device_name if driver.device else ""
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)
        self._key_result_registered = False

        # 直写任务暂存目录：明细随任务收尾一起上传
        self.csv_path = register_document("facebook_metrics.csv", self.params.job_id, "Facebook 数据采集")
        self._init_csv()

    # ==================== CSV 产出 ====================

    def _init_csv(self):
        """建表：文件不存在或为空时写 BOM + 表头（Excel 打开中文不乱码）"""
        if not self.csv_path:
            return
        try:
            need_header = (not os.path.exists(self.csv_path) or os.path.getsize(self.csv_path) == 0)
            with open(self.csv_path, "a", newline="", encoding="utf-8") as fp:
                if need_header:
                    fp.write("\ufeff")
                    csv.writer(fp).writerow(
                        ["post_url", "like_count", "comment_count", "share_count", "view_count", "collected_at"])
        except Exception as exc:
            logger.warning("初始化 CSV 失败: {}", "Init CSV failed: {}", exc)

    def _append_csv(self, post: PostInfo):
        """追加一行帖子明细"""
        if not self.csv_path:
            return
        try:
            with open(self.csv_path, "a", newline="", encoding="utf-8") as fp:
                csv.writer(fp).writerow([
                    post.post_link, post.like_count, post.comment_count,
                    post.share_count, post.view_count, post.timestamp,
                ])
        except Exception as exc:
            logger.warning("写入 CSV 失败: {}", "Append CSV failed: {}", exc)

    # ==================== 用户数据 ====================

    def _open_own_profile(self) -> bool:
        """deep link 打开自己的主页"""
        with self.driver.step("打开自己的主页", "Open own profile"):
            self.driver.browser.open_url_in_app(self._OWN_PROFILE_URL, self.PACKAGE, 30)
            self.driver.random_wait(5, 8)
            if self.driver.find_element(
                    locators=self._EDIT_PROFILE_LOCATORS, timeout=8,
                    intent=("确认主页已打开", "Check profile loaded")).element:
                return True
            logger.warning("没看到 Edit profile，可能不是自己的主页",
                           "Edit profile not found, maybe not own profile")
            return False

    @staticmethod
    def _nickname_from_desc(desc: str) -> str:
        """从头像 content-desc 里剥出昵称："Zak Goldstein's profile picture" → Zak Goldstein"""
        text = (desc or "").strip()
        for suffix in ("'s profile picture", "’s profile picture", "的个人头像", "头像"):
            if text.endswith(suffix):
                return text[:-len(suffix)].strip()
        return ""

    def _collect_user_info(self, loaded: bool) -> UserInfo:
        """读昵称与好友数"""
        nickname = ""
        friends_count = 0
        with self.driver.step("读取用户数据", "Read user data"):
            avatar = self.driver.find_element(
                locators=self._NICKNAME_LOCATORS, timeout=5,
                intent=("读取昵称", "Read nickname")).element
            if avatar:
                nickname = self._nickname_from_desc(avatar.get_attribute("content-desc") or "")

            friends_el = self.driver.find_element(
                locators=self._FRIENDS_LOCATORS, timeout=5,
                intent=("读取好友数", "Read friends count")).element
            if friends_el:
                desc = friends_el.get_attribute("content-desc") or ""
                match = self._FRIENDS_RE.search(desc)
                if match:
                    friends_count = parse_social_number(match.group(1))

            logger.info("用户数据: 昵称={}, 好友={}",
                        "User data: nickname={}, friends={}", nickname, friends_count)

        user = UserInfo(
            platform=self.PLATFORM,
            nickname=nickname or "Unknown",
            # Facebook 没有粉丝概念，好友数按 follower_count 落库（时序库无 friends 列）
            follower_count=friends_count,
            timestamp=now_str(),
        )
        user.extra["friends_count"] = friends_count
        self.driver.record(("采集用户数据", "collecting user data"), subject=user.nickname,
                           result=(f"好友 {friends_count}", f"friends {friends_count}"))
        return user

    def _collect_profile_link(self, loaded: bool) -> str:
        """菜单页读主页链接，读不到走 Share profile → Copy link；结束 BACK 回主页

        与 ``fb_page_search_collect.py`` 同一套逻辑：菜单页里有 "xxx's Page link"
        这段 https 文本，直接读比走剪贴板快；读不到再点分享面板的 Copy link。
        """
        if not loaded:
            return ""
        with self.driver.step("采集主页链接", "Collect profile link"):
            menu_btn = self.driver.find_element(
                locators=self._MENU_ENTRY_LOCATORS, timeout=6,
                intent=("打开主页菜单", "Open profile menu")).element
            if not menu_btn:
                logger.warning("未找到主页菜单入口，主页链接为空",
                               "Profile menu entry not found, profile link empty")
                return ""
            menu_btn.click()
            self.driver.random_wait(2, 4)

            link = ""
            link_el = self.driver.find_element(
                locators=self._PROFILE_LINK_TEXT_LOCATORS, timeout=4,
                intent=("读取菜单页主页链接", "Read profile link text")).element
            if link_el:
                link = resolve_unique_url(
                    (link_el.get_attribute("text") or "").strip(), platform=Platform.FB)

            if not link:
                share_btn = self.driver.find_element(
                    locators=self._SHARE_PROFILE_LOCATORS, timeout=4,
                    intent=("点击 Share profile", "Click Share profile")).element
                if share_btn:
                    share_btn.click()
                    self.driver.random_wait(2, 4)
                    copy_btn = self.driver.find_element(
                        locators=self._COPY_LINK_LOCATORS, timeout=4,
                        intent=("点击 Copy link", "Click Copy link")).element
                    if copy_btn:
                        copy_btn.click()
                        self.driver.random_wait(2, 3)
                        try:
                            raw = (self.driver.driver.get_clipboard_text() or "").strip()
                        except Exception as exc:
                            raise_if_blocking(exc)
                            logger.warning("读取剪贴板失败: {}", "Read clipboard failed: {}", exc)
                            raw = ""
                        link = resolve_unique_url(raw, platform=Platform.FB) if raw else ""

            logger.info("主页链接: {}", "Profile link: {}", link)
            # 菜单页 → 主页
            self.driver.back_until(
                target_locators=self._EDIT_PROFILE_LOCATORS,
                max_presses=2, interval=1.5,
                description=("返回主页", "back to profile"),
            )
            return link

    # ==================== 帖子数据 ====================

    @classmethod
    def _parse_stats(cls, desc: str) -> dict:
        """从统计条文案里逐项取数（缺项不写）："2 reactions, 1 comment, 3 views" """
        metrics = {}
        for column, label in cls._METRIC_LABELS.items():
            match = re.search(r"([\d][\d.,]*\s*[KMBkmb万]?)\s*" + label, desc or "", re.I)
            if match:
                metrics[column] = parse_social_number(match.group(1))
        return metrics

    def _get_post_bars(self) -> list:
        """当前屏所有帖子统计条：[{'element', 'desc', 'metrics'}]"""
        bars = self.driver.find_element(
            find_all=True, locators=self._STATS_BAR_LOCATORS, timeout=5,
            intent=("查找帖子统计条", "Find post stats bars")).elements or []
        results = []
        for bar in bars:
            try:
                desc = (bar.get_attribute("content-desc") or "").strip()
            except Exception:
                continue
            metrics = self._parse_stats(desc)
            if not metrics:
                continue
            results.append({"element": bar, "desc": desc, "metrics": metrics})
        return results

    def _collect_post_link(self, stats_bar):
        """点统计条上方媒体区进帖 → Share → Copy link → 剪贴板

        Returns:
            str: 进入帖子后返回链接（失败为空串），调用方需要 BACK 回主页流
            None: 统计条上方空间不足，未进帖，调用方无需 BACK
        """
        with self.driver.step("采集帖子链接", "Collect post link"):
            rect = stats_bar.rect
            stats_top = int(rect["y"])
            if stats_top < self._MIN_MEDIA_BAND_HEIGHT:
                logger.warning("统计条上方空间仅{}px，跳过该帖子",
                               "Space above stats bar only {}px, skip post", stats_top)
                return None

            tap_x = int(rect["x"] + rect["width"] / 2)
            tap_y = int(stats_top / 2)
            self.driver.tap_by_adb(tap_x, tap_y)
            self.driver.random_wait(5, 8)

            share_btn = self.driver.find_element(
                locators=self._SHARE_LOCATORS, timeout=8,
                intent=("点击 Share", "Click Share")).element
            if not share_btn:
                logger.warning("未找到 Share 按钮，链接采集失败", "Share button not found")
                return ""
            share_btn.click()
            self.driver.random_wait(2, 4)

            copy_btn = self.driver.find_element(
                locators=self._COPY_LINK_LOCATORS, timeout=8,
                intent=("点击 Copy link", "Click Copy link")).element
            if not copy_btn:
                logger.warning("分享面板未找到 Copy link", "Copy link not found")
                return ""
            copy_btn.click()
            self.driver.random_wait(2, 3)

            try:
                raw = (self.driver.driver.get_clipboard_text() or "").strip()
            except Exception as exc:
                raise_if_blocking(exc)
                logger.warning("读取剪贴板失败: {}", "Read clipboard failed: {}", exc)
                raw = ""
            link = resolve_unique_url(raw, platform=Platform.FB) if raw else ""
            logger.info("帖子链接: {}", "Post link: {}", link)
            return link

    def _back_to_feed(self, content_desc: str):
        """以原统计条为判据返回主页帖子流（最多 BACK 2 次）"""
        self.driver.back_until(
            target_locators=[(AppiumBy.XPATH,
                              '//android.view.ViewGroup[@content-desc="%s"]' % content_desc)],
            max_presses=2, interval=1.5,
            description=("返回主页帖子流", "back to profile feed"),
        )

    def _collect_post_data(self) -> list:
        """下滑主页帖子流，按统计条采集前 N 条帖子（含链接）"""
        posts: list = []
        seen = set()
        with self.driver.step("采集帖子数据", "Collect post data"):
            for _ in range(self.params.max_scrolls):
                if len(posts) >= self.params.analyze_n_posts or self.driver.expired:
                    break

                new_bars = [bar for bar in self._get_post_bars() if bar["desc"] not in seen]
                for bar in new_bars:
                    if len(posts) >= self.params.analyze_n_posts or self.driver.expired:
                        break
                    seen.add(bar["desc"])
                    metrics = bar["metrics"]

                    link = None
                    entered = False
                    try:
                        link = self._collect_post_link(bar["element"])
                        entered = link is not None
                    except Exception as exc:
                        raise_if_blocking(exc)
                        entered = True  # 不确定是否已进帖，保守回退
                        logger.error("帖子链接采集异常: {}", "Collect post link failed: {}", exc)
                    finally:
                        if entered:
                            self._back_to_feed(bar["desc"])

                    if not link:
                        self.driver.record(("采集帖子数据", "collecting post data"),
                                           subject=bar["desc"][:20],
                                           result=("未取到链接，已跳过", "No link, skipped"))
                        continue

                    post = PostInfo(
                        platform=self.PLATFORM,
                        post_link=link,
                        view_count=metrics.get("view_count", 0),
                        like_count=metrics.get("like_count", 0),
                        comment_count=metrics.get("comment_count", 0),
                        share_count=metrics.get("share_count", 0),
                        index=len(posts) + 1,
                        timestamp=now_str(),
                    )
                    posts.append(post)
                    self._append_csv(post)
                    logger.info("帖子数据: 链接={}, 点赞={}, 评论={}, 分享={}, 查看={}",
                                "Post data: link={}, likes={}, comments={}, shares={}, views={}",
                                link, post.like_count, post.comment_count,
                                post.share_count, post.view_count)
                    self.driver.record(("采集帖子数据", "collecting post data"),
                                       subject=link[:40],
                                       result=(f"点赞 {post.like_count}，评论 {post.comment_count}，查看 {post.view_count}",
                                               f"likes {post.like_count}, comments {post.comment_count}, views {post.view_count}"))
                    self._save_key_result(post)

                self.driver.smart_swipe(direction="UP", degree="MIDDLE", duration=300)
                self.driver.random_wait(4, 6)
        return posts

    def _save_key_result(self, post: PostInfo):
        """帖子写入关键结果（链接 / 指标）"""
        try:
            key_result = self.driver.key_result
            if not self._key_result_registered:
                key_result.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            key_result.configure(account_id=self.account_id, action="collect")
            key_result.add(action="collect", source_url=post.post_link,
                           content_type=self.CONTENT_TYPE,
                           metrics_text=json.dumps(tsdb.post_info_to_metrics(post), ensure_ascii=False),
                           result="已记录帖子指标")
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", exc)

    # ==================== 主流程 ====================

    def run_flow(self):
        """主流程：登录检查 → 用户写时序库 / 帖子写 MySQL"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始采集指标", "starting metrics collection"),
                           result=(f"计划采集 {self.params.analyze_n_posts} 条帖子",
                                   f"Planning to collect {self.params.analyze_n_posts} posts"))

        loaded = self._open_own_profile()
        user_data = self._collect_user_info(loaded)
        profile_link = self._collect_profile_link(loaded)
        if profile_link:
            user_data.profile_link = profile_link
        else:
            logger.warning("未取到主页链接，本次跳过用户指标（帖子照常采集）",
                           "Profile link not collected, skip user metrics (posts still collected)")
        post_data_list = self._collect_post_data()

        # 用户增长曲线留时序库；未配置或缺主页链接则跳过（不影响帖子落 MySQL）
        if tsdb.is_enabled() and user_data.profile_link:
            tsdb.write_user_info(
                source_type=self.SOURCE_TYPE, user=user_data,
                account_id=self.account_id or "", device_ip=self.device_ip,
            )
        elif not tsdb.is_enabled():
            logger.warning("TDengine 未配置，用户指标跳过（帖子仍写 MySQL）",
                           "TDengine not configured, skip user metrics (posts still go to MySQL)")

        posts_written = sum(
            post_metrics_store.write_post_info(
                source_type=self.SOURCE_TYPE, post=post,
                account_id=self.account_id or "", device_ip=self.device_ip,
                content_type=self.CONTENT_TYPE,
            )
            for post in post_data_list
        )
        logger.info("Facebook: 帖子(MySQL) {} 条（共采集 {} 条）",
                    "Facebook: {} posts (MySQL) (collected {})",
                    posts_written, len(post_data_list))
        self.driver.record(("保存结果", "saving results"),
                           result=(f"采集 {len(post_data_list)} 条帖子，写入 {posts_written} 条",
                                   f"{len(post_data_list)} posts collected, {posts_written} written"))
        logger.info("数据采集任务完成", "Data collection task completed")


# ==============================================================
#  程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookMetricsTsdbParams)
    args = parser.parse_args()

    package_info = (Platform.FB.package, Platform.FB.activity)

    device = Device(device_name=args.deviceName, adb_port=args.adbPort)
    desired_caps = {
        "platformName": "Android",
        "platformVersion": args.platformVersion,
        "deviceName": args.deviceName,
        "udid": args.deviceName,
        "automationName": "UiAutomator2",
        "appPackage": package_info[0],
        "appActivity": package_info[1],
        "noReset": True,
        "fullReset": False,
        "forceAppLaunch": True,
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 2400,
        "skipDeviceInitialization": True,
        "skipUnlock": True,
        "autoGrantPermissions": True,
        "disableWindowAnimation": True,
        "uiautomator2ServerLaunchTimeout": 300000,
    }

    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps,
                    app_name=Platform.FB.app_name, app_version="1.0.0",
                    task_name=register_task_name("Facebook 数据采集", "Facebook Metrics TSDB Scraper"))

    scraper = FacebookMetricsTsdbScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=scraper.run_flow)
