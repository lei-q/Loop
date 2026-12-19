# -*- coding: utf-8 -*-
"""微博养号脚本 - 随机浏览、搜索与点赞，模拟真实用户行为"""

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
from sma_autoui.platform.weibo import WeiboLoginChecker


@dataclass
class WeiboNurturingParams(BaseScriptArgs):
    """微博养号脚本业务参数"""
    run_seconds: int = field(default=600, metadata={"help": "运行时长（秒）"})
    like_action_prob: float = field(default=10, metadata={"help": "点赞概率（百分比）"})
    search_action_prob: float = field(default=80, metadata={"help": "搜索概率（百分比）"})
    follow_action_prob: float = field(default=5, metadata={"help": "关注概率（百分比，保留参数，当前流程未实现关注）"})
    search_keywords: str = field(default="手机\n应用\n科技", metadata={"help": "搜索关键词（换行分隔）"})


class WeiboNurturing:
    """微博养号脚本：浏览推荐页 + 随机搜索 + 随机点击卡片 + 随机点赞"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(WeiboNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = WeiboLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.like_action_prob = self.params.like_action_prob / 100
        self.search_action_prob = self.params.search_action_prob / 100
        self.follow_action_prob = self.params.follow_action_prob / 100
        self.search_keywords = parse_multiline(self.params.search_keywords)
        self.run_seconds = self.params.run_seconds

        # 状态变量
        self.view_count = 0
        self.like_count = 0

    def swipe_to_next(self):
        """向上滑动一屏"""
        self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)

    def try_click_card(self):
        """尝试点击视频或图文卡片进入详情页"""
        # 先尝试视频卡片
        video_cards = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH,
                 '//android.widget.LinearLayout[@resource-id="com.sina.weibo:id/main_card"]'),
            ],
            timeout=3,
            intent=("查找视频卡片", "Find video card"),
        ).elements
        if video_cards:
            card = random.choice(video_cards)
            rect = card.rect
            if rect and rect['y'] < self.driver.screen_height * 0.8 and rect[
                'height'] < self.driver.screen_height * 0.5:
                card.click()
                logger.info("点击视频卡片进入详情", "Clicked video card")
                self.driver.random_wait(3, 5)
                self._handle_video_page()
                return True
        # 再尝试图文卡片
        image_cards = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH,
                 '//android.widget.RelativeLayout[.//android.widget.ImageView[@resource-id="com.sina.weibo:id/weibo_image"]]'),
            ],
            timeout=3,
            intent=("查找图文卡片", "Find image card"),
        ).elements
        if image_cards:
            card = random.choice(image_cards)
            rect = card.rect
            if rect and rect['y'] < self.driver.screen_height * 0.8 and rect[
                'height'] < self.driver.screen_height * 0.5:
                card.click()
                logger.info("点击图文卡片进入详情", "Clicked image card")
                self.driver.random_wait(3, 5)
                self._handle_note_page()
                return True

        return False

    def _handle_video_page(self):
        """处理视频详情页：滑动浏览5-10次后返回"""
        swipe_times = random.randint(5, 10)
        for i in range(swipe_times):
            if self.driver.expired:
                break
            self.swipe_to_next()
            self.driver.random_wait(2, 5)

        # 随机点赞
        if random.random() < self.like_action_prob:
            self._try_like()

        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(2, 3)

    def _handle_note_page(self):
        """处理图文详情页：验证页面后返回"""
        # 验证是否是图文详情页（评论按钮和点赞按钮存在）
        comment_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.sina.weibo:id/btn_comments_new'),
                (AppiumBy.XPATH, '//android.widget.TextView[starts-with(@content-desc, "评论")]'),
            ],
            timeout=3,
            intent=("查找评论按钮验证详情页", "Find comment button to verify detail page"),
        ).element
        if comment_btn:
            logger.info("进入图文详情页", "Entered note detail page")
            self.driver.random_wait(3, 8)

            # 随机点赞
            if random.random() < self.like_action_prob:
                self._try_like()

        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(2, 3)

    def _try_like(self):
        """尝试点赞"""
        like_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[starts-with(@content-desc, "点赞")]'),
                (AppiumBy.ID, 'com.sina.weibo:id/btn_like'),
                (AppiumBy.XPATH,'//android.widget.FrameLayout[@resource-id="com.sina.weibo:id/footerLayout"]/android.widget.LinearLayout/android.view.ViewGroup/android.view.ViewGroup/android.view.ViewGroup[2]/android.widget.LinearLayout[3]')
            ],
            timeout=3,
            intent=("点击点赞", "Click like"),
        ).element
        if like_btn:
            like_btn.click()
            self.like_count += 1
            logger.info("点赞成功, 累计: {}", "Liked, total: {}", self.like_count)
            self.driver.record(("点赞作品", "liking post"),
                               result=("已点赞当前作品", "Post liked"))
            self.driver.random_wait(1, 3)

    def _search_and_browse(self):
        """执行随机搜索并浏览结果"""
        keyword_list = self.search_keywords
        keyword_list.append("")
        search_word = random.choice(keyword_list)
        if not search_word:
            return

        with self.driver.step(f"随机搜索: {search_word}", f"Random search: {search_word}"):
            # 向下滑动一点，显示出搜索框
            self.driver.smart_swipe(direction='DOWN', degree='MIDDLE', duration=100)
            self.driver.random_wait(3, 5)
            explore_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.LinearLayout[@resource-id="com.sina.weibo:id/main_radio"]/android.widget.FrameLayout[3]'),
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="发现"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("发现")'),
                ],
                timeout=5,
                intent=("点击发现", "Click found"),
                critical=True,
            ).element
            cx, cy = self.driver.element_center(explore_btn)
            self.driver.tap(cx, cy)

            # explore_btn.click()
            # 点击搜索框
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.sina.weibo:id/ly_left'),
                    (AppiumBy.ID, 'com.sina.weibo:id/tv_search_keyword'),
                    (AppiumBy.XPATH, '//android.widget.ViewFlipper[@resource-id="com.sina.weibo:id/marqueeview"]'),
                ],
                timeout=5,
                intent=("点击搜索框", "Click search box"),
            ).element
            if not search_btn:
                logger.info("未找到搜索框，跳过搜索", "Search box not found, skip search")
                return
            cx, cy = self.driver.element_center(search_btn)
            self.driver.tap(cx, cy)
            # search_btn.click()
            self.driver.random_wait(2, 4)

            # 输入关键词
            edit_input = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.sina.weibo:id/et_input'),
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索关键词", "Input search keyword"),
                critical=True,
            ).element
            edit_input.send_keys(search_word)
            self.driver.random_wait(1, 2)

            # 点击搜索按钮
            search_go = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.sina.weibo:id/tv_search_btn'),
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.sina.weibo:id/tv_search_btn"]'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=True,
            ).element
            search_go.click()
            self.driver.random_wait(5, 8)
            self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                               result=("已进入搜索结果", "Search results opened"))

            # 浏览搜索结果
            swipe_times = random.randint(3, 6)
            for i in range(swipe_times):
                if self.driver.expired:
                    break
                self.swipe_to_next()
                self.driver.random_wait(3, 6)
                if (i + 1) % 2 == 0:
                    self.try_click_card()

            # 返回首页
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)

    def run_flow(self):
        """主业务流程"""
        # 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始养号", "starting nurturing"), subject=self.account_id,
                           result=(f"计划运行 {self.run_seconds} 秒",
                                   f"Planned to run for {self.run_seconds}s"))

        self.driver.start_deadline(self.run_seconds)

        with self.driver.step("开始浏览推荐页并互动", "Browse feed and interact"):
            while True:
                if self.driver.expired:
                    logger.info("已达到设定运行时长 {} 秒，结束任务", "Reached runtime {} seconds, ending task",
                                self.run_seconds)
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
                    self.driver.random_wait(2, 3)

                # 随机点击卡片进入详情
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
    add_dataclass_arguments(parser, WeiboNurturingParams)

    args = parser.parse_args()


    package_info = (Platform.WEIBO.package, Platform.WEIBO.activity)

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
                    app_name=Platform.WEIBO.app_name, app_version='1.0.0', task_name=register_task_name("微博养号", "Weibo Nurturing"),
                    session_rebuild_minutes=args.session_rebuild_minutes or 15)

    biz = WeiboNurturing(
        driver=driver,
        **vars(args),
    )

    TaskRunner(driver=driver).run(
        task_func=biz.run_flow,
    )
