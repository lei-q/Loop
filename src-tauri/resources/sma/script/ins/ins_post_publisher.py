"""
Instagram Post Publisher - 基于新框架的 Instagram Post 发布脚本

业务逻辑参考 script/old/ins_发布post帖.py，适配 sma_autoui 的 Driver/TaskRunner 架构：
    - 点击 + 号 → 选择 Post（cam_dest_feed）
    - 多选媒体文件
    - Next → Next 进入编辑页
    - 填写描述（caption）
    - OK → Share/Next 发布
    - 清理素材文件
"""
import sys
import os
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
from sma_autoui.platform.ins import INSLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files


@dataclass
class INSPostPublisherParams(BaseScriptArgs):
    """Instagram Post 发布脚本业务参数"""
    folder_name: str = field(default="Movies", metadata={"help": "文件夹名称"})
    images_nums: int = field(default=1, metadata={"help": "图片/视频数量"})
    text: str = field(default="", metadata={"help": "描述内容"})
    file: Optional[str] = field(default=None, metadata={"help": "文件信息"})


class INSPostPublisher:
    """业务类：Instagram Post 发布器"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(INSPostPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = INSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.text = self.params.text
        self.file = self.params.file

    def _open_post_creation(self):
        """打开 Post 创建页面"""
        # 进入home页
        with self.driver.step("进入home页", "Enter home page"):
            home_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Home"]'),
                ],
                timeout=5,
                intent=("进入home页", "Enter home page"),
                critical=True,
            ).element
            home_btn.click()
            self.driver.random_wait(3)

        with self.driver.step("打开 Post 创建页面", "Open Post creation page"):
            # 点击 + 号按钮
            add_post_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.LinearLayout[@resource-id='
                     '"com.instagram.android:id/action_bar_buttons_container_left"]'
                     '/android.widget.ImageView'),
                ],
                timeout=5,
                intent=("点击新建帖子按钮", "Click add post button"),
                critical=True,
            ).element
            add_post_btn.click()
            self.driver.random_wait(3, 8)

            # 点击 Post 选项（cam_dest_feed）
            cam_dest_feed = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.instagram.android:id/cam_dest_feed'),
                ],
                timeout=5,
                intent=("点击 Post 选项", "Click Post option"),
                critical=True,
            ).element
            cam_dest_feed.click()
            self.driver.random_wait(3, 8)

    def _select_media(self):
        """选择媒体文件"""
        with self.driver.step(f"选择 {self.images_nums} 个媒体文件", f"Select {self.images_nums} media files"):
            # 点击多选按钮
            multi_select_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID,
                     'com.instagram.android:id/multi_select_slide_button_alt'),
                ],
                timeout=5,
                intent=("点击多选按钮", "Click multi-select button"),
                critical=True,
            ).element
            multi_select_btn.click()
            # 检查一下，是否点击成功
            select_btn = self.driver.find_element(locators=[
                (AppiumBy.XPATH,
                 '//android.widget.TextView[@resource-id="com.instagram.android:id/slideout_iconview_text" and @text="Select"]')
            ],
                timeout=5,
                intent=("检查多选按钮是否点击成功", "Check if multi-select button is clicked")
            ).element

            if select_btn:
                select_btn.click()

            self.driver.random_wait(2, 4)

            # 逐个选择图片/视频（从第2个开始，第1个默认已选中）
            for n in range(1, self.images_nums):
                image_element = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         f'//android.widget.GridView[@resource-id='
                         f'"com.instagram.android:id/media_picker_grid_view"]'
                         f'/android.view.ViewGroup[{n + 2}]'),
                    ],
                    timeout=5,
                    intent=(f"选择第 {n} 张图片", f"Select image #{n}"),
                    critical=True,
                ).element
                image_element.click()
                self.driver.random_wait(2, 4)
                logger.info(f"已选择第 {n} 张图片", f"Image #{n} selected")
        self.driver.record(("上传素材", "uploading media"),
                           subject=self.text[:20] or (f"{self.images_nums} 个媒体文件",
                                                      f"{self.images_nums} media files"),
                           result=(f"已选择 {self.images_nums} 个媒体文件",
                                   f"{self.images_nums} media files selected"))

    def _confirm_and_proceed(self):
        """确认选择并进入编辑页面"""
        with self.driver.step("确认选择并进入编辑页", "Confirm and proceed to edit page"):
            # 点击 Next 按钮
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/next_button_textview")'),
                ],
                timeout=10,
                intent=("点击 Next", "Click Next"),
                critical=True,
            ).element
            next_btn.click()
            self.driver.random_wait(2, 4)

            # 点击进入编辑页面
            edit_next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.LinearLayout[@resource-id="com.instagram.android:id/media_thumbnail_tray_next_buttons_layout"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/clips_right_action_button")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/creation_next_button")'),
                ],
                timeout=10,
                intent=("点击进入编辑页面", "Click to enter edit page"),
                critical=True,
            ).element
            edit_next_btn.click()
            self.driver.random_wait(2, 4)

    def _fill_caption(self):
        """填写描述内容"""
        with self.driver.step("填写描述内容", "Fill caption"):
            if not self.text:
                logger.debug("未提供描述内容，跳过", "No caption text, skip")
                return

            caption_input = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.AutoCompleteTextView[@resource-id='
                     '"com.instagram.android:id/caption_input_text_view"]'),
                ],
                timeout=5,
                intent=("查找描述输入框", "Find caption input field"),
                critical=True,
            ).element
            if not caption_input:
                logger.warning("未找到描述输入框", "Caption input not found")
                return

            caption_input.click()
            self.driver.random_wait(1, 2)

            # 再次查找输入框并输入
            caption_input = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.AutoCompleteTextView[@resource-id='
                     '"com.instagram.android:id/caption_input_text_view"]'),
                ],
                timeout=5,
                intent=("输入描述内容", "Enter caption text"),
                critical=True,
            ).element
            if caption_input:
                caption_input.send_keys(self.text)
                logger.info("描述内容已填写", "Caption filled")
            self.driver.record(("填写描述", "filling the description"), subject=self.text[:20],
                               result=("描述已填入", "Description filled"))
            self.driver.random_wait(2, 4)

    def _submit_post(self):
        """提交发布"""
        with self.driver.step("提交发布", "Submit post"):
            # 点击 OK 按钮
            ok_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/action_bar_button_text")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/next_button_textview")'),
                ],
                timeout=5,
                intent=("点击 OK 按钮", "Click OK button"),
                # critical=True,
            ).element
            if ok_btn:
                ok_btn.click()
            logger.info("已点击 OK 按钮", "Clicked OK button")
            self.driver.random_wait(2, 4)

            # 尝试点击 Share/Next 发布（多种可能的按钮）
            share_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/share_button")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/clips_nux_sheet_share_button")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/share_footer_button")'),
                ],
                timeout=5,
                intent=("点击 Share 发布按钮", "Click Share button"),
                critical=True,
            ).element
            if share_btn:
                share_btn.click()
                logger.info("已点击 Share 发布按钮", "Clicked Share button")

            share_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/clips_nux_sheet_share_button")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/share_footer_button")'),
                ],
                timeout=5,
                intent=("点击 Share 发布按钮", "Click Share button"),
            ).element
            if share_btn:
                share_btn.click()
                logger.info("已点击 Share 发布按钮", "Clicked Share button")

            # 等待发布完成
            logger.info("等待发布完成...", "Waiting for publishing to complete...")
            self.driver.record(
                ("发布作品", "publishing post"),
                subject=self.text[:20] or (f"{self.images_nums} 个媒体文件",
                                           f"{self.images_nums} media files"),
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

            self.driver.random_wait(40, 60)


    def run_flow(self):
        """主流程"""

        # 步骤 2: 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始发布", "starting the publish flow"),
                           subject=(f"图文帖子（{self.images_nums}个媒体）",
                                    f"image post ({self.images_nums} media)"),
                           result=("已进入发布流程", "Publish flow started"))

        # 步骤 3: 打开 Post 创建页面
        self._open_post_creation()

        # 步骤 4: 选择媒体文件
        self._select_media()

        # 步骤 5: 确认并进入编辑页
        self._confirm_and_proceed()

        # 步骤 6: 填写描述
        self._fill_caption()

        # 步骤 7: 提交发布
        self._submit_post()

        with self.driver.step("检查是否正在上传", "Check if uploading"):
            self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.instagram.android:id/profile_tab'),
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Profile"]'),
                ],
                timeout=30,
                intent=("上传中会从提交页回到-个人主页", "Check profile button"),
                critical=True,
            ).element

        # 步骤 8: 清理临时文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)


        # 返回首页
        self.driver.press_keycode(AndroidKey.HOME)
        self.driver.random_wait(2)

        logger.info("Instagram Post 发布任务完成", "Instagram Post publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, INSPostPublisherParams)

    args = parser.parse_args()

    package_info = (Platform.INS.package, Platform.INS.activity)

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
        app_name=Platform.INS.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Instagram 图文发布", "INS Post Publisher"),
    )

    publisher = INSPostPublisher(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow,
    )
