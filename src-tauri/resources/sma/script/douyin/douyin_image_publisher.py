"""
抖音图文（图片）发布脚本 - 从相册选择图片并发布（标题 + 描述）

流水线：登录检查 → 点「拍摄」进入发布页 → 相册 → 选文件夹 → 切「照片」Tab
→ 选图片 → 下一步 ×2 → 填写标题与描述 → 发布 → 清理素材。

与 douyin_post_publisher.py（视频）的区别仅在相册环节：图文要先切「照片」Tab
过滤掉视频，且图片格子按序号递增选择，而不是反复点第一格。 定位器说明：相册入口、文件夹、下一步、标题/描述、发布按钮复用
douyin_post_publisher.py 中已校准的 com.ss.android.ugc.aweme 定位；图文页的
「照片」Tab 与图片格子资源 id 仍需用 PageInspector 在真机逐页复核后再投产。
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
class DouyinImagePublisherParams(BaseScriptArgs):
    """抖音图文发布脚本业务参数"""
    folder_name: str = field(default="Movies", metadata={"help": "图片文件夹名称"})
    images_nums: int = field(default=1, metadata={"help": "要发布的图片数量", "required": True})
    post_title: str = field(default="", metadata={"help": "作品标题"})
    text: str = field(default="", metadata={"help": "作品描述文本", "required": True})
    file: Optional[str] = field(default=None, metadata={"help": "图片文件路径"})


class DouyinImagePublisher:
    """业务类：抖音图文发布器"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(DouyinImagePublisherParams, kwargs)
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
        """打开发布页面并进入相册"""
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

    def _choose_images(self):
        """选择要发布的图片（先切「照片」Tab 过滤视频）"""
        with self.driver.step(f"选择 {self.images_nums} 张图片", f"Select {self.images_nums} images"):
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

            # 切到「照片」Tab，避免把同目录下的视频选进来
            photo_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@text="图片"]'),
                ],
                timeout=4,
                intent=("切换到照片Tab", "Switch to photo tab"),
            ).element
            if photo_tab:
                photo_tab.click()
                logger.info("已切换到照片 Tab", "Switched to photo tab")
                self.driver.random_wait(1, 2)

            # 按序号递增选择：第 i 张用 [i+1]，避免像视频脚本那样反复点第一格
            for i in range(self.images_nums):
                image_element = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         f'(//android.widget.TextView[@resource-id="com.ss.android.ugc.aweme:id/mi5"])[{i + 1}]'),
                        (AppiumBy.ANDROID_UIAUTOMATOR,
                         f'new UiSelector().resourceId("com.ss.android.ugc.aweme:id/mi5").instance({i})'),
                    ],
                    timeout=5,
                    intent=(f"选择第 {i + 1} 张图片", f"Select image #{i + 1}"),
                    critical=(i == 0),
                ).element
                if image_element:
                    image_element.click()
                    logger.info(f"已选择第 {i + 1} 张图片", f"Selected image #{i + 1}")
                    self.driver.random_wait(1, 2)
                else:
                    logger.warning(f"未找到第 {i + 1} 张图片", f"Image #{i + 1} not found")
                    break

    def _confirm_selection(self):
        """确认选择并进入编辑页"""
        with self.driver.step("确认选择", "Confirm selection"):
            # 点击中心点一次,为了去除引导
            self.driver.tap_by_adb(x=self.driver.screen_width // 2, y=self.driver.screen_height // 2)

            # 第一次点击下一步
            next_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().text("下一步")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().textContains("下一步")'),
                ],
                timeout=5,
                intent=("点击下一步", "Click Next"),
                critical=True,
            ).element
            next_button.click()
            logger.info("已点击第一次下一步", "Clicked first Next")
            self.driver.random_wait(5, 7)

            # 取消配音
            cancel_voice = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="删除"]'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"删除")]'),
                ],
                timeout=5,
                intent=("取消配音", "Cancel voice"),
            ).element

            if cancel_voice:
                cancel_voice.click()
            # 第二次点击下一步
            next_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().text("下一步")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().textContains("下一步")'),
                ],
                timeout=5,
                intent=("点击第二次下一步", "Click second Next"),
                critical=True,
            ).element
            next_button.click()

    def _fill_title_and_content(self):
        """填写标题和描述"""
        with self.driver.step("填写标题和描述", "Fill title and content"):
            self.driver.random_wait(3)

            # 填写标题（实际 hint 为「添加作品标题」，用「标题」做包含匹配）
            if self.title:
                title_element = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.EditText[contains(@text,"标题")]'),
                        (AppiumBy.XPATH, '(//android.widget.EditText)[1]'),
                    ],
                    timeout=5,
                    intent=("填写标题", "Fill title"),
                ).element
                if title_element:
                    title_element.click()
                    title_element.send_keys(self.title)
                    logger.info("标题已填写", "Title filled")
                    self.driver.random_wait(3, 6)

            # 填写描述
            if self.text:
                content_element = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.EditText[contains(@text,"作品描述"]'),
                        (AppiumBy.XPATH,
                         '//android.widget.EditText[@resource-id="com.ss.android.ugc.aweme:id/ia-"]')
                    ],
                    timeout=5,
                    intent=("填写描述", "Fill content"),
                ).element
                if content_element:
                    content_element.click()
                    content_element.send_keys(self.text)
                    logger.info("描述已填写", "Content filled")

    def _submit_post(self):
        """提交发布"""
        with self.driver.step("提交发布", "Submit post"):
            publish_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="发布"]'),
                    (
                        AppiumBy.XPATH,
                        '//android.widget.TextView[@text="发作品"]'),
                ],
                timeout=5,
                intent=("点击发布按钮", "Click publish button"),
                critical=True,
            ).element
            publish_btn.click()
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
            logger.info("图文发布完成", "Image post published successfully")

    def run_flow(self):
        """主流程"""
        self.driver.record(("上传素材", "uploading media"), subject=self.title or self.text[:20],
                           result=(f"从 {self.folder_name} 选择 {self.images_nums} 张图片",
                                   f"Selected {self.images_nums} images from {self.folder_name}"))

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # 等待 App 启动
        self.driver.random_wait(10)

        # 步骤 1: 打开发布页面
        self._open_publish_page()

        # 步骤 2: 选择图片
        self._choose_images()

        # 步骤 3: 确认选择
        self._confirm_selection()

        # 步骤 4: 填写标题和描述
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
                   content_type="图文", result="发布成功")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        # 清理素材文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("抖音图文发布任务完成", "Douyin image publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, DouyinImagePublisherParams)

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
        task_name=register_task_name("抖音图文发布", "Douyin Image Publisher"),
    )

    publisher = DouyinImagePublisher(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow,
    )
