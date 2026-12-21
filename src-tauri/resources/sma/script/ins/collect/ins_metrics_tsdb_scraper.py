# -*- coding: utf-8 -*-
"""
INS Metrics Scraper - Instagram 结构化指标落库（用户 → TDengine 时序库，作品 → MySQL）

独立实现（不继承旧 ins_user_and_post_scraper.py / 不经 sma_etl）：
- 完整复制旧 scraper 的导航/采集逻辑（Profile → 昵称/关注/粉丝 + 帖子链接 + Insights）
- 采集后不走 save_user_info/save_post_data（不写 JSON、不上传 SFTP），
  而是把统一模型分流落库——用户指标写 TDengine 时序库（增长曲线），
  作品指标写 MySQL（按 (source_type, url) upsert，只保留最新态，不吃 IDMP 测点）
- Insights 观看时长（extra['watch_time']）经 mapper 补位到 avg_watch_duration 列

全程 fail-open：TDengine 未配置只跳过用户指标，MySQL 异常由熔断兜底，均不阻断采集。
"""
import sys
import os
import re
import json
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
from sma_autoui.platform.ins import INSLoginChecker
from sma_autoui import tsdb
from sma_autoui.store import post_metrics_store


@dataclass
class INSMetricsTsdbParams(BaseScriptArgs):
    """Instagram 实时指标采集脚本业务参数"""
    analyze_n_posts: int = field(default=2, metadata={"help": "需要分析的作品数量"})


