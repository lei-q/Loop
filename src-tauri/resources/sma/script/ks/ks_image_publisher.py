"""
快手 发布图文脚本 - 从相册选择图片并发布（填写标题 + 正文）

流水线：登录检查 → 点「+」进入发布 → 相册 → 点「最近项目」选 Movies 文件夹 → 选「照片」Tab
→ 选图片 → 下一步 → 填写标题与正文 → 发布 → 获取分享链接。
快手图文（照片）发布页有独立「标题」栏，故与视频脚本不同：图片需要标题 + 正文。 定位器说明：本脚本复用 ks_video_publisher.py 中已按真机采样校准的 com.kuaishou.nebula
resource-id；但图文发布页的标题/正文输入框、图片格子索引仍需真机复核。上线前请用
PageInspector 逐页确认后再投产。
"""
import sys
import os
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
from sma_autoui.platform.ks import KuaishouLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files, fetch_new_post_link


@dataclass
class KuaishouImagePublisherParams(BaseScriptArgs):
    """快手发布图文脚本业务参数"""
    folder_name: str = field(default="Movies", metadata={"help": "图片文件夹名"})
    images_nums: int = field(default=1, metadata={"help": "选择图片数量", "required": True})
    text: str = field(default="", metadata={"help": "作品标题", "required": True})
    content: str = field(default="", metadata={"help": "作品正文/描述"})
    file: Optional[str] = field(default=None, metadata={"help": "素材文件路径（保留参数）"})


