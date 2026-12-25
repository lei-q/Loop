# -*- coding: utf-8 -*-
"""Threads 作品互动 - 按链接直达打开帖子并执行互动

流程：

    登录检查 → 逐个链接 ADB 直达打开帖子 → 等待页面加载
    → 互动（停留 / 点赞）→ 下一个链接

只支持链接直达：不做关键词搜索与内容筛选，链接由外部任务传入。
"""
import os
import random
import sys
import time
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name, raise_if_blocking
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.threads import ThreadsLoginChecker

# 点赞按钮（详情页底部操作栏）
_LIKE_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.ImageView[contains(@content-desc,"Like")]'),
    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Like")]'),
]


@dataclass
class ThreadsArticleSearchParams(BaseScriptArgs):
    """Threads 作品互动脚本业务参数"""
    target_url_list: str = field(default="", metadata={
        "help": "目标链接列表（换行分隔）",
        "required": True,
    })
    action: int = field(default=1, metadata={
        "help": "操作类型",
        "choices": {0: "停留", 1: "点赞"},
    })


class ThreadsArticleSearch:
    """Threads 作品搜索与互动业务类"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(ThreadsArticleSearchParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = ThreadsLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.action = self.params.action  # 0-停留, 1-点赞

        # 状态变量（统一统计口径）
        self.view_count = 0

    # ================================================================
    #  打开目标
    # ================================================================
    def _open_link(self, url: str):
        """通过 ADB 直达打开帖子链接"""
        with self.driver.step(f"直达打开链接: {url[:50]}...", f"Open Link via ADB: {url[:50]}..."):
            self.driver.browser.open_url_in_app(
                url, Platform.THREADS.package, wait_seconds=12
            )

    # ================================================================
    #  互动
    # ================================================================
    def _execute_action(self):
        """执行互动操作"""
        with self.driver.step("执行互动操作", "Execute Interaction"):
            logger.info(f"操作类型: {self.action}", f"Action type: {self.action}")

            if self.action == 0:
                # Stay only
                stay_time = random.uniform(300, 400)
                logger.info(f"停留{stay_time:.1f}秒", f"Staying for {stay_time:.1f}s")
                time.sleep(stay_time)

            elif self.action == 1:
                # Like
                self._like_post()

    def _like_post(self):
        """点赞帖子：优先点操作栏按钮，找不到就双击内容区（Threads 支持双击点赞）"""
        with self.driver.step("点赞帖子", "Like Post"):
            self.driver.random_wait(1, 3)
            like_btn = self.driver.find_element(
                locators=_LIKE_LOCATORS,
                timeout=5,
                intent=("点赞按钮", "like button"),
            )
            if not like_btn:
                logger.error("未找到点赞按钮", "No like button found")
                self.driver.smart_swipe("UP", "SMALL")
                like_btn = self.driver.find_element(
                    locators=_LIKE_LOCATORS,
                    timeout=5,
                    intent=("点赞按钮", "like button"),
                    critical=True
                )
            like_btn.element.click()
            # 增加截图和证据
            screenshot = self.driver.take_screenshot()
            evidence = (("点赞成功截图", screenshot),) if screenshot else None
            self.driver.record(("点赞帖子", "liking post"),
                               result=("点赞成功", "Like success"),
                               evidence=evidence)
            self.driver.random_wait(1, 3)

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """链接直达互动主流程"""
        # 检查登录状态并同步到数据库
        self.driver.random_wait(10)
        self.login_checker.ensure_logged_in()

        if not self.target_url_list:
            logger.error("未提供目标链接", "No target links provided")
            self.driver.record(("打开作品", "opening posts"),
                               result=("未提供目标链接，任务结束", "No links, task ends"),
                               count=False)
            return

        total = len(self.target_url_list)
        self.driver.record(("打开作品", "opening posts"),
                           subject=(f"{total} 个链接", f"{total} links"),
                           result=("开始逐个打开并执行互动", "Opening links and interacting"))
        for i, url in enumerate(self.target_url_list, 1):
            with self.driver.step(f"处理第{i}/{total}个链接", f"Processing link {i}/{total}"):
                logger.info(f"处理: {url[:50]}...", f"Processing: {url[:50]}...")

                try:
                    self._open_link(url)
                    self._execute_action()
                    self.driver.record(("浏览作品", "browsing posts"), subject=url,
                                       result=("已完成本轮互动", "Interactions done for this round"))

                except Exception as exc:
                    raise_if_blocking(exc)
                    logger.error("处理失败: {}", "Failed: {}", str(exc))
                    self.driver.record(("浏览作品", "browsing posts"), subject=url,
                                       result=(f"处理失败已跳过：{str(exc)[:40]}",
                                               f"Failed and skipped: {str(exc)[:40]}"))
                    continue

        self.driver.record(("完成作品互动", "finishing post interaction"),
                           result=(f"共处理 {total} 个链接", f"Processed {total} links"))

        logger.info("全部任务执行完毕", "All tasks completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, ThreadsArticleSearchParams)

    args = parser.parse_args()

    package_info = (Platform.THREADS.package, Platform.THREADS.activity)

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
        "disableWindowAnimation": True,  # 禁用动画，加速操作
        "uiautomator2ServerLaunchTimeout": 300000,  # 增加超时时间
    }

    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps,
                    app_name=Platform.THREADS.app_name, app_version="1.0.0",
                    task_name=register_task_name("Threads 作品搜索", "Threads Article Search"))

    search = ThreadsArticleSearch(
        driver=driver,
        **vars(args)
    )

    TaskRunner(driver=driver).run(
        task_func=search.run_flow
    )
