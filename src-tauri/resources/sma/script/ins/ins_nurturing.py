"""
Instagram 养号脚本 - 基于新框架重构
参考旧脚本: script/old/养号_INS.py
"""
import sys
import os
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.ins import INSLoginChecker


@dataclass
class INSNurturingParams(BaseScriptArgs):
    """Instagram 养号脚本业务参数"""
    run_seconds: int = field(default=600, metadata={"help": "运行时长（秒）"})
    like_action_prob: float = field(default=10, metadata={"help": "点赞行为概率（百分比）"})
    search_action_prob: float = field(default=50, metadata={"help": "搜索行为概率（百分比）"})
    search_keywords: str = field(default="", metadata={"help": "搜索关键词（换行分隔）"})


class INSNurturing:
    """业务类：Instagram 养号器（浏览、点赞、搜索、Reels）"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(INSNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = INSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.like_action_prob = self.params.like_action_prob / 100
        self.search_action_prob = self.params.search_action_prob / 100
        self.run_seconds = self.params.run_seconds
        self.search_keywords = parse_multiline(self.params.search_keywords)

        # 状态变量
        self.view_count = 0
        self.like_count = 0

    def _like_video(self):
        """按概率双击点赞"""
        if random.random() < self.like_action_prob:
            with self.driver.step("点赞视频", "Like video"):
                x = int(self.driver.screen_width // 2)
                y = int(self.driver.screen_height // 2)
                self.driver.tap_by_adb(x, y, n_clicks=4, jitter=10)
                self.like_count += 1
                logger.info("已点赞（累计 {}）", "Liked (total {})", self.like_count)
                self.driver.record(("点赞作品", "liking post"),
                                   result=("已双击点赞", "Double-tapped to like"))
                self.driver.random_wait(1, 3)

    def _do_search(self):
        """执行搜索操作"""
        with self.driver.step("执行搜索", "Perform search"):
            # 选择搜索关键词
            word_list = [w.strip() for w in self.search_keywords if w.strip()]
            if not word_list:
                logger.debug("无搜索关键词，跳过", "No search keywords, skip")
                return False

            search_word = random.choice(word_list)
            logger.info("搜索关键词: {}", "Search keyword: {}", search_word)

            # 点击搜索按钮
            search_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, "com.instagram.android:id/search_tab"),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/action_bar_search_button")'),
                ],
                timeout=10,
                intent=("点击搜索按钮", "Click search button"),
                critical=False,
            ).element
            if not search_button:
                logger.warning("未找到搜索按钮", "Search button not found")
                return False

            search_button.click()
            self.driver.random_wait(3)

            # 输入搜索词
            search_input = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.Button[@resource-id='
                     '"com.instagram.android:id/action_bar_search_edit_text"]'),
                ],
                timeout=5,
                intent=("查找搜索输入框", "Find search input"),
                critical=False,
            ).element
            if not search_input:
                logger.warning("未找到搜索输入框", "Search input not found")
                return False

            search_input.click()
            self.driver.random_wait(2)

            search_input = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME,
                     'android.widget.EditText'),
                ],
                timeout=5,
                intent=("查找搜索输入框", "Find search input"),
                critical=True,
            ).element
            search_input.send_keys(search_word)
            self.driver.random_wait(2)
            self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(8)
            self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                               result=("已进入搜索结果", "Search results opened"))

            # 随机浏览搜索结果
            swipe_times = random.randint(3, 6)
            for i in range(swipe_times):
                if self.driver.expired:
                    break
                self.driver.random_wait(2, 4)

                # 查找搜索结果元素
                result_elements = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.FrameLayout[@resource-id='
                         '"com.instagram.android:id/layout_container"]'),
                    ],
                    timeout=10,
                    intent=("查找搜索结果", "Find search results"),
                    critical=False,
                ).element
                if result_elements:
                    # 随机选择 2~3 个结果
                    num_to_select = random.randint(2, 3)
                    selected = random.sample(
                        result_elements if isinstance(result_elements, list) else [result_elements],
                        min(num_to_select, len(result_elements) if isinstance(result_elements, list) else 1)
                    )
                    logger.info("选中 {} 个搜索结果", "Selected {} search results", len(selected))

                    for idx, element in enumerate(selected):
                        if self.driver.expired:
                            break
                        try:
                            element.click()
                            logger.info("查看第 {} 个搜索内容", "Viewing search result #{}", idx)
                            self.driver.random_wait(3, 6)

                            # 随机点赞
                            if random.random() < self.like_action_prob:
                                self._like_video()

                            self.driver.random_wait(2, 4)
                            self.driver.press_keycode(AndroidKey.BACK)
                            self.driver.random_wait(2, 3)
                        except Exception as e:
                            logger.warning("浏览搜索结果异常: {}", "Error browsing result: {}", e)

                self.driver.smart_swipe("UP", "MIDDLE")
                self.driver.random_wait(1, 3)

            # 返回首页
            for _ in range(3):
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2)

            return True

    def _browse_home_feed(self):
        """浏览首页 Feed 并随机点赞"""
        with self.driver.step("浏览首页 Feed", "Browse home feed"):
            swipe_times = random.randint(1, 6)
            for i in range(swipe_times):
                if self.driver.expired:
                    break
                self.driver.random_wait(1, 3)

                # 随机点赞
                if random.random() < self.like_action_prob:
                    self._like_video()

                # 上滑
                self.driver.smart_swipe("UP", "MIDDLE")
                self.view_count += 1
                logger.info("浏览首页第 {} 屏", "Browsing home feed screen #{}", i + 1)
                self.driver.random_wait(1, 3)

    def _browse_reels(self):
        """浏览 Reels 视频"""
        with self.driver.step("浏览 Reels 视频", "Browse Reels videos"):
            reels_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Reels"]'),
                ],
                timeout=5,
                intent=("点击 Reels 图标", "Click Reels tab"),
                critical=False,
            ).element
            if not reels_tab:
                logger.debug("未找到 Reels 图标", "Reels tab not found")
                return

            reels_tab.click()
            logger.info("进入 Reels 视频页", "Entered Reels page")
            self.driver.random_wait(3)

            swipe_times = random.randint(1, 6)
            for i in range(swipe_times):
                if self.driver.expired:
                    break
                # 随机点赞
                if random.random() < self.like_action_prob:
                    self._like_video()

                self.driver.random_wait(2, 4)
                self.driver.smart_swipe("UP", "MIDDLE")
                self.driver.random_wait(2, 4)
                self.view_count += 1
                logger.info("查看第 {} 个 Reels 视频", "Viewing Reels video #{}", i + 1)

            # 返回首页
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2)

    def run_flow(self):
        """主流程"""

        # 步骤 2: 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始养号", "starting nurturing"), subject=self.account_id,
                           result=(f"计划运行 {self.run_seconds} 秒",
                                   f"Planned to run for {self.run_seconds}s"))

        self.driver.start_deadline(self.run_seconds)
        logger.info("进入 INS 养号模式，预计运行 {} 秒",
                    "Start INS nurturing, expected duration: {} seconds", self.run_seconds)

        while not self.driver.expired:
            is_search = False

            # 随机搜索
            if random.random() < self.search_action_prob:
                is_search = self._do_search()

            # 首页浏览
            self._browse_home_feed()

            # 随机进入 Reels
            if random.random() < 0.5:
                self._browse_reels()

            self.driver.random_wait(2, 4)

        # 返回首页
        self.driver.press_keycode(AndroidKey.HOME)
        self.driver.random_wait(2)

        logger.info("INS 养号任务完成，共浏览 {} 个内容，点赞 {} 次",
                    "INS nurturing completed, viewed {} items, liked {} times",
                    self.view_count, self.like_count)
        self.driver.record(("结束养号", "finishing nurturing"),
                           result=(f"共浏览 {self.view_count} 个内容，点赞 {self.like_count} 次",
                                   f"Viewed {self.view_count} items, liked {self.like_count} times"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, INSNurturingParams)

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

    driver = Driver(
        device=device,
        appium_url=args.appium_url,
        job_id=args.job_id,
        desired_caps=desired_caps,
        app_name=Platform.INS.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Instagram 养号", "INS Nurturing"),
        session_rebuild_minutes=args.session_rebuild_minutes or 15,
    )

    nurturing = INSNurturing(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=nurturing.run_flow,
    )
