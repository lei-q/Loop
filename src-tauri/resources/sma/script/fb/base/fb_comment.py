"""
Facebook Comment - 基于新框架的 Facebook 基础互动评论脚本（支持 Post / Reels）

业务逻辑参考 script/old/facebook_基础互动评论.py，Post/Reels 识别与评论区打开逻辑
参考 fb_commit_user_leads.py，适配 sma_autoui 的 Driver/TaskRunner 架构：
    - 解析 targetUrlList（换行分隔的 URL 列表）
    - 通过 ADB VIEW intent 打开每个链接
    - 识别链接类型：
        - Post:  检测 "From your messages." → 滚动后点击 Comments 按钮打开评论区
        - Reels: 检测 "Reel details" 按钮 → 点击 comments 按钮打开评论区
    - 点赞（Like）
    - 输入评论并发送（Write → Send）
    - 截图随评论记录交给任务报告（收尾统一上传）
"""
import sys
import os
import random
import subprocess
from dataclasses import dataclass, field
from typing import Optional

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.fb import FacebookLoginChecker


@dataclass
class FacebookCommentParams(BaseScriptArgs):
    """Facebook 基础互动评论脚本业务参数"""
    text: str = field(default="", metadata={"help": "评论文本（换行分隔）", "required": True})
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True,})


