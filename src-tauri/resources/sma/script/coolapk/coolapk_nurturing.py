# -*- coding: utf-8 -*-
"""酷安养号脚本 - 随机浏览、搜索、点赞与收藏，模拟真实用户行为"""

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
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.coolapk import CoolapkLoginChecker


@dataclass
class CoolapkNurturingParams(BaseScriptArgs):
    """酷安养号脚本业务参数"""
    run_seconds: int = field(default=600, metadata={"help": "运行时长（秒）"})
    like_action_prob: float = field(default=10, metadata={"help": "点赞行为概率（百分比）"})
    collect_action_prob: float = field(default=10, metadata={"help": "收藏行为概率（百分比）"})
    search_action_prob: float = field(default=80, metadata={"help": "搜索行为概率（百分比）",})
    search_keywords: str = field(default="手机\n应用\n科技", metadata={"help": "搜索关键词（换行分隔）", })


class CoolapkNurturing:
    """酷安养号脚本：浏览头条 + 随机搜索 + 随机点击卡片 + 随机点赞/收藏"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CoolapkNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = CoolapkLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.like_action_prob = self.params.like_action_prob / 100
        self.search_action_prob = self.params.search_action_prob / 100
        self.collect_action_prob = self.params.collect_action_prob / 100
        self.search_keywords = parse_multiline(self.params.search_keywords)
        self.run_seconds = self.params.run_seconds

        # 状态变量
        self.view_count = 0
        self.like_count = 0

    def swipe_to_next(self):
        """向上滑动"""
        self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=100)

    def try_click_card(self):
        """随机点击一个动态卡片进入详情"""
        feed_cards = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '//androidx.cardview.widget.CardView[@resource-id="com.coolapk.market:id/coolapk_card_view"]'),
            ],
            timeout=3,
            intent=("查找动态卡片", "Find feed cards"),
        ).elements
        if feed_cards:
            card = random.choice(feed_cards)
            rect = card.rect
            if rect:
                # 点击卡片右上角区域
                click_x = rect['x'] + int(rect['width'] * 0.6)
                click_y = rect['y'] + 10
                self.driver.tap(click_x, click_y)
                logger.info("点击进入动态卡片", "Clicked feed card")
                self.driver.random_wait(3, 5)

                # 在详情页滑动浏览
                swipe_times = random.randint(2, 5)
                for _ in range(swipe_times):
                    if self.driver.expired:
                        break
                    self.swipe_to_next()
                    self.driver.random_wait(2, 8)

                # 随机收藏
                if random.random() < self.collect_action_prob:
                    self._try_collect()

                # 随机点赞
                if random.random() < self.like_action_prob:
                    self._try_like()

                # 返回
                self.driver.press_keycode(AndroidKey.BACK)
                logger.info("返回推荐页", "Back to feed page")
                self.driver.random_wait(1, 2)
                return True
        return False

    def _try_collect(self):
        """尝试收藏"""
        collect_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "收藏")]'),
            ],
            timeout=3,
            intent=("点击收藏", "Click collect"),
        ).element
        if collect_btn:
            collect_btn.click()
            self.driver.random_wait(2, 4)
            select_item = self.driver.find_element(
                locators=[(AppiumBy.XPATH,
                           '//android.widget.GridView[@resource-id="com.coolapk.market:id/recycler_view"]/android.widget.LinearLayout[1]/android.widget.CheckBox[@resource-id="com.coolapk.market:id/select_view"]')],
                timeout=3,
                intent=("选择收藏夹", "Select collect folder"),
            ).element
            checkbox = select_item.find_element(AppiumBy.CLASS_NAME, 'android.widget.CheckBox')
            checked = checkbox.get_attribute('checked') == 'true'
            if not checked:
                checkbox.click()
                self.driver.random_wait(2, 4)

            done_btn = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/action_done')],
                timeout=3,
                intent=("点击完成", "Click done"),
            ).element
            if done_btn:
                done_btn.click()
                self.driver.random_wait(2, 4)
                logger.info("收藏成功", "Collected")

    def _try_like(self):
        """尝试点赞"""
        like_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "点赞")]'),
            ],
            timeout=3,
            intent=("点击点赞", "Click like"),
        ).element
        if like_btn:
            like_btn.click()
            self.like_count += 1
            logger.info("已点赞, 累计: {}", "Liked, total: {}", self.like_count)
            self.driver.record(("点赞作品", "liking post"),
                               result=("已点赞当前动态", "Liked the current feed post"))
            self.driver.random_wait(1, 2)

    def _search_and_browse(self):
        """执行随机搜索并浏览"""
        keyword_list = self.search_keywords
        keyword_list.append("")
        search_word = random.choice(keyword_list)
        if not search_word:
            return

        with self.driver.step(f"随机搜索: {search_word}", f"Random search: {search_word}"):
            # 向下滑动一点露出搜索框
            self.driver.smart_swipe(direction='DOWN', degree='LIGHT', duration=100)
            self.driver.random_wait(3, 5)

            # 点击搜索按钮
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.LinearLayout[@resource-id="com.coolapk.market:id/app_bar"]/android.widget.LinearLayout/android.widget.FrameLayout[2]'),
                ],
                timeout=5,
                intent=("点击搜索", "Click search"),
            ).element
            if not search_btn:
                return
            search_btn.click()
            self.driver.random_wait(5, 8)

            # 输入关键词
            search_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/search_text'),
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索关键词", "Input search keyword"),
                critical=True,
            ).element
            search_edit.send_keys(search_word)
            self.driver.random_wait(1, 2)

            # 按回车搜索
            self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(5, 8)
            self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                               result=("已进入搜索结果", "Search results opened"))

            # 浏览搜索结果
            swipe_times = random.randint(5, 8)
            for i in range(swipe_times):
                if self.driver.expired:
                    break
                self.swipe_to_next()
                self.driver.random_wait(3, 6)
                if (i + 1) % 2 == 0:
                    self.try_click_card()

            # 返回首页
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(3, 5)
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(3, 5)

    def run_flow(self):
        """主业务流程"""
        self.login_checker.ensure_logged_in()

        with self.driver.step("等待首页加载", "Wait for home page to load"):
            self.driver.random_wait(8, 12)

        self.driver.record(("开始养号", "starting nurturing"), subject=self.account_id,
                           result=(f"计划运行 {self.run_seconds} 秒",
                                   f"Planned to run for {self.run_seconds}s"))

        self.driver.start_deadline(self.run_seconds)

        with self.driver.step("开始浏览头条页并互动", "Browse feed and interact"):
            while True:
                if self.driver.expired:
                    logger.info("已达到设定运行时长 {} 秒，结束任务",
                               "Reached runtime {} seconds, ending task", self.run_seconds)
                    break

                self.view_count += 1
                logger.info("正在浏览第 {} 屏内容", "Browsing screen #{}", self.view_count)

                # 随机搜索
                if random.random() < self.search_action_prob:
                    self._search_and_browse()

                # 随机滑动推荐页
                for _ in range(random.randint(2, 4)):
                    if self.driver.expired:
                        break
                    self.swipe_to_next()
                    self.driver.random_wait(1, 3)

                # 随机点击卡片
                if self.view_count % 3 == 0:
                    self.try_click_card()

                self.driver.random_wait(2, 5)

        logger.info("养号任务完成，共浏览 {} 屏，点赞 {} 次",
                     "Nurturing done, browsed {} screens, liked {} times",
                     self.view_count, self.like_count)
        self.driver.record(("结束养号", "finishing nurturing"),
                           result=(f"共浏览 {self.view_count} 屏，点赞 {self.like_count} 次",
                                   f"Viewed {self.view_count} screens, liked {self.like_count}"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CoolapkNurturingParams)

    args = parser.parse_args()


    package_info = (Platform.COOLAPK.package, Platform.COOLAPK.activity)

    device = Device(device_name=args.deviceName,adb_port=args.adbPort)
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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.COOLAPK.app_name, app_version='1.0.0', task_name=register_task_name("酷安养号", "Coolapk Nurturing"),
                    session_rebuild_minutes=args.session_rebuild_minutes or 15)

    biz = CoolapkNurturing(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