class KuaishouImagePublisher:
    """业务类：快手从相册发布图文"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(KuaishouImagePublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = KuaishouLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.text = self.params.text
        self.content = self.params.content
        self.source_url = ""

    def _open_publish_page(self):
        """点击底部中央「+」进入发布/拍摄页"""
        with self.driver.step("进入发布页面", "Enter Publish Page"):
            plus_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"拍摄")]'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"发布")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("拍摄")'),
                ],
                timeout=8,
                intent=("点击底部加号发布", "Click center plus to publish"),
                critical=True,
            ).element
            plus_btn.click()
            self.driver.random_wait(3, 5)
            logger.info("已进入发布页面", "Entered publish page")

    def _select_from_album(self):
        """选择「从相册/本地上传」入口"""
        with self.driver.step("进入相册", "Open Album"):
            album_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@text,"相册")]'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"相册")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("从相册选择")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("相册")'),
                ],
                timeout=8,
                intent=("点击相册入口", "Click album entry"),
                critical=True,
            ).element
            album_btn.click()
            self.driver.random_wait(2, 4)

    def _select_folder(self):
        """点开顶部「最近项目」下拉，在抽屉中选择目标文件夹（如 Movies）"""
        with self.driver.step("选择相册文件夹", "Select Album Folder"):
            # 1. 点开顶部分支下拉（默认显示「最近项目」）
            dropdown = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("最近项目")'),
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"最近项目")]'),
                ],
                timeout=6,
                intent=("点开相册文件夹下拉", "Open album folder dropdown"),
                critical=True,
            ).element
            dropdown.click()
            self.driver.random_wait(2, 3)

            # 2. 在展开的文件夹列表中选中目标文件夹
            folder_item = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     f'//android.widget.TextView[@resource-id="com.kuaishou.nebula:id/label" and @text="{self.folder_name}"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")'),
                    (AppiumBy.XPATH, f'//*[contains(@text,"{self.folder_name}")]'),
                ],
                timeout=6,
                intent=(f"选择文件夹: {self.folder_name}", f"Select folder: {self.folder_name}"),
                critical=True,
            ).element
            folder_item.click()
            self.driver.random_wait(2, 3)
            logger.info("已选择文件夹: {}", "Selected folder: {}", self.folder_name)

    def _choose_images(self):
        """在相册中顺序选择指定数量的图片（先切「照片」Tab 过滤）"""
        with self.driver.step("选择图片", "Choose Images"):
            logger.info("准备选择 {} 张图片", "Selecting {} images", self.images_nums)
            # 先切到「照片」Tab 过滤（全部/视频/照片/拼图），确保选到图片
            photo_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="照片"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("照片")'),
                ],
                timeout=4,
                intent=("切换到照片Tab", "Switch to photo tab"),
                critical=False,
            ).element
            if photo_tab:
                photo_tab.click()
                self.driver.random_wait(1, 2)
            # 逐张选择：media_pick_num_area 为格子上的选择角标
            for i in range(self.images_nums):
                image_el = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR,
                         f'new UiSelector().resourceId("com.kuaishou.nebula:id/media_pick_num_area").instance({i})'),
                    ],
                    timeout=6,
                    intent=(f"选择第{i+1}张图片", f"Select image #{i+1}"),
                    critical=True,
                ).element
                image_el.click()
                self.driver.random_wait(1, 2)

    def _confirm_and_next(self):
        """确认选择并进入编辑/发布页"""
        with self.driver.step("确认并进入下一步", "Confirm And Next"):
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@resource-id="com.kuaishou.nebula:id/next_step"]'),
                ],
                timeout=8,
                intent=("点击下一步", "Click next"),
                critical=True,
            ).element
            next_btn.click()
            self.driver.random_wait(8, 12)

            next_step_button_text = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.kuaishou.nebula.post:id/next_step_button_text"]'),
                ],
                timeout=8,
                intent=("点击下一步", "Click next"),
                critical=True,
            ).element
            next_step_button_text.click()
            self.driver.random_wait(8, 12)

    def _fill_content(self):
        """填写作品正文/描述"""
        if not self.content:
            return
        with self.driver.step("填写正文", "Fill Content"):
            content_input = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '(//android.widget.EditText)[1]'),
                ],
                timeout=8,
                intent=("点击正文输入框", "Click content input"),
                critical=False,
            ).element
            if not content_input:
                logger.warning("未找到正文输入框，跳过", "Content input not found, skip")
                return
            content_input.click()
            self.driver.random_wait(1)
            content_input.send_keys(self.content)

    def _fill_title(self):
        """填写作品标题（图文发布页专有）"""
        with self.driver.step("填写标题", "Fill Title"):
            if not self.text:
                return
            # 打开标题填写入口
            title_entry = self.driver.find_ocr(
                texts=["添加标题", "加标题"],
                intent=("打开标题填写入口", "Open title entry"),
            )
            if title_entry.found:
                self.driver.tap_by_adb(*title_entry.point)
            title_input = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '(//android.widget.EditText)[1]'),
                ],
                timeout=8,
                intent=("点击标题输入框", "Click title input"),
                critical=True,
            ).element
            title_input.click()
            self.driver.random_wait(1)
            title_input.send_keys(self.text)

    def _submit_post(self):
        """发布作品"""
        with self.driver.step("提交作品", "Submit Post"):
            confirm_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@resource-id="com.kuaishou.nebula.post:id/right_btn_v2"]'),
                ],
                timeout=10,
                intent=("点击确认", "Click confirm"),
                critical=True,
            ).element
            confirm_btn.click()

            publish_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.kuaishou.nebula.post:id/publish_button'),
                ],
                timeout=10,
                intent=("点击发布", "Click publish"),
                critical=True,
            ).element
            publish_btn.click()
            self.driver.random_wait(40, 70)

    def _get_share_link(self):
        """发布后进入作品详情，分享→复制链接→剪贴板，转长链"""
        with self.driver.step("获取分享链接", "Get Share Link"):
            share_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"分享")]'),
                    (AppiumBy.XPATH, '//*[contains(@text,"分享")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("分享")'),
                ],
                timeout=6,
                intent=("点击分享", "Click share"),
                critical=False,
            ).element
            if not share_btn:
                logger.warning("未找到分享按钮，跳过链接获取", "Share button not found, skip link")
                return
            share_btn.click()
            self.driver.random_wait(2, 4)

            copy_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@text,"复制链接")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("复制链接")'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"复制链接")]'),
                ],
                timeout=6,
                intent=("点击复制链接", "Click copy link"),
                critical=False,
            ).element
            if not copy_btn:
                logger.warning("未找到复制链接按钮", "Copy-link button not found")
                return
            copy_btn.click()
            self.driver.random_wait(2)

            clipboard = self.driver.get_clipboard_by_scrcpy()
            self.source_url = fetch_new_post_link(self.driver, Platform.KS, text=clipboard)

    def run_flow(self):
        """主业务流"""
        self.driver.record(("上传素材", "uploading media"), subject=self.text,
                          result=(f"从 {self.folder_name} 选择 {self.images_nums} 张图片",
                                  f"Selected {self.images_nums} images from {self.folder_name}"))
        self.login_checker.ensure_logged_in()

        self._open_publish_page()
        self._select_from_album()
        self._select_folder()
        self._choose_images()
        self._confirm_and_next()
        # 先添加内容,再添加标题 因为标题需要开启
        self._fill_content()
        self._fill_title()
        self.driver.record(("填写标题", "filling the title"), subject=self.text,
                           result=("已填写标题与正文", "Title and body filled"))
        self._submit_post()
        self.driver.record(("发布作品", "publishing post"), subject=self.text,
                           result=("已提交发布", "Submitted for publishing"))

        try:
            self._get_share_link()
        except Exception as e:
            logger.warning("获取分享链接失败: {}", "Failed to get share link: {}", e)

        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="publish")
            kr.add(action="publish", title=self.text, content=self.content,
                   content_type="图文", source_url=self.source_url, result="发布成功")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        # 清理素材文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("快手图文发布任务完成", "Kuaishou image publishing task completed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, KuaishouImagePublisherParams)
    args = parser.parse_args()

    package_info = (Platform.KS_LITE.package, Platform.KS_LITE.activity)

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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps, app_name=Platform.KS.app_name, app_version="1.0.0", task_name=register_task_name("快手图文发布", "Kuaishou Image Publisher"))

    publisher = KuaishouImagePublisher(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow
    )
