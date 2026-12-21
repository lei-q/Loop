# -*- coding: utf-8 -*-
"""
Coolapk Metrics Scraper - 酷安结构化指标落库（用户 → TDengine 时序库，作品 → MySQL）

独立实现（不继承旧 coolapk_user_and_post_scraper.py / 不经 sma_etl）：
- 完整复制旧 scraper 的导航/采集逻辑（我的→头像→用户信息 + 动态列表→详情页→互动+链接）
- 采集后不走 save_user_info/save_post_data（不写 JSON、不上传 SFTP），
  而是把统一模型分流落库——用户指标写 TDengine 时序库（增长曲线），
  作品指标写 MySQL（按 (source_type, url) upsert，只保留最新态，不吃 IDMP 测点）

全程 fail-open：TDengine 未配置只跳过用户指标，MySQL 异常由熔断兜底，均不阻断采集。
"""
import sys
import os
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
from sma_autoui.platform.coolapk import CoolapkLoginChecker
from sma_autoui import tsdb
from sma_autoui.store import post_metrics_store


@dataclass
class CoolapkMetricsTsdbParams(BaseScriptArgs):
    """酷安实时指标采集脚本业务参数"""
    analyze_n_posts: int = field(default=2, metadata={"help": "需要分析的作品数量"})


