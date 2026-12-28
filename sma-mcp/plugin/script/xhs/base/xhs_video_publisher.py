"""
小红书 发布视频脚本 - 从相册选择视频并发布

Features:
    - 打开发布页面 → 相册选择视频
    - 设置封面 → 跳过/保留 BGM
    - 填写标题和正文（支持 # 和 @ 标签）
    - 发布或保存草稿
    - 获取发布后的分享链接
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
from sma_autoui.platform.xhs import XHSLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files, fetch_new_post_link


@dataclass
class XHSVideoPublisherParams(BaseScriptArgs):
    """小红书发布视频脚本业务参数"""
    folder_name: str = field(default="Movies", metadata={"help": "视频文件夹名"})
    images_nums: int = field(default=1, metadata={"help": "视频数量"})
    text: str = field(default="", metadata={"help": "标题", "required": True})
    content: str = field(default="", metadata={"help": "正文", "required": True})
    enable_bgm: int = field(default=0, metadata={
        "help": "是否启用BGM",
        "choices": {0: "关闭", 1: "开启"},
    })
    # original: int = field(default=0, metadata={"help": "是否原创声明（0=关闭, 1=开启）"})
    draft: int = field(default=0, metadata={
        "help": "是否保存草稿",
        "choices": {0: "发布", 1: "草稿"},
    })
    file: Optional[str] = field(default=None, metadata={"help": "素材文件路径（保留参数）"})


class XHSVideoPublisher:
    """业务类：小红书发布视频"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSVideoPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.enable_bgm = self.params.enable_bgm != 0
        # self.original = self.params.original != 0
        self.draft = self.params.draft != 0
        self.text = self.params.text
        self.content = self.params.content
        self.source_url = ""

    def _send_keys_with_newline(self, element, text):
        """处理包含 # 和 @ 标签的文本输入"""
        text = text

        if '#' in text:
            parts = text.split('#', 1)
            before_hash = parts[0]
            after_hash = '#' + parts[1]

            if before_hash:
                element.send_keys(before_hash)
                self.driver.random_wait(1)
                self.driver.press_keycode(AndroidKey.SPACE)

            if "@" in after_hash:
                at_parts = after_hash.split('@', 1)
                before_at = at_parts[0]
                after_at = at_parts[1]

                # 逐个字符粘贴 # 和 @ 之间的内容
                for char in before_at:
                    self.driver.driver.set_clipboard_text(char)
                    self.driver.random_wait(1, 2)
                    self.driver.press_keycode(AndroidKey.V, 28672)  # PASTE
                    self.driver.random_wait(3, 5)

                # 空格
                self.driver.press_keycode(AndroidKey.SPACE)

                # 粘贴 @ 内容
                self.driver.driver.set_clipboard_text("@" + after_at + "好")
                self.driver.press_keycode(AndroidKey.V, 28672)
                self.driver.press_keycode(AndroidKey.DEL)  # BACKSPACE 删除多余的"好"
                self.driver.random_wait(8, 11)

                # 点击 @ 建议
                title = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, f'//android.widget.TextView[@text="{after_at}"]'),
                    ],
                    timeout=5,
                    intent=("选择推荐账号", "Click suggestion account"),
                ).element
                if title:
                    title.click()
                    self.driver.random_wait(2)

            else:
                # 只有 # 没有 @
                for char in after_hash:
                    self.driver.driver.set_clipboard_text(char)
                    self.driver.random_wait(1, 2)
                    self.driver.press_keycode(AndroidKey.V, 28672)
                    self.driver.random_wait(3, 5)
        else:
            element.send_keys(text)
            self.driver.driver.set_clipboard_text(text)
            self.driver.random_wait(3, 5)

    def _open_publish_page(self):
        """打开发布页面"""
        with self.driver.step("打开发布页面", "Open Publish Page"):
            # 处理可能的"继续编辑"弹窗
            try:
                edit_draft = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("继续编辑")'),
                    ],
                    timeout=3,
                    intent=("检测编辑弹窗", "Detect edit dialog"),
                ).element
                if edit_draft:
                    cancel_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH,
                             '(//android.widget.FrameLayout[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[2]/android.widget.ImageView'),
                        ],
                        timeout=3,
                        intent=("关闭编辑弹窗", "Close edit dialog"),
                    ).element
                    if cancel_btn:
                        cancel_btn.click()
            except Exception:
                pass

            publish_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.RelativeLayout[@content-desc="发布"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="发布" or @text="发布"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("发布")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("发布")'),
                ],
                timeout=5,
                intent=("点击发布按钮", "Click publish button"),
                critical=True,
            ).element
            publish_btn.click()
            self.driver.random_wait(2, 3)
            logger.info("已进入发布页面", "Entered publish page")

    def _select_album(self):
        """点击从相册选择"""
        with self.driver.step("选择相册", "Select Album"):
            album_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("从相册选择")'),
                ],
                timeout=5,
                intent=("点击从相册选择", "Click select from album"),
                critical=True,
            ).element
            album_btn.click()
            self.driver.random_wait(2, 3)

    def _choose_videos(self):
        """选择视频"""
        with self.driver.step("选择视频", "Choose Videos"):
            # 进入全部相册
            all_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("全部")'),
                ],
                timeout=5,
                intent=("点击全部", "Click all"),
                critical=True,
            ).element
            all_btn.click()
            self.driver.random_wait(2, 3)

            # 进入指定文件夹
            folder_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")'),
                ],
                timeout=5,
                intent=("选择文件夹", "Select folder"),
                critical=True,
            ).element
            folder_btn.click()
            self.driver.random_wait(2, 3)

            # 选择视频
            logger.info("准备选择 {} 个视频", "Selecting {} videos", self.images_nums)
            for i in range(self.images_nums):
                index = i * 2 + 4
                video_item = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         f'(//android.widget.ImageView[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[{index}]'),
                    ],
                    timeout=5,
                    intent=("选择视频", "Select video"),
                ).element
                if video_item:
                    video_item.click()
                    self.driver.random_wait(1, 2)

    def _confirm_selected_videos(self):
        """确认已选视频"""
        with self.driver.step("确认视频选择", "Confirm Video Selection"):
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@content-desc="下一步"]'),
                ],
                timeout=5,
                intent=("点击下一步", "Click next"),
                critical=True,
            ).element
            next_btn.click()
            self.driver.random_wait(30)

    def _skip_background_music(self):
        """跳过背景音乐"""
        with self.driver.step("处理背景音乐", "Handle Background Music"):
            if not self.enable_bgm:
                delete_music = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("删除音乐")'),
                    ],
                    timeout=3,
                    intent=("删除背景音乐", "Delete background music"),
                ).element
                if delete_music:
                    delete_music.click()
                    logger.info("已取消背景音乐", "Background music removed")

            # 点击下一步
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("下一步")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("下一步")'),
                ],
                timeout=5,
                intent=("点击下一步", "Click next"),
                critical=True,
            ).element
            next_btn.click()
            self.driver.random_wait(6, 8)

    def _choose_cover(self):
        """选择封面"""
        with self.driver.step("选择封面", "Choose Cover"):
            cover_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("选封面")'),
                ],
                timeout=5,
                intent=("点击选封面", "Click choose cover"),
                critical=True,
            ).element
            cover_btn.click()
            self.driver.random_wait(4, 8)

    def _confirm_cover(self):
        """确认封面"""
        with self.driver.step("确认封面", "Confirm Cover"):
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("下一步")'),
                ],
                timeout=5,
                intent=("确认封面下一步", "Confirm cover next"),
            ).element
            if next_btn:
                next_btn.click()
                self.driver.random_wait(5, 6)

            done_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("完成")'),
                ],
                timeout=5,
                intent=("点击完成", "Click done"),
            ).element
            if done_btn:
                done_btn.click()
            self.driver.random_wait(8, 10)

    def _fill_title_and_content(self):
        """填写标题和正文"""
        with self.driver.step("填写标题和正文", "Fill Title and Content"):
            # 填写标题
            title_input = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("添加标题")'),
                ],
                timeout=5,
                intent=("点击标题输入框", "Click title input"),
                critical=True,
            ).element
            title_input.click()
            self.driver.random_wait(1)
            title_input.send_keys(self.text)
            logger.info("标题已填写", "Title filled")

            # 填写正文
            content_input = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().text("添加作品描述")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("作品描述")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("正文")'),
                ],
                timeout=5,
                intent=("定位正文区域", "Locate content area"),
                critical=True,
            ).element
            content_input.click()
            self.driver.random_wait(1)
            self._send_keys_with_newline(content_input, self.content)
            logger.info("正文已填写", "Content filled")
            self.driver.record(("填写标题", "filling the title"), subject=self.text,
                               result=("标题与正文已填写", "Title and body filled"))



    def _submit_video(self):
        """提交视频"""
        with self.driver.step("提交视频", "Submit Video"):
            if self.draft:
                draft_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("草稿")'),
                    ],
                    timeout=5,
                    intent=("点击保存草稿", "Click save draft"),
                    critical=True,
                ).element
                draft_btn.click()

                confirm_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("确定")'),
                    ],
                    timeout=5,
                    intent=("确认草稿", "Confirm draft"),
                    critical=True,
                ).element
                confirm_btn.click()
                logger.info("视频已保存为草稿", "Video saved as draft")
            else:
                pub_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[@text="发笔记"]'),
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("发布")'),

                    ],
                    timeout=5,
                    intent=("点击发布", "Click publish"),
                    critical=True,
                ).element
                pub_btn.click()

                # no_declaration_btn = self.driver.smart_find(
                #     locators=[
                #         (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("我的内容无需声明")'),
                #     ],
                #     timeout=5,
                #     intent=("点击我的内容无需声明", "Click my content no declaration"),
                # )
                #
                #
                # if no_declaration_btn:
                #     no_declaration_btn.click()

                no_decl = self.driver.find_ocr(texts=["内容无需声明"], intent=("检查内容无需声明", "Check content no declaration"))
                if no_decl.found:
                    x, y = no_decl.point
                    self.driver.tap_by_adb(x, y)

                # 二次确认发布
                pub_btn2 = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[@text="发笔记"]'),
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("发布")'),
                    ],
                    timeout=5,
                    intent=("二次确认发布", "Double confirm publish"),
                ).element
                if pub_btn2:
                    pub_btn2.click()
                self.driver.random_wait(8, 10)
                # ai_generated_btn = self.driver.smart_find(
                #     locators=[
                #         (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("合成内容")'),
                #     ],
                #     timeout=5,
                #     intent=("点击含 AI 合成内容", "Click AI generated content"),
                # )
                # if ai_generated_btn:
                #     ai_generated_btn.click()

                logger.info("视频已提交发布", "Video submitted for publishing")

            self.driver.random_wait(60, 90)
            self.driver.record(("保存草稿", "saving draft") if self.draft
                               else ("发布视频", "publishing video"),
                               subject=self.text,
                               result=("已保存为草稿", "saved as draft") if self.draft
                               else ("已提交发布", "Submitted for publishing"))

    def _get_invitation_link(self):
        """获取发布后的分享链接"""
        with self.driver.step("获取分享链接", "Get Share Link"):
            # 点击刚发布的视频
            # 点击刚发布的帖子
            first_post = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '(//androidx.recyclerview.widget.RecyclerView[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"]/android.widget.FrameLayout)[1]'),
                    (AppiumBy.XPATH,
                     '(//android.widget.ImageView[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[1]'),
                ],
                timeout=5,
                intent=("点击刚发布的帖子", "Click published post"),
            ).element
            if first_post:
                first_post.click()
                self.driver.random_wait(15, 20)
                self.driver.record(("查看发布结果", "checking published post"),
                                   subject=self.text,
                                   result=("已进入作品播放页", "Opened published video"),
                                   evidence=("视频播放页", self.driver.take_screenshot()))

                # 点击分享 → 复制链接
                share_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("分享")'),
                    ],
                    timeout=5,
                    intent=("点击分享", "Click share"),
                ).element
                if share_btn:
                    share_btn.click()
                    self.driver.random_wait(2)

                    # 左滑找复制链接
                    edit_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("编辑")'),
                        ],
                        timeout=3,
                        intent=("定位编辑按钮", "Locate edit button"),
                    ).element
                    if edit_btn:
                        cx, cy = self.driver.element_center(edit_btn)
                        for _ in range(2):
                            self.driver.swipe_horizontal(
                                (cx, cy), end_x=int(cx * 0.6), duration=300)

                    copy_link = self.driver.find_element(
                        locators=[
                            (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("复制链接")'),
                        ],
                        timeout=5,
                        intent=("点击复制链接", "Click copy link"),
                        critical=True,
                    ).element
                    copy_link.click()

                    text_link = self.driver.get_clipboard_by_scrcpy()
                    if text_link:
                        # 提取 → 短链转长链 → 唯一链（跨平台公共，内部打 TEXT_LINK 标记）
                        self.source_url = fetch_new_post_link(self.driver, Platform.XHS, text=text_link)

    def run_flow(self):
        """主业务流"""

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始发布视频", "starting video publishing"), subject=self.text,
                           result=("准备选择素材", "Ready to select media"))

        # 打开发布页面
        self._open_publish_page()

        # 选择相册
        self._select_album()

        # 选择视频
        self._choose_videos()

        # 确认选择
        self._confirm_selected_videos()

        # 处理背景音乐
        self._skip_background_music()

        # 选择封面
        self._choose_cover()

        # 确认封面
        self._confirm_cover()

        # 填写标题和正文
        self._fill_title_and_content()

        # 提交发布
        self._submit_video()

        # 获取分享链接（非草稿模式）
        if not self.draft:
            self._get_invitation_link()

            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="publish")
                kr.add(action="publish", title=self.text, content=self.content,
                       content_type="视频", source_url=self.source_url, result="发布成功")
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
        # 清理素材文件（委托跨平台公共后置处理）
        # cleanup_media_files(self.driver, folder_name=self.folder_name)

        self.driver.record(("完成视频发布", "finishing video publishing"),
                           result=("发布流程结束", "Publish flow finished"))
        logger.info("视频发布任务完成", "Video publishing task completed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSVideoPublisherParams)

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
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书视频发布", "XHS Video Publisher"))

    # 2. 实例化业务类
    publisher = XHSVideoPublisher(driver=driver, **vars(args))

    # 3. 交给健壮的引擎运行
    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow
    )
