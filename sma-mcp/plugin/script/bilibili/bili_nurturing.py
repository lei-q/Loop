"""
B站（哔哩哔哩）养号脚本 - 基于新框架

流水线：登录检查 → 首页推荐刷卡片（上滑）→ 点进视频观看 → 概率点赞/关注 → 概率搜索关键词浏览。
B站首页为双列卡片流（非沉浸式竖屏），故交互比快手/抖音多一步「点进卡片再观看」。
点卡规则：只从 recycler_view 的 GridView 中挑 resource-id 为空的 android.view.ViewGroup
（真实内容卡），带 resource-id 的（广告 ad_tint_frame / 容器 parent_layout 等）一律跳过；
随机点进一张后观看较长时间再返回。搜索态与非搜索态（推荐流）均遵循此规则。 定位器说明：本脚本内的 content-desc / text / resource-id / XPath 均为基于 B 站已知
界面结构的「尽力而为」写法，未经真机采样校验。上线前必须在目标设备上用 PageInspector
复核并校准（点赞/关注/搜索入口在不同版本差异较大）。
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
from sma_autoui.platform.bilibili import BilibiliLoginChecker


@dataclass
class BilibiliNurturingParams(BaseScriptArgs):
    """B站养号脚本业务参数"""
    run_seconds: int = field(default=600, metadata={"help": "运行时长（秒）"})
    like_action_prob: int = field(default=30, metadata={"help": "点赞行为概率（百分比）"})
    follow_action_prob: int = field(default=8, metadata={"help": "关注行为概率（百分比）"})
    search_action_prob: int = field(default=25, metadata={"help": "搜索行为概率（百分比）"})
    search_keywords: str = field(default="科技\n游戏\n动漫", metadata={"help": "搜索关键词（换行分隔）"})


class BilibiliNurturing:
    """业务类：B站养号器（浏览、点赞、关注、搜索）"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(BilibiliNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = BilibiliLoginChecker(driver, account_id=self.account_id)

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
        """点赞当前视频（播放页底部「点赞」按钮）"""
        with self.driver.step("执行点赞", "Perform like post"):
            like_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"点赞")]'),
                    (AppiumBy.XPATH, '//*[contains(@text,"点赞")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("点赞")'),
                ],
                timeout=3,
                intent=("点击点赞按钮", "Click like button"),
                critical=False,
            ).element
            if like_btn:
                like_btn.click()
                self.driver.random_wait(1)
                self.like_count += 1
                logger.info("已点赞 (#{})", "Liked (#{})", self.like_count)
                self.driver.record(("点赞作品", "liking post"),
                                   result=("已点赞当前视频", "Liked the current video"))

    def _follow_user(self):
        """关注当前视频 UP 主（播放页「关注」按钮）"""
        with self.driver.step("执行关注操作", "Perform follow"):
            follow_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@text,"关注")]'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"关注")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("关注")'),
                ],
                timeout=3,
                intent=("点击关注按钮", "Click follow button"),
                critical=False,
            ).element
            if follow_btn:
                follow_btn.click()
                self.driver.random_wait(1)
                self.follow_count += 1
                logger.info("已关注 (#{})", "Followed (#{})", self.follow_count)

    def _find_clickable_cards(self):
        """在 recycler_view 卡片流中找出 resource-id 为空的 ViewGroup 卡片。

        真实内容卡（首页推荐 / 搜索结果）的 ViewGroup 不带 resource-id；而广告位
        （tv.danmaku.bili:id/ad_tint_frame）与容器（parent_layout 等）都带 resource-id，
        故用 not(@resource-id) 精准排除，只保留可点进的内容卡。
        """
        locators = [
            (AppiumBy.XPATH,
             '//android.widget.GridView[@resource-id="tv.danmaku.bili:id/recycler_view"]'
             '/android.view.ViewGroup[not(@resource-id) or @resource-id=""]'),
        ]
        return self.driver.find_element(
            find_all=True,
            locators=locators,
            timeout=5,
            intent=("查找 resource-id 为空的内容卡片", "Find content cards with empty resource-id"),
            critical=False,
        ).elements

    def _watch_random_video(self, watch_min=20, watch_max=45):
        """从卡片流中随机点进一张内容卡（resource-id 为空），观看一段时间后返回。

        watch_min/watch_max 控制模拟观看时长（秒），搜索场景可传更长区间。
        """
        with self.driver.step("点开视频观看", "Open And Watch Video"):
            cards = self._find_clickable_cards()
            if not cards:
                logger.warning("未找到 resource-id 为空的卡片，跳过",
                               "No card with empty resource-id found, skip")
                return
            card = random.choice(cards)
            try:
                card.click()
            except Exception as e:
                logger.warning("点击卡片失败: {}", "Failed to click card: {}", e)
                return

            watch_seconds = random.randint(watch_min, watch_max)
            logger.info("随机点进一张卡片，观看 {} 秒", "Clicked a card, watching {}s", watch_seconds)
            self.driver.random_wait(watch_seconds)  # 模拟观看（时长偏长）

            if random.random() < self.like_action_prob:
                self._like_post()
            if random.random() < self.follow_action_prob:
                self._follow_user()

            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)

    def _back_to_home(self):
        """循环返回到首页，命中底部「首页」Tab 即停"""
        for _ in range(6):
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
            home_ele = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@text,"首页")]'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"首页")]'),
                ],
                timeout=3,
                intent=("确认已回到首页", "Confirm back to home"),
                critical=False,
            ).element
            if home_ele:
                logger.info("已回到首页", "Already back to home page")
                break

    def _do_search(self):
        """执行搜索：顶部搜索框 → 输入关键词 → 浏览结果并概率进播点赞"""
        with self.driver.step("执行搜索", "Perform search"):
            search_bar = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"搜索")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("搜索")'),
                ],
                timeout=5,
                intent=("点击搜索入口", "Click search entry"),
                critical=False,
            ).element
            if not search_bar:
                logger.warning("未找到搜索入口", "Search entry not found")
                return
            search_bar.click()
            self.driver.random_wait(3, 5)

            if not self.search_keywords:
                self._back_to_home()
                return
            search_word = random.choice(self.search_keywords)
            logger.info("正在搜索: {}", "Searching: {}", search_word)
            self.search_count += 1

            search_input = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'android.widget.EditText'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("tv.danmaku.bili:id/search_src_text")'),
                ],
                timeout=5,
                intent=("查找搜索输入框", "Find search input box"),
                critical=False,
            ).element
            if not search_input:
                self._back_to_home()
                return

            search_input.send_keys(search_word)
            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.ENTER)  # ENTER
            self.driver.random_wait(5, 8)
            self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                               result=("已进入搜索结果", "Search results opened"))

            # 浏览搜索结果：滚动列表 → 随机点进 resource-id 为空的结果卡，看久一点再退出
            browse_times = random.randint(3, 6)
            for j in range(browse_times):
                if self.driver.expired:
                    break
                self.driver.smart_swipe("UP", "MIDDLE")
                self.driver.random_wait(3, 6)
                logger.info("浏览搜索结果 {}/{}", "Browsing search result {}/{}", j + 1, browse_times)
                if random.random() < 0.7:
                    self._watch_random_video(watch_min=30, watch_max=60)

            self._back_to_home()

    def run_flow(self):
        """主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # 等待 App 启动稳定
        self.driver.random_wait(10)

        self.driver.start_deadline(self.run_seconds)
        logger.info("开始浏览B站首页，预计运行 {} 秒",
                    "Start browsing Bilibili home, expected duration: {} seconds", self.run_seconds)

        self.driver.record(("开始养号", "starting nurturing"), subject=self.account_id,
                           result=(f"计划运行 {self.run_seconds} 秒",
                                   f"Planned to run for {self.run_seconds}s"))

        while not self.driver.expired:
            is_search = False
            self.view_count += 1
            logger.info("第 {} 轮浏览", "Browsing round #{}", self.view_count)

            # 随机搜索
            if random.random() < self.search_action_prob:
                logger.info("触发搜索操作", "Triggering search operation")
                self._do_search()
                is_search = True

            if not is_search:
                # 上滑刷新卡片流
                self.driver.smart_swipe("UP", "MIDDLE")
                self.driver.random_wait(3, 6)
                # 概率点进视频观看（观看内已含点赞/关注）
                if random.random() < 0.6:
                    self._watch_random_video()

            self.driver.random_wait(2, 5)

        logger.info("B站养号任务完成，共浏览 {} 轮，点赞 {} 次，关注 {} 次，搜索 {} 次",
                    "Bilibili nurturing completed, rounds={}, liked {}, followed {}, searched {}",
                    self.view_count, self.like_count, self.follow_count, self.search_count)
        self.driver.record(("结束养号", "finishing nurturing"),
                           result=(f"浏览 {self.view_count} 轮，点赞 {self.like_count} 次，"
                                   f"关注 {self.follow_count} 次，搜索 {self.search_count} 次",
                                   f"Viewed {self.view_count} rounds, liked {self.like_count}, "
                                   f"followed {self.follow_count}, searched {self.search_count}"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, BilibiliNurturingParams)
    args = parser.parse_args()

    package_info = (Platform.BILIBILI.package, Platform.BILIBILI.activity)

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
        app_name=Platform.BILIBILI.app_name,
        app_version="1.0.0",
        task_name=register_task_name("B站养号", "Bilibili Nurturing"),
        session_rebuild_minutes=args.session_rebuild_minutes or 15,
    )

    nurturing = BilibiliNurturing(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=nurturing.run_flow,
    )
