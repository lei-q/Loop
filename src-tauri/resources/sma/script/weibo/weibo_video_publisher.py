# -*- coding: utf-8 -*-
"""微博视频发布脚本 - 从相册选择视频并发布"""

import sys
import os
import time
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.weibo import WeiboLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files


@dataclass
class WeiboVideoPublisherParams(BaseScriptArgs):
    """微博发布视频脚本业务参数"""
    text: str = field(default="", metadata={"help": "正文内容（换行分隔）", "required": True})
    folder_name: str = field(default="Movies", metadata={"help": "相册文件夹名"})
    images_nums: int = field(default=1, metadata={"help": "选择视频数量"})
    file: str = field(default="", metadata={"help": "文件路径"})


class WeiboVideoPublisher:
    """微博发布视频脚本"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(WeiboVideoPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = WeiboLoginChecker(driver, account_id=self.account_id)

        self.text = parse_multiline(self.params.text)
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.file = self.params.file

    def _open_publish_page(self):
        """打开发布页面"""
        publish_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.sina.weibo:id/home_bar_right_tv1'),
                (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.sina.weibo:id/home_bar_right_tv1"]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.sina.weibo:id/home_bar_right_tv1")')
            ],
            timeout=10,
            intent=("点击发布按钮", "Click publish button"),
            critical=True,
        ).element
        if publish_btn:
            publish_btn.click()
        # else:
        #     self.driver.tap_first_found_visual(
        #         targets=[{"image": ["publish_btn"], "ocr": ["Publish"]}],
        #         intent=("点击发布按钮", "Click publish button"),
        #     )
        self.driver.random_wait(2, 4)

        # 选择"相册"
        album_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//*[@content-desc="相册"]')],
            timeout=5,
            intent=("选择相册", "Select album"),
            critical=True,
        ).element
        album_btn.click()
        self.driver.random_wait(2, 4)

    def _choose_video(self):
        """选择视频"""
        # 点击相册内的图片/视频按钮
        image_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="相册"]')],
            timeout=5,
            intent=("点击相册按钮", "Click album button"),
            critical=True,
        ).element
        image_btn.click()
        self.driver.random_wait(2, 3)

        # 选择文件夹
        logger.info("进入相册: {}", "Enter album: {}", self.folder_name)
        folder_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH,
                 f'//android.widget.TextView[@text="{self.folder_name}"]/parent::android.widget.ViewGroup'),
                (AppiumBy.XPATH, f'//android.widget.TextView[@text="{self.folder_name}"]'),
            ],
            timeout=5,
            intent=("选择文件夹", "Select folder"),
            critical=True,
        ).element
        folder_btn.click()
        self.driver.random_wait(2, 3)

        # 选择视频
        video_item = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="视频"]'),
                (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="选择"]'),
                (AppiumBy.XPATH, '//android.widget.TextView[@content-desc="选择"]'),
            ],
            timeout=5,
            intent=("选择视频", "Select video"),
            critical=True,
        ).element
        video_item.click()
        self.driver.random_wait(1, 2)
        self.driver.record(("上传素材", "uploading media"), subject=self.text[:20],
                           result=("已选择视频素材", "Video media selected"))

    def _confirm_and_next(self):
        """确认选择并点击下一步"""
        next_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//*[@content-desc="下一步"]')],
            timeout=5,
            intent=("点击下一步", "Click next"),
            critical=True,
        ).element
        next_btn.click()
        self.driver.random_wait(10)

        # 点击 nextText
        next_text = self.driver.find_element(
            locators=[(AppiumBy.ID, 'com.sina.weibo:id/nextText')],
            timeout=3,
            intent=("点击继续", "Click continue"),
        ).element
        if next_text:
            next_text.click()
            self.driver.random_wait(10)

        # 选择原创
        original_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[@text="原创"]'),
                (AppiumBy.ID, 'com.sina.weibo:id/rb_original_video'),
            ],
            timeout=3,
            intent=("选择原创", "Select original"),
        ).element
        if original_btn:
            original_btn.click()
            self.driver.random_wait(1, 2)

    def _fill_content(self):
        """填写正文"""

        # tv_content_statement_selected = self.driver.smart_find(
        #     locators=[
        #         (AppiumBy.XPATH,
        #          '//android.widget.TextView[@resource-id="com.sina.weibo:id/tv_content_statement_selected"]'),
        #         (AppiumBy.ID, 'com.sina.weibo:id/video_content_statement_container'),
        #         (AppiumBy.ID, 'com.sina.weibo:id/ll_content_statement')
        #     ],
        #     timeout=5,
        #     intent=("进行内容申请", "Perform content application"),
        # )
        # if tv_content_statement_selected:
        #     tv_content_statement_selected.click()
        #     time.sleep(5)
        #
        #     self.driver.tap_first_found_visual(
        #         targets=["not_define"],
        #         intent=("选择内容申请", "Select content application"),
        #     )
        # confirm_btn = self.driver.smart_find(
        #     locators=[(AppiumBy.XPATH, '//android.widget.Button[@text="确定"]')],
        #     timeout=5,
        #     intent=("点击确认", "Click confirm button"),
        # )
        # if confirm_btn:
        #     confirm_btn.click()

        logger.info("开始填写正文", "Start filling content")

        edit_box = self.driver.find_element(
            locators=[(AppiumBy.ID, 'com.sina.weibo:id/element_editbox')],
            timeout=5,
            intent=("点击编辑框", "Click edit box"),
            critical=True,
        ).element
        edit_box.click()
        self.driver.random_wait(1, 2)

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
        self.driver.random_wait(5)
        no_decl = self.driver.find_image(
            templates=["content_no_declaration"],
            intent=("点击内容无需声明", "Click content no declaration"),
        )
        if not no_decl.found:
            no_decl = self.driver.find_ocr(
                texts=["内容无需声明"],
                intent=("点击内容无需声明", "Click content no declaration"),
            )
        if no_decl.found:
            x, y = no_decl.point
            self.driver.tap_by_adb(x, y)
        self.driver.random_wait(3)

        confirm = self.driver.find_image(
            templates=["confirm_publish"],
            intent=("点击确认发布", "Click confirm publish"),
        )
        if not confirm.found:
            confirm = self.driver.find_ocr(
                texts=["确认并发布", "确定"],
                intent=("点击确认发布", "Click confirm publish"),
            )
        if confirm.found:
            self.driver.tap_by_adb(*confirm.point)

        self.driver.record(("发布作品", "publishing post"), subject=self.text[:20],
                           result=("已提交发布", "Submitted for publishing"))

        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="publish")
            kr.add(action="publish", content=self.text,
                   content_type="视频", result="发布成功")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        self.driver.random_wait(60, 90)

    def run_flow(self):
        """主业务流程"""
        # 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始发布", "starting the publish flow"),
                           subject=(f"视频微博（{self.images_nums}个视频）",
                                    f"video post ({self.images_nums} videos)"),
                           result=("已进入发布流程", "Publish flow started"))

        with self.driver.step("打开发布页面", "Open publish page"):
            self._open_publish_page()

        with self.driver.step("选择视频", "Select video"):
            self._choose_video()

        with self.driver.step("确认并继续", "Confirm and continue"):
            self._confirm_and_next()

        with self.driver.step("填写正文", "Fill content"):
            self._fill_content()

        with self.driver.step("提交发布", "Submit post"):
            self._submit()

        with self.driver.step("记录发布结果", "Capture publish result"):
            self.driver.record(("发布视频", "publish video"),
                               subject=self.text[:20],
                               result=("已提交发布", "Submitted"),
                               evidence=("发布视频完成", self.driver.take_screenshot()))

        # 清理素材文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("视频发布任务完成", "Video publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, WeiboVideoPublisherParams)

    args = parser.parse_args()

    package_info = (Platform.WEIBO.package, Platform.WEIBO.activity)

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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.WEIBO.app_name, app_version='1.0.0',
                    task_name=register_task_name("微博视频发布", "Weibo Video Publisher"))

    biz = WeiboVideoPublisher(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
