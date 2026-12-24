# -*- coding: utf-8 -*-
"""微博纯文字发布脚本 - 发布不带图片的文字微博"""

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


@dataclass
class WeiboTextPublisherParams(BaseScriptArgs):
    """微博发布文字脚本业务参数"""
    text: str = field(default="", metadata={"help": "正文内容（换行分隔）", "required": True})


class WeiboTextPublisher:
    """微博发布文字脚本"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver,  **kwargs):
        self.params = build_params(WeiboTextPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = WeiboLoginChecker(driver, account_id=self.account_id)
        self.text = self.params.text

    def _open_publish_page(self):
        """打开发布页面"""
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

        # 选择"写微博"
        write_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[@content-desc="写微博"]'),
            ],
            timeout=5,
            intent=("选择写微博", "Select write weibo"),
            critical=True,
        ).element
        write_btn.click()
        self.driver.random_wait(2, 4)

    def _fill_content(self):
        """填写正文"""
        logger.info("开始填写正文", "Start filling content")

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
        self.driver.record(("发布作品", "publishing post"), subject=self.text[:20],
                           result=("已提交发送", "Submitted"))

        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="publish")
            kr.add(action="publish", content=self.text,
                   content_type="文章", result="发布成功")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        self.driver.random_wait(10, 15)

    def run_flow(self):
        """主业务流程"""
        # 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始发布", "starting the publish flow"), subject=self.text[:20],
                           result=("已进入写微博流程", "Weibo composer opened"))

        with self.driver.step("打开发布页面", "Open publish page"):
            self._open_publish_page()

        with self.driver.step("填写正文", "Fill content"):
            self._fill_content()

        with self.driver.step("提交发布", "Submit post"):
            self._submit()

        with self.driver.step("记录发布结果", "Capture publish result"):
            self.driver.record(("发布文字", "publish text post"),
                               subject=self.text[:20],
                               result=("文字微博已提交", "Text post submitted"),
                               evidence=("发布文字完成", self.driver.take_screenshot()))

        logger.info("文字发布任务完成", "Text publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, WeiboTextPublisherParams)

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
                    app_name=Platform.WEIBO.app_name, app_version='1.0.0', task_name=register_task_name("微博文字发布", "Weibo Text Publisher"))

    biz = WeiboTextPublisher(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
