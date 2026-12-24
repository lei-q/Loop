"""
Instagram Comment - 基于新框架的 Instagram Post/Reel 基础互动评论脚本

业务逻辑参考 script/old/ins_post_reel_基础互动评论.py，适配 sma_autoui 的 Driver/TaskRunner 架构：
    - 解析 targetUrlList（换行分隔的 URL 列表）
    - 通过 ADB VIEW intent 打开每个链接
    - 处理 "Open Instagram" 弹窗
    - 判断是否 Reel（区分评论交互方式）
    - 双击屏幕中央点赞
    - 点击评论按钮 → 输入评论 → 提交
    - 截图随评论记录一起交给任务报告（收尾统一上传）
"""
import sys
import os
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.ins import INSLoginChecker


@dataclass
class INSRealPostCommentParams(BaseScriptArgs):
    """Instagram Post/Reel 基础互动评论脚本业务参数"""
    comment_list: str = field(default="", metadata={"help": "评论文本（换行分隔）", "required": True})
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True,})


class INSRealPostComment:
    """业务类：Instagram Post/Reel 基础互动评论"""

    # 关键结果业务列（评论类：动作/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, job_id=None, **kwargs):
        self.params = build_params(INSRealPostCommentParams, kwargs)
        self.driver = driver
        self.job_id = job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = INSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.comment_list = parse_multiline(self.params.comment_list)
        self.target_url_list = parse_multiline(self.params.target_url_list)

        # 状态变量
        self.used_comments = []

    # ================================================================
    #  评论文本管理
    # ================================================================
    def _get_comment_text(self) -> str:
        """获取评论文本，支持去重循环"""
        available_texts = [t for t in self.comment_list if self.used_comments.count(t) < 1]

        if not available_texts:
            self.used_comments.clear()
            available_texts =  self.comment_list

        comment_text = random.choice(available_texts) if available_texts else ""
        self.used_comments.append(comment_text)
        logger.info("选择评论文本: {}", "Selected comment: {}", comment_text)
        return comment_text

    # ================================================================
    #  打开链接
    # ================================================================
    def _open_link(self, url: str):
        """通过 ADB 直接打开链接跳转到 Instagram"""
        with self.driver.step("打开链接", "Open link"):
            logger.info("打开链接: {}", "Opening link: {}", url)
            self.driver.browser.open_url_in_app(url, "com.instagram.android")

    # ================================================================
    #  点赞
    # ================================================================
    def _double_tap_like(self):
        """双击屏幕中央点赞"""
        try:
            # jitter=15 让双击落点在屏幕中心 ±15px 内随机，避免固定坐标被风控识别
            self.driver.tap_by_adb(int(self.driver.screen_width * 0.5),
                                   int(self.driver.screen_height * 0.5),
                                   n_clicks=2, jitter=15)
            self.driver.random_wait(2, 3)
            logger.info("双击点赞成功", "Double-tap liked")
        except Exception as e:
            logger.warning("点赞失败: {}", "Like failed: {}", e)

    # ================================================================
    #  评论
    # ================================================================
    def _leave_comment(self, comment_text: str, is_reel: bool):
        """执行评论操作"""
        with self.driver.step("发表评论", "Leave comment"):
            # 点击评论按钮
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Comment"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Comment"]'),
                ],
                timeout=5,
                intent=("点击评论按钮", "Click Comment button"),
                critical=True,
            ).element
            comment_btn.click()
            logger.info("已点击评论按钮", "Clicked Comment button")
            self.driver.random_wait(2, 3)

            # Reel 场景需要先点击文本框激活
            if is_reel:
                reel_input = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.Button[@resource-id='
                         '"com.instagram.android:id/comment_composer_text_view"]'),
                    ],
                    timeout=5,
                    intent=("点击 Reel 评论输入框", "Click Reel comment input"),
                    critical=False,
                ).element
                if reel_input:
                    reel_input.click()
                    self.driver.random_wait(2, 3)

            # 找到评论输入框
            comment_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.AutoCompleteTextView[@resource-id='
                     '"com.instagram.android:id/layout_comment_thread_edittext"]'),
                ],
                timeout=5,
                intent=("查找评论输入框", "Find comment input"),
                critical=True,
            ).element
            comment_edit.send_keys(comment_text)
            logger.info("已输入评论: {}", "Comment entered: {}", comment_text[:50])
            self.driver.random_wait(2, 3)

            # 提交评论
            submit_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Post"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId('
                     '"com.instagram.android:id/layout_comment_thread_post_button_icon")'),
                ],
                timeout=5,
                intent=("提交评论", "Submit comment"),
                critical=False,
            ).element
            if submit_btn:
                submit_btn.click()
                self.driver.random_wait(5, 8)
                # 截图作为这条记录的佐证，收尾统一上传
                self.driver.record(("提交评论", "submitting comment"),
                                   result=("已提交", "Submitted"),
                                   evidence=("评论", self.driver.take_screenshot()))
                try:
                    kr = self.driver.key_result
                    if not getattr(self, "_key_result_registered", False):
                        kr.register_fields(self.KEY_RESULT_FIELDS)
                        self._key_result_registered = True
                    kr.configure(account_id=self.account_id, action="comment")
                    kr.add(action="comment", comment_text=comment_text, result="已发送评论")
                except Exception as e:
                    logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
            else:
                logger.warning("未找到提交按钮", "Submit button not found")

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """评论主流程"""
        # 检查登录状态
        self.login_checker.ensure_logged_in()


        # 解析 URL 列表
        target_urls = self.target_url_list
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
                self.driver.random_wait(5, 8)

                # 判断是否 Reel
                is_reel = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"Reel by")]'),
                    ],
                    timeout=3,
                    intent=("判断是否 Reel", "Check if Reel"),
                    critical=False,
                ).element

                if is_reel:
                    logger.info("是 Reel 视频", "Is a Reel video")
                else:
                    logger.info("不是 Reel 视频，上滑展示评论区域", "Not a Reel, swipe to show comments")
                    self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                    self.driver.random_wait(2, 3)

                # 双击点赞
                self._double_tap_like()

                # 发表评论
                self._leave_comment(selected_comment, is_reel=bool(is_reel))
                self.driver.record(("发送评论", "sending comment"), subject=selected_comment,
                                   result=("评论已提交", "Comment submitted"))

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
    add_dataclass_arguments(parser, INSRealPostCommentParams)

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
        app_name=Platform.INS.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Instagram 作品评论", "INS Comment"),
    )

    commenter = INSRealPostComment(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=commenter.run_flow,
    )
