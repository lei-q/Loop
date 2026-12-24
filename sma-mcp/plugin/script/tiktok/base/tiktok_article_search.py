"""
TikTok Article Search - Search and interact with TikTok articles/videos
"""
import sys
import os
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLoginChecker


@dataclass
class TikTokArticleSearchParams(BaseScriptArgs):
    """TikTok 文章搜索脚本业务参数"""
    search_keywords: str = field(default="", metadata={"help": "搜索关键词（换行分隔）", })
    content_match_keyword: str = field(default="", metadata={"help": "内容过滤关键词（换行分隔）", })
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", })
    action: int = field(default=1, metadata={
        "help": "操作类型",
        "choices": {0: "停留", 1: "点赞", 2: "收藏", 4: "随机"},
    })


class TikTokArticleSearch:
    """Business class: TikTok article/video search and interaction"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokArticleSearchParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.search_keywords_list = parse_multiline(self.params.search_keywords)
        self.content_match_keyword_list = parse_multiline(self.params.content_match_keyword)
        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.action = self.params.action  # 0-stay, 1-like, 2-collect, 4-random

        # 状态变量（统一统计口径）
        self.view_count = 0

    def _open_link(self, url: str):
        """Open link via ADB direct launch"""
        with self.driver.step(f"直达打开链接: {url[:50]}...", f"Open Link via ADB: {url[:50]}..."):
            self.driver.browser.open_url_in_app(
                url, "com.zhiliaoapp.musically", wait_seconds=12
            )
            self.driver.tap(self.driver.screen_width // 2, self.driver.screen_height // 2)
            self.driver.random_wait(8, 15)

    def _search_keyword(self, keyword: str):
        """Search by keyword"""
        with self.driver.step(f"搜索关键词: {keyword}", f"Search Keyword: {keyword}"):
            # Click search button
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/irz"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/jht"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Search"]')
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=True
            ).element
            search_btn.click()
            self.driver.random_wait(2)

            # Input keyword
            search_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/gis"]'),
                    (AppiumBy.XPATH, '//android.widget.EditText')
                ],
                timeout=5,
                intent=("点击搜索框", "Click search box"),
                critical=True
            ).element
            search_edit.clear()
            search_edit.send_keys(keyword)
            self.driver.random_wait(2)

            # Click search confirm
            self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(3)
            # search_confirm = self.driver.find_element(
            #     locators=[
            #         (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/y6g")'),
            #         (AppiumBy.XPATH, '//android.widget.Button[@resource-id="com.zhiliaoapp.musically:id/zpp"]'),
            #         (AppiumBy.XPATH, '//android.widget.Button[@text="Search"]')
            #     ],
            #     timeout=5,
            #     intent=("确认搜索", "Confirm search"),
            #     critical=True
            # ).element
            # search_confirm.click()
            # logger.info("搜索已提交", "Search submitted")
            # self.driver.random_wait(3)

            # Switch to Videos tab
            video_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Videos"]')
                ],
                timeout=5,
                intent=("切换到视频标签", "Switch to Videos tab")
            ).element
            if video_tab:
                video_tab.click()
                logger.info("已切换到视频标签", "Switched to Videos tab")
                self.driver.random_wait(5)

            # Browse and filter content
            self._browse_and_filter()

    def _browse_and_filter(self):
        """Browse search results and filter content"""
        with self.driver.step("浏览并筛选内容", "Browse and Filter Content"):
            max_swipes = 10
            swipe_count = 0

            while swipe_count < max_swipes:
                swipe_count += 1
                self.view_count += 1
                logger.info(f"浏览第{self.view_count}屏（第{swipe_count}次滑动）",
                            f"Browsing screen #{self.view_count} (swipe #{swipe_count})")
                # Find video descriptions
                posts = self.driver.find_element(
                    find_all=True,
                    locators=[(AppiumBy.XPATH,
                               '//android.widget.Button[@resource-id="com.zhiliaoapp.musically:id/desc"]')
                              ],
                    timeout=5,
                    intent=("查询文章描述", "search article description"),
                    critical=True,
                ).elements

                logger.info(f"当前屏找到{len(posts)}个视频", f"Found {len(posts)} videos on current screen")

                # Check each video for keywords
                found_target = False
                for post in posts:
                    try:
                        text = post.get_attribute("text")
                        if not text:
                            continue
                        logger.info(f"视频描述: {text[:30]}...", f"Video description: {text[:30]}...")
                        # Check if contains any content keyword
                        if any(keyword.lower() in text.lower() for keyword in self.content_match_keyword_list):
                            logger.info(f"找到匹配关键词的视频: {text[:30]}...",
                                        f"Found matching video: {text[:30]}...")
                            post.click()
                            self.driver.random_wait(3)
                            found_target = True
                            break

                        if found_target:
                            break
                    except:
                        continue

                if found_target:
                    logger.info("已定位到目标视频", "Target video located")
                    return

                # Swipe up
                logger.info("未找到匹配内容，继续滑动...", "No matching content, swiping...")
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=800)
                self.driver.random_wait(2, 4)

            logger.warning("已达到最大滑动次数，未找到匹配内容",
                           "Max swipes reached, no matching content found")

    def _execute_action(self):
        """Execute interaction action"""
        with self.driver.step("执行互动操作", "Execute Interaction"):
            logger.info(f"操作类型: {self.action}", f"Action type: {self.action}")

            if self.action == 0:
                # Stay only
                stay_time = random.uniform(300, 400)
                logger.info(f"停留{stay_time:.1f}秒", f"Staying for {stay_time:.1f}s")
                time.sleep(stay_time)

            elif self.action == 1:
                # Like
                self._like_video()

            elif self.action == 2:
                # Collect
                self._collect_video()

            elif self.action == 4:
                # Random
                actions = [self._like_video, self._collect_video]
                chosen = random.choice(actions)
                chosen()
                logger.info(f"随机选择: {chosen.__name__}", f"Random choice: {chosen.__name__}")

    def _like_video(self):
        """Like video"""
        with self.driver.step("点赞视频", "Like Video"):
            self.driver.random_wait(1, 3)
            center_x = self.driver.screen_width // 2
            center_y = self.driver.screen_height // 2
            self.driver.tap(center_x, center_y, n_clicks=2)
            self.driver.random_wait(1, 3)
            logger.info("点赞成功", "Liked successfully")

    def _collect_video(self):
        """Collect/favorite video"""
        with self.driver.step("收藏视频", "Collect Video"):
            collect_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/guh"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Favorites")]')
                ],
                timeout=5,
                intent=("点击收藏按钮", "Click collect button")
            ).element
            if collect_btn:
                collect_btn.click()
                self.driver.random_wait(3, 5)
                logger.info("收藏成功", "Collected successfully")
            else:
                logger.warning("未找到收藏按钮", "Collect button not found")

    def run_flow(self):
        """Main business flow"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # Determine search mode
        if self.target_url_list:
            logger.info(f"使用URL模式，共{len(self.target_url_list)}个链接",
                        f"Using URL mode, {len(self.target_url_list)} links")
            search_list = self.target_url_list
        elif self.search_keywords_list:
            logger.info(f"使用关键词模式，共{len(self.search_keywords_list)}个关键词",
                        f"Using keyword mode, {len(self.search_keywords_list)} keywords")
            search_list = self.search_keywords_list
        else:
            logger.error("未提供搜索关键词或URL列表", "No search keywords or URLs provided")
            return

        # Process each item
        self.driver.record(("搜索作品", "searching posts"),
                           subject=(f"{len(search_list)} 个关键词/链接",
                                    f"{len(search_list)} keywords/links"),
                           result=("开始搜索并执行互动", "Started searching and interacting"))
        for i, search_value in enumerate(search_list, 1):
            with self.driver.step(f"处理第{i}/{len(search_list)}项",
                                  f"Processing item {i}/{len(search_list)}"):
                logger.info(f"处理: {search_value[:50]}...", f"Processing: {search_value[:50]}...")

                try:
                    if self.target_url_list:
                        # URL mode
                        self._open_link(search_value)
                    else:
                        # Keyword mode
                        self._search_keyword(search_value)

                    # Execute action
                    self._execute_action()
                    self.driver.record(("浏览作品", "browsing posts"), subject=search_value,
                                       result=("已完成本轮互动", "Interactions done for this round"))

                except Exception as e:
                    logger.error("处理失败: {}", "Failed: {}", str(e))
                    self.driver.record(("浏览作品", "browsing posts"), subject=search_value,
                                       result=(f"处理失败已跳过：{str(e)[:40]}",
                                               f"Failed and skipped: {str(e)[:40]}"))
                    continue

        self.driver.record(("完成作品搜索", "finishing post search"),
                           result=(f"共处理 {len(search_list)} 项",
                                   f"Processed {len(search_list)} items in total"))

        logger.info("全部任务执行完毕", "All tasks completed")


# ==============================================================
# Program entry
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, TikTokArticleSearchParams)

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
        "noReset": True,  # 不重置 App 数据
        "fullReset": False,  # 完全重置（卸载重装）
        "forceAppLaunch": True,  # 重新启动，确保从指定 Activity 启动
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 2400,
        "skipDeviceInitialization": True,
        "skipUnlock": True,  # 跳过解锁，节省时间
        "autoGrantPermissions": True,  # 自动授权
        # "ignoreUnimportantViews": True,  # 提升性能:忽略不可见元素，没有文本、没有id和描述的空元素、纯装饰性元素、没有交互功能的元素
        "disableWindowAnimation": True,  # 禁用动画，加速操作
        "uiautomator2ServerLaunchTimeout": 300000,  # 增加超时时间
    }

    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps,
                    app_name=Platform.TIKTOK.app_name, app_version="1.0.0",
                    task_name=register_task_name("TikTok 作品搜索", "TikTok Article Search"))

    search = TikTokArticleSearch(
        driver=driver,
        **vars(args)
    )

    TaskRunner(driver=driver).run(
        task_func=search.run_flow
    )