class FacebookComment:
    """Facebook 基础互动评论业务类"""

    # 关键结果业务列（评论类：动作/链接/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.text = parse_multiline(self.params.text)
        self.target_url_list = parse_multiline(self.params.target_url_list)

        # 状态变量
        self.used_comments = []

    # ================================================================
    #  评论文本管理
    # ================================================================
    def _get_comment_text(self) -> str:
        """获取评论文本，支持去重循环（优先选未用过的，全部用过一轮后重置）"""
        available_texts = [t for t in self.text if t.strip() and self.used_comments.count(t) < 1]

        if not available_texts:
            self.used_comments.clear()
            available_texts = [t for t in self.text if t.strip()]

        comment_text = random.choice(available_texts) if available_texts else ""
        self.used_comments.append(comment_text)
        logger.info("选择评论文本: {}", "Selected comment: {}", comment_text)
        return comment_text

    # ================================================================
    #  打开链接
    # ================================================================
    def _open_link(self, url: str):
        """通过 ADB 直接打开链接跳转到 Facebook"""
        with self.driver.step("打开链接", "Open link"):
            logger.info("打开链接: {}", "Opening link: {}", url)
            self.driver.browser.open_url_in_app(url, "com.facebook.katana",30)

    # ================================================================
    #  Post/Reels 识别与评论区导航（参考 fb_commit_user_leads.py）
    # ================================================================
    def _is_post_page(self) -> bool:
        """检测是否为 Post 页面（特征："From your messages." 文本）"""
        article_elem = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@text,"From your")]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("From your messages.")'),
            ],
            timeout=5,
            intent=("检测 Post 页面", "Detect Post page"),
            critical=False,
        ).element
        return article_elem is not None

    def _is_reels_page(self) -> bool:
        """检测是否为 Reels 页面（特征："Reel details" 按钮）"""
        details_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[@content-desc="Reel details"]'),
            ],
            timeout=5,
            intent=("检测 Reels 页面", "Detect Reels page"),
            critical=False,
        ).element
        return details_btn is not None

    def _detect_page_type(self) -> str:
        """识别链接类型：Post / Reels / Unknown"""
        with self.driver.step("识别链接类型", "Detect link type"):
            if self._is_post_page():
                logger.info("检测到 Post 页面", "Detected Post page")
                return "Post"
            if self._is_reels_page():
                logger.info("检测到 Reels 页面", "Detected Reels page")
                return "Reels"
            logger.warning("无法识别链接类型，将直接尝试评论",
                           "Cannot detect link type, will try to comment directly")
            return "Unknown"

    def _open_post_comments(self):
        """打开 Post 评论区：滚动展示评论区域后点击 Comments 按钮"""
        with self.driver.step("打开 Post 评论区", "Open Post comments"):
            for _ in range(2):
                self.driver.scroll_from_to(
                    start_x_ratio=0.5, start_y_ratio=0.8,
                    end_x_ratio=0.5, end_y_ratio=0.5,
                    duration=400,
                )
                self.driver.random_wait(3)
                comment_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Comments")]'),
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Comment")]'),
                    ],
                    timeout=8,
                    intent=("点击评论按钮", "Click comment button"),
                ).element
                if comment_btn:
                    comment_btn.click()
                    self.driver.random_wait(6)
                    return
            logger.warning("未找到 Post 评论按钮", "Post comment button not found")

    def _open_reels_comments(self):
        """打开 Reels 评论区：直接点击 comments 按钮"""
        with self.driver.step("打开 Reels 评论区", "Open Reels comments"):
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comments")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comment")]'),
                ],
                timeout=8,
                intent=("点击评论按钮", "Click comment button"),
                critical=True,
            ).element
            comment_btn.click()
            self.driver.random_wait(6)

    # ================================================================
    #  点赞 & 评论
    # ================================================================
    def _like_post(self):
        """点赞（非关键步骤，找不到按钮则跳过）"""
        like_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc, "Like")]'),
            ],
            timeout=5,
            intent=("点赞", "Like"),
            critical=False,
        ).element
        if like_btn:
            like_btn.click()
            logger.info("已点赞", "Liked")
            self.driver.random_wait(1, 2)
        else:
            logger.warning("未找到点赞按钮", "Like button not found")

    def _leave_comment(self, comment_text: str):
        """在评论区输入评论并发送"""
        with self.driver.step("发布评论", "Leave comment"):
            # 查找评论输入框
            comment_input = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.AutoCompleteTextView[contains(@content-desc,"Write a comment")]'),
                    (AppiumBy.XPATH, '//android.widget.AutoCompleteTextView[contains(@content-desc,"Write")]'),
                    (AppiumBy.XPATH, '//android.widget.EditText[contains(@content-desc,"comment")]'),
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=8,
                intent=("点击评论输入框", "Click comment input"),
                critical=True,
            ).element
            comment_input.click()
            self.driver.random_wait(2, 3)

            # 输入评论
            comment_input.send_keys(comment_text)
            logger.info("已输入评论: {}", "Comment entered: {}", comment_text[:50])
            self.driver.random_wait(2, 3)

            # 点击发送（找不到 Send 按钮时回退回车键）
            send_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Send"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Send")]'),
                ],
                timeout=5,
                intent=("点击 Send", "Click Send"),
            ).element
            if send_btn:
                send_btn.click()
            else:
                self.driver.press_keycode(AndroidKey.ENTER)
            logger.info("已发送评论", "Comment sent")
            self.driver.random_wait(5, 8)

            # 截图作为这条记录的佐证，收尾统一上传
            try:
                screenshot_b64 = self.driver.take_screenshot()
            except Exception:
                screenshot_b64 = ""
            self.driver.record(("发布评论", "leaving comment"), subject=comment_text,
                               result=("已发送", "Sent"),
                               evidence=("评论", screenshot_b64))

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """评论主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()


        # 解析 URL 列表
        target_urls = [line.strip() for line in self.target_url_list if line.strip()]
        if not target_urls:
            logger.error("未找到有效的链接", "No valid URLs found")
            self.driver.record(("解析目标", "resolving target"),
                               result=("未找到有效链接，任务提前结束",
                                       "No valid links found, task ended early"))
            return

        logger.info("共找到 {} 个有效链接", "Found {} valid URLs", len(target_urls))
        self.driver.record(("开始评论", "starting commenting"),
                           subject=(f"{len(target_urls)} 个目标作品",
                                    f"{len(target_urls)} target posts"),
                           result=("已解析目标链接", "Target links resolved"))

        for i, target_url in enumerate(target_urls):
            selected_comment = self._get_comment_text()
            logger.info("处理第 {}/{} 个链接: {}", "Processing URL {}/{}: {}", i + 1, len(target_urls), target_url)

            try:
                self._open_link(target_url)

                # 识别链接类型（Post / Reels / Unknown）
                page_type = self._detect_page_type()

                # 点赞：Post 需先小滑展示操作栏；Reels 点赞按钮在右侧栏直接可见
                if page_type == "Post":
                    self.driver.smart_swipe(direction='UP', degree='SMALL', duration=300)
                    self.driver.random_wait(2, 3)
                self._like_post()

                # 按类型打开评论区
                if page_type == "Post":
                    self._open_post_comments()
                elif page_type == "Reels":
                    self._open_reels_comments()

                # 发布评论
                self._leave_comment(selected_comment)
                self.driver.record(("发送评论", "sending comment"), subject=selected_comment,
                                   result=("评论已提交", "Comment submitted"))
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

                # 关闭评论区
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 3)

                logger.info("链接处理成功", "URL processed successfully")
            except Exception as e:
                logger.error("链接处理失败: {}", "URL processing failed: {}", e)
                self.driver.record(("处理作品", "processing post"),
                                   subject=(f"第 {i + 1} 个目标作品",
                                            f"target post #{i + 1}"),
                                   result=(f"处理失败：{e}", f"Failed: {e}"))

        logger.info("所有链接处理完成", "All URLs processed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookCommentParams)

    args = parser.parse_args()

    package_info = (Platform.FB.package, Platform.FB.activity)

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
        "forceAppLaunch": False,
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
        app_name=Platform.FB.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Facebook 作品评论", "Facebook Comment"),
    )

    commenter = FacebookComment(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=commenter.run_flow,
    )
