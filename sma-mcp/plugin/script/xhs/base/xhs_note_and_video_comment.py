"""
小红书 基础互动评论脚本 - 在笔记/视频下点赞、收藏、评论

Features:
    - 通过浏览器打开链接跳转到小红书笔记/视频
    - 自动识别图文/视频内容
    - 点赞、收藏、评论（支持图片评论）
    - 支持多个链接批量处理
"""
import sys
import os
import random
from dataclasses import dataclass, field
from typing import Optional

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import extract_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.xhs import XHSLoginChecker


@dataclass
class XHSVideoCommentParams(BaseScriptArgs):
    """小红书基础互动评论脚本业务参数"""
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True, })
    comment_list: str = field(default="", metadata={"help": "评论内容，换行分隔多条", "required": True})
    file: Optional[str] = field(default=None, metadata={"help": "图片评论文件"})


class XHSVideoComment:
    """业务类：小红书基础互动评论（点赞、收藏、评论）"""

    # 关键结果业务列（评论类：动作/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSVideoCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url_list_text = parse_multiline(self.params.target_url_list)
        self.comment_list = parse_multiline(self.params.comment_list)
        self.file = self.params.file
        self.folder_name = "Movies"

        # 状态变量（统一统计口径）
        self.used_comments = []
        self.comment_count = 0

    def _get_comment_text(self):
        """获取评论文本（避免过度重复）"""
        comment_list = self.comment_list
        if not comment_list:
            return None

        available = [t for t in comment_list if self.used_comments.count(t) < 2]
        if not available:
            # self.used_comments.clear()
            # available = texts
            return None

        comment = random.choice(available)
        self.used_comments.append(comment)
        return comment

    def _open_link(self, url):
        """通过 ADB 直接打开链接跳转到小红书"""
        with self.driver.step("打开链接", "Open Link"):
            self.driver.browser.open_url(url)
            self.driver.random_wait(8, 12)

            open_btn = self.driver.find_element(
                locators=[

                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "打开")]'),
                    (AppiumBy.XPATH,
                     '//android.widget.Button[@resource-id="com.android.chrome:id/message_primary_button"]'),
                ],
                timeout=10,
                intent=("点击在小红书打开", "Click open in XHS"),
            ).element
            if open_btn:
                open_btn.click()
                self.driver.random_wait(3)
                logger.info("已点击在小红书打开", "Clicked open in XHS")

    def _scroll_to_comment_section(self):
        """滚动到评论区域"""
        with self.driver.step("滚动到评论区域", "Scroll to comment section"):
            keywords = ["评论", "说出你的想法"]
            keyword_conditions = " or ".join([f"contains(@text, '{kw}')" for kw in keywords])

            for _ in range(10):
                elem = self.driver.find_element(
                    locators=[(AppiumBy.XPATH,
                               f'//android.widget.TextView[({keyword_conditions})]')],
                    timeout=3,
                    intent=("查找评论区域", "Find comment section"),
                ).element
                if elem:
                    self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                    break
                self.driver.random_wait(2)
                self.driver.smart_swipe(direction='UP', degree='MIDDLE')

    def _try_like_and_collect(self):
        """尝试点赞和收藏"""
        # 点赞（双击屏幕中心）
        with self.driver.step("进行点赞操作", "Perform like action"):
            self.driver.random_wait(1, 3)
            # jitter=10 让双击落点在屏幕中心 ±10px 内随机，避免固定坐标被风控识别
            self.driver.tap_by_adb(self.driver.screen_width // 2, self.driver.screen_height // 2,
                                   n_clicks=2, jitter=10)
            self.driver.random_wait(1, 3)
            logger.info("点赞完成", "Liked")
        # 收藏
        with self.driver.step("进行收藏操作", "Perform collect action"):
            collect_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.LinearLayout[contains(@content-desc, "收藏")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc, "收藏")]'),
                ],
                timeout=3,
                intent=("点击收藏", "Click collect"),
            ).element
            if collect_btn:
                collect_btn.click()
                self.driver.random_wait(1, 3)
                logger.info("收藏完成", "Collected")

    def _leave_comment_video(self, comment_text, like_collect: bool = True):
        """在视频页面评论

        Args:
            like_collect: 是否先点赞 + 收藏；False 表示只发评论
        """
        # 尝试暂停视频

        self.driver.random_wait(1, 3)

        # 点赞和收藏
        if like_collect:
            self._try_like_and_collect()
        with self.driver.step("进行视频评论操作", "Perform video comment actions"):
            # 点击评论按钮
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc, "评论")]'),
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
            ).element
            if comment_btn:
                comment_btn.click()
            self.driver.random_wait(3)

            # 输入评论
            input_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入评论", "Type comment"),
                critical=True,
            ).element
            input_elem.click()
            self.driver.random_wait(2)
            input_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入评论", "Type comment"),
                critical=True,
            ).element
            input_elem.send_keys(str(comment_text))
            self.driver.random_wait(2)

            # 图片评论（如果有文件参数）
            if self.file:
                with self.driver.step("进行图片评论操作,上传评论表情图",
                                      "Perform image comment actions, upload comment emoji"):
                    image_view = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '(//android.widget.ImageView)[2]'),
                        ],
                        timeout=3,
                        intent=("点击图片按钮", "Click image button"),
                    ).element
                    if image_view:
                        image_view.click()
                        self.driver.random_wait(2, 3)

                        all_btn = self.driver.find_element(
                            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("全部")')],
                            timeout=3,
                            intent=("选择全部", "Select all"),
                        ).element
                        if all_btn:
                            all_btn.click()
                            self.driver.random_wait(2, 3)

                        folder_btn = self.driver.find_element(
                            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")')],
                            timeout=3,
                            intent=("选择文件夹", "Select folder"),
                        ).element
                        if folder_btn:
                            folder_btn.click()
                            self.driver.random_wait(2, 3)

                        first_image = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH,
                                 '(//android.widget.FrameLayout[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[4]'),
                            ],
                            timeout=3,
                            intent=("选择第一张图片", "Select first image"),
                        ).element
                        if first_image:
                            first_image.click()
                            self.driver.random_wait(2, 3)

                        completion_btn = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"完成")]'),
                            ],
                            timeout=3,
                            intent=("点击完成按钮", "Click completion button"),
                        ).element
                        if completion_btn:
                            completion_btn.click()
                            self.driver.random_wait(2, 3)

            # 发送
            send_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="发送"]'),
                ],
                timeout=5,
                intent=("点击发送", "Click send"),
                critical=True,
            ).element
            send_btn.click()
            logger.info("视频评论成功: {}", "Video comment sent: {}", comment_text)

    def _leave_comment_article(self, comment_text, like_collect: bool = True):
        """在图文笔记页面评论

        Args:
            like_collect: 是否先点赞 + 收藏；False 表示只发评论
        """
        logger.info("进入图文笔记页面", "In article page")
        self.driver.random_wait(1, 3)

        # 点赞和收藏
        if like_collect:
            self._try_like_and_collect()

        # 滚动到评论区
        self._scroll_to_comment_section()
        with self.driver.step("进行图文评论操作", "Perform article comment actions"):
            # 点击评论输入框
            comment_input = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@content-desc="评论框"]'),
                ],
                timeout=5,
                intent=("点击评论输入框", "Click comment input"),
                critical=True,
            ).element
            comment_input.click()
            self.driver.random_wait(2, 3)

            # 输入评论
            input_box = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入评论", "Type comment"),
                critical=True,
            ).element
            input_box.send_keys(comment_text)
            self.driver.random_wait(1)

            # 图片评论（如果有文件参数）
            if self.file:
                with self.driver.step("进行图片评论操作,上传评论表情图",
                                      "Perform image comment actions, upload comment emoji"):
                    image_view = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '(//android.widget.ImageView)[2]'),
                        ],
                        timeout=3,
                        intent=("点击图片按钮", "Click image button"),
                    ).element
                    if image_view:
                        image_view.click()
                        self.driver.random_wait(2, 3)

                        all_btn = self.driver.find_element(
                            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("全部")')],
                            timeout=3,
                            intent=("选择全部", "Select all"),
                        ).element
                        if all_btn:
                            all_btn.click()
                            self.driver.random_wait(2, 3)

                        folder_btn = self.driver.find_element(
                            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")')],
                            timeout=3,
                            intent=("选择文件夹", "Select folder"),
                        ).element
                        if folder_btn:
                            folder_btn.click()
                            self.driver.random_wait(2, 3)

                        first_image = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH,
                                 '(//android.widget.FrameLayout[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[4]'),
                            ],
                            timeout=3,
                            intent=("选择第一张图片", "Select first image"),
                        ).element
                        if first_image:
                            first_image.click()
                            self.driver.random_wait(2, 3)

                        completion_btn = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"完成")]'),
                            ],
                            timeout=3,
                            intent=("点击完成按钮", "Click completion button"),
                        ).element
                        if completion_btn:
                            completion_btn.click()
                            self.driver.random_wait(2, 3)

            # 发送
            send_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="发送"]'),
                ],
                timeout=5,
                intent=("点击发送", "Click send"),
                critical=True,
            ).element
            send_btn.click()
        logger.info("图文评论成功: {}", "Article comment sent: {}", comment_text)

    def interact_current_note(self, comment_text: str = "", like_collect: bool = True):
        """在当前已打开的笔记/视频上执行评论（默认同时点赞 + 收藏）。

        供其它脚本（如文章搜索）复用的入口：不负责打开链接，
        只对当前页面做互动。不传 comment_text 时从评论池里取一条。

        Args:
            comment_text: 指定评论内容；为空则从评论池取
            like_collect: 是否先点赞 + 收藏；False 表示只发评论

        Returns:
            实际发送的评论文本；无可用评论内容时返回 None。
        """
        text = (comment_text or "").strip() or self._get_comment_text()
        if not text:
            logger.error("没有可用的评论文本", "No comment text available")
            return None
        self._leave_comment(text, like_collect=like_collect)
        return text

    def _leave_comment(self, comment_text, like_collect: bool = True):
        """在笔记页面评论（自动判断图文/视频）

        Args:
            like_collect: 是否先点赞 + 收藏；False 表示只发评论
        """
        with self.driver.step(f"发送评论: {comment_text}", f"Send comment: {comment_text}"):

            # 尝试检测视频页面
            is_video = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]'),
                ],
                timeout=3,
                intent=("检测视频页面", "Detect video page"),
            ).element
            if is_video:
                self._leave_comment_video(comment_text, like_collect=like_collect)
            else:
                logger.info("可能是图文笔记，尝试图文评论", "May be article, trying article comment")
                self._leave_comment_article(comment_text, like_collect=like_collect)

            self.comment_count += 1
            try:
                screenshot_b64 = self.driver.take_screenshot()
            except Exception as e:
                logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                screenshot_b64 = ""
            self.driver.record(("提交评论", "submitting comment"), subject=comment_text,
                               result=("已发送评论", "Comment sent"),
                               evidence=(f"评论_{comment_text}", screenshot_b64))
            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="comment")
                kr.add(action="comment", comment_text=comment_text, result="已发送评论")
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
            self.driver.random_wait(5)

    def _process_single_url(self, url):
        """处理单个链接"""
        with self.driver.step(f"处理链接: {url}", f"Process URL: {url}"):
            comment = self._get_comment_text()
            if not comment:
                logger.error("没有可用的评论文本", "No comment text available")
                return

            # 打开链接
            try:
                self._open_link(url)
            except Exception as e:
                logger.warning("打开链接出现问题: {}", "Link opening issue: {}", e)

            self.driver.random_wait(1)

            # 发送评论
            self._leave_comment(comment)
            self.driver.random_wait(3, 5)

    def run_flow(self):
        """主业务流"""

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()


        # 解析链接列表
        url_lines = self.target_url_list_text
        target_urls = []
        for line in url_lines:
            extracted = extract_url(line, platform=Platform.XHS)
            if extracted:
                target_urls.append(extracted)

        if not target_urls:
            logger.error("未找到有效链接", "No valid URLs found")
            return

        logger.info("共找到 {} 个有效链接", "Found {} valid URLs", len(target_urls))
        self.driver.record(("开始互动评论", "starting interactive comment"),
                           result=("共 %d 个链接待处理" % len(target_urls),
                                   "%d links to process" % len(target_urls)))

        # 逐个处理链接
        for i, url in enumerate(target_urls):
            logger.info("处理第 {}/{} 个链接", "Processing {}/{}", i + 1, len(target_urls))
            max_retries = 2
            for attempt in range(max_retries + 1):
                try:
                    self._process_single_url(url)
                    break
                except Exception as e:
                    if attempt < max_retries:
                        logger.warning("处理失败，第 {} 次重试: {}", "Retry {}: {}", attempt + 1, e)
                        self.driver.random_wait(3)
                    else:
                        logger.error("处理链接最终失败: {}", "Final failure: {}", e)
                        self.driver.record(("处理链接", "processing link"),
                                           result=("最终失败：%s" % str(e)[:60],
                                                   "Failed after retries: %s" % str(e)[:60]))

        self.driver.record(("完成互动评论", "finishing interactive comment"),
                           result=("共评论 %d 条" % self.comment_count,
                                   "%d comments posted" % self.comment_count))
        logger.info("所有链接处理完成", "All URLs processed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSVideoCommentParams)

    args = parser.parse_args()

    package_info = (Platform.XHS.package, Platform.XHS.activity)

    # 1. 初始化环境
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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书笔记互动评论", "XHS Video Comment"))

    # 2. 实例化业务类
    commenter = XHSVideoComment(driver=driver, **vars(args))

    # 3. 交给健壮的引擎运行
    TaskRunner(driver=driver).run(
        task_func=commenter.run_flow
    )
