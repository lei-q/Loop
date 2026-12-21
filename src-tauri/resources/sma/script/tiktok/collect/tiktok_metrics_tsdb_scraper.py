# -*- coding: utf-8 -*-
"""
TikTok Metrics Scraper - TikTok 结构化指标落库（用户 → TDengine 时序库，作品 → MySQL）

独立实现（不继承旧 tiktok_user_and_post_scraper.py / 不经 sma_etl）：
- 完整复制旧 scraper 的导航/采集逻辑（Profile → 关注/粉丝/获赞 + 帖子链接/播放/互动）
- 每个作品另进创作者中心「Video analysis」面板，标签锚定 OCR 取三项关键指标
  （平均观看时长/完播率/涨粉数），与 XHS 共用同一套 post_metrics 列
- 采集后不走 save_user_info/save_post_data（不写 JSON、不上传 SFTP），
  而是把统一模型分流落库——用户指标写 TDengine 时序库（增长曲线），
  作品指标写 MySQL（按 (source_type, url) upsert，只保留最新态，不吃 IDMP 测点）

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
from sma_autoui.platform import Platform, resolve_unique_url
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.models import UserInfo, PostInfo, parse_social_number, parse_metric_number
from sma_autoui.vision.ocr import TextRecognizer
from sma_autoui.platform.tiktok import TikTokLoginChecker
from sma_autoui import tsdb
from sma_autoui.store import post_metrics_store


@dataclass
class TikTokMetricsTsdbParams(BaseScriptArgs):
    """TikTok 实时指标采集脚本业务参数"""
    analyze_n_posts: int = field(default=2, metadata={"help": "需要分析的作品数量"})


class TikTokMetricsTsdbScraper:
    """TikTok 指标实时落库：自实现采集 → 用户写时序库 / 作品写 MySQL。"""

    PLATFORM = "tiktok"
    CONTENT_TYPE = "视频"
    # source_type：平台 appid（写 TDengine 标签用，与 sma_etl/远程库契约一致）
    SOURCE_TYPE = Platform.TIKTOK.source_type

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    # ---------- TikTok 平台 UI 知识：post_metrics 列名 → 「Video analysis」面板英文锚点 ----------
    # 与 XHS 同一套作品指标列（tsdb/contracts.POST_METRIC_COLUMNS），锚点措辞按平台归一在脚本内。
    # 面板为英文 UI（Key metrics 卡片：标签在上、数值在下），方向钉死 below，防抓错邻格；
    # 短锚点兜底防 OCR 断词（如标签被拆成 "Average" / "watch time" 两框）。
    ANALYTICS_COLUMN_TO_ANCHORS = {
        "avg_watch_duration": {"anchors": ["Average watch time", "watch time"], "direction": "below"},
        "completion_rate": {"anchors": ["Watched full video", "full video"], "direction": "below"},
        "followers_gained": {"anchors": ["New followers", "followers"], "direction": "below"},
    }

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokMetricsTsdbParams, kwargs)
        self.account_id = self.params.account_id
        self.driver = driver
        self.device_ip = driver.device.device_name if driver.device else ""
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)
        self.ocr = TextRecognizer(job_id=self.params.job_id)

    # ==================== 用户信息 ====================

    def _collect_user_info(self) -> UserInfo:
        """采集用户基本信息（Profile → 用户名/关注/粉丝/获赞）"""
        with self.driver.step("收集用户信息", "Collect User Info"):
            profile = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Profile"]')
                ],
                timeout=5,
                intent=("点击个人主页", "Click profile"),
                critical=True,
            ).element
            profile.click()
            self.driver.random_wait(20, 30)

            # Get unique ID
            unique_id = "Unknown"
            unique_id_ele = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@resource-id="com.zhiliaoapp.musically:id/qhs"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[@resource-id="com.zhiliaoapp.musically:id/rr7"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"@")]')
                ],
                timeout=5,
                intent=("获取用户ID", "Get user ID"),
                critical=True,
            ).element
            if unique_id_ele:
                unique_id = unique_id_ele.get_attribute("text")
            logger.info("用户名: {}", "Username: {}", unique_id)

            # Get user stats (following, followers, likes)
            elements = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/qgj"]'),
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/rpy"]')
                ],
                timeout=5,
                intent=("获取用户统计信息", "Get user stats"),
                critical=True,
            ).elements

            stats = [el.get_attribute("text") for el in elements]
            return UserInfo(
                platform=self.PLATFORM,
                nickname=unique_id,
                following_count=parse_social_number(stats[0]) if len(stats) > 0 else 0,
                follower_count=parse_social_number(stats[1]) if len(stats) > 1 else 0,
                like_count=parse_social_number(stats[2]) if len(stats) > 2 else 0,
                profile_link=f"https://www.tiktok.com/{unique_id}",
                timestamp=now_str(),
            )

    # ==================== 帖子数据 ====================

    def _get_post_link(self) -> str:
        """获取帖子链接（分享 → Copy link → 剪贴板）"""
        share_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/tda"]'),
                (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/ta3"]'),
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share video")]')
            ],
            timeout=5,
            intent=("点击分享按钮", "Click share button"),
        ).element
        if share_btn:
            share_btn.click()
            self.driver.random_wait(8, 10)
        else:
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(8, 10)
            return ""

        copy_link = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[@text="Copy link"]'),
                (AppiumBy.ANDROID_UIAUTOMATOR,
                 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/t_d").instance(0)')
            ],
            timeout=5,
            intent=("点击复制链接", "Click copy link"),
        ).element
        if copy_link:
            copy_link.click()

        post_link = self.driver.get_clipboard_by_scrcpy()
        if not post_link:
            logger.error("获取帖子链接失败", "Failed to get post link")
            return ""
        logger.info("帖子短链接(原始): {}", "Post short link (raw): {}", post_link)

        post_link = resolve_unique_url(post_link, platform=Platform.TIKTOK, proxy=True)
        if post_link:
            logger.info("帖子短链接(提取后): {}", "Post short link (extracted): {}", post_link)


        return post_link

    def _collect_post_data(self) -> list[tuple[PostInfo, dict]]:
        """采集帖子统计（前 analyze_n_posts 个：播放/评论/点赞/收藏 + 链接 + 创作者中心 OCR 三项）"""
        with self.driver.step("收集帖子数据", "Collect Post Data"):
            post_data_list: list[tuple[PostInfo, dict]] = []
            self.driver.random_wait(5)

            # 不用 find_all 持有元素列表：进详情页再返回后引用会失效（stale），
            # 改为每轮用 XPath [index] 重新定位第 N 个；作品不足时定位不到，直接结束。
            for index in range(self.params.analyze_n_posts):
                with self.driver.step(f"处理第{index + 1}个帖子", f"Processing post #{index + 1}"):
                    post = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH,
                             f'(//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/e52"])[{index + 1}]'),
                            (AppiumBy.XPATH,
                             f'(//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/ekl"])[{index + 1}]')
                        ],
                        timeout=5,
                        intent=(f"定位第{index + 1}个帖子", f"Locate post #{index + 1}"),
                    ).element
                    if not post:
                        logger.info("第{}个帖子不存在（作品数量不足），结束采集",
                                    "Post #{} not found (fewer posts), stop collecting", index + 1)
                        break

                    self.driver.random_wait(13)
                    post.click()

                    try:
                        post_link = self._get_post_link()

                        view_count = 0
                        view_count_el = self.driver.find_element(
                            locators=[(AppiumBy.XPATH,
                                       '//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/view_entrance_text"]')],
                            timeout=10, intent=("获取观看数", "get view count"),
                        ).element
                        if view_count_el:
                            view_count = parse_social_number(
                                view_count_el.text.replace("view", "").replace("s", ""))

                        comment_count = 0
                        comment_ele = self.driver.find_element(
                            locators=[(AppiumBy.XPATH,
                                       '//android.widget.Button[contains(@content-desc,"Read or add comments.")]')],
                            timeout=10, intent=("获取评论数", "get comment count"),
                        ).element
                        if comment_ele:
                            inner_btn = comment_ele.find_element(AppiumBy.CLASS_NAME, "android.widget.Button")
                            comment_count = parse_social_number(inner_btn.text)

                        like_count = 0
                        like_ele = self.driver.find_element(
                            locators=[(AppiumBy.XPATH,
                                       '//android.widget.Button[contains(@content-desc,"Like video.")]')],
                            timeout=10, intent=("获取点赞数", "get like count"),
                        ).element
                        if like_ele:
                            inner_btn = like_ele.find_element(AppiumBy.CLASS_NAME, "android.widget.Button")
                            like_count = parse_social_number(inner_btn.text)

                        favorite_count = 0
                        collection_ele = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH,
                                 '//android.widget.Button[@content-desc="Add or remove this video from Favorites."]')
                            ],
                            timeout=10, intent=("获取收藏数", "get collection count"),
                        ).element
                        if collection_ele:
                            inner_tv = collection_ele.find_element(AppiumBy.CLASS_NAME, 'android.widget.TextView')
                            favorite_count = parse_social_number(inner_tv.text)

                        # 创作者中心「Video analysis」面板 OCR 三项（fail-open，失败仍落控件四项）
                        analytics_metrics = self._collect_analytics_metrics()



                        post_data = PostInfo(
                            platform=self.PLATFORM,
                            post_link=post_link,
                            view_count=view_count,
                            comment_count=comment_count,
                            like_count=like_count,
                            favorite_count=favorite_count,
                            index=index + 1,
                            timestamp=now_str(),
                        )

                        logger.info("帖子数据: 播放={}, 评论={}, 点赞={}",
                                    "Post data: views={}, comments={}, likes={}",
                                    view_count, comment_count, like_count)
                        post_data_list.append((post_data, analytics_metrics))

                        # 返回最多 4 次，直到回到个人视频播放页
                        for _ in range(4):
                            self.driver.press_keycode(AndroidKey.BACK)
                            self.driver.random_wait(3)

                            post_list = self.driver.find_element(
                                find_all=True,
                                locators=[
                                    (AppiumBy.XPATH,
                                     '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/e52"]'),
                                    (AppiumBy.XPATH,
                                     '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/ekl"]')
                                ],
                                timeout=5,
                                intent=("检查是否回到个人视频播放页", "Check if back to personal video playback page"),
                            ).elements
                            if post_list:
                                logger.info("已经返回个人视频播放页，不再继续返回",
                                            "Already back to personal video playback page, no need to continue")
                                break

                    except Exception as e:
                        logger.error("处理帖子数据异常: {}", "Post data processing error: {}", str(e))

                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(5)

            return post_data_list

    # ==================== 创作者中心面板 ====================

    def _open_video_analysis(self) -> bool:
        """分享菜单 → Analytics，进入创作者中心「Video analysis」面板（导航复用旧 scraper）。"""
        share_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/tda"]'),
                (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/ta3"]'),
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share video")]')
            ],
            timeout=5,
            intent=("点击分享按钮", "Click share button"),
        ).element
        if not share_btn:
            logger.warning("未找到分享按钮，跳过创作者中心指标",
                           "Share button not found, skip analytics metrics")
            return False
        share_btn.click()
        self.driver.random_wait(3)

        analytics_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Analytics")]'),
                (AppiumBy.XPATH, '//android.widget.TextView[contains(@content-desc,"Analytics")]'),
                (AppiumBy.ACCESSIBILITY_ID, "Analytics")
            ],
            timeout=5,
            intent=("点击Analytics按钮", "Click Analytics button"),
        ).element
        if not analytics_btn:
            logger.warning("未找到Analytics入口，跳过创作者中心指标",
                           "Analytics entry not found, skip analytics metrics")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(3)
            return False
        analytics_btn.click()
        self.driver.random_wait(15)
        return True

    def _collect_analytics_metrics(self) -> dict:
        """创作者中心「Video analysis」面板：标签锚定 OCR 取平均观看时长/完播率/涨粉数。

        全程 fail-open：进不了面板/OCR 异常只记日志返回 {}，作品仍按控件四项落 MySQL。
        """
        metrics: dict = {}
        opened = False
        with self.driver.step("采集创作者中心指标", "Collect Analytics Metrics"):
            try:
                opened = self._open_video_analysis()
                if opened:
                    # Key metrics 卡片首屏通常取齐；取不齐下滑补，最多 3 屏（首见即收录，不覆盖）
                    for screen in range(3):
                        b64 = self.driver.take_screenshot()
                        if not b64:
                            break
                        result = self.ocr.ocr_metrics_by_labels(
                            b64, self.ANALYTICS_COLUMN_TO_ANCHORS,
                            text_desc=f"tiktok_analysis_s{screen + 1}")
                        for col, raw in (result or {}).items():
                            if col in metrics or not raw:
                                continue
                            num = parse_metric_number(raw)
                            if num is not None:
                                metrics[col] = num
                        if len(metrics) >= len(self.ANALYTICS_COLUMN_TO_ANCHORS):
                            break
                        self.driver.scroll_from_to(0.5, 0.8, 0.5, 0.2)
                        self.driver.random_wait(1)
                    logger.info("[创作者中心] 指标命中 {}/{}: {}",
                                "[Analytics] metrics captured {}/{}: {}",
                                len(metrics), len(self.ANALYTICS_COLUMN_TO_ANCHORS), metrics)
            except Exception as e:
                logger.warning("创作者中心指标采集异常: {}",
                               "Analytics metrics collection error: {}", str(e))
            finally:
                if opened:
                    # 退出面板回到视频播放页（外层循环再 BACK 一次回作品列表）
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(3)
        return metrics

    # ==================== 主流程 ====================

    def run_flow(self):
        """主流程：登录检查 → 用户写时序库 / 作品写 MySQL（控件四项 + 创作者中心 OCR 三项，不落 JSON/SFTP）。"""
        self.driver.record(("采集账号指标", "collecting account metrics"),
                           result=("开始采集用户与作品指标",
                                   "Started collecting user and post metrics"))
        self.login_checker.ensure_logged_in()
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

        # 作品数据入 MySQL：控件四项 + 创作者中心 OCR 三项合并，按 (source_type, url) upsert 覆盖为最新态
        posts_written = sum(
            post_metrics_store.write_post_metrics(
                source_type=self.SOURCE_TYPE, url=post.post_link,
                metrics={**tsdb.post_info_to_metrics(post), **analytics},
                account_id=self.account_id, device_ip=self.device_ip,
                content_type=self.CONTENT_TYPE, title=post.content,
            )
            for post, analytics in post_data_list
        )
        logger.info("TikTok：作品(MySQL) {} 条（共采集 {} 条）",
                    "TikTok: {} posts (MySQL) (collected {})",
                    posts_written, len(post_data_list))
        self.driver.record(("保存作品指标", "saving post metrics"),
                           result=(f"已写入 {posts_written} 条作品数据",
                                   f"Wrote {posts_written} posts"))
        for post, analytics in post_data_list:
            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="collect")
                kr.add(action="collect", title=post.content,
                       source_url=post.post_link, content_type=self.CONTENT_TYPE,
                       metrics_text=json.dumps({**tsdb.post_info_to_metrics(post), **analytics},
                                               ensure_ascii=False),
                       result="已写入作品指标")
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
        self.driver.record(("完成指标采集", "finishing metrics collection"),
                           result=(f"共采集 {len(post_data_list)} 条作品",
                                   f"Collected {len(post_data_list)} posts in total"))

        logger.info("数据采集任务完成", "Data collection task completed")


# ==============================================================
# Program entry
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokMetricsTsdbParams)
    args = parser.parse_args()

    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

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
                    desired_caps=desired_caps, app_name=Platform.TIKTOK.app_name, app_version="1.0.0",
                    task_name=register_task_name("TikTok 指标采集入库", "TikTok Metrics TSDB Scraper"))

    scraper = TikTokMetricsTsdbScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=scraper.run_flow)