class INSMetricsTsdbScraper:
    """Instagram 指标实时落库：自实现采集 → 用户写时序库 / 作品写 MySQL。"""

    PLATFORM = "ins"
    CONTENT_TYPE = "帖子"
    # source_type：平台 appid（写 TDengine 标签用，与 sma_etl/远程库契约一致）
    SOURCE_TYPE = Platform.INS.source_type

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(INSMetricsTsdbParams, kwargs)
        self.account_id = self.params.account_id
        self.driver = driver
        self.device_ip = driver.device.device_name if driver.device else ""
        self.login_checker = INSLoginChecker(driver, account_id=self.account_id)

    @staticmethod
    def _parse_watch_time(watch_time: str) -> str:
        """将观看时长文本转换为秒数（如 '1m 47s' → '107'）"""
        if not watch_time:
            return ''
        total_seconds = 0
        if 'm' in watch_time:
            minutes = int(watch_time.split('m')[0].strip())
            total_seconds += minutes * 60
            remainder = watch_time.split('m')[1].replace('s', '').strip()
            if remainder:
                total_seconds += int(remainder)
        elif 's' in watch_time:
            total_seconds = int(watch_time.replace('s', '').strip())
        else:
            return watch_time
        return str(total_seconds)

    # ==================== 用户信息 ====================

    def _collect_user_info(self) -> UserInfo:
        """采集用户基本信息（昵称、帖子数、关注数、粉丝数、主页链接）"""
        with self.driver.step("收集用户信息", "Collect user info"):
            self.driver.random_wait(5, 8)

            # 点击 Profile Tab
            profile = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Profile"]'),
                ],
                timeout=10,
                intent=("点击 Profile", "Click Profile"),
                critical=True,
            ).element
            profile.click()
            self.driver.random_wait(5, 8)

        with self.driver.step("获取用户昵称", "Get user nickname"):
            name_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.instagram.android:id/profile_header_full_name_above_vanity'),
                    (AppiumBy.XPATH,
                     '//android.widget.TextView[@resource-id="com.instagram.android:id/action_bar_title"]'),
                ],
                timeout=10,
                intent=("获取昵称", "Get nickname"),
                critical=True,
            ).element
            nickname = "Unknown"
            if name_elem:
                nickname = name_elem.get_attribute("text").strip()
                logger.info("昵称: {}", "Nickname: {}", nickname)

        with self.driver.step("获取关注数和粉丝数", "Get following and fans count"):
            # 帖子数
            posts_count = 0
            posts_el = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.instagram.android:id/profile_header_familiar_post_count_value'),
                ],
                timeout=5,
                intent=("获取帖子数", "Get post count"),
            ).element
            if posts_el:
                posts_count = parse_social_number(posts_el.get_attribute("text"))
                logger.info("帖子数: {}", "Posts: {}", posts_count)

            # 粉丝数
            follower_count = 0
            followers_el = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.instagram.android:id/profile_header_familiar_followers_value'),
                ],
                timeout=5,
                intent=("获取粉丝数", "Get follower count"),
            ).element
            if followers_el:
                follower_count = parse_social_number(followers_el.get_attribute("text"))
                logger.info("粉丝数: {}", "Followers: {}", follower_count)

            # 关注数
            following_count = 0
            following_el = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.instagram.android:id/profile_header_familiar_following_value'),
                ],
                timeout=5,
                intent=("获取关注数", "Get following count"),
            ).element
            if following_el:
                following_count = parse_social_number(following_el.get_attribute("text"))
                logger.info("关注数: {}", "Following: {}", following_count)

        profile_link = ""
        with self.driver.step("获取用户主页链接", "Get user profile link"):
            share_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Share profile"]'),
                ],
                timeout=5,
                intent=("点击 Share profile", "Click Share profile"),
                critical=True,
            ).element
            share_btn.click()
            self.driver.random_wait(3, 5)

            copy_link = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.LinearLayout[@resource-id='
                     '"com.instagram.android:id/profile_share_card_copy_link_button"]'),
                ],
                timeout=5,
                intent=("点击 Copy link", "Click Copy link"),
                critical=True,
            ).element
            copy_link.click()
            self.driver.random_wait(5, 7)

            raw = self.driver.get_clipboard_by_scrcpy(timeout=10.0)
            profile_link = resolve_unique_url(raw, platform=Platform.INS)
            logger.info("用户主页链接: {}", "User profile link: {}", profile_link)

            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(3, 5)

        user_info = UserInfo(
            platform=self.PLATFORM,
            nickname=nickname,
            following_count=following_count,
            follower_count=follower_count,
            profile_link=profile_link,
            timestamp=now_str(),
        )
        user_info.extra['posts_count'] = posts_count
        self.driver.record(("采集账号数据", "collecting account data"), subject=nickname,
                           result=(f"帖子 {posts_count}，关注 {following_count}，粉丝 {follower_count}",
                                   f"{posts_count} posts, {following_count} following, "
                                   f"{follower_count} followers"))
        return user_info

    # ==================== 帖子数据 ====================

    def _collect_post_link(self) -> str:
        """在帖子详情页获取分享链接"""
        with self.driver.step("获取帖子链接", "Collect post link"):
            share_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.instagram.android:id/row_feed_button_share'),
                ],
                timeout=5,
                intent=("点击分享按钮", "Click share button"),
                critical=False,
            ).element
            if not share_btn:
                return ""
            share_btn.click()
            self.driver.random_wait(2, 3)

            copy_link = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Copy link"]'),
                ],
                timeout=5,
                intent=("点击 Copy link", "Click Copy link"),
                critical=False,
            ).element
            if copy_link:
                copy_link.click()
                self.driver.random_wait(3, 5)

            post_link = self.driver.get_clipboard_by_scrcpy(timeout=10.0)
            post_link = resolve_unique_url(post_link, platform=Platform.INS)

            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
            return post_link

    def _collect_insights(self, post_link: str, index: int) -> PostInfo | None:
        """查看帖子 Insights 数据"""
        try:
            insights_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.Button[@resource-id="com.instagram.android:id/inline_insights_text"]'),
                ],
                timeout=5,
                intent=("点击 Insights", "Click Insights"),
                critical=False,
            ).element
            if not insights_btn:
                return None

            insights_btn.click()
            self.driver.random_wait(5, 8)

            data = PostInfo(platform=self.PLATFORM, post_link=post_link, index=index + 1)

            # 获取第一组数据（标题、点赞、评论、分享、收藏）
            vg1 = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.FrameLayout[@resource-id="com.instagram.android:id/bloks_container"]'
                     '/android.view.ViewGroup/android.view.ViewGroup'
                     '/androidx.recyclerview.widget.RecyclerView'
                     '/android.view.ViewGroup/android.view.ViewGroup'
                     '/android.view.ViewGroup/android.view.ViewGroup[2]'),
                ],
                timeout=5,
                intent=("获取 Insights 数据组 1", "Get Insights data group 1"),
                critical=False,
            ).element
            if not vg1:
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 3)
                return None

            views_list = vg1.find_elements(AppiumBy.XPATH, '//android.view.View')
            texts = [v.get_attribute("text") for v in views_list]

            data.content = texts[0] if len(texts) > 0 else ''
            data.like_count = parse_social_number(texts[2] if len(texts) > 2 else '0')
            data.comment_count = parse_social_number(texts[3] if len(texts) > 3 else '0')
            data.share_count = parse_social_number(texts[4] if len(texts) > 4 else '0')
            data.favorite_count = parse_social_number(texts[6] if len(texts) > 6 else '0')

            self.driver.random_wait(2, 3)

            # 获取第二组数据（浏览量、观看时长）
            vg2 = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.FrameLayout[@resource-id="com.instagram.android:id/bloks_container"]'
                     '/android.view.ViewGroup/android.view.ViewGroup'
                     '/androidx.recyclerview.widget.RecyclerView'
                     '/android.view.ViewGroup/android.view.ViewGroup'
                     '/android.view.ViewGroup/android.view.ViewGroup[4]'),
                ],
                timeout=5,
                intent=("获取 Insights 数据组 2", "Get Insights data group 2"),
                critical=False,
            ).element
            if vg2:
                views_list2 = vg2.find_elements(AppiumBy.XPATH, '//android.view.View')
                texts2 = [v.get_attribute("text") for v in views_list2]
                data.view_count = parse_social_number(texts2[2] if len(texts2) > 2 else '0')
                watch_time_raw = texts2[4] if len(texts2) > 4 else ''
                if watch_time_raw:
                    data.extra['watch_time'] = self._parse_watch_time(watch_time_raw)

            logger.info(
                "帖子数据: 链接={}, 浏览={}, 点赞={}, 评论={}",
                "Post data: link={}, views={}, likes={}, comments={}",
                post_link, data.view_count, data.like_count, data.comment_count,
            )
            data.timestamp = now_str()

            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
            return data

        except Exception as e:
            logger.error("获取 Insights 数据失败: {}", "Failed to get Insights: {}", e)
            try:
                self.driver.press_keycode(AndroidKey.BACK)
            except Exception:
                pass
            return None

    def _collect_post_data(self) -> list[PostInfo]:
        """采集帖子数据（前 analyze_n_posts 个：主页帖子列表 → 获取链接 → Insights）"""
        post_data_list: list[PostInfo] = []
        with self.driver.step("采集帖子数据", "Collect post data"):
            self.driver.random_wait(3, 5)

            # 不用 find_all 持有元素列表：进详情页再返回后引用会失效（stale），
            # 改为每轮用 XPath [index] 重新定位第 N 个；作品不足时定位不到，直接结束。
            for index in range(self.params.analyze_n_posts):
                self.driver.random_wait(3, 5)

                post = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         f'(//android.widget.Button[@resource-id="com.instagram.android:id/image_button" '
                         f'and contains(@content-desc,"by")])[{index + 1}]'),
                    ],
                    timeout=5,
                    intent=(f"定位第{index + 1}个帖子", f"Locate post #{index + 1}"),
                ).element
                if not post:
                    logger.info("第{}个帖子不存在（作品数量不足），结束采集",
                                "Post #{} not found (fewer posts), stop collecting", index + 1)
                    break
                post.click()
                self.driver.random_wait(3, 5)

                # 滑动展示分享按钮
                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=300)
                self.driver.random_wait(2, 3)

                # 获取帖子链接
                post_link = self._collect_post_link()
                if not post_link or "instagram.com" not in post_link:
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(2)
                    continue

                logger.info("帖子链接: {}", "Post link: {}", post_link)
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 3)

                # 查看 Insights
                data = self._collect_insights(post_link, index)
                if data:
                    post_data_list.append(data)
                    self.driver.record(
                        ("采集作品数据", "collecting post data"),
                        subject=(getattr(data, "content", "") or "")[:20] or (
                            f"第 {index + 1} 个帖子", f"post #{index + 1}"),
                        result=("已记录链接与经营数据", "Link and metrics recorded"))
                    try:
                        kr = self.driver.key_result
                        if not getattr(self, "_key_result_registered", False):
                            kr.register_fields(self.KEY_RESULT_FIELDS)
                            self._key_result_registered = True
                        kr.configure(account_id=self.account_id, action="collect")
                        kr.add(action="collect", title=data.content,
                               source_url=data.post_link, content_type=self.CONTENT_TYPE,
                               metrics_text=json.dumps(tsdb.post_info_to_metrics(data), ensure_ascii=False),
                               result="已记录作品指标")
                    except Exception as e:
                        logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(3, 5)
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2)

        return post_data_list

    # ==================== 主流程 ====================

    def run_flow(self):
        """主流程：登录检查 → 用户写时序库 / 作品写 MySQL（不落 JSON/SFTP）。"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始采集", "starting the collection"), subject=self.account_id,
                           result=("已进入采集流程", "Collection flow started"))

        with self.driver.step("等待首页加载", "Wait for home page to load"):
            self.driver.random_wait(10)

        user_data = self._collect_user_info()
        post_data_list = self._collect_post_data()

        # 用户增长曲线留时序库；未配置则跳过（不影响作品落 MySQL）
        if tsdb.is_enabled():
            tsdb.write_user_info(
                source_type=self.SOURCE_TYPE, user=user_data,
                account_id=self.account_id, device_ip=self.device_ip,
            )
        else:
            logger.warning("TDengine 未配置，用户指标跳过（作品仍写 MySQL）",
                           "TDengine not configured, skip user metrics (posts still go to MySQL)")

        # 作品数据入 MySQL，按 (source_type, url) upsert 覆盖为最新态
        posts_written = sum(
            post_metrics_store.write_post_info(
                source_type=self.SOURCE_TYPE, post=post,
                account_id=self.account_id, device_ip=self.device_ip,
                content_type=self.CONTENT_TYPE,
            )
            for post in post_data_list
        )
        logger.info("Instagram：作品(MySQL) {} 条（共采集 {} 条）",
                    "Instagram: {} posts (MySQL) (collected {})",
                    posts_written, len(post_data_list))

        logger.info("数据抓取完成，共采集 {} 条帖子数据",
                    "Data scraping done, collected {} post items",
                    len(post_data_list))
        self.driver.record(("保存结果", "saving results"),
                           result=(f"采集 {len(post_data_list)} 条作品，写入 {posts_written} 条",
                                   f"{len(post_data_list)} posts collected, "
                                   f"{posts_written} written"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, INSMetricsTsdbParams)
    args = parser.parse_args()

    package_info = (Platform.INS.package, Platform.INS.activity)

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
                    desired_caps=desired_caps, app_name=Platform.INS.app_name, app_version="1.0.0",
                    task_name=register_task_name("Instagram 指标采集", "INS Metrics TSDB Scraper"))

    scraper = INSMetricsTsdbScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=scraper.run_flow)
