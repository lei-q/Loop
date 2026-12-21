"""
抖音视频发布脚本 - 基于新框架重构
参考旧脚本: script/old/抖音 发布视频.py
"""
import sys
import os
from dataclasses import dataclass, field
from typing import Optional

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.douyin import DouyinLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files


@dataclass
class DouyinPostPublisherParams(BaseScriptArgs):
    """抖音视频发布脚本业务参数"""
    folder_name: str = field(default="Movies", metadata={"help": "视频文件夹名称"})
    images_nums: int = field(default=1, metadata={"help": "要发布的视频数量",
                                                  "min": 1, "max": 20, "example": 1})
    post_title: str = field(default="", metadata={"help": "视频标题"})
    text: str = field(default="", metadata={"help": "视频描述文本", "required": True,
                                            "example": "今天的城市夜景 #随手拍"})
    file: Optional[str] = field(default=None, metadata={"help": "视频文件路径"})


class DouyinPostPublisher:
    """业务类：抖音视频发布器"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(DouyinPostPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = DouyinLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.title = self.params.post_title
        self.text = self.params.text
        self.file = self.params.file

    def _open_publish_page(self):
        """打开发布页面"""
        with self.driver.step("打开发布页面", "Open publish page"):
            # 点击发布按钮
            publish_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[contains(@content-desc,"拍摄")]'),
                ],
                timeout=10,
                intent=("点击发布按钮", "Click publish button"),
                critical=True,
            ).element
            publish_button.click()
            self.driver.random_wait(3)

            # 点击上传按钮进入相册
            upload_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.RelativeLayout[@resource-id="com.ss.android.ugc.aweme:id/tkg"]/android.widget.FrameLayout[2]'),
                ],
                timeout=5,
                intent=("点击上传按钮", "Click upload button"),
            ).element
            if upload_button:
                upload_button.click()
                logger.info("已进入相册选择页面", "Entered album selection page")

    def _choose_videos(self):
        """选择要发布的视频"""
        with self.driver.step(f"选择 {self.images_nums} 个视频", f"Select {self.images_nums} videos"):
            # 等待相册加载
            self.driver.random_wait(3)

            # 点击相册标题选择文件夹
            tv_title = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId("com.ss.android.ugc.aweme:id/tv_title")'),
                ],
                timeout=5,
                intent=("点击相册标题", "Click album title"),
            ).element
            if tv_title:
                tv_title.click()
                self.driver.random_wait(2)

            # 选择指定文件夹
            album_folder = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")'),
                ],
                timeout=5,
                intent=(f"选择文件夹 {self.folder_name}", f"Select folder {self.folder_name}"),
                critical=True,
            ).element
            album_folder.click()
            self.driver.random_wait(2)

            # 选择视频（从最近的开始）
            for i in range(self.images_nums):
                video_element = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '(//android.widget.TextView[@resource-id="com.ss.android.ugc.aweme:id/mi5"])[1]'),
                    ],
                    timeout=5,
                    intent=(f"选择第 {i + 1} 个视频", f"Select video #{i + 1}"),
                ).element
                if video_element:
                    video_element.click()
                    logger.info(f"已选择第 {i + 1} 个视频", f"Selected video #{i + 1}")
                    self.driver.random_wait(1, 2)
                else:
                    logger.warning(f"未找到第 {i + 1} 个视频", f"Video #{i + 1} not found")
                    break

    def _confirm_selection(self):
        """确认选择并进入编辑页"""
        with self.driver.step("确认选择", "Confirm selection"):
            # 第一次点击下一步
            # 点击中心点一次,为了去除引导
            self.driver.tap_by_adb(x=self.driver.screen_width // 2, y=self.driver.screen_height // 2)

            next_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().text("下一步")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().textContains("下一步")'),
                    (AppiumBy.ID, 'com.ss.android.ugc.aweme:id/1ca'),
                ],
                timeout=5,
                intent=("点击下一步", "Click Next"),
                critical=True,
            ).element
            if next_button:
                next_button.click()
                logger.info("已点击第一次下一步", "Clicked first Next")
                self.driver.random_wait(5, 7)

            # 第二次点击下一步
            next_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().text("下一步")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().textContains("下一步")'),
                    (AppiumBy.ID, 'com.ss.android.ugc.aweme:id/1ca'),
                ],
                timeout=5,
                intent=("点击第二次下一步", "Click second Next"),
                critical=True,
            ).element
            if next_button:
                next_button.click()
                logger.info("已点击第二次下一步", "Clicked second Next")

    def _fill_title_and_content(self):
        """填写标题和内容"""
        with self.driver.step("填写标题和内容", "Fill title and content"):
            self.driver.random_wait(3)

            # 填写标题
            if self.title:
                title_element = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.EditText[contains(@text,"添加标题")]'),
                    ],
                    timeout=5,
                    intent=("填写标题", "Fill title"),
                ).element
                if title_element:
                    title_element.click()
                    title_element.send_keys(self.title)
                    logger.info("标题已填写", "Title filled")
                    self.driver.random_wait(3, 6)

            # 填写内容
            if self.text:
                content_element = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.EditText[contains(@text,"作品描述"]'),
                        (AppiumBy.XPATH,
                         '//android.widget.EditText[@resource-id="com.ss.android.ugc.aweme:id/ia-"]')
                    ],
                    timeout=5,
                    intent=("填写内容", "Fill content"),
                ).element
                if content_element:
                    content_element.click()
                    content_element.send_keys(self.text)
                    logger.info("内容已填写", "Content filled")

    def _submit_post(self):
        """提交发布"""
        with self.driver.step("提交发布", "Submit post"):
            publish_btn = self.driver.find_element(
                locators=[
                    (
                        AppiumBy.XPATH,
                        '//android.widget.TextView[@text="发布"]'),
                    (
                        AppiumBy.XPATH,
                        '//android.widget.TextView[@text="发作品"]'),
                ],
                timeout=5,
                intent=("点击发布按钮", "Click publish button"),
                critical=True,
            ).element
            publish_btn.click()
            logger.info("已点击发布按钮", "Publish button clicked")
            self.driver.random_wait(3, 6)

            no_decl = self.driver.find_ocr(texts=["无需添加自主声明"],
                                           intent=("检查内容无需声明", "Check content no declaration"))
            if no_decl.found:
                x, y = no_decl.point
                self.driver.tap_by_adb(x, y)

                publish_btn = self.driver.find_element(
                    locators=[
                        (
                            AppiumBy.XPATH,
                            '//android.widget.TextView[@text="发布"]'),
                        (
                            AppiumBy.XPATH,
                            '//android.widget.TextView[@text="发作品"]'),
                    ],
                    timeout=5,
                    intent=("再次点击发布按钮", "Double Click publish button"),
                    critical=True,
                ).element

                publish_btn.click()

            # 等待上传完成
            self.driver.random_wait(30, 60)
            logger.info("视频发布完成", "Video published successfully")

    def run_flow(self):
        """主流程"""
        self.driver.record(("上传素材", "uploading media"), subject=self.title or self.text[:20],
                           result=(f"从 {self.folder_name} 选择 {self.images_nums} 个视频",
                                   f"Selected {self.images_nums} videos from {self.folder_name}"))

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # 等待 App 启动
        self.driver.random_wait(10)

        # 步骤 1: 打开发布页面
        self._open_publish_page()

        # 步骤 2: 选择视频
        self._choose_videos()

        # 步骤 3: 确认选择
        self._confirm_selection()

        # 步骤 4: 填写标题和内容
        self._fill_title_and_content()
        self.driver.record(("填写标题", "filling the title"), subject=self.title,
                           result=("标题与作品描述已填写",
                                   "Title and post description filled"))

        # 步骤 5: 提交发布
        self._submit_post()
        self.driver.record(("发布作品", "publishing post"), subject=self.title or self.text[:20],
                           result=("已点击发布，等待上传完成",
                                   "Clicked publish, waiting for upload to finish"))

        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="publish")
            kr.add(action="publish", title=self.title, content=self.text,
                   content_type="视频", result="发布成功")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        # 清理素材文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("抖音视频发布任务完成", "Douyin video publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, DouyinPostPublisherParams)

    args = parser.parse_args()

    package_info = (Platform.DOUYIN.package, Platform.DOUYIN.activity)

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
        app_name=Platform.DOUYIN.app_name,
        app_version="1.0.0",
        task_name=register_task_name("抖音作品发布", "Douyin Post Publisher"),
    )

    publisher = DouyinPostPublisher(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow,
    )
