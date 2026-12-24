# -*- coding: utf-8 -*-
"""微博图文发布脚本 - 从相册选图并发布带图微博"""

import sys
import os
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.weibo import WeiboLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files


@dataclass
class WeiboPostPublisherParams(BaseScriptArgs):
    """微博发布图文脚本业务参数"""
    text: str = field(default="", metadata={"help": "正文内容（换行分隔）", "required": True})
    folder_name: str = field(default="Movies", metadata={"help": "相册文件夹名"})
    images_nums: int = field(default=1, metadata={"help": "选择图片数量"})
    file: str = field(default="", metadata={"help": "文件路径"})


class WeiboPostPublisher:
    """微博发布图文脚本"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(WeiboPostPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = WeiboLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.text = self.params.text.replace("\\n", "\n")
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.file = self.params.file

    def _open_publish_page(self):
        """打开发布页面"""
        logger.info("正在打开发布页面", "Opening publish page")

        # 点击首页右上角发布按钮
        publish_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.sina.weibo:id/home_bar_right_tv1'),
            ],
            timeout=10,
            intent=("点击发布按钮", "Click publish button"),
        ).element
        if publish_btn:
            publish_btn.click()
        else:
            publish_visual = self.driver.find_image(
                templates=["publish_btn"],
                intent=("点击发布按钮", "Click publish button"),
            )
            if not publish_visual.found:
                publish_visual = self.driver.find_ocr(
                    texts=["Publish"],
                    intent=("点击发布按钮", "Click publish button"),
                )
            if publish_visual.found:
                self.driver.tap_by_adb(*publish_visual.point)

        self.driver.random_wait(2, 4)

        # 选择"相册"
        album_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[@content-desc="相册"]'),
            ],
            timeout=5,
            intent=("选择相册", "Select album"),
            critical=True,
        ).element
        album_btn.click()
        self.driver.random_wait(2, 4)

    def _choose_images(self):
        """选择图片"""
        logger.info("点击选择图片", "Select images")

        # 点击图片/视频按钮（相册内的ImageView）
        image_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="相册"]'),
            ],
            timeout=5,
            intent=("点击相册图片按钮", "Click album image button"),
            critical=True,
        ).element
        image_btn.click()
        self.driver.random_wait(2, 3)

        # 选择文件夹
        logger.info("进入相册: {}", "Enter album: {}", self.folder_name)
        folder_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, f'//android.widget.TextView[@text="{self.folder_name}"]/parent::android.widget.ViewGroup'),
                (AppiumBy.XPATH, f'//android.widget.TextView[@text="{self.folder_name}"]'),
            ],
            timeout=5,
            intent=("选择文件夹", "Select folder"),
            critical=True,
        ).element
        folder_btn.click()
        self.driver.random_wait(2, 3)

        # 选择图片
        logger.info("准备选择 {} 张图片", "Select {} images", self.images_nums)
        for i in range(self.images_nums):
            img = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'(//android.widget.ImageView[@content-desc="图片"])[1]'),
                    (AppiumBy.XPATH, f'(//android.widget.FrameLayout[@content-desc="选择"])[1]'),
                    (AppiumBy.XPATH, f'(//android.widget.TextView[@content-desc="选择"])[1]'),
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

    def _confirm_and_next(self):
        """确认图片并点击下一步"""
        # 点击下一步
        next_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[@content-desc="下一步"]'),
            ],
            timeout=5,
            intent=("点击下一步", "Click next"),
            critical=True,
        ).element
        next_btn.click()
        self.driver.random_wait(2, 4)

        # 点击 nextText（如果有）
        next_text = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.sina.weibo:id/nextText'),
            ],
            timeout=3,
            intent=("点击继续", "Click continue"),
        ).element
        if next_text:
            next_text.click()
            self.driver.random_wait(2, 3)

    def _fill_content(self):
        """填写正文"""
        logger.info("开始填写正文", "Start filling content")

        # 先点击编辑框
        edit_box = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.sina.weibo:id/element_editbox'),
            ],
            timeout=5,
            intent=("点击编辑框", "Click edit box"),
            critical=True,
        ).element
        edit_box.click()
        self.driver.random_wait(1, 2)

        # 再定位到编辑视图输入内容
        edit_view = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.sina.weibo:id/edit_view'),
                (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
            ],
            timeout=5,
            intent=("输入正文内容", "Input content"),
            critical=True,
        ).element
        edit_view.send_keys(self.text)
        logger.info("正文已填写", "Content filled")
        self.driver.record(("填写正文", "filling the body"), subject=self.text[:20],
                           result=("正文已填入编辑框", "Body filled"))
        self.driver.random_wait(2, 3)

    def _submit(self):
        """提交发布"""
        logger.info("准备发布", "Ready to publish")

        submit_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[@content-desc="发送"]'),
                (AppiumBy.ID, 'com.sina.weibo:id/tv_send'),
                (AppiumBy.ID, 'com.sina.weibo:id/btnSend'),
                (AppiumBy.ID, 'com.sina.weibo:id/titleSave'),
            ],
            timeout=5,
            intent=("点击发送", "Click send"),
            critical=True,
        ).element
        submit_btn.click()
        logger.info("发布成功", "Published successfully")
        self.driver.record(("发布作品", "publishing post"), subject=self.text[:20],
                           result=("已提交发送", "Submitted"))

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
        # 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始发布", "starting the publish flow"),
                          subject=(f"图文微博（{self.images_nums}张图片）",
                                   f"image post ({self.images_nums} images)"),
                          result=("已进入发布流程", "Publish flow started"))

        with self.driver.step("打开发布页面", "Open publish page"):
            self._open_publish_page()

        with self.driver.step("选择图片", "Select images"):
            self._choose_images()

        with self.driver.step("确认图片并继续", "Confirm images and continue"):
            self._confirm_and_next()

        with self.driver.step("填写正文", "Fill content"):
            self._fill_content()

        with self.driver.step("提交发布", "Submit post"):
            self._submit()

        # 发布结果截图
        with self.driver.step("记录发布结果", "Capture publish result"):
            self.driver.record(("发布图文", "publish post"),
                               subject=self.text[:20],
                               result=("已提交发布", "Submitted"),
                               evidence=("发布图文完成", self.driver.take_screenshot()))

        # 清理素材文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("图文发布任务完成", "Image post publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, WeiboPostPublisherParams)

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
                    app_name=Platform.WEIBO.app_name, app_version='1.0.0', task_name=register_task_name("微博图文发布", "Weibo Post Publisher"))

    biz = WeiboPostPublisher(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
