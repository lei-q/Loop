# -*- coding: utf-8 -*-
"""酷安图文发布脚本 - 从相册选图并发布图文动态"""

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
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.coolapk import CoolapkLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files


@dataclass
class CoolapkImagePublisherParams(BaseScriptArgs):
    """酷安发布酷图脚本业务参数"""
    text: str = field(default="", metadata={"help": "正文内容（换行分隔）", "required": True})
    folder_name: str = field(default="Movies", metadata={"help": "相册文件夹名"})
    images_nums: int = field(default=1, metadata={"help": "选择图片数量"})
    file: str = field(default="", metadata={"help": "文件路径"})


class CoolapkImagePublisher:
    """酷安发布酷图脚本"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CoolapkImagePublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = CoolapkLoginChecker(driver, account_id=self.account_id)

        self.text = self.params.text
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.file = self.params.file

    def _open_publish_page(self):
        """打开发布页面"""
        publish_btn = self.driver.find_element(
            locators=[

                (AppiumBy.XPATH, '//android.widget.Button'),
            ],
            timeout=10,
            intent=("点击发布按钮", "Click publish button"),
            critical=True,
        ).element
        publish_btn.click()
        self.driver.random_wait(2, 4)

        # 选择"酷图"
        image_type = self.driver.find_element(
            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("酷图")')],
            timeout=5,
            intent=("选择酷图", "Select cool image"),
            critical=True,
        ).element
        image_type.click()
        self.driver.random_wait(2, 3)

    def _choose_images(self):
        """选择图片"""
        card_view = self.driver.find_element(
            locators=[(AppiumBy.ID, 'com.coolapk.market:id/card_view')],
            timeout=5,
            intent=("点击选择图片", "Click to select images"),
            critical=True,
        ).element
        card_view.click()
        self.driver.random_wait(2, 3)

        recent = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="最近项目"]')],
            timeout=5,
            intent=("点击最近项目", "Click recent projects"),
            critical=True,
        ).element
        recent.click()
        self.driver.random_wait(1, 2)

        logger.info("进入相册: {}", "Enter album: {}", self.folder_name)
        folder = self.driver.find_element(
            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")')],
            timeout=5,
            intent=("选择文件夹", "Select folder"),
            critical=True,
        ).element
        folder.click()
        self.driver.random_wait(2, 3)

        logger.info("准备选择 {} 张图片", "Select {} images", self.images_nums)
        for i in range(self.images_nums):
            img = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().className("android.view.View").instance({6 + (i * 4)})'),
                ],
                timeout=5,
                intent=("选择图片", "Select image"),
                critical=True,
            ).element
            img.click()
            self.driver.random_wait(1, 2)
        self.driver.record(("上传素材", "uploading media"), subject=self.text[:20],
                           result=(f"已选择 {self.images_nums} 张图片",
                                   f"Selected {self.images_nums} images"))

    def _confirm_images(self):
        """确认图片选择（酷图无下一步/继续发布）"""
        confirm_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="确定"]')],
            timeout=5,
            intent=("点击确定", "Click confirm"),
            critical=True,
        ).element
        confirm_btn.click()
        self.driver.random_wait(2, 4)

    def _fill_content(self):
        """填写正文"""
        logger.info("开始填写正文", "Start filling content")

        edit_text = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.coolapk.market:id/edit_text"]')],
            timeout=5,
            intent=("输入正文", "Input content"),
            critical=True,
        ).element
        edit_text.send_keys(self.text)
        logger.info("正文已填写", "Content filled")
        self.driver.record(("填写正文", "filling the body"), subject=self.text[:20],
                           result=("正文已填入", "Body filled"))
        self.driver.random_wait(2, 3)

    def _submit(self):
        """提交发布"""
        submit_btn = self.driver.find_element(
            locators=[(AppiumBy.ID, 'com.coolapk.market:id/submit_view')],
            timeout=5,
            intent=("点击提交", "Click submit"),
            critical=True,
        ).element
        submit_btn.click()
        logger.info("发布成功", "Published successfully")
        self.driver.record(("发布作品", "publishing post"), subject=self.text[:20],
                           result=("已提交发布", "Submitted for publishing"))

        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="publish")
            kr.add(action="publish", content=self.text,
                   content_type="图文", result="发布成功")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        self.driver.random_wait(30, 40)

    def run_flow(self):
        """主业务流程"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始发布", "starting the publish flow"),
                           subject=(f"酷图（{self.images_nums}张图片）",
                                    f"image post ({self.images_nums} images)"),
                           result=("已进入发布流程", "Publish flow started"))

        with self.driver.step("等待首页加载", "Wait for home page to load"):
            self.driver.random_wait(8, 12)

        with self.driver.step("打开发布页面", "Open publish page"):
            self._open_publish_page()

        with self.driver.step("选择图片", "Select images"):
            self._choose_images()

        with self.driver.step("确认图片", "Confirm images"):
            self._confirm_images()

        with self.driver.step("填写正文", "Fill content"):
            self._fill_content()

        with self.driver.step("提交发布", "Submit post"):
            self._submit()

        with self.driver.step("记录发布结果", "Capture publish result"):
            self.driver.record(("发布酷图", "publish image post"),
                               subject=self.text[:20],
                               result=("已提交发布", "Submitted"),
                               evidence=("发布酷图完成", self.driver.take_screenshot()))

        # 清理素材文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("酷图发布任务完成", "Cool image publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CoolapkImagePublisherParams)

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
                    app_name=Platform.COOLAPK.app_name, app_version='1.0.0', task_name=register_task_name("酷安酷图发布", "Coolapk Image Publisher"))

    biz = CoolapkImagePublisher(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
