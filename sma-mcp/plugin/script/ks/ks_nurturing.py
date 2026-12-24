"""
快手养号脚本 - 基于新框架

流水线：登录检查 → 推荐页刷视频（上滑切换）→ 概率点赞/关注 → 概率搜索关键词浏览。
结构与抖音养号（script/douyin/douyin_nurturing.py）保持一致。 定位器说明：本脚本内的 content-desc / text / resource-id / XPath 均为基于快手已知
界面结构的「尽力而为」写法，未经真机采样校验。上线前必须在目标设备上用 PageInspector
复核并校准（框架的 smart_find 多定位回退 + AI 自愈可缓解，但不能替代真机验证）。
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
from sma_autoui.platform.ks import KuaishouLoginChecker


@dataclass
class KuaishouNurturingParams(BaseScriptArgs):
    """快手养号脚本业务参数"""
    run_seconds: int = field(default=600, metadata={"help": "运行时长（秒）"})
    like_action_prob: int = field(default=20, metadata={"help": "点赞行为概率（百分比）"})
    follow_action_prob: int = field(default=8, metadata={"help": "关注行为概率（百分比）"})
    search_action_prob: int = field(default=20, metadata={"help": "搜索行为概率（百分比）"})
    search_keywords: str = field(default="美食\n游戏\n影视", metadata={"help": "搜索关键词（换行分隔）"})


class KuaishouNurturing:
    """业务类：快手养号器（浏览、点赞、关注、搜索）"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(KuaishouNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = KuaishouLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.run_seconds = self.params.run_seconds
        self.like_action_prob = self.params.like_action_prob / 100
        self.follow_action_prob = self.params.follow_action_prob / 100
        self.search_action_prob = self.params.search_action_prob / 100
        self.search_keywords = parse_multiline(self.params.search_keywords)

        # 状态变量（统一统计口径）
        self.view_count = 0
        self.like_count = 0
        self.follow_count = 0
        self.search_count = 0

    def _like_post(self):
        """点赞当前视频：双击屏幕中央（拟人化 jitter 落点）"""
        with self.driver.step("执行点赞", "Perform like post"):
            self.driver.tap_by_adb(self.driver.screen_width // 2, self.driver.screen_height // 2,
                                   n_clicks=2, jitter=15)
            self.like_count += 1
            self.driver.random_wait(1)

    def _follow_user(self):
        """关注当前视频作者"""
        with self.driver.step("执行关注操作", "Perform follow"):
            follow_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.kuaishou.nebula:id/follow_button'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId("com.kuaishou.nebula:id/slide_play_right_follow_button")'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="关注"]'),
                ],
                timeout=3,
                intent=("点击关注按钮", "Click follow button"),
                critical=False,
            ).element
            if follow_button:
                follow_button.click()
                self.driver.random_wait(1)
                self.follow_count += 1
                logger.info("已关注 (#{})", "Followed (#{})", self.follow_count)

    def _back_to_feed(self):
        """从子页面（搜索/详情）循环返回到推荐信息流，命中底部「首页」即停"""
        for _ in range(6):
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
            home_ele = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//androidx.appcompat.app.ActionBar.c[@content-desc="首页"]'),
                ],
                timeout=3,
                intent=("确认已返回首页", "Confirm back to home"),
                critical=False,
            ).element
            if home_ele:
                logger.info("已返回首页", "Already back to home page")
                break

    def _do_search(self):
        """执行搜索：点搜索入口 → 输入关键词 → 浏览结果并概率点赞"""
        with self.driver.step("执行搜索", "Perform search"):
            search_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="查找"]'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=False,
            ).element
            if not search_button:
                logger.warning("未找到搜索按钮", "Search button not found")
                return

            search_button.click()
            self.driver.random_wait(3, 5)

            if not self.search_keywords:
                self._back_to_feed()
                return
            search_word = random.choice(self.search_keywords)
            logger.info("正在搜索: {}", "Searching: {}", search_word)
            self.search_count += 1

            search_input = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.smile.gifmaker:id/search_edt'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().className("android.widget.EditText")'),
                ],
                timeout=5,
                intent=("查找搜索输入框", "Find search input box"),
                critical=False,
            ).element
            if not search_input:
                self._back_to_feed()
                return

            search_input.send_keys(search_word)
            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.ENTER)  # ENTER
            self.driver.random_wait(5, 8)

            # 浏览搜索结果（上下滑动 + 概率点赞）
            browse_times = random.randint(3, 6)
            for j in range(browse_times):
                if self.driver.expired:
                    break
                self.driver.random_wait(3, 6)
                self.driver.smart_swipe("UP", "MIDDLE")
                logger.info("浏览搜索结果 {}/{}", "Browsing search result {}/{}", j + 1, browse_times)
                if random.random() < self.like_action_prob:
                    self._like_post()

            self._back_to_feed()

    def run_flow(self):
        """主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # 等待 App 启动稳定
        self.driver.random_wait(10)

        self.driver.start_deadline(self.run_seconds)
        logger.info("开始浏览快手推荐页，预计运行 {} 秒",
                    "Start browsing Kuaishou feed, expected duration: {} seconds", self.run_seconds)
        self.driver.record(("快手养号", "kuaishou nurturing"),
                           result=(f"开始浏览推荐页，计划运行 {self.run_seconds} 秒",
                                   f"Started browsing the feed for {self.run_seconds}s"))

        while not self.driver.expired:
            is_search = False
            self.view_count += 1
            logger.info("正在浏览第 {} 个视频", "Browsing video #{}", self.view_count)

            # 随机搜索
            if random.random() < self.search_action_prob:
                logger.info("触发搜索操作", "Triggering search operation")
                self._do_search()
                is_search = True

            if not is_search:
                # 上滑切换到下一个视频
                self.driver.smart_swipe("UP", "MIDDLE")
                self.driver.random_wait(5, 10)

                # 随机点赞
                if random.random() < self.like_action_prob:
                    self._like_post()

                # 随机关注
                if random.random() < self.follow_action_prob:
                    self._follow_user()

            self.driver.random_wait(2, 5)

        self.driver.record(("完成快手养号", "finishing kuaishou nurturing"),
                           result=(f"浏览 {self.view_count} 个视频，点赞 {self.like_count} 次，"
                                   f"关注 {self.follow_count} 次",
                                   f"Viewed {self.view_count} videos, "
                                   f"liked {self.like_count}, followed {self.follow_count}"))

        logger.info("快手养号任务完成，共浏览 {} 个视频，点赞 {} 次，关注 {} 次，搜索 {} 次",
                    "Kuaishou nurturing completed, viewed {} videos, liked {}, followed {}, searched {}",
                    self.view_count, self.like_count, self.follow_count, self.search_count)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, KuaishouNurturingParams)
    args = parser.parse_args()

    package_info = (Platform.KS_LITE.package, Platform.KS_LITE.activity)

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
        app_name=Platform.KS.app_name,
        app_version="1.0.0",
        task_name=register_task_name("快手养号", "Kuaishou Nurturing"),
        session_rebuild_minutes=args.session_rebuild_minutes or 15,
    )

    nurturing = KuaishouNurturing(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=nurturing.run_flow,
    )
