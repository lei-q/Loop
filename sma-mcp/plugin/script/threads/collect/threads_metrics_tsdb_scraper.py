# -*- coding: utf-8 -*-
"""Threads 数据采集

主页用户数据（昵称 / 粉丝 / 近期浏览）写 TDengine；作品数据（正文 / 浏览 / 点赞 / 回复 / 转发 / 分享 + 链接）写 MySQL。

流程：

    登录检查 → 底部 Profile 进自己主页 → 取昵称 / 粉丝 / 近期浏览
    → 逐个作品进详情：正文、浏览、点赞 / 评论 / 转发 / 分享，⋯ 菜单复制链接
    → 用户指标写 TDengine（增长曲线），作品指标写 MySQL（按 (source_type, url) upsert）

定位取自真机 App Source（resource-id）：

    主页      ``profile_follower_count`` / ``profile_screen_full_name`` / ``profile_screen_user_name``
    主页链接  由 ``profile_screen_user_name`` 直接拼 ``https://www.threads.com/@账号``
    作品详情  ``bd_FeedPostText``、``text_post_ufi_*_button``、``More options`` → ``bd_list_cell``

作品没有浏览数据时 Threads 不显示 views，浏览数记 0，不影响其余指标。
全程 fail-open：TDengine 未配置只跳过用户指标，MySQL 异常由熔断兜底，均不阻断采集。
"""
import json
import os
import re
import sys
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name
from sma_autoui.platform import resolve_unique_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.models import UserInfo, PostInfo, parse_social_number
from sma_autoui.platform.threads import ThreadsLoginChecker
from sma_autoui import tsdb
from sma_autoui.store import post_metrics_store


@dataclass
class ThreadsMetricsTsdbParams(BaseScriptArgs):
    """Threads 数据采集脚本业务参数"""
    analyze_n_posts: int = field(default=2, metadata={
        "help": "需要采集的作品数量",
        "min": 1,
        "max": 20,
        "step": 1,
        "unit": "条",
    })


