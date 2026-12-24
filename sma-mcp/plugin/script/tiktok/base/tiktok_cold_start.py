"""
TikTok Cold Start - 智能冷启动脚本

模拟新用户使用 TikTok，预热账号，目标是通过启动期把顶部入口刷出来。
行为：从搜索进入 → 查看 Trending searches → 点击趋势词 → 在结果页随机浏览互动。

固定参数（用户不可编辑）：
    - 养号时长：900-1200 秒随机
    - 点赞概率：5%-10%
    - 收藏概率：5%-10%
"""
import sys
import os
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

# 允许直接运行脚本时能够 import 到上一层的 sma_autoui
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLoginChecker


@dataclass
class TikTokColdStartParams(BaseScriptArgs):
    """TikTok 智能冷启动脚本业务参数"""
    duration: int = field(default=0, metadata={"help": "运行时长（秒），默认 900-1200 随机"})
    like_action_prob: int = field(default=0, metadata={"help": "点赞行为概率（%），默认 5-10 随机"})
    collect_action_prob: int = field(default=0, metadata={"help": "收藏行为概率（%），默认 5-10 随机"})


class TikTokColdStart:
    """业务类：TikTok 智能冷启动"""

    _PKG = "com.zhiliaoapp.musically"

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokColdStartParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)

        # 固定参数：用户不可编辑，未传入时随机取默认值
        self.duration = self.params.duration or random.randint(900, 1200)
        self.like_action_prob = (self.params.like_action_prob or random.randint(5, 10)) / 100
        self.collect_action_prob = (self.params.collect_action_prob or random.randint(5, 10)) / 100

        # 状态
        self.view_count = 0
        self.like_count = 0
        self.collect_count = 0

    # ================================================================
    #  搜索与趋势词获取
    # ================================================================
    def _click_search(self) -> bool:
        """点击首页搜索按钮进入搜索页"""
        with self.driver.step("点击搜索按钮", "Click search button"):
            search_btn = self.driver.find_element(
                # find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/irz"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Search"]'),
                    (AppiumBy.ID, f'{self._PKG}:id/irz'),
                    (AppiumBy.ID, f'{self._PKG}:id/jht'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Search"]'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=True,
            ).element
            if search_btn:
                search_btn.click()
                self.driver.random_wait(2, 4)
                logger.info("已点击搜索按钮", "Search button clicked")
                return True

            logger.warning("未找到搜索按钮", "Search button not found")
            return False

    def _swipe_trending_area(self):
        """在搜索页 Trending searches 区域滑动刷新趋势词

        第一次：在键盘上半部分慢速上滑
        第二、三次：快速上滑
        """
        with self.driver.step("滑动趋势搜索区域", "Swipe trending searches area"):
            width = self.driver.screen_width
            height = self.driver.screen_height

            for i in range(3):
                # 起点：屏幕水平居中，垂直方向 30%~45%（键盘上半部分）
                start_x = width * 0.5
                start_y = height * random.uniform(0.30, 0.45)
                end_y = height * random.uniform(0.10, 0.20)

                # 第一次慢滑，后面两次快滑
                # if i == 0:
                #     duration = random.randint(800, 1200)
                #     logger.info("第{}次趋势区滑动（慢速）", "Trending swipe #{} (slow)", i + 1)
                # else:
                duration = random.randint(200, 400)
                logger.info("第{}次趋势区滑动（快速）", "Trending swipe #{} (fast)", i + 1)

                self.driver.driver.swipe(start_x, start_y, start_x, end_y, duration=duration)
                self.driver.random_wait(1, 2)

    def _get_trending_items(self):
        """获取 Trending searches 中 content-desc 不为空的趋势词项

        目标 xpath: //FrameLayout/ScrollView/HorizontalScrollView/ViewGroup/ViewGroup
        """
        with self.driver.step("获取趋势词列表", "Get trending items"):
            items = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.FrameLayout/android.widget.ScrollView/android.widget.HorizontalScrollView/android.widget.LinearLayout/android.view.ViewGroup'),
                ],
                timeout=5,
                intent=("查找趋势词项", "Find trending items"),
            ).elements or []

            valid_items = []
            seen_descs = set()
            for item in items:
                desc = (item.get_attribute('content-desc') or "").strip()
                if not desc:
                    continue
                if desc in seen_descs:
                    continue
                seen_descs.add(desc)
                valid_items.append(item)

            logger.info("找到 {} 个有效趋势词", "Found {} valid trending items", len(valid_items))
            return valid_items

    # ================================================================
    #  视频浏览与互动
    # ================================================================
    def _like_video(self):
        """按概率双击点赞"""
        if random.random() < self.like_action_prob:
            with self.driver.step("点赞视频", "Like video"):
                x = int(self.driver.screen_width // 2)
                y = int(self.driver.screen_height // 2)
                self.driver.tap_by_adb(x, y, n_clicks=4, jitter=10)
                self.like_count += 1
                logger.info("已点赞（累计 {}）", "Liked (total {})", self.like_count)
                self.driver.random_wait(1, 3)

    def _collect_video(self):
        """按概率收藏视频"""
        if random.random() < self.collect_action_prob:
            with self.driver.step("收藏视频", "Collect video"):
                collect_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Favorites")]'),
                        (AppiumBy.XPATH,
                         '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/guh"]'),
                    ],
                    timeout=2,
                    intent=("点击收藏", "Click collect"),
                ).element
                if collect_btn:
                    collect_btn.click()
                    self.collect_count += 1
                    logger.info("已收藏（累计 {}）", "Collected (total {})", self.collect_count)
                    self.driver.random_wait(1, 3)

    def _browse_video(self, max_swipes: int = None):
        """在视频详情页随机浏览，可能点赞/收藏，然后返回

        Args:
            max_swipes: 在该视频页最大上滑次数，None 则随机 1-3 次
        """
        with self.driver.step("浏览视频详情", "Browse video detail"):
            self.view_count += 1
            swipe_times = max_swipes or random.randint(1, 3)

            for _ in range(swipe_times):
                self.driver.random_wait(5, 12)
                self._like_video()
                self._collect_video()
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)

            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)

    def _browse_search_results(self):
        """在搜索结果页滑动浏览并随机点击视频"""
        with self.driver.step("浏览搜索结果", "Browse search results"):
            swipe_times = random.randint(1, 3)
            for _ in range(swipe_times):
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                self.driver.random_wait(3, 6)

            # 随机点击第 1~4 个视频
            index = random.randint(1, 4)
            video = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     f'(//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/sql"])[{index}]'),
                    (AppiumBy.XPATH,
                     f'(//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/u0q"])[{index}]'),
                ],
                timeout=3,
                intent=(f"点击第{index}个视频", f"Click video #{index}"),
            ).element
            if video:
                video.click()
                self.driver.random_wait(5, 10)
                self._browse_video()

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """智能冷启动主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        logger.info("TikTok 智能冷启动开始，目标时长 {}s，点赞概率 {:.0%}，收藏概率 {:.0%}",
                    "TikTok cold start started, target {}s, like prob {:.0%}, collect prob {:.0%}",
                    self.duration, self.like_action_prob, self.collect_action_prob)

        start_time = time.time()
        self.driver.record(("智能冷启动", "running smart cold start"),
                           result=(f"开始浏览趋势内容，目标时长 {self.duration} 秒",
                                   f"Started browsing trending content, "
                                   f"target duration {self.duration}s"))

        if not self._click_search():
            self.driver.record(("进入搜索页", "opening search page"),
                               result=("未能进入搜索页，任务终止",
                                       "Failed to open search page, task aborted"))
            raise Exception("无法进入搜索页 / Failed to enter search page")

        while True:
            elapsed = time.time() - start_time
            if elapsed >= self.duration:
                logger.info("冷启动时长已到（{}s），结束", "Cold start duration reached ({}s), ending",
                            int(elapsed))
                break

            # 滑动趋势词区域
            self._swipe_trending_area()

            # 获取有效趋势词
            trending_items = self._get_trending_items()
            if not trending_items:
                logger.warning("未获取到趋势词，继续滑动", "No trending items found, continue swiping")
                self.driver.random_wait(2, 4)
                continue

            # 随机选一个趋势词点击
            item = random.choice(trending_items)
            desc = item.get_attribute('content-desc') or ""
            logger.info("点击趋势词：{}", "Click trending item: {}", desc)

            self.driver.actions.tap_element(item)

            self.driver.random_wait(5, 10)

            # 在搜索结果页浏览
            self._browse_search_results()
            self.driver.record(("浏览搜索结果", "browsing search results"), subject=desc,
                               result=(f"已完成浏览，累计观看 {self.view_count} 个视频",
                                       f"Browsing done, {self.view_count} videos viewed in total"))

            # 返回搜索页
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)

            logger.info("已运行 {}s / {}s", "Elapsed {}s / {}s", int(elapsed), self.duration)

        self.driver.record(("完成智能冷启动", "finishing smart cold start"),
                           result=(f"浏览 {self.view_count} 个视频，点赞 {self.like_count} 次，"
                                   f"收藏 {self.collect_count} 次",
                                   f"Viewed {self.view_count} videos, liked {self.like_count} times, "
                                   f"saved {self.collect_count} times"))

        logger.info("=" * 60)
        logger.info("智能冷启动完成：浏览 {} 个视频，点赞 {} 次，收藏 {} 次",
                    "Cold start completed: viewed {} videos, liked {} times, collected {} times",
                    self.view_count, self.like_count, self.collect_count)
        logger.info("=" * 60)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokColdStartParams)

    args = parser.parse_args()

    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

    # 1. 初始化环境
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

    # 2. 创建 Driver
    driver = Driver(
        device=device, appium_url=args.appium_url, job_id=args.job_id,
        desired_caps=desired_caps, app_name=Platform.TIKTOK.app_name, app_version="1.0.0",
        task_name=register_task_name("TikTok 智能冷启动", "TikTok Cold Start"),
    )

    # 3. 实例化业务类
    bot = TikTokColdStart(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver).run(
        task_func=bot.run_flow,
    )
