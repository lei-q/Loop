"""
TikTok Post Publisher - Publish posts/videos to TikTok
"""
import sys
import os
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLoginChecker
from sma_autoui.platform.common.post_process import cleanup_media_files, fetch_new_post_link


@dataclass
class TikTokPostPublisherParams(BaseScriptArgs):
    """TikTok 发帖脚本业务参数"""
    folder_name: str = field(default="Movies", metadata={"help": "素材文件夹名"})
    images_nums: int = field(default=1, metadata={"help": "图片/视频数量"})
    text: str = field(default="", metadata={"help": "标题"})
    content: str = field(default="", metadata={"help": "正文"})
    ai_generated_tag: int = field(default=0, metadata={"help": "AI 生成内容标识"})
    is_draft: int = field(default=0, metadata={
        "help": "是否保存草稿",
        "choices": {0: "发布", 1: "草稿"},
    })
    shop_link_keywords: str = field(default="", metadata={"help": "商品链接关键词"})
    file: str = field(default="", metadata={"help": "素材文件信息（保留参数）"})


class TikTokPostPublisher:
    """Business class: TikTok post publisher (video/image with title, content, product links)"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokPostPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)

        # Business parameters
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        self.text = self.params.text  # Title
        self.content = self.params.content  # Content
        self.is_draft = self.params.is_draft != 0
        self.shop_link_keywords = self.params.shop_link_keywords
        self.ai_generated_tag = self.params.ai_generated_tag
        self.source_url = ""

    def _prepare_post(self):
        """Prepare to post - click create and upload buttons"""
        with self.driver.step("准备发帖", "Prepare Post"):
            self.driver.random_wait(2, 5)
            # Swipe up to dismiss reminder
            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=500)

            # Click create button
            create_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Create"]')
                ],
                timeout=5,
                intent=("点击创建按钮", "Click create button"),
                critical=True,
            ).element
            create_btn.click()
            self.driver.random_wait(2, 5)

            # Handle permission popup
            perm_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.Button[@resource-id="com.android.permissioncontroller:id/permission_allow_foreground_only_button"]')
                ],
                timeout=10,
                intent=("处理权限弹窗", "Handle permission popup")
            ).element
            if perm_btn:
                perm_btn.click()
                self.driver.random_wait(1, 3)

            # Click upload button
            upload_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/ce9'),
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/ce9"]'),
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/cpa"]')
                ],
                timeout=5,
                intent=("点击上传按钮", "Click upload button"),
                critical=True,
            ).element
            upload_btn.click()
            self.driver.random_wait(1, 3)

    def _select_files(self):
        """Select files from folder"""
        with self.driver.step("选择文件", "Select Files"):
            # Click "Recents" button
            recents_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '(//android.widget.TextView[@text="Recents"])')
                ],
                timeout=5,
                intent=("点击Recents按钮", "Click Recents button"),
                critical=True,
            ).element
            recents_btn.click()
            self.driver.random_wait(1, 3)

            # Select folder
            folder_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.widget.TextView[@text="{self.folder_name}"]')
                ],
                timeout=10,
                intent=(f"选择{self.folder_name}文件夹", f"Select {self.folder_name} folder"),
                critical=True,
            ).element
            folder_btn.click()
            self.driver.random_wait(1, 3)

            # 查找下一步按钮，如果没显示，说明select multiple按钮没有点击
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text, "Next")]')
                ],
                timeout=3,
                intent=("查找下一步按钮", "Find Next button"),
                critical=True,
            )

            if not next_btn.found:
                # 点击选择 multiple按钮
                self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "Select multiple")]')
                    ],
                    timeout=3,
                    intent=("点击选择 multiple", "Click Select multiple"),
                    critical=True,
                ).element.click()

            # Select files
            for i in range(self.images_nums):
                if self.images_nums > 1:
                    file_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.ANDROID_UIAUTOMATOR,
                             f'new UiSelector().resourceId("com.zhiliaoapp.musically:id/h9v").instance({i})'),
                            (AppiumBy.ANDROID_UIAUTOMATOR,
                             f'new UiSelector().resourceId("com.zhiliaoapp.musically:id/k80").instance({i})')
                        ],
                        timeout=3,
                        intent=(f"选择第{i}个文件", f"Select file #{i}"),
                        critical=True,
                    ).element
                else:
                    file_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.ANDROID_UIAUTOMATOR,
                             'new UiSelector().resourceId("com.zhiliaoapp.musically:id/h9v")'),
                            (AppiumBy.ANDROID_UIAUTOMATOR,
                             'new UiSelector().resourceId("com.zhiliaoapp.musically:id/h9v").instance(0)'),
                            (AppiumBy.ANDROID_UIAUTOMATOR,
                             'new UiSelector().resourceId("com.zhiliaoapp.musically:id/k80")'),
                            (AppiumBy.ANDROID_UIAUTOMATOR,
                             'new UiSelector().resourceId("com.zhiliaoapp.musically:id/k80").instance(0)')
                        ],
                        timeout=3,
                        intent=("选择文件", "Select file"),
                        critical=True,
                    ).element

                file_btn.click()
                self.driver.random_wait(1, 3)

            self.driver.random_wait(3, 6)

            # Click Next
            next_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text, "Next")]')
                ],
                timeout=3,
                intent=("点击下一步", "Click Next"),
                critical=True,
            ).element
            next_btn.click()
            self.driver.random_wait(6, 18)

            # Skip music selection if has shop link
            # if self.shop_link_keywords:
            no_music_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/d83")'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Close"]'),
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/dll')
                ],
                timeout=5,
                intent=("跳过音乐选择", "Skip music selection")
            ).element
            if no_music_btn:
                no_music_btn.click()

            # Click Next again
            next_btn2 = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Next"]')
                ],
                timeout=3,
                intent=("再次点击下一步", "Click Next again"),
                critical=True,
            ).element
            next_btn2.click()
            self.driver.random_wait(1, 3)

    def _publish_post(self):
        """Publish post - fill title, content, product links"""
        with self.driver.step("发布帖子", "Publish Post"):

            # Add product link if provided
            if self.shop_link_keywords:
                self._add_product_link()

            # AI-generated content declaration
            if self.ai_generated_tag:
                self._set_ai_generated_content()

            # Input title
            if self.text:
                with self.driver.step("输入标题", "Input Title"):
                    title_input = self.driver.find_element(
                        locators=[
                            (
                                AppiumBy.XPATH,
                                '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/g1a"]')
                        ],
                        timeout=3,
                        intent=("输入标题", "Input title"),
                    ).element
                    if title_input:
                        title_input.click()
                        self.driver.random_wait(3, 6)
                        title_input.send_keys(self.text)
                        logger.info("发送标题成功", "Title sent successfully")

            # Input content
            with self.driver.step("输入内容", "Input Content"):
                content_input = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/g17"]'),
                        (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/glx"]'),
                        (AppiumBy.XPATH, '//android.widget.EditText'),
                    ],
                    timeout=3,
                    intent=("查找内容编辑框", "Input content"),
                    critical=True,
                ).element
                content_input.click()
                self.driver.random_wait(3, 6)
                content_input.send_keys(self.content)
                logger.info("发送内容成功", "Content sent successfully")
                self.driver.random_wait(2, 4)

            # Save draft or publish
            if self.is_draft:
                with self.driver.step("保存草稿", "Save Draft"):
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(3)

                    draft_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//android.widget.Button[@resource-id="com.zhiliaoapp.musically:id/fev"]'),
                            (AppiumBy.XPATH, '//android.widget.Button[@text="Drafts"]')
                        ],
                        timeout=3,
                        intent=("点击存草稿按钮", "Click Drafts button"),
                        critical=True,
                    ).element
                    draft_btn.click()
            else:
                with self.driver.step("发布操作", "Click Post Button"):
                    publish_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//android.widget.Button[@text="Post"]')
                        ],
                        timeout=3,
                        intent=("点击发布按钮", "Click Post button"),
                        critical=True,
                    ).element
                    publish_btn.click()

    def _add_product_link(self):
        """Add product link to post"""
        with self.driver.step("添加商品链接", "Add Product Link"):
            link_shop_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ACCESSIBILITY_ID, 'Add link'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Products and more")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("link")')
                ],
                timeout=10,
                intent=("点击添加商品链接按钮", "Click Add product link button"),
            ).element
            if link_shop_btn:
                link_shop_btn.click()
                self.driver.random_wait(3)

            # Select third product position
            shop = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Product")')
                ],
                timeout=5,
                intent=("选择商品位置", "Select product position"),
            ).element
            if shop:
                shop.click()
                self.driver.random_wait(3)

            # Search product
            search_products = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText')
                ],
                timeout=3,
                intent=("搜索商品", "Search products"),
            ).element
            if search_products:
                search_products.click()
                self.driver.random_wait(3)
                search_products.send_keys(self.shop_link_keywords)
                self.driver.press_keycode(AndroidKey.ENTER)
                self.driver.random_wait(9)

            # Click Add button
            add_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '(//android.view.ViewGroup[contains(@content-desc,"Add")])[1]')
                ],
                timeout=3,
                intent=("点击添加按钮", "Click Add button"),
            ).element
            if add_btn:
                add_btn.click()
                self.driver.random_wait(7)

            add_confirm = self.driver.find_image(
                templates=["add_product_btn"],
                intent=("二次确认添加按钮", "double Click Add button"),
            )
            if not add_confirm.found:
                add_confirm = self.driver.find_ocr(
                    texts=["Add product"],
                    intent=("二次确认添加按钮", "double Click Add button"),
                )
            if add_confirm.found:
                self.driver.tap_by_adb(*add_confirm.point)
                logger.info("查找到二次确认添加按钮", "find double add button")

            # Back
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(3)

            # Click add anchor button
            add_anchor_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"edit_anchor_add_button")]')
                ],
                timeout=5,
                intent=("点击添加锚点按钮", "Click add anchor button"),
            ).element
            if add_anchor_btn:
                add_anchor_btn.click()
                self.driver.random_wait(3)

            # Click Agree button
            agree_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"Agree")]')
                ],
                timeout=3,
                intent=("点击同意按钮", "Click Agree button"),
            ).element
            if agree_btn:
                agree_btn.click()

    def _set_ai_generated_content(self):
        """Set AI-generated content declaration"""
        with self.driver.step("设置AI生成内容声明", "Set AI-Generated Content Declaration"):
            more_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("More options")')
                ],
                timeout=3,
                intent=("点击更多选项", "Click More options"),
                critical=True,
            ).element
            more_btn.click()
            self.driver.random_wait(1, 2)

            ai_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("AI-generated content")')
                ],
                timeout=3,
                intent=("点击AI生成内容选项", "Click AI-generated content option"),
                critical=True,
            ).element
            ai_btn.click()
            self.driver.random_wait(1, 2)

            turn_on_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@text="Turn on"]')
                ],
                timeout=3,
                intent=("点击Turn on按钮", "Click Turn on button")
            ).element
            if turn_on_btn:
                turn_on_btn.click()
                logger.info("已开启AI生成内容声明", "AI-generated content declaration enabled")
                self.driver.random_wait(1, 2)

            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)

    def _get_post_link(self):
        """Get the published post link"""
        with self.driver.step("获取作品链接", "Get Post Link"):
            if self.is_draft:
                return
            share_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/tda'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/ta3"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share video")]')
                ],
                timeout=3,
                intent=("点击分享按钮", "Click share button")
            ).element
            if not share_btn:
                return

            share_btn.click()
            self.driver.random_wait(3)

            copy_link = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Copy link"]')
                ],
                timeout=3,
                intent=("点击复制链接", "Click copy link")
            ).element
            if not copy_link:
                return

            copy_link.click()
            self.driver.random_wait(3)

            post_link = self.driver.get_clipboard_by_scrcpy()
            logger.info(f"帖子短链接(原始): {post_link}", f"Post short link (raw): {post_link}")

            # 提取 → 短链转长链 → 唯一链（跨平台公共）；解析成功即提交互动监控
            self.source_url = fetch_new_post_link(self.driver, Platform.TIKTOK, text=post_link)
            self.driver.record(("获取作品链接", "getting post link"),
                               subject=self.text or self.content,
                               result=("已复制并解析作品链接",
                                       "Post link copied and resolved"))

    def run_flow(self):
        """Main business flow"""
        self.driver.record(("上传素材", "uploading media"),
                           subject=self.text or self.content,
                           result=(f"从 {self.folder_name} 选择 {self.images_nums} 个文件",
                                   f"Selected {self.images_nums} files from {self.folder_name}"))

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # Prepare post
        self._prepare_post()

        # Select files
        self._select_files()

        # Publish post
        self._publish_post()
        self.driver.record(("发布作品", "publishing post"),
                           subject=self.text or self.content,
                           result=(("已保存为草稿", "Saved as draft")
                                   if self.is_draft
                                   else ("已点击发布，等待上传完成",
                                         "Publish clicked, waiting for upload to finish")))

        # 检查是否正在上传
        with self.driver.step("检查是否正在上传", "Check if uploading"):
            self.driver.find_element(
                locators=[
                    (AppiumBy.ACCESSIBILITY_ID, 'Profile'),
                ],
                timeout=30,
                intent=("上传中会从提交页回到-个人主页", "Check profile button"),
                critical=True,
                recovery_attempts=2
            ).element

        # Wait for publishing
        self.driver.random_wait(300)

        # Get post link
        self._get_post_link()

        if not self.is_draft:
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

        # Clean up files
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("发帖任务完成", "Post publishing task completed")


# ==============================================================
# Program entry
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokPostPublisherParams)

    args = parser.parse_args()

    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

    device = Device(device_name=args.deviceName, adb_port=args.adbPort)
    desired_caps = {
        "platformName": "Android",
        "platformVersion": args.platformVersion,
        "deviceName": args.deviceName,
        "udid": args.deviceName,
        "automationName": "UiAutomator2",
        "appPackage": package_info[0],
        "appActivity": package_info[1],
        "noReset": True,  # 不重置 App 数据
        "fullReset": False,  # 完全重置（卸载重装）
        "forceAppLaunch": True,  # 重新启动，确保从指定 Activity 启动
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 2400,
        "skipDeviceInitialization": True,
        "skipUnlock": True,  # 跳过解锁，节省时间
        "autoGrantPermissions": True,  # 自动授权
        # "ignoreUnimportantViews": True,  # 提升性能:忽略不可见元素，没有文本、没有id和描述的空元素、纯装饰性元素、没有交互功能的元素
        "disableWindowAnimation": True,  # 禁用动画，加速操作
        "uiautomator2ServerLaunchTimeout": 300000,  # 增加超时时间
    }
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.TIKTOK.app_name, app_version="1.0.0",
                    task_name=register_task_name("TikTok 作品发布", "TikTok Post Publisher"))
    publisher = TikTokPostPublisher(
        driver=driver,
        **vars(args)
    )

    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow
    )
