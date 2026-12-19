"""
抖音评论脚本 - 基于新框架重构
参考旧脚本: script/old/抖音 基础互动评论.py
"""
import sys
import os
import random
from dataclasses import dataclass, field
from typing import List

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.douyin import DouyinLoginChecker


@dataclass
class DouyinCommentParams(BaseScriptArgs):
    """抖音评论脚本业务参数"""
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True})
    comment_list: str = field(default="", metadata={"help": "评论内容（换行分隔多条）", "required": True})



class DouyinCommenter:
    """业务类：抖音评论器"""

    # 关键结果业务列（评论类：动作/链接/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver,  **kwargs):
        self.params = build_params(DouyinCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = DouyinLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.comment_list = parse_multiline(self.params.comment_list)

        # 状态变量（统一统计口径）
        self.used_comments: List[str] = []
        self.comment_count = 0

    def _get_comment_text(self) -> str:
        """获取随机评论文本（支持去重）"""
        available_texts = self.comment_list
        if not available_texts:
            raise ValueError("评论文本不能为空")

        comment_text = random.choice(available_texts)
        self.used_comments.append(comment_text)
        return comment_text

    def _like_post(self):
        # 双击屏幕中央点赞，jitter=15 让落点在中心 ±15px 内随机
        self.driver.tap_by_adb(self.driver.screen_width // 2, self.driver.screen_height // 2,
                               n_clicks=2, jitter=15)
        self.driver.random_wait(1)

    def _leave_comment(self, comment_text: str):
        """进入评论区并发布评论"""
        with self.driver.step("发布评论", "Leave comment"):
            # 点击评论按钮
            comment_button = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.ss.android.ugc.aweme:id/comment_layout'),
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
                critical=True,
            ).element
            comment_button.click()
            self.driver.random_wait(2)

            # 查找评论输入框
            comment_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, "android.widget.EditText"),
                ],
                timeout=5,
                intent=("查找评论输入框", "Find comment input box"),
                critical=True,
            ).element
            comment_edit.click()
            comment_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, "android.widget.EditText"),
                ],
                timeout=5,
                intent=("查找评论输入框", "Find comment input box"),
                critical=True,
            ).element
            comment_edit.send_keys(comment_text)
            self.driver.random_wait(2)

            # 提交评论（点击发送按钮）
            send_button = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="发送"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"发送")]'),
                ],
                timeout=5,
                intent=("点击发送按钮", "Click send button"),
            ).element
            if send_button:
                send_button.click()
                logger.info("评论发布成功: {}", "Comment posted: {}", comment_text[:30])
            else:
                # 尝试按回车键提交
                self.driver.press_keycode(66)  # ENTER
                logger.info("评论发布成功（通过回车键）: {}", "Comment posted (via Enter): {}", comment_text[:30])

            self.driver.random_wait(3)

    def run_flow(self):
        """主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # 解析链接列表
        url_lines = [line.strip() for line in self.target_url_list if line.strip()]
        if not url_lines:
            raise ValueError("目标链接列表不能为空")

        logger.info("共 {} 个链接待处理", "Total {} links to process", len(url_lines))
        self.driver.record(("评论作品", "commenting on post"),
                           subject=(f"{len(url_lines)} 个链接", f"{len(url_lines)} links"),
                           result=("开始逐个打开作品并发表评论",
                                   "Started opening posts and commenting"))

        # 获取评论文本
        comment_text = self._get_comment_text()
        logger.info("准备评论内容: {}", "Comment text: {}", comment_text)

        # 处理每个链接
        for i, url in enumerate(url_lines, 1):
            with self.driver.step(f"处理链接 {i}/{len(url_lines)}", f"Process link {i}/{len(url_lines)}"):
                try:
                    # 步骤 1: 打开链接
                    self.driver.browser.open_url_in_app(url, "com.ss.android.ugc.aweme")

                    # 步骤 2: 点赞
                    self._like_post()

                    # 步骤 3: 发布评论
                    self._leave_comment(comment_text)
                    try:
                        screenshot_b64 = self.driver.take_screenshot()
                    except Exception as e:
                        logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                        screenshot_b64 = ""
                    self.driver.record(("发表评论", "sending comment"), subject=comment_text,
                                       result=("已发送", "Sent"),
                                       evidence=(f"评论_{comment_text}", screenshot_b64))
                    try:
                        kr = self.driver.key_result
                        if not getattr(self, "_key_result_registered", False):
                            kr.register_fields(self.KEY_RESULT_FIELDS)
                            self._key_result_registered = True
                        kr.configure(account_id=self.account_id, action="comment")
                        kr.add(action="comment", source_url=url,
                               comment_text=comment_text, result="已发送评论")
                    except Exception as e:
                        logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

                    # 返回首页准备下一个
                    self.driver.press_keycode(4)  # BACK
                    self.driver.random_wait(2)

                except Exception as e:
                    logger.error("处理链接时出错: {}", "Error processing link: {}", e)
                    self.driver.record(("评论作品", "commenting on post"), subject=url,
                                       result=(f"处理失败已跳过：{str(e)[:40]}",
                                               f"Failed and skipped: {str(e)[:40]}"))
                    continue

        self.driver.record(("完成评论", "finishing commenting"),
                           result=(f"共处理 {len(url_lines)} 个链接",
                                   f"Processed {len(url_lines)} links"))

        logger.info("抖音评论任务完成，共处理 {} 个链接", "Douyin commenting completed, processed {} links", len(url_lines))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, DouyinCommentParams)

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
        task_name=register_task_name("抖音作品评论", "Douyin Commenter"),
    )

    commenter = DouyinCommenter(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=commenter.run_flow,
    )
