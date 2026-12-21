"""
小红书 账号装修脚本 - 修改头像、姓名和简介

Features:
    - 修改头像（上传新头像）
    - 修改显示名称
    - 修改个人简介
"""
import sys
import os
from dataclasses import dataclass, field
from typing import Optional

from appium.webdriver.common.appiumby import AppiumBy

from sma_autoui.platform.xhs import XHSLoginChecker

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params


@dataclass
class XHSProfileEditorParams(BaseScriptArgs):
    """小红书账号装修脚本业务参数"""
    text: str = field(default="", metadata={"help": "昵称"})
    introduce: str = field(default="", metadata={"help": "简介"})
    file: Optional[str] = field(default=None, metadata={"help": "头像图片文件（保留参数）"})


class XHSProfileEditor:
    """业务类：小红书账号装修（头像、姓名和简介）"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSProfileEditorParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.name = self.params.text
        self.introduce = self.params.introduce

    def _go_to_profile(self):
        """进入个人主页"""
        with self.driver.step("进入个人主页", "Go to Profile"):
            profile_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("我")'),
                    (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="我"]'),
                ],
                timeout=5,
                intent=("点击我的页面", "Click profile tab"),
                critical=True,
            ).element
            profile_tab.click()
            logger.info("已进入个人主页", "Navigated to profile page")
            self.driver.random_wait(3)

    def _edit_avatar(self):
        """修改头像"""
        with self.driver.step("修改头像", "Edit Avatar"):
            edit_profile_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("编辑资料")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("编辑主页")'),
                ],
                timeout=5,
                intent=("点击编辑资料", "Click edit profile"),
                critical=True,
            ).element
            edit_profile_btn.click()
            self.driver.random_wait(3)

            # 点击头像
            avatar_img = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().className("android.widget.ImageView").instance(2)'),
                ],
                timeout=5,
                intent=("点击当前头像", "Click current avatar"),
            ).element

            if avatar_img:
                avatar_img.click()
                self.driver.random_wait(3)

                # 上传新头像
                upload_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("上传新头像")'),
                    ],
                    timeout=5,
                    intent=("点击上传新头像", "Click upload new avatar"),
                ).element

                if upload_btn:
                    upload_btn.click()
                    self.driver.random_wait(3)

                    # 选择图片
                    image_item = self.driver.find_element(
                        locators=[
                            (AppiumBy.ANDROID_UIAUTOMATOR,
                             'new UiSelector().className("android.widget.RelativeLayout").instance(2)'),
                        ],
                        timeout=5,
                        intent=("选择图片", "Select image"),
                    ).element

                    if image_item:
                        image_item.click()
                        self.driver.random_wait(3)

                        # 保存头像
                        save_btn = self.driver.find_element(
                            locators=[
                                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("保存")'),
                            ],
                            timeout=5,
                            intent=("保存头像", "Save avatar"),
                        ).element
                        if save_btn:
                            save_btn.click()
                            logger.info("头像保存成功", "Avatar saved successfully")
                            self.driver.random_wait(15)

    def _edit_name(self, name: str):
        """修改姓名

        Args:
            name: 新的姓名
        """
        with self.driver.step(f"修改姓名: {name}", f"Edit Name: {name}"):
            name_row = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("名字")'),
                ],
                timeout=5,
                intent=("点击名字输入框", "Click name input field"),
            ).element

            if name_row:
                name_row.click()
                self.driver.random_wait(2)

                name_input = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("text-input")'),
                        (AppiumBy.XPATH, '//android.widget.EditText'),
                    ],
                    timeout=5,
                    intent=("输入新姓名", "Input new name"),
                    critical=True,
                ).element
                name_input.click()
                self.driver.random_wait(1)
                name_input.clear()
                self.driver.random_wait(1)
                name_input.send_keys(name)
                self.driver.random_wait(3)

                save_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("保存")'),
                    ],
                    timeout=5,
                    intent=("点击保存按钮", "Click save button"),
                    critical=True,
                ).element
                save_btn.click()
                self.driver.random_wait(3)
                logger.info("姓名修改成功", "Name updated successfully")

    def _edit_introduce(self, introduce: str):
        """修改简介

        Args:
            introduce: 新的简介内容
        """
        with self.driver.step(f"修改简介: {introduce[:30]}...", f"Edit Bio: {introduce[:30]}..."):
            introduce_row = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("简介")'),
                ],
                timeout=5,
                intent=("点击简介输入框", "Click bio input field"),
            ).element

            if introduce_row:
                introduce_row.click()
                self.driver.random_wait(3)

                introduce_input = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.EditText[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"]'),
                        (AppiumBy.XPATH, '//android.widget.EditText'),
                    ],
                    timeout=5,
                    intent=("输入新简介", "Input new bio"),
                    critical=True,
                ).element
                introduce_input.click()
                self.driver.random_wait(1)
                introduce_input.clear()
                self.driver.random_wait(1)
                introduce_input.send_keys(introduce)
                self.driver.random_wait(3)

                save_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("保存")'),
                    ],
                    timeout=5,
                    intent=("点击保存按钮", "Click save button"),
                    critical=True,
                ).element
                save_btn.click()
                self.driver.random_wait(3)
                logger.info("简介修改成功", "Bio updated successfully")

    def run_flow(self):
        """主业务流"""

        # 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始装修资料", "starting profile editing"),
                           result=("准备修改头像、昵称和简介",
                                   "Ready to edit avatar, nickname and bio"))

        # 进入个人主页
        self._go_to_profile()

        # 修改头像
        self._edit_avatar()

        # 修改姓名
        if self.name:
            logger.info("修改姓名为: {}", "Editing Name to: {}", self.name)
            self._edit_name(self.name)
            self.driver.random_wait(2)
            self.driver.record(("修改昵称", "changing nickname"), subject=self.name,
                               result=("已保存新昵称", "New nickname saved"))

        # 修改简介
        if self.introduce:
            logger.info("修改简介为: {}", "Editing Bio to: {}", self.introduce)
            self._edit_introduce(self.introduce)
            self.driver.random_wait(2)
            self.driver.record(("修改简介", "changing bio"), subject=self.introduce[:20],
                               result=("已保存新简介", "New bio saved"))

        self.driver.record(("完成装修", "finishing profile editing"),
                           result=("头像、昵称与简介已更新",
                                   "Avatar, nickname and bio updated"))
        logger.info("账号装修完成", "Profile editing completed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSProfileEditorParams)

    args = parser.parse_args()


    package_info = (Platform.XHS.package, Platform.XHS.activity)

    # 1. 初始化环境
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
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书资料编辑", "XHS Profile Editor"))

    # 2. 实例化业务类
    profile_editor = XHSProfileEditor(driver=driver, **vars(args))

    # 3. 交给健壮的引擎运行
    TaskRunner(driver=driver).run(
        task_func=profile_editor.run_flow
    )
