"""
抖音养号脚本 - 基于新框架重构
参考旧脚本: script/old/抖音 养号.py
"""
import selectors
import sys
import os
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.common.step_context import step_context

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.douyin import DouyinLoginChecker


@dataclass
class DouyinNurturingParams(BaseScriptArgs):
    """抖音养号脚本业务参数（命令行支持旧写法 -searchProb / -keyWord）"""
    run_seconds: int = field(default=600, metadata={"help": "运行时长（秒）"})
    like_action_prob: int = field(default=10, metadata={"help": "点赞行为概率（百分比）"})
    collect_action_prob: int = field(default=10,
                                     metadata={"help": "关注行为概率（百分比，当前复用 collect_action_prob 字段）"})
    search_action_prob: int = field(default=20, metadata={
        "help": "搜索行为概率（百分比）",
    })
    search_keywords: str = field(default="美食\n游戏\n娱乐", metadata={
        "help": "搜索关键词（换行分隔）",
    })


class DouyinNurturing:
    """业务类：抖音养号器（浏览、点赞、关注、搜索）"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(DouyinNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = DouyinLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.like_action_prob = self.params.like_action_prob / 100
        self.search_action_prob = self.params.search_action_prob / 100
        self.search_keywords = parse_multiline(self.params.search_keywords)
        self.collect_action_prob = self.params.collect_action_prob / 100
        self.run_seconds = self.params.run_seconds

        # 状态变量（统一统计口径）
        self.view_count = 0
        self.like_count = 0
        self.follow_count = 0
        self.comment_count = 0
        self.collect_count = 0
        self.search_count = 0

    def _like_post(self):
        with self.driver.step("执行点赞", "Perform like post"):
            # 双击屏幕中央点赞，jitter=15 让落点在中心 ±15px 内随机，避免固定坐标被风控识别
            self.driver.tap_by_adb(self.driver.screen_width // 2, self.driver.screen_height // 2,
                                   n_clicks=2, jitter=15)
            self.like_count += 1
            self.driver.random_wait(1)

    def _follow_user(self):
        """关注用户"""
        with self.driver.step("执行关注操作", "Perform follow"):
            follow_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="关注"]'),
                ],
                timeout=3,
                intent=("点击关注按钮", "Click follow button"),
            ).element
            if follow_button:
                follow_button.click()
                self.driver.random_wait(1)
                self.follow_count += 1
                logger.info("已关注 (#{})", "Followed (#{})", self.follow_count)

    def _do_search(self):
        """执行搜索操作"""
        with self.driver.step("执行搜索", "Perform search"):
            # 点击搜索按钮
            search_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("搜索").instance(0)'),
                    (AppiumBy.XPATH, '//*[@content-desc="搜索，按钮" or (@text="搜索" and @clickable="true")]'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
            ).element
            if not search_button:
                raise RuntimeError("douyin search entry missing")
            search_button.click()
            self.driver.random_wait(5)

            # 随机选择关键词
            keywords = [kw.strip() for kw in self.search_keywords if kw.strip()]
            if not keywords:
                return
            search_word = random.choice(keywords)

            logger.info("正在搜索: {}", "Searching: {}", search_word)

            # 输入关键词
            search_input = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.ss.android.ugc.aweme:id/et_search_kw'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().className("android.widget.EditText")'),
                ],
                timeout=5,
                intent=("查找搜索输入框", "Find search input box"),
                critical=False
            ).element
            if not search_input:
                raise RuntimeError("douyin search input missing")
            if search_input:
                search_input.send_keys(search_word)
                self.driver.random_wait(2, 4)

                # 按回车搜索
                self.driver.press_keycode(66)  # ENTER
                self.search_count += 1
                self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                                   result=("已提交", "Search submitted"))
                self.driver.random_wait(5, 10)

                # 切换到视频 Tab
                video_tab = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.Button[@resource-id="android:id/text1" and @text="视频"]'),
                        (AppiumBy.XPATH,
                         '//android.widget.TextView[@resource-id="android:id/text1" and @text="视频"]'),
                        (AppiumBy.ANDROID_UIAUTOMATOR,
                         'new UiSelector().text("视频")'),
                    ],
                    timeout=5,
                    intent=("点击视频Tab", "Click video tab"),
                    critical=False
                ).element
                if not video_tab:
                    raise RuntimeError("douyin video_tab missing")
                video_tab.click()
                self.driver.random_wait(5, 10)

                # 浏览搜索结果
                swipe_times = random.randint(3, 6)
                for i in range(swipe_times):
                    if self.driver.expired:
                        break
                    self.driver.random_wait(3)
                    self.driver.smart_swipe("UP", "MIDDLE")

                if self.driver.expired:
                    return
                # 点击第1个视频
                first_video = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//androidx.recyclerview.widget.RecyclerView/android.widget.LinearLayout[1]'),
                    ],
                    timeout=5,
                    intent=("点击第1个视频", "Click first video"),
                    critical=False
                ).element
                if not first_video:
                    raise RuntimeError("douyin first_video missing")
                first_video.click()
                self.driver.random_wait(3)

                # 浏览搜索结果视频
                browse_times = random.randint(3, 6)
                for j in range(browse_times):
                    if self.driver.expired:
                        break
                    self.driver.random_wait(5, 8)
                    self.driver.smart_swipe("UP", "MIDDLE")
                    logger.info("浏览搜索结果视频 {}/{}", "Browsing search result video {}/{}", j + 1,
                                browse_times)

                    # 随机点赞
                    if random.random() < self.like_action_prob:
                        self._like_post()

                    self.driver.random_wait(2, 5)

                # 返回到首页
                for _ in range(5):
                    self.driver.press_keycode(AndroidKey.BACK)  # BACK
                    self.driver.random_wait(2, 3)

                    profile_ele = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//*[contains(@content-desc,"我")]'),
                            (AppiumBy.ACCESSIBILITY_ID, '我'),
                            (AppiumBy.XPATH, '//android.widget.TextView[@text="我"]'),
                        ],
                        timeout=4,
                        intent=("检查登录状态", "Check login status"),
                        critical=False,
                    ).element
                    if profile_ele:
                        logger.info(
                            "已经返回首页",
                            "already back home page"
                        )
                        break

    def run_flow(self):
        """主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # 等待 App 启动
        self.driver.random_wait(10)

        self.driver.start_deadline(self.run_seconds)
        logger.info("开始浏览抖音推荐页，预计运行 {} 秒", "Start browsing Douyin feed, expected duration: {} seconds",
                    self.run_seconds)
        self.driver.record(("抖音养号", "douyin nurturing"),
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
                # 正常滑动浏览视频
                """向上滑动切换到下一个视频"""
                self.driver.smart_swipe("UP", "MIDDLE")
                self.driver.random_wait(5, 10)

                # 随机点赞
                if random.random() < self.like_action_prob:
                    self._like_post()

                # 随机关注
                if random.random() < self.collect_action_prob:
                    self._follow_user()

            self.driver.random_wait(2, 5)

        self.driver.record(("完成抖音养号", "finishing douyin nurturing"),
                           result=(f"浏览 {self.view_count} 个视频，点赞 {self.like_count} 次，"
                                   f"关注 {self.follow_count} 次",
                                   f"Viewed {self.view_count} videos, "
                                   f"liked {self.like_count}, followed {self.follow_count}"))

        logger.info("抖音养号任务完成，共浏览 {} 个视频，点赞 {} 次，关注 {} 次",
                    "Douyin nurturing completed, viewed {} videos, liked {} times, followed {} times",
                    self.view_count, self.like_count, self.follow_count)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册（命令行支持旧写法）
    add_dataclass_arguments(parser, DouyinNurturingParams)

    args = parser.parse_args()

    package_info = (Platform.DOUYIN.package, Platform.DOUYIN.activity)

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
        app_name=Platform.DOUYIN.app_name,
        app_version="1.0.0",
        task_name=register_task_name("抖音养号", "Douyin Nurturing"),
        session_rebuild_minutes=args.session_rebuild_minutes or 15,
    )

    nurturing = DouyinNurturing(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=nurturing.run_flow,
    )