class ThreadsMetricsTsdbScraper:
    """Threads 指标采集：主页用户数据写时序库，作品数据写 MySQL。"""

    PLATFORM = "threads"
    CONTENT_TYPE = "帖子"
    # source_type：平台 appid（写 TDengine / MySQL 标签用，与 sma_etl 契约一致）
    SOURCE_TYPE = Platform.THREADS.source_type or ""

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    # ---------- 主页 ----------
    # 底部导航 Profile：已登录判据同 threads_login，英文 / 中文兜底
    _PROFILE_TAB_LOCATORS = [
        (AppiumBy.XPATH, '//*[contains(@content-desc,"Profile")]'),
        (AppiumBy.ACCESSIBILITY_ID, "Profile"),
        (AppiumBy.XPATH, '//*[contains(@content-desc,"个人主页")]'),
    ]
    # 昵称 / 账号 / 粉丝与近期浏览（粉丝数文本形如 "139K followers · 7.1M recent views"）
    _FULL_NAME_LOCATORS = [
        (AppiumBy.XPATH, '//*[@resource-id="profile_screen_full_name"]'),
        (AppiumBy.XPATH, '//*[contains(@resource-id,"profile_screen_full_name")]'),
    ]
    _USER_NAME_LOCATORS = [
        (AppiumBy.XPATH, '//*[contains(@resource-id,"profile_screen_user_name")]'),
    ]
    _FOLLOWER_TEXT_LOCATORS = [
        (AppiumBy.XPATH, '//*[@resource-id="profile_follower_count"]//android.widget.TextView'),
        (AppiumBy.XPATH, '//*[contains(@resource-id,"profile_follower_count")]'),
    ]

    _FOLLOWERS_RE = re.compile(r"([\d.,]+\s*[KMB万]?)\s*(?:followers?|粉丝)", re.I)
    _RECENT_VIEWS_RE = re.compile(
        r"(?:近期浏览|最近浏览|recent\s+views?)\s*[:：]?\s*([\d.,]+\s*[KMB万]?)"
        r"|([\d.,]+\s*[KMB万]?)\s*(?:recent\s+)?(?:views?|次浏览|次观看)",
        re.I,
    )

    # ---------- 作品列表 / 详情 ----------
    # 作品行：主页列表与详情页共用 bd_FeedPostRow，正文节点兜底
    _POST_ROW_XPATHS = [
        '(//*[@resource-id="bd_FeedPostRow"])[{i}]',
        '(//*[@resource-id="bd_FeedPostText"])[{i}]',
    ]
    _POST_TEXT_LOCATORS = [
        (AppiumBy.XPATH, '//*[@resource-id="bd_FeedPostText"]//android.widget.TextView'),
        (AppiumBy.XPATH, '//*[contains(@resource-id,"bd_FeedPostText")]//android.widget.TextView'),
    ]
    # 互动按钮（详情页底部操作栏）
    _ACTION_BUTTON_LOCATORS = {
        "like": [
            (AppiumBy.XPATH, '//android.widget.Button[@resource-id="text_post_ufi_like_button"]'),
            (AppiumBy.XPATH, '//*[contains(@resource-id,"text_post_ufi_like_button")]'),
        ],
        "reply": [
            (AppiumBy.XPATH, '//android.widget.Button[@resource-id="text_post_ufi_reply_button"]'),
            (AppiumBy.XPATH, '//*[contains(@resource-id,"text_post_ufi_reply_button")]'),
        ],
        "repost": [
            (AppiumBy.XPATH, '//android.widget.Button[@resource-id="text_post_ufi_repost_button"]'),
            (AppiumBy.XPATH, '//*[contains(@resource-id,"text_post_ufi_repost_button")]'),
        ],
        "share": [
            (AppiumBy.XPATH, '//android.widget.Button[@resource-id="text_post_ufi_share_button"]'),
            (AppiumBy.XPATH, '//*[contains(@resource-id,"text_post_ufi_share_button")]'),
        ],
    }
    # 浏览数文本（详情页头部 "2 views" / 中文文案）
    _VIEWS_TEXT_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"view")]'),
        (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"View")]'),
        (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"浏览")]'),
        (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"观看")]'),
    ]
    # 右上角 ⋯：菜单里的浏览数 / 复制链接都在这层
    _MORE_LOCATORS = [
        (AppiumBy.XPATH, '//*[@content-desc="More options"]'),
        (AppiumBy.XPATH, '//*[@content-desc="更多选项"]'),
        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="More"]'),
        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="More"]'),
    ]
    _SHEET_TEXT_LOCATORS = [
        (AppiumBy.XPATH, '//*[@resource-id="bd_list_cell"]//android.widget.TextView'),
        (AppiumBy.XPATH, '//*[contains(@resource-id,"bd_list_cell")]//android.widget.TextView'),
    ]
    _COPY_LINK_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.TextView[@text="Copy link"]'),
        (AppiumBy.XPATH, '//*[@text="复制链接"]'),
        (AppiumBy.XPATH, '//*[contains(@text,"Copy link")]'),
    ]

    _VIEWS_RE = re.compile(r"^\s*([\d.,]+\s*[KMB万]?)\s*(?:views?|次浏览|次观看)\s*$", re.I)
    _COUNT_RE = re.compile(
        r"(\d[\d.,]*\s*[KMB万]?)\s*"
        r"(?:likes?|repl(?:y|ies)|reposts?|shares?|条|次|个)?\s*$", re.I)

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(ThreadsMetricsTsdbParams, kwargs)
        self.account_id = self.params.account_id
        self.driver = driver
        self.device_ip = driver.device.device_name if driver.device else ""
        self.login_checker = ThreadsLoginChecker(driver, account_id=self.account_id)
        self._key_result_registered = False

    # ==================== 通用取值 ====================

    @staticmethod
    def _node_text(element) -> str:
        """取节点文本：优先 text，其次 content-desc，最后取第一个子 TextView"""
        if not element:
            return ""
        for attr in ("text", "content-desc"):
            try:
                value = (element.get_attribute(attr) or "").strip()
            except Exception:
                value = ""
            if value:
                return value
        try:
            child = element.find_element(AppiumBy.XPATH, ".//android.widget.TextView[1]")
            return (child.get_attribute("text") or "").strip()
        except Exception:
            return ""

    @staticmethod
    def _match_number(pattern, text: str) -> int:
        """用正则从文本里取第一个捕获组并解析成数字（支持 139K / 7.1M / 1.2万）"""
        match = pattern.search(text or "")
        if not match:
            return 0
        raw = next((group for group in match.groups() if group), "")
        return parse_social_number(raw)

    @classmethod
    def _looks_like_nickname(cls, text: str) -> bool:
        """昵称合法性：排除空值、链接与带斜杠的简介文案（资源 id 在不同版本会串位）"""
        if not text:
            return False
        lowered = text.lower()
        return "http" not in lowered and "/" not in text and "@" not in text

    def _find(self, locators, timeout=5, intent=("查找元素", "Find element"), find_all=False):
        """统一封装 find_element，返回元素或元素列表（找不到为空）"""
        result = self.driver.find_element(
            locators=locators, timeout=timeout, intent=intent, find_all=find_all)
        return result.elements if find_all else result.element

    # ==================== 用户信息 ====================

    def _collect_user_info(self) -> UserInfo:
        """进自己主页，读昵称 / 账号 / 粉丝数 / 近期浏览"""
        with self.driver.step("进入个人主页", "Open own profile"):
            tab = self._find(self._PROFILE_TAB_LOCATORS, timeout=10,
                             intent=("点击 Profile", "Click Profile tab"))
            if not tab:
                raise RuntimeError("未找到底部 Profile 入口，无法进入个人主页")
            tab.click()
            self.driver.random_wait(4, 6)

        with self.driver.step("读取用户数据", "Read user data"):
            full_name = self._node_text(self._find(
                self._FULL_NAME_LOCATORS, timeout=5, intent=("昵称", "Full name")))
            user_name = self._node_text(self._find(
                self._USER_NAME_LOCATORS, timeout=5, intent=("账号", "Username")))
            follower_text = self._node_text(self._find(
                self._FOLLOWER_TEXT_LOCATORS, timeout=5, intent=("粉丝数", "Follower count")))

            nickname = full_name if self._looks_like_nickname(full_name) else (user_name or "Unknown")
            follower_count = self._match_number(self._FOLLOWERS_RE, follower_text)
            recent_views = self._match_number(self._RECENT_VIEWS_RE, follower_text)
            # 主页链接直接用 @账号 拼接：Threads 分享面板复制的就是这条，无需点 Share profile
            profile_link = f"https://www.threads.com/@{user_name}" if user_name else ""

            logger.info("用户数据: 昵称={}, 账号={}, 粉丝={}, 近期浏览={}, 主页={}",
                        "User data: nickname={}, username={}, followers={}, recent views={}, profile={}",
                        nickname, user_name, follower_count, recent_views, profile_link)

        user = UserInfo(
            platform=self.PLATFORM,
            nickname=nickname,
            follower_count=follower_count,
            profile_link=profile_link,
            timestamp=now_str(),
        )
        user.extra["username"] = user_name
        user.extra["recent_views"] = recent_views
        self.driver.record(("采集用户数据", "collecting user data"), subject=nickname,
                           result=(f"粉丝 {follower_count}，近期浏览 {recent_views}",
                                   f"followers {follower_count}, recent views {recent_views}"))
        return user

    # ==================== 作品数据 ====================

    def _tap_post(self, number: int) -> bool:
        """点开主页第 N 个作品；作品不足时返回 False"""
        locators = [(AppiumBy.XPATH, xpath.format(i=number)) for xpath in self._POST_ROW_XPATHS]
        row = self._find(locators, timeout=4,
                         intent=(f"定位第{number}个作品", f"Locate post #{number}"))
        if not row:
            return False
        try:
            self.driver.tap_element(row)
        except Exception:
            row.click()
        return True

    def _read_texts(self, locators, intent) -> list:
        """取一批节点的文本（去空）"""
        elements = self._find(locators, timeout=5, intent=intent, find_all=True) or []
        texts = []
        for element in elements:
            try:
                text = (element.get_attribute("text") or "").strip()
            except Exception:
                text = ""
            if text:
                texts.append(text)
        return texts

    def _read_action_count(self, kind: str) -> int:
        """读取互动按钮上的数字（数量为 0 时 Threads 不显示，按 0 记）"""
        button = self._find(self._ACTION_BUTTON_LOCATORS[kind], timeout=3,
                            intent=(f"定位{kind}按钮", f"Locate {kind} button"))
        if not button:
            return 0
        for raw in (button.get_attribute("text"), button.get_attribute("content-desc")):
            match = self._COUNT_RE.search((raw or "").strip())
            if match:
                return parse_social_number(match.group(1))
        try:
            for child in button.find_elements(AppiumBy.CLASS_NAME, "android.widget.TextView") or []:
                match = self._COUNT_RE.search((child.get_attribute("text") or "").strip())
                if match:
                    return parse_social_number(match.group(1))
        except Exception:
            pass
        return 0

    def _read_header_views(self) -> int:
        """详情页头部浏览数（"2 views"）；没有该行则返回 0"""
        for text in self._read_texts(self._VIEWS_TEXT_LOCATORS,
                                     ("浏览数", "Views text")):
            match = self._VIEWS_RE.match(text)
            if match:
                return parse_social_number(match.group(1))
        return 0

    def _read_sheet_views(self) -> int:
        """⋯ 菜单里的浏览数行（无数据时该行不显示）"""
        for text in self._read_texts(self._SHEET_TEXT_LOCATORS,
                                     ("菜单浏览数", "Views cell")):
            match = self._VIEWS_RE.match(text)
            if match:
                return parse_social_number(match.group(1))
        return 0

    def _sheet_open(self) -> bool:
        """⋯ 菜单是否仍打开"""
        return bool(self._find(self._SHEET_TEXT_LOCATORS, timeout=1,
                               intent=("检查分享菜单", "Check sheet open")))

    def _copy_post_link(self) -> str:
        """菜单内点 Copy link → 剪贴板 → 归一成长链"""
        copy_btn = self._find(self._COPY_LINK_LOCATORS, timeout=4,
                              intent=("点击 Copy link", "Click Copy link"))
        if not copy_btn:
            return ""
        copy_btn.click()
        self.driver.random_wait(2, 3)
        raw = self.driver.get_clipboard_by_scrcpy(timeout=10.0) or ""
        link = resolve_unique_url(raw, platform=Platform.THREADS)
        if link:
            logger.info("作品链接: {}", "Post link: {}", link)
        return link

    def _read_post_detail(self, number: int):
        """在作品详情页读正文 / 浏览 / 互动数并复制链接"""
        content = " ".join(dict.fromkeys(self._read_texts(
            self._POST_TEXT_LOCATORS, ("帖子正文", "Post text"))))
        like_count = self._read_action_count("like")
        comment_count = self._read_action_count("reply")
        repost_count = self._read_action_count("repost")
        share_count = self._read_action_count("share")
        view_count = self._read_header_views()
        post_link = ""

        with self.driver.step("打开更多菜单取链接", "Open more menu for link"):
            more_btn = self._find(self._MORE_LOCATORS, timeout=5,
                                  intent=("更多菜单", "More options"))
            if more_btn:
                more_btn.click()
                self.driver.random_wait(2, 3)
                if not view_count:
                    view_count = self._read_sheet_views()
                post_link = self._copy_post_link()
            else:
                logger.warning("未找到更多菜单，本条作品拿不到链接与浏览数",
                               "More options not found, no link/views for this post")

        # 复制链接后菜单通常自动收起；没收起则手动关掉，避免影响下一条
        if self._sheet_open():
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(1, 2)

        post = PostInfo(
            platform=self.PLATFORM,
            post_link=post_link,
            content=content or f"作品#{number}",
            view_count=view_count,
            like_count=like_count,
            comment_count=comment_count,
            share_count=share_count,
            index=number,
            timestamp=now_str(),
        )
        post.extra["repost_count"] = repost_count
        logger.info("作品数据: 链接={}, 浏览={}, 点赞={}, 评论={}, 转发={}, 分享={}",
                    "Post data: link={}, views={}, likes={}, replies={}, reposts={}, shares={}",
                    post_link, view_count, like_count, comment_count, repost_count, share_count)
        return post

    def _save_key_result(self, post: PostInfo):
        """作品写入关键结果（标题 / 链接 / 指标）"""
        try:
            key_result = self.driver.key_result
            if not self._key_result_registered:
                key_result.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            key_result.configure(account_id=self.account_id, action="collect")
            metrics = tsdb.post_info_to_metrics(post)
            if post.extra.get("repost_count"):
                metrics["repost_count"] = post.extra["repost_count"]
            key_result.add(action="collect", title=post.content,
                           source_url=post.post_link, content_type=self.CONTENT_TYPE,
                           metrics_text=json.dumps(metrics, ensure_ascii=False),
                           result="已记录作品指标")
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", exc)

    def _collect_post_data(self) -> list:
        """逐个作品进详情采集（作品不足时提前结束）"""
        posts: list[PostInfo] = []
        with self.driver.step("采集作品数据", "Collect post data"):
            for number in range(1, self.params.analyze_n_posts + 1):
                if self.driver.expired:
                    logger.warning("已到运行截止时间，停止采集", "Deadline reached, stop collecting")
                    break

                if not self._tap_post(number):
                    # 首屏作品不够时下滑一屏再试一次
                    self.driver.smart_swipe(direction="UP", degree="MIDDLE")
                    self.driver.random_wait(2, 3)
                    if not self._tap_post(number):
                        logger.info("第{}个作品不存在（作品数量不足），结束采集",
                                    "Post #{} not found (fewer posts), stop collecting", number)
                        break
                self.driver.random_wait(3, 5)

                try:
                    post = self._read_post_detail(number)
                except Exception as exc:
                    logger.warning("读取第{}个作品失败: {}",
                                   "Failed to read post #{}: {}", number, exc)
                    post = None

                # 回主页作品列表，供下一条定位
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(3, 5)

                if not post or not post.post_link:
                    self.driver.record(("采集作品数据", "collecting post data"),
                                       subject=f"第 {number} 个作品",
                                       result=("未取到链接，已跳过", "No link, skipped"))
                    continue

                posts.append(post)
                self.driver.record(("采集作品数据", "collecting post data"),
                                   subject=post.content[:20],
                                   result=("已记录链接与指标", "Link and metrics recorded"))
                self._save_key_result(post)
        return posts

    # ==================== 主流程 ====================

    def run_flow(self):
        """主流程：登录检查 → 用户写时序库 / 作品写 MySQL"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始采集指标", "starting metrics collection"),
                           result=(f"计划采集 {self.params.analyze_n_posts} 个作品",
                                   f"Planning to collect {self.params.analyze_n_posts} posts"))

        user_data = self._collect_user_info()
        post_data_list = self._collect_post_data()

        # 用户增长曲线留时序库；未配置则跳过（不影响作品落 MySQL）
        if tsdb.is_enabled():
            tsdb.write_user_info(
                source_type=self.SOURCE_TYPE, user=user_data,
                account_id=self.account_id or "", device_ip=self.device_ip,
            )
        else:
            logger.warning("TDengine 未配置，用户指标跳过（作品仍写 MySQL）",
                           "TDengine not configured, skip user metrics (posts still go to MySQL)")

        posts_written = sum(
            post_metrics_store.write_post_info(
                source_type=self.SOURCE_TYPE, post=post,
                account_id=self.account_id or "", device_ip=self.device_ip,
                content_type=self.CONTENT_TYPE,
            )
            for post in post_data_list
        )
        logger.info("Threads: 作品(MySQL) {} 条（共采集 {} 条）",
                    "Threads: {} posts (MySQL) (collected {})",
                    posts_written, len(post_data_list))
        self.driver.record(("保存结果", "saving results"),
                           result=(f"采集 {len(post_data_list)} 条作品，写入 {posts_written} 条",
                                   f"{len(post_data_list)} posts collected, {posts_written} written"))
        logger.info("数据采集任务完成", "Data collection task completed")


# ==============================================================
#  程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, ThreadsMetricsTsdbParams)
    args = parser.parse_args()

    package_info = (Platform.THREADS.package, Platform.THREADS.activity)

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
                    app_name=Platform.THREADS.app_name, app_version="1.0.0",
                    task_name=register_task_name("Threads 数据采集", "Threads Metrics TSDB Scraper"))

    scraper = ThreadsMetricsTsdbScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=scraper.run_flow)
