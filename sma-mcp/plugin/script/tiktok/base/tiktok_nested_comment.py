"""
TikTok Nested Comment - Reply to nested comments (楼中楼) on TikTok videos
Converted from old script: 楼中楼_TK.py
"""
import sys
import os
import random
from dataclasses import dataclass, field
from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLoginChecker


@dataclass
class TikTokNestedCommentParams(BaseScriptArgs):
    """TikTok 楼中楼评论脚本业务参数"""
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True})
    comment_list: str = field(default="", metadata={"help": "二级评论内容（换行分隔）"})
    comment_match_keywords: str = field(default="", metadata={"help": "评论匹配关键词（换行分隔）"})
    comment_max_retries: int = field(default=0, metadata={"help": "最大重试次数", })
    max_reply_count: int = field(default=0, metadata={"help": "最大评论次数"})


class TikTokNestedComment:
    """Business class: TikTok nested comment reply (楼中楼)"""

    # 关键结果业务列（评论类：动作/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokNestedCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)

        # Parse parameters
        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.comment_list = parse_multiline(self.params.comment_list)
        self.comment_match_keywords_list = parse_multiline(self.params.comment_match_keywords)
        self.comment_max_retries = self.params.comment_max_retries
        self.max_reply_count = self.params.max_reply_count

        self.competition_commited_text = []
        self.reply_count = 0

    def _open_link(self, url: str):
        """Open link via ADB direct launch"""
        with self.driver.step(f"打开链接: {url[:50]}...", f"Open Link: {url[:50]}..."):
            self.driver.browser.open_url_in_app(
                url, "com.zhiliaoapp.musically", wait_seconds=20
            )
            self.driver.tap(self.driver.screen_width // 2, self.driver.screen_height // 2)
            self.driver.random_wait(8, 15)

    def _enter_comment_section(self):
        """Enter comment section"""
        with self.driver.step("进入评论区", "Enter Comment Section"):
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comments")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comment")]')
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
                critical=True
            ).element
            comment_btn.click()
            self.driver.random_wait(3)

    def _expand_replies(self):
        """Expand all reply threads"""
        with self.driver.step("展开回复", "Expand Replies"):
            reply_buttons = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"replies")]')
                ],
                timeout=5,
                intent=("查找展开回复按钮", "Find expand reply buttons")
            ).elements

            if not reply_buttons:
                reply_buttons = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.Button[@resource-id="com.zhiliaoapp.musically:id/y3c" and contains(@text,"View")]')
                    ],
                    timeout=5,
                    intent=("查找展开回复数按钮", "Find expand reply buttons")
                ).elements

            if reply_buttons:
                logger.info(f"找到{len(reply_buttons)}个展开回复按钮",
                            f"Found {len(reply_buttons)} expand reply buttons")
                for btn in reply_buttons:
                    try:
                        btn.click()
                        self.driver.random_wait(1, 2)
                    except:
                        continue

    def _scan_and_reply(self):
        """Scan comments and reply to those containing keywords"""
        with self.driver.step("扫描并回复评论", "Scan and Reply Comments"):
            scroll_count = 0

            while scroll_count < 5:
                scroll_count += 1
                logger.info(f"扫描第{scroll_count}屏评论", f"Scanning comment screen #{scroll_count}")

                # Expand replies
                self._expand_replies()

                # Find comment section
                comment_section = self.driver.find_element(
                    locators=[
                        (AppiumBy.ID, 'com.zhiliaoapp.musically:id/raa'),
                        (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.RecyclerView')
                    ],
                    timeout=5,
                    intent=("查找评论区", "Find comment section")
                ).element

                if not comment_section:
                    logger.warning("未检测到评论区", "Comment section not detected")
                    break

                # Find all text views
                try:
                    text_views = comment_section.find_elements(AppiumBy.CLASS_NAME, "android.widget.TextView")
                except:
                    logger.warning("未找到TextView", "TextView not found")
                    break

                logger.info(f"找到{len(text_views)}个TextView元素", f"Found {len(text_views)} TextView elements")

                # Check each text view for keywords
                for index, tv in enumerate(text_views):
                    try:
                        text = tv.text.lower()
                    except:
                        continue

                    logger.info(f"检查第{index}个TextView元素", f"Checking TextView element #{index}")
                    logger.info(f"TextView内容: {text}", f"TextView Content: {text}")

                    if text and any(kw.lower() in text for kw in self.comment_match_keywords_list):
                        if text not in self.competition_commited_text:
                            # Check max reply count
                            if 0 < self.max_reply_count <= self.reply_count:
                                logger.info(f"已达到最大回复次数{self.max_reply_count}",
                                            f"Reached max reply count {self.max_reply_count}")
                                return

                            # Reply to this comment
                            self._reply_to_comment(tv, text)
                            self.competition_commited_text.append(text)
                            self.reply_count += 1
                            logger.info(f"已回复{self.reply_count}次", f"Replied {self.reply_count} times")
                    else:
                        logger.info(f"未找到关键字", f"Keyword not found")

                # Swipe up
                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
                self.driver.random_wait(2)

    def _reply_to_comment(self, text_view, comment_text: str):
        """Reply to a specific comment"""
        with self.driver.step(f"回复评论: {comment_text[:20]}...", f"Reply to comment: {comment_text[:20]}..."):
            try:
                # Click the comment to reply
                text_view.click()
                self.driver.random_wait(2)

                # Select reply text
                if self.comment_list:
                    reply_text = random.choice(self.comment_list)
                else:
                    reply_text = "私我"

                # Find input box
                input_box = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, "android.widget.EditText"),
                        (AppiumBy.ANDROID_UIAUTOMATOR,
                         'new UiSelector().resourceId("com.zhiliaoapp.musically:id/ccq")'),
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/cnp")')
                    ],
                    timeout=5,
                    intent=("查找评论输入框", "Find comment input box")
                ).element

                if not input_box:
                    logger.info("未找到输入框，可能是头像包含关键字",
                                "Input box not found, may be avatar contains keyword")
                    self.driver.press_keycode(AndroidKey.BACK)
                    return

                input_box.send_keys(reply_text)
                self.driver.random_wait(1)

                # Click send button
                send_btn = self.driver.find_element(
                    locators=[
                        (
                            AppiumBy.ANDROID_UIAUTOMATOR,
                            'new UiSelector().resourceId("com.zhiliaoapp.musically:id/ccq")'),
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/cnp")')
                    ],
                    timeout=5,
                    intent=("点击发送按钮", "Click send button"),
                    critical=True
                ).element
                send_btn.click()
                self.driver.random_wait(2)

                logger.info("评论成功！", "Comment posted successfully!")
                # 截图作为这条记录的佐证，收尾统一上传
                try:
                    screenshot_b64 = self.driver.take_screenshot()
                except Exception as e:
                    logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                    screenshot_b64 = ""
                self.driver.record(("提交评论", "submitting comment"), subject=comment_text,
                                   result=("已发送", "Sent"),
                                   evidence=(f"评论_{comment_text}", screenshot_b64))
                try:
                    kr = self.driver.key_result
                    if not getattr(self, "_key_result_registered", False):
                        kr.register_fields(self.KEY_RESULT_FIELDS)
                        self._key_result_registered = True
                    kr.configure(account_id=self.account_id, action="comment")
                    kr.add(action="comment", comment_text=reply_text, result="已发送评论")
                except Exception as e:
                    logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

            except Exception as e:
                logger.error("评论失败: {}", "Comment failed: {}", str(e))

    def run_flow(self):
        """Main business flow"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        if not self.target_url_list:
            logger.error("未提供目标URL列表", "No target URL list provided")
            return

        logger.info(f"共{len(self.target_url_list)}个视频需要处理",
                    f"Total {len(self.target_url_list)} videos to process")
        self.driver.record(("处理视频评论", "processing video comments"),
                           subject=(f"{len(self.target_url_list)} 个视频",
                                    f"{len(self.target_url_list)} videos"),
                           result=("开始逐个打开视频并回复二级评论",
                                   "Started opening videos and replying to nested comments"))

        # Process each URL
        for i, target_url in enumerate(self.target_url_list, 1):
            with self.driver.step(f"处理第{i}/{len(self.target_url_list)}个视频",
                                  f"Processing video {i}/{len(self.target_url_list)}"):
                try:
                    self._open_link(target_url)

                    # Enter comment section
                    self._enter_comment_section()

                    # Scan and reply
                    self._scan_and_reply()
                    self.driver.record(("回复评论", "replying to comment"), subject=target_url,
                                       result=(f"已处理，累计回复 {self.reply_count} 次",
                                               f"Done, {self.reply_count} replies in total"))

                    # Go back
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(2)

                except Exception as e:
                    logger.error("处理视频失败: {}", "Video processing failed: {}", str(e))
                    self.driver.record(("处理视频评论", "processing video comments"),
                                       subject=target_url,
                                       result=(f"处理失败已跳过：{str(e)[:40]}",
                                               f"Failed and skipped: {str(e)[:40]}"))
                    continue

        self.driver.record(("完成二级评论", "finishing nested comment"),
                           result=(f"共回复 {self.reply_count} 次",
                                   f"{self.reply_count} replies in total"))

        logger.info(f"全部任务完成，共回复{self.reply_count}次",
                    f"All tasks completed, total {self.reply_count} replies")


# ==============================================================
# Program entry
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokNestedCommentParams)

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

    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps,
                    app_name=Platform.TIKTOK.app_name, app_version="1.0.0",
                    task_name=register_task_name("TikTok 二级评论", "TikTok Nested Comment"))

    nested = TikTokNestedComment(
        driver=driver,
        **vars(args)
    )

    TaskRunner(driver=driver).run(
        task_func=nested.run_flow
    )
