"""
TikTok Video Comment - Basic Interaction

Features:
    - Open video via URL
    - Auto like and favorite video
    - Enter comment section and post comment
    - Support multiple comment templates with rotation
"""
import sys
import os
import random
from dataclasses import dataclass, field
from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLoginChecker


@dataclass
class TikTokVideoCommentParams(BaseScriptArgs):
    """TikTok 视频评论脚本业务参数"""
    comment_list: str = field(default="", metadata={"help": "评论模板（换行分隔）"})
    target_url_list: str = field(default="", metadata={"help": "目标视频链接（换行分隔）", "required": True})
    max_repeat: int = field(default=1, metadata={"help": "每条评论最大重复次数"})
    images_nums: int = field(default=0, metadata={"help": "图片数量（保留参数）"})
    folder_name: str = field(default="Movies", metadata={"help": "文件夹名（保留参数）"})
    file: str = field(default="", metadata={"help": "素材文件信息（保留参数）"})


class TikTokVideoComment:
    """Business class: TikTok video basic interaction and commenting"""

    # 关键结果业务列（评论类：动作/链接/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver,  **kwargs):
        self.params = build_params(TikTokVideoCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        # Business parameters
        self.comment_list = parse_multiline(self.params.comment_list)
        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.max_repeat = self.params.max_repeat

        # State variables
        self.used_comments = []  # Track used comments

    def _leave_comment(self, selected_comment: str):
        """Enter comment section and post comment
        
        Args:
            selected_comment: Comment text to post
        """
        with self.driver.step("收藏视频", "Favorite Video"):
            # Try to favorite
            coll_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/guh"]'),
                    (AppiumBy.XPATH,
                     '//android.widget.Button[contains(@content-desc,"Add or remove this video from Favorites")]')
                ],
                timeout=5,
                intent=("点击收藏按钮", "Click favorite button"),
            ).element

            if coll_button:
                coll_button.click()
                self.driver.random_wait(3, 5)
                logger.info("收藏成功", "Favorited successfully")

        with self.driver.step("点赞视频", "Like Video"):
            # Like by double tap
            self.driver.random_wait(1, 3)
            center_x = int(self.driver.screen_width // 2)
            center_y = int(self.driver.screen_height // 2)
            self.driver.tap_by_adb(center_x, center_y, n_clicks=2)
            self.driver.random_wait(1, 3)
            logger.info("点赞成功", "Liked successfully")
            self.driver.random_wait(2, 5)

        with self.driver.step("发表评论", "Post Comment"):
            # Find and click comment button
            comment_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId("com.zhiliaoapp.musically:id/dts")'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comments")]')
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
                critical=True,
            ).element

            comment_button.click()
            logger.info("成功点击评论按钮", "Successfully clicked comment button")
            self.driver.random_wait(2)

            # Find comment input box
            comment_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/dpj"]'),
                    (AppiumBy.XPATH, '//android.widget.EditText')
                ],
                timeout=5,
                intent=("点击评论输入框", "Click comment input box"),
                critical=True,
            ).element

            comment_edit.click()
            self.driver.random_wait(2)

            if self.images_nums >= 1:
                with self.driver.step('选择评论图片', 'Select comment image'):
                    upload_button = self.driver.find_element(
                        locators=[
                            (AppiumBy.ID, 'com.zhiliaoapp.musically:id/k61')
                        ],
                        intent=("点击上传图片", "Click upload image"),
                        critical=True
                    ).element
                    upload_button.click()
                    self.driver.random_wait(2)
                    self.driver.find_element(
                        locators=[
                            (AppiumBy.ACCESSIBILITY_ID, 'Down')
                        ],
                        intent=("切换文件夹", "Switch folder"),
                        critical=True
                    ).element.click()
                    self.driver.random_wait(2)
                    self.driver.find_element(
                        locators=[
                            (AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")')
                        ],
                        intent=(f"选择{self.folder_name}文件夹", f"Select {self.folder_name} folder"),
                        critical=True
                    ).element.click()
                    self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//android.widget.GridView/android.widget.FrameLayout')
                        ],
                        intent=("选择第一张图片", "Select first image"),
                        critical=True
                    ).element.click()

            if selected_comment:
                comment_edit = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/dpj"]'),
                        (AppiumBy.XPATH, '//android.widget.EditText')
                    ],
                    timeout=5,
                    intent=("输入评论内容", "Input comment text"),
                    critical=True,
                ).element

                comment_edit.send_keys(selected_comment)
                self.driver.random_wait(2)

            # Find submit button
            submit_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId("com.zhiliaoapp.musically:id/ccq")'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId("com.zhiliaoapp.musically:id/cnp")')
                ],
                timeout=5,
                intent=("点击发送按钮", "Click submit button"),
                critical=True,
            ).element

            submit_button.click()
            self.driver.random_wait(10)

            self.driver.record(("提交评论", "submitting comment"),
                               subject=selected_comment[:40],
                               result=("已发送", "Sent"),
                               evidence=(f"评论_{selected_comment[:10]}",
                                         self.driver.take_screenshot()))

    def _get_comment_text(self) -> str:
        """Get comment text with repetition control
        
        Returns:
            Selected comment text
        """
        if self.comment_list == "" and self.comment_list:
            return ""
        available_texts = [t for t in self.comment_list if
                           self.used_comments.count(t) < self.max_repeat]

        if not available_texts:

            return None

        comment_text = random.choice(available_texts)
        self.used_comments.append(comment_text)

        logger.info("选择评论文本：{}, 该文本已使用次数：{}",
                    "Selected comment: {}, used count: {}",
                    comment_text, self.used_comments.count(comment_text))

        return comment_text

    def _process_single_url(self, target_url: str, selected_comment: str):
        """Process single URL video comment
        
        Args:
            target_url: Video URL
            selected_comment: Selected comment text
        """
        # Open link via ADB direct launch
        with self.driver.step("打开视频链接", "Open Video Link"):
            self.driver.browser.open_url_in_app(
                target_url, "com.zhiliaoapp.musically", wait_seconds=12
            )

        # Tap center to interact
        center_x = int(self.driver.screen_width // 2)
        center_y = int(self.driver.screen_height // 2)
        self.driver.tap(center_x, center_y)
        self.driver.random_wait(8, 15)

        # Leave comment
        self._leave_comment(selected_comment)
        self.driver.random_wait(5)

    def run_flow(self):
        """Main business flow"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # Parse URL list
        with self.driver.step("解析目标URL列表", "Parse Target URL List"):
            url_lines = self.target_url_list
            target_urls = url_lines

            if not target_urls:
                raise Exception("目标 URL 列表为空 / Target URL list is empty")

            logger.info("共找到 {} 个有效链接", "Found {} valid URLs", len(target_urls))

        self.driver.record(("视频评论", "commenting on video"),
                          subject=(f"{len(target_urls)} 个链接",
                                   f"{len(target_urls)} links"),
                          result=("开始逐个打开视频并发表评论",
                                  "Started opening videos and commenting one by one"))

        # Process each URL
        with self.driver.step("处理视频链接", "Process Video URLs"):
            for i, target_url in enumerate(target_urls):
                # Get comment text
                selected_comment = self._get_comment_text()
                if not selected_comment:
                    logger.warning("没有更多可用评论，任务结束 / No more available comments, task ended")
                    self.driver.record(("视频评论", "commenting on video"),
                                       result=("没有更多可用评论，提前结束",
                                               "No more available comments, ended early"))
                    break
                logger.info("准备评论内容：{}", "Preparing comment: {}", selected_comment)
                logger.info("开始处理第 {}/{} 个链接：{}",
                            "Processing URL {}/{}: {}",
                            i + 1, len(target_urls), target_url)

                # Retry logic
                retry_count = 0
                max_retry_per_url = 2

                while retry_count <= max_retry_per_url:
                    try:
                        self._process_single_url(target_url, selected_comment)
                        logger.info("链接 {} 处理成功", "URL {} processed successfully", target_url)
                        self.driver.record(("发表评论", "sending comment"),
                                           subject=selected_comment,
                                           result=("已发送", "Sent"))
                        try:
                            kr = self.driver.key_result
                            if not getattr(self, "_key_result_registered", False):
                                kr.register_fields(self.KEY_RESULT_FIELDS)
                                self._key_result_registered = True
                            kr.configure(account_id=self.account_id, action="comment")
                            kr.add(action="comment", source_url=target_url,
                                   comment_text=selected_comment, result="已发送评论")
                        except Exception as e:
                            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
                        break
                    except Exception as e:
                        retry_count += 1
                        if retry_count <= max_retry_per_url:
                            logger.warning("链接 {} 处理失败，第 {} 次重试：{}",
                                           "URL {} failed, retry {}/{}: {}",
                                           target_url, retry_count, max_retry_per_url, e)
                            self.driver.random_wait(3)
                        else:
                            logger.error("链接 {} 处理失败，已达到最大重试次数 ({})",
                                         "URL {} failed, max retries reached ({})",
                                         target_url, max_retry_per_url)
                            raise e

        self.driver.record(("完成视频评论", "finishing video comment"),
                           result=(f"共处理 {len(target_urls)} 个链接",
                                   f"Processed {len(target_urls)} links"))

        logger.info("=" * 60)
        logger.info("所有链接处理完成", "All URLs processed successfully")
        logger.info("=" * 60)


# ==============================================================
# Program entry point: Assemble engine and run business class
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokVideoCommentParams)

    args = parser.parse_args()


    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

    # 1. Initialize environment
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
                    app_name=Platform.TIKTOK.app_name, app_version="1.0.0", task_name=register_task_name("TikTok 视频评论", "TikTok Video Comment"))

    # 2. Instantiate business class
    comment_bot = TikTokVideoComment(
        driver=driver,
        **vars(args)
    )

    # 3. Run with robust engine
    TaskRunner(driver=driver).run(
        task_func=comment_bot.run_flow
    )
