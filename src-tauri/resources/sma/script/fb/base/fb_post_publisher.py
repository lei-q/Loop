"""
Facebook Post Publisher - 基于新框架的 Facebook 发帖脚本

业务逻辑参考 script/old/发帖_FB.py，适配 sma_autoui 的 Driver/TaskRunner 架构：
    - 准备发帖界面（点击创建按钮）
    - 从相册选择图片
    - 添加文本内容
    - 发布帖子（观看权限保持默认，不主动选择）
    - 清理素材文件
"""
import sys
import os
import re
import json
import random
from dataclasses import dataclass, field
from typing import Optional

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.fb import FacebookLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files


@dataclass
class FacebookPostPublisherParams(BaseScriptArgs):
    """Facebook 发帖脚本业务参数"""
    folder_name: str = field(default="Movies", metadata={"help": "文件夹名称"})
    images_nums: int = field(default=1, metadata={"help": "图片数量"})
    file: str = field(default='{}', metadata={"help": "文件信息(JSON)"})
    text: str = field(default='', metadata={"help": "帖子文本内容"})


class FacebookPostPublisher:
    """Facebook 发帖业务类"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookPostPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.text = self.params.text
        self.file = self.params.file

    # ================================================================
    #  准备发帖界面
    # ================================================================
    def _ready_post(self):
        """准备发帖界面：点击创建按钮进入发帖流程"""
        with self.driver.step("准备发帖", "Prepare Post"):
            self.driver.random_wait(3, 5)

            create_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"Select photos")]'),
                ],
                timeout=10,
                intent=("点击创建按钮", "Click create button"),
                critical=True,
            ).element
            create_btn.click()
            logger.info("已点击创建按钮", "Clicked create button")
            self.driver.random_wait(2, 4)


    # ================================================================
    #  选择文件
    # ================================================================
    def _select_files(self):
        """从相册选择图片文件"""
        with self.driver.step("选择文件", "Select Files"):
            # 选择 Gallery
            select_gallery = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Spinner[contains(@content-desc,"Gallery")]'),
                ],
                timeout=5,
                intent=("点击 Gallery 下拉框", "Click Gallery dropdown"),
                critical=True,
            ).element
            select_gallery.click()
            logger.info("已点击 Gallery", "Clicked Gallery")
            self.driver.random_wait(2, 4)

            # 选择文件夹
            select_folder = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.view.ViewGroup[contains(@content-desc, "{self.folder_name}")]'),
                ],
                timeout=5,
                intent=(f"选择文件夹: {self.folder_name}", f"Select folder: {self.folder_name}"),
                critical=True,
            ).element
            select_folder.click()
            logger.info("已选择文件夹: {}", "Selected folder: {}", self.folder_name)
            self.driver.random_wait(2, 4)

            # 点击多选按钮
            select_multiple = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Select multiple"]'),
                ],
                timeout=3,
                intent=("进入多选模式", "Enter multi-select mode"),
                critical=True,
            ).element
            select_multiple.click()
            logger.info("已进入多选模式", "Entered multi-select mode")
            self.driver.random_wait(2, 4)

            # 选择图片文件
            file_btns = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.GridView/android.view.ViewGroup[2]/android.view.ViewGroup'),
                ],
                timeout=5,
                intent=("查找图片文件", "Find image files"),
                critical=True,
            ).elements
            logger.info("检测到文件数量: {}", "Detected file count: {}", len(file_btns))

            for i in range(min(self.images_nums, len(file_btns))):
                file_btns[i].click()
                logger.info("已选择第 {} 张图片", "Selected image #{}", i + 1)
                self.driver.random_wait(1, 3)

            # 点击 Next
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Next"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Next")]'),
                ],
                timeout=5,
                intent=("点击 Next", "Click Next"),
                critical=True,
            ).element
            next_btn.click()
            logger.info("已点击 Next", "Clicked Next")
            self.driver.random_wait(3, 6)
        self.driver.record(("上传素材", "uploading media"),
                           subject=self.text[:20] or (f"{self.images_nums} 张图片",
                                                      f"{self.images_nums} images"),
                           result=(f"已选择 {self.images_nums} 张图片",
                                   f"Selected {self.images_nums} images"))

    def _input_text(self):
        """添加帖子文本内容"""
        with self.driver.step("输入文本", "Input Text"):
            mind_text = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.AutoCompleteTextView'),
                    (AppiumBy.XPATH, '//android.widget.AutoCompleteTextView'),
                ],
                timeout=5,
                intent=("查找文本输入框", "Find text input"),
                critical=True,
            ).element

            mind_text.click()
            logger.info("已点击文本输入框", "Clicked text input")
            self.driver.random_wait(2, 4)

            mind_text = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.AutoCompleteTextView'),
                    (AppiumBy.XPATH, '//android.widget.AutoCompleteTextView'),
                ],
                timeout=5,
                intent=("查找文本输入框", "Find text input"),
                critical=True,
            ).element

            mind_text.send_keys(self.text)
            logger.info("已输入文本: {}", "Text input: {}", self.text[:50])
            self.driver.record(("填写正文", "filling the body"), subject=self.text[:20],
                               result=("正文已填入", "Body filled"))
            self.driver.random_wait(2, 4)

            done_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Done"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"Done")]'),
                ],
                timeout=3,
                intent=("完成文本编辑", "Finish text editing"),
                critical=False,
            ).element
            if done_button:
                done_button.click()
                self.driver.random_wait(1, 3)
                logger.info("已完成文本编辑", "Finished text editing")

    # ================================================================
    #  发布
    # ================================================================
    def _publish(self):
        """点击发布按钮"""
        with self.driver.step("发布帖子", "Publish Post"):
            # 进入发布页
            next_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Next"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"Next")]'),
                ],
                timeout=3,
                intent=("点击 Next", "Click Next"),
            ).element
            if next_button:
                next_button.click()
                self.driver.random_wait(2, 4)
                logger.info("已点击 Next", "Clicked Next")

            # 优先点击 Post
            post_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Post"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"Post")]'),
                ],
                timeout=3,
                intent=("点击 Post", "Click Post"),
            ).element
            if post_button:
                post_button.click()
                self.driver.random_wait(2, 4)
                logger.info("已点击 Post 发布按钮", "Clicked Post button")
                self.driver.record(("发布作品", "publishing post"),
                                   subject=self.text[:20] or (f"{self.images_nums} 张图片",
                                                              f"{self.images_nums} images"),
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

                return

            # 备选 Share
            share_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"Share")]'),
                ],
                timeout=3,
                intent=("点击 Share", "Click Share"),
                critical=False,
            ).element
            if share_button:
                share_button.click()
                self.driver.random_wait(2, 4)
                logger.info("已点击 Share 分享按钮", "Clicked Share button")


    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """发帖主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        logger.info("开始执行 Facebook 发帖流程", "Starting Facebook post publishing flow")

        self.driver.record(("开始发布", "starting the publish flow"),
                           subject=(f"图文帖子（{self.images_nums}张图片）",
                                    f"image post ({self.images_nums} images)"),
                           result=("已进入发帖流程", "Post publishing flow started"))

        self._ready_post()
        self._select_files()
        self._input_text()
        self._publish()

        self.driver.random_wait(30)
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("Facebook 发帖流程完成", "Facebook post publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookPostPublisherParams)

    args = parser.parse_args()

    package_info = (Platform.FB.package, Platform.FB.activity)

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
        app_name=Platform.FB.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Facebook 图文发布", "Facebook Post Publisher"),
    )

    publisher = FacebookPostPublisher(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow,
    )
