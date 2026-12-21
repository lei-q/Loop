"""
抖音楼中楼评论脚本 - 基于新框架重构
参考脚本: tiktok/base/tiktok_nested_comment.py（楼中楼逻辑）
          douyin_comment.py（抖音平台适配）
"""
import sys
import os
import random
from dataclasses import dataclass, field
from typing import List

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.douyin import DouyinLoginChecker


@dataclass
class DouyinNestedCommentParams(BaseScriptArgs):
    """抖音楼中楼评论脚本业务参数"""
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True})
    text: str = field(default="", metadata={"help": "二级评论内容（换行分隔多条）"})
    comment_match_keywords: str = field(default="", metadata={"help": "评论匹配关键词（换行分隔）"})
    max_reply_count: int = field(default=0, metadata={"help": "最大评论次数（0=不限）"})



class DouyinNestedComment:
    """业务类：抖音楼中楼评论（扫描关键词评论并回复）"""

    # 关键结果业务列（评论类：动作/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(DouyinNestedCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = DouyinLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url_list=parse_multiline(self.params.target_url_list)
        self.text_list= parse_multiline(self.params.text)

        self.comment_match_keywords_list = parse_multiline(self.params.comment_match_keywords)
        self.max_reply_count: int = self.params.max_reply_count
        self.max_scroll_count: int = 99

        # 状态变量
        self.competition_committed_text: List[str] = []
        self.reply_count: int = 0

    # ------------------------------------------------------------------
    # 视频打开
    # ------------------------------------------------------------------
    def _open_link(self, url: str):
        """通过 ADB 直接打开链接"""
        with self.driver.step(f"打开链接: {url[:50]}...", f"Open Link: {url[:50]}..."):
            self.driver.browser.open_url_in_app(
                url, "com.ss.android.ugc.aweme", wait_seconds=20
            )

    # ------------------------------------------------------------------
    # 评论区操作
    # ------------------------------------------------------------------
    def _enter_comment_section(self):
        """进入评论区"""
        with self.driver.step("进入评论区", "Enter Comment Section"):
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

    def _expand_replies(self):
        """展开所有楼中楼回复"""
        with self.driver.step("展开回复", "Expand Replies"):
            # 抖音中展开回复的按钮通常包含"回复"字样
            reply_buttons = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"条回复")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"条回复")]'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"条回复")]'),
                ],
                timeout=5,
                intent=("查找展开回复按钮", "Find expand reply buttons"),
            ).elements

            if reply_buttons:
                logger.info(
                    "找到{}个展开回复按钮",
                    "Found {} expand reply buttons",
                    len(reply_buttons),
                )
                for btn in reply_buttons:
                    try:
                        btn.click()
                        self.driver.random_wait(1, 2)
                    except Exception:
                        break

    def _scan_and_reply(self):
        """扫描评论区，对包含关键词的评论进行楼中楼回复"""
        with self.driver.step("扫描并回复评论", "Scan and Reply Comments"):
            scroll_count = 0

            while scroll_count < self.max_scroll_count:
                scroll_count += 1
                logger.info(
                    "扫描第{}屏评论",
                    "Scanning comment screen #{}",
                    scroll_count,
                )

                # 先展开本屏所有回复
                self._expand_replies()

                # 定位评论列表容器
                comment_list = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.RecyclerView'),
                    ],
                    timeout=5,
                    intent=("查找评论列表容器", "Find comment list container"),
                ).element

                if not comment_list:
                    logger.warning("未检测到评论列表", "Comment list not detected")
                    break

                # 遍历所有文本元素
                try:
                    text_views = comment_list.find_elements(AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.ss.android.ugc.aweme:id/content"]')
                except Exception:
                    logger.warning("未找到评论 TextView", "Comment TextView not found")
                    break

                logger.info(
                    "找到{}个评论文本元素",
                    "Found {} comment text elements",
                    len(text_views),
                )

                for index, tv in enumerate(text_views):
                    try:
                        text = tv.text
                    except Exception:
                        continue

                    if not text:
                        continue

                    logger.info(
                        "检查第{}个文本元素: {}",
                        "Checking text element #{}: {}",
                        index,
                        text[:50],
                    )

                    # 关键词匹配 & 去重
                    if any(kw in text for kw in self.comment_match_keywords_list):
                        if text not in self.competition_committed_text:
                            # 最大回复数检查
                            if 0 < self.max_reply_count <= self.reply_count:
                                logger.info(
                                    "已达到最大回复次数{}",
                                    "Reached max reply count {}",
                                    self.max_reply_count,
                                )
                                return

                            self._reply_to_comment(tv, text)
                            self.competition_committed_text.append(text)
                            self.reply_count += 1
                            logger.info(
                                "已回复{}次",
                                "Replied {} times",
                                self.reply_count,
                            )

                # 上滑继续扫描
                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
                self.driver.random_wait(2)
                is_end = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"没有更多了")]'),
                    ],
                    timeout=5,
                    intent=("查找暂无更多评论", "Find no more comments"),
                ).element
                if is_end:
                    break

    def _reply_to_comment(self, text_view, comment_text: str):
        """回复单条评论（点击评论 → 输入回复 → 发送）"""
        with self.driver.step(
            f"回复评论: {comment_text[:20]}...",
            f"Reply to comment: {comment_text[:20]}...",
        ):
            try:
                # 点击评论右侧区域进入回复态（避免误点头像/用户名）
                rect = text_view.rect  # {'x', 'y', 'width', 'height'}
                target_x = rect['x'] + int(rect['width'] * 0.8)
                target_y = rect['y'] + rect['height'] // 2
                self.driver.tap(target_x, target_y)
                self.driver.random_wait(2)

                # 选择回复文案
                if self.text_list:
                    reply_text = random.choice(self.text_list)
                else:
                    reply_text = "私我"

                # 查找评论输入框
                input_box = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, "android.widget.EditText"),
                        (AppiumBy.ANDROID_UIAUTOMATOR,
                         'new UiSelector().className("android.widget.EditText")'),
                    ],
                    timeout=5,
                    intent=("查找回复输入框", "Find reply input box"),
                ).element

                if not input_box:
                    logger.info(
                        "未找到回复输入框，可能点击到头像或已在输入态",
                        "Reply input box not found, may have tapped avatar",
                    )
                    self.driver.press_keycode(AndroidKey.BACK)
                    return

                input_box.send_keys(reply_text)
                self.driver.random_wait(1)

                # 发送回复
                send_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.TextView[@text="发送"]'),
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"发送")]'),
                        (AppiumBy.ANDROID_UIAUTOMATOR,
                         'new UiSelector().text("发送")'),
                    ],
                    timeout=5,
                    intent=("点击发送按钮", "Click send button"),
                ).element

                if send_btn:
                    send_btn.click()
                else:
                    # 回退：按回车键发送
                    self.driver.press_keycode(66)  # ENTER

                try:
                    screenshot_b64 = self.driver.take_screenshot()
                except Exception as e:
                    logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                    screenshot_b64 = ""
                self.driver.record(("提交二级评论", "submitting nested comment"),
                                   subject=comment_text[:40],
                                   result=("已回复", "Replied"),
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

                self.driver.random_wait(2)
                logger.info("评论回复成功！", "Comment replied successfully!")

            except Exception as e:
                logger.error(
                    "评论回复失败: {}",
                    "Comment reply failed: {}",
                    str(e),
                )

    # ------------------------------------------------------------------
    # 主流程
    # ------------------------------------------------------------------
    def run_flow(self):
        """主业务流程"""
        # 登录检查
        self.login_checker.ensure_logged_in()

        if not self.target_url_list:
            logger.error("未提供目标URL列表", "No target URL list provided")
            return

        logger.info(
            "共{}个视频需要处理",
            "Total {} videos to process",
            len(self.target_url_list),
        )
        self.driver.record(("处理视频评论", "processing video comments"),
                           subject=(f"{len(self.target_url_list)} 个视频",
                                    f"{len(self.target_url_list)} videos"),
                           result=("开始逐个打开视频并回复二级评论",
                                   "Started opening videos and replying to nested comments"))

        # 逐个处理视频
        for i, target_url in enumerate(self.target_url_list, 1):
            with self.driver.step(
                f"处理第{i}/{len(self.target_url_list)}个视频",
                f"Processing video {i}/{len(self.target_url_list)}",
            ):
                try:
                    self._open_link(target_url)
                    # 进入评论区
                    self._enter_comment_section()

                    # 扫描并回复
                    self._scan_and_reply()
                    self.driver.record(("回复评论", "replying to comment"), subject=target_url,
                                      result=(f"已处理，累计回复 {self.reply_count} 次",
                                              f"Done, {self.reply_count} replies in total"))

                    # 返回上一级（退出评论区）
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(2)

                except Exception as e:
                    logger.error(
                        "处理视频失败: {}",
                        "Video processing failed: {}",
                        str(e),
                    )
                    self.driver.record(("处理视频评论", "processing video comments"),
                                       subject=target_url,
                                       result=(f"处理失败已跳过：{str(e)[:40]}",
                                               f"Failed and skipped: {str(e)[:40]}"))
                    continue

        self.driver.record(("完成二级评论", "finishing nested comment"),
                           result=(f"共回复 {self.reply_count} 次",
                                   f"{self.reply_count} replies in total"))

        logger.info(
            "全部任务完成，共回复{}次",
            "All tasks completed, total {} replies",
            self.reply_count,
        )


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, DouyinNestedCommentParams)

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
        task_name=register_task_name("抖音二级评论", "Douyin Nested Comment"),
    )

    nested = DouyinNestedComment(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=nested.run_flow,
    )