class CoolapkMetricsTsdbScraper:
    """酷安指标实时落库：自实现采集 → 用户写时序库 / 作品写 MySQL。"""

    PLATFORM = "coolapk"
    CONTENT_TYPE = "动态"
    # source_type：平台 appid（写 TDengine 标签用，与 sma_etl/远程库契约一致）
    SOURCE_TYPE = Platform.COOLAPK.source_type

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CoolapkMetricsTsdbParams, kwargs)
        self.account_id = self.params.account_id
        self.driver = driver
        self.device_ip = driver.device.device_name if driver.device else ""
        self.login_checker = CoolapkLoginChecker(driver, account_id=self.account_id)
        self.analyze_n_posts = self.params.analyze_n_posts
        self.processed_dynamics: set[str] = set()

    # ==================== 用户信息 ====================

    def _collect_user_info(self) -> UserInfo:
        """采集用户信息（昵称、关注数、粉丝数、主页链接）"""
        with self.driver.step("进入'我的'页面", "Navigate to 'Me' page"):
            mine_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="我的"]'),
                ],
                timeout=10,
                intent=("点击'我的'标签", "Click 'Me' tab"),
                critical=True,
            ).element
            mine_tab.click()
            self.driver.random_wait(5, 8)

        with self.driver.step("点击头像进入个人主页", "Click avatar to enter profile"):
            avatar = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/user_avatar_view'),
                ],
                timeout=5,
                intent=("点击头像", "Click avatar"),
                critical=True,
            ).element
            avatar.click()
            self.driver.random_wait(3, 5)

        with self.driver.step("获取用户昵称", "Get user nickname"):
            nickname_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/name_view'),
                ],
                timeout=5,
                intent=("获取昵称", "Get nickname"),
            ).element
            nickname = nickname_elem.text.strip() if nickname_elem else "Unknown"
            logger.info("昵称: {}", "Nickname: {}", nickname)

        with self.driver.step("获取关注数和粉丝数", "Get following and fans count"):
            following_count = 0
            follow_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/follow_num_view'),
                ],
                timeout=5,
                intent=("获取关注数", "Get following count"),
            ).element
            if follow_elem:
                following_count = parse_social_number(follow_elem.text)
                logger.info("关注数: {}", "Following: {}", following_count)

            follower_count = 0
            fans_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/fans_num_view'),
                ],
                timeout=5,
                intent=("获取粉丝数", "Get fans count"),
            ).element
            if fans_elem:
                follower_count = parse_social_number(fans_elem.text)
                logger.info("粉丝数: {}", "Fans: {}", follower_count)

        profile_link = ""
        with self.driver.step("获取用户主页链接", "Get user profile link"):
            more_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="更多"]'),
                    (AppiumBy.ID, 'com.coolapk.market:id/action_more_item'),
                ],
                timeout=5,
                intent=("点击更多按钮", "Click more button"),
            ).element
            if more_btn:
                more_btn.click()
                self.driver.random_wait(2, 3)

                share_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.TextView[@resource-id="com.coolapk.market:id/title" and @text="分享"]'),
                    ],
                    timeout=5,
                    intent=("点击分享", "Click share"),
                ).element
                if share_btn:
                    share_btn.click()
                    self.driver.random_wait(2, 3)

                    copy_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH,
                             '//android.widget.TextView[@resource-id="com.coolapk.market:id/title_view" and @text="复制链接"]'),
                        ],
                        timeout=3,
                        intent=("查找复制链接按钮", "Find copy link button"),
                    ).element
                    if copy_btn:
                        copy_btn.click()

                    raw = self.driver.get_clipboard_by_scrcpy(timeout=10.0)
                    profile_link = resolve_unique_url(raw, platform=Platform.COOLAPK)
                    logger.info("用户主页链接: {}", "User profile link: {}", profile_link)

                for _ in range(2):
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(1, 2)

        self.driver.record(("采集账号数据", "collecting account data"), subject=nickname,
                           result=(f"关注 {following_count}，粉丝 {follower_count}",
                                   f"Following {following_count}, followers {follower_count}"))
        return UserInfo(
            platform=self.PLATFORM,
            nickname=nickname,
            following_count=following_count,
            follower_count=follower_count,
            profile_link=profile_link,
            timestamp=now_str(),
        )

    # ==================== 动态数据 ====================

    def _swipe_left_in_menu(self):
        """菜单内左滑以露出更多按钮"""
        look_btn = self.driver.find_element(
            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("看看号")')],
            timeout=3,
            intent=("查找看看号按钮", "Find look button"),
            critical=True,
        ).element
        if look_btn:
            cx, cy = self.driver.element_center(look_btn)
            self.driver.swipe_horizontal((cx, cy), end_x=int(cx * 0.8), duration=400)
            self.driver.random_wait(1)

    def _collect_interaction_data(self, data: PostInfo):
        """获取底部互动数据（点赞/评论/收藏/分享）"""
        with self.driver.step("采集互动数据", "Collect interaction data"):
            like_view = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/like_view')],
                timeout=3, intent=("获取点赞数", "Get like count"),
            ).element
            if like_view:
                data.like_count = parse_social_number(like_view.get_attribute("content-desc") or "")

            comment_view = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/comment_view')],
                timeout=3, intent=("获取评论数", "Get comment count"),
            ).element
            if comment_view:
                data.comment_count = parse_social_number(comment_view.get_attribute("content-desc") or "")

            star_view = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/star_view')],
                timeout=3, intent=("获取收藏数", "Get favorite count"),
            ).element
            if star_view:
                data.favorite_count = parse_social_number(star_view.get_attribute("content-desc") or "")

            share_view = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/share_view')],
                timeout=3, intent=("获取分享数", "Get share count"),
            ).element
            if share_view:
                data.share_count = parse_social_number(share_view.get_attribute("content-desc") or "")

            logger.info("互动数据: 点赞={}, 评论={}, 收藏={}, 分享={}",
                        "Interaction: like={}, comment={}, favorite={}, share={}",
                        data.like_count, data.comment_count,
                        data.favorite_count, data.share_count)

    def _collect_dynamic_link(self, data: PostInfo):
        """在详情页获取动态链接（点击右上角更多 → 左滑 → 点击复制链接 → 从剪贴板获取）"""
        with self.driver.step("采集动态链接", "Collect dynamic link"):
            more_btn = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/action_more')],
                timeout=5, intent=("点击更多按钮", "Click more button"),
            ).element
            if not more_btn:
                return
            more_btn.click()
            self.driver.random_wait(2, 3)
            self._swipe_left_in_menu()
            copy_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.TextView[@resource-id="com.coolapk.market:id/title_view" and @text="复制链接"]'),
                ],
                timeout=3, intent=("查找复制链接按钮", "Find copy link button"),
                critical=True,
            ).element
            if copy_btn:
                copy_btn.click()
                self.driver.random_wait(2, 3)
                logger.info("已复制动态链接", "Dynamic link copied")

                raw = self.driver.get_clipboard_by_scrcpy(timeout=10.0)
                data.post_link = resolve_unique_url(raw, platform=Platform.COOLAPK)
                logger.info("动态链接: {}", "Dynamic link: {}", data.post_link)

    def _collect_dynamic_data(self) -> list[PostInfo]:
        """采集动态数据"""
        dynamic_data_list: list[PostInfo] = []
        with self.driver.step("采集动态数据", "Collect dynamic data"):
            # 确保在动态Tab
            dynamic_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.LinearLayout[@resource-id="com.coolapk.market:id/user_feed_item"]'),
                ],
                timeout=5,
                intent=("点击'动态'标签", "Click 'Dynamic' tab"),
            ).element
            if dynamic_tab:
                dynamic_tab.click()
                self.driver.random_wait(3, 5)

            max_swipe = 15
            dynamic_index = 0
            for swipe_idx in range(max_swipe):
                if dynamic_index >= self.analyze_n_posts:
                    break
                card_views = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH,
                         '//androidx.cardview.widget.CardView[@resource-id="com.coolapk.market:id/coolapk_card_view"]'),
                    ],
                    timeout=3,
                    intent=("获取动态卡片列表", "Get dynamic card list"),
                ).elements
                if not card_views:
                    break

                for card in card_views:
                    try:
                        content_elem = card.find_element(
                            AppiumBy.XPATH,
                            '//android.widget.TextView[@resource-id="com.coolapk.market:id/text_view"]')
                        data = PostInfo(platform=self.PLATFORM)

                        data.content = content_elem.text or ""
                        if data.content in self.processed_dynamics:
                            continue

                        # 点击卡片右侧边缘中间，避免点到图片打开看图页
                        rect = card.rect
                        click_x = rect['x'] + rect['width'] - 15
                        click_y = rect['y'] + rect['height'] // 2
                        self.driver.tap(click_x, click_y)
                        self.driver.random_wait(3, 5)

                        with self.driver.step("采集详情页数据", "Collect detail page data"):
                            self._collect_interaction_data(data)
                            self._collect_dynamic_link(data)

                            dynamic_index += 1
                            data.index = dynamic_index
                            data.timestamp = now_str()

                            dynamic_data_list.append(data)
                            self.processed_dynamics.add(data.content)
                            logger.info("采集到动态 #{}: {}...", "Collected dynamic #{}: {}...",
                                        dynamic_index, data.content[:30])
                            self.driver.record(("采集作品数据", "collecting post data"),
                                               subject=data.content[:20],
                                               result=("已记录链接与互动数据",
                                                       "Link and engagement data recorded"))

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
                            self.driver.random_wait(1, 2)
                    except Exception as e:
                        logger.warning("处理动态时出错: {}", "Error occurred when processing dynamic: {}", e)
                        continue

                # 向上滑动加载更多
                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
                self.driver.random_wait(3, 5)

        return dynamic_data_list

    # ==================== 主流程 ====================

    def run_flow(self):
        """主流程：登录检查 → 用户写时序库 / 作品写 MySQL（不落 JSON/SFTP）。"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始采集", "starting the collection"), subject=self.account_id,
                           result=("已进入采集流程", "Collection flow started"))

        with self.driver.step("等待首页加载", "Wait for home page to load"):
            self.driver.random_wait(20)

        user_data = self._collect_user_info()
        post_data_list = self._collect_dynamic_data()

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
        logger.info("酷安：作品(MySQL) {} 条（共采集 {} 条）",
                    "Coolapk: {} dynamics (MySQL) (collected {})",
                    posts_written, len(post_data_list))

        logger.info("数据抓取完成，共采集 {} 条动态数据",
                    "Data scraping done, collected {} dynamic items",
                    len(post_data_list))
        self.driver.record(("保存结果", "saving results"),
                           result=(f"采集 {len(post_data_list)} 条动态，写入 {posts_written} 条",
                                   f"Collected {len(post_data_list)} posts, "
                                   f"wrote {posts_written}"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CoolapkMetricsTsdbParams)
    args = parser.parse_args()

    package_info = (Platform.COOLAPK.package, Platform.COOLAPK.activity)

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
                    desired_caps=desired_caps, app_name=Platform.COOLAPK.app_name, app_version="1.0.0",
                    task_name=register_task_name("酷安指标采集", "Coolapk Metrics TSDB Scraper"))

    scraper = CoolapkMetricsTsdbScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=scraper.run_flow)
