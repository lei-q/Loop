"""
TikTok Live Room Comment - Post Comments in Live Stream

Features:
    - 支持 entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ENTRY / SMART_MIXED
    - 支持 eventMode 参数统一接收
    - 单次发送评论（dispatchContent）
"""
import sys
import os
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

# Allow importing sma_autoui from parent directory
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLiveEntryHelper


@dataclass
class TikTokLiveCommentParams(BaseScriptArgs):
    """TikTok 直播间评论脚本业务参数"""
    project_id: str = field(default="", metadata={"help": "直播间/项目 ID"})
    target_url: str = field(default="", metadata={"help": "直播间链接地址"})
    anchor_id: str = field(default="", metadata={"help": "要搜索的 anchor_id"})
    anchor_name: str = field(default="", metadata={"help": "目标主播昵称（用于进入后校验）"})
    dispatch_content: str = field(default="", metadata={"help": "评论内容（多条用分隔符分隔）", "required": True})
    dispatch_interval: float = field(default=8.0, metadata={"help": "多条评论发送间隔秒数，默认 8s"})
    event_mode: str = field(default="LONG_STAY", metadata={
        "help": "事件模式",
        "choices": {"ONE_TIME_TASK": "单次任务", "LONG_STAY": "长时间停留"},
    })
    entry_mode: str = field(default="DIRECT_ENTRY", metadata={
        "help": "进入模式",
        "choices": {"NATURAL_ENTRY": "自然进入", "DIRECT_ENTRY": "直接进入",
                    "SEARCH_ENTRY": "搜索进入", "SMART_MIXED": "智能混合"},
    })


class TikTokLiveComment:
    """Business class: Post a single comment in TikTok live room

    Required args:
        - dispatchContent: 评论内容（支持多条，用分隔符分隔）
        - target_url: DIRECT_ENTRY 直播间链接（可选）
        - anchor_id: SEARCH_ENTRY 要搜索的 anchor_id（可选）
        - dispatch_interval: 多条评论发送间隔秒数（可选，默认 8s）
        - dispatch_separator: 多条评论分隔符（固定为 |，不是命令行参数）
    """

    # TikTok 直播间评论输入框
    _PKG = "com.zhiliaoapp.musically"
    _COMMENT_INPUT_ID = f"{_PKG}:id/gfw"
    # 表情面板按钮 & 表情网格
    _EMOJI_BTN_ID = f"{_PKG}:id/fvc"
    _EMOJI_GRID_ID = f"{_PKG}:id/lmz"

    def __init__(self, driver: Driver,  **kwargs):
        self.params = build_params(TikTokLiveCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.project_id = self.params.project_id
        self.account_id = self.params.account_id
        self.target_url = self.params.target_url
        self.anchor_id = self.params.anchor_id
        self.anchor_name = self.params.anchor_name
        self.dispatch_content = self.params.dispatch_content
        self.dispatch_interval = self.params.dispatch_interval or 8.0
        self.dispatch_separator = "|"
        self.event_mode = (self.params.event_mode or "ONE_TIME_TASK").upper()
        self.entry_mode = (self.params.entry_mode or "DIRECT_ENTRY").upper()

        self.entry_helper = TikTokLiveEntryHelper(
            driver,
            project_id=self.project_id,
            account_id=self.account_id,
            job_id=self.job_id
        )

    # ================================================================
    #  发送评论
    # ================================================================
    def _send_comment(self, comment_text: str) -> bool:
        """在直播间发送一条评论

        Args:
            comment_text: 评论内容

        Returns:
            True if comment sent successfully
        """
        if not comment_text:
            return False

        with self.driver.step("发送直播评论", "Send Live Comment"):
            # 点击评论输入框 (Type...)
            comment_input = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, self._COMMENT_INPUT_ID),
                    (AppiumBy.XPATH, '//*[@text="Type..."]'),
                ],
                timeout=5,
                intent=("点击评论输入框", "Click comment input"),
                critical=True,
            ).element

            comment_input.click()
            self.driver.random_wait(2)

            comment_input = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入框", "input"),
                critical=True,
            ).element
            # 输入评论内容
            comment_input.send_keys(comment_text)
            self.driver.random_wait(2)

            # 发送：按回车键
            self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(3)

            logger.info("评论已发送: {}", "Comment sent: {}", comment_text[:50])

            # 截图作为这条记录的佐证，收尾统一上传
            self.driver.record(("发送直播评论", "sending live comment"),
                               subject=comment_text[:40],
                               result=("已发送", "Sent"),
                               evidence=(f"直播评论_{comment_text[:10]}",
                                         self.driver.take_screenshot()))

            return True

    def _like_live(self):
        """直播间双击点赞（视频上方区域随机位置）"""
        with self.driver.step("直播间点赞", "Like in live room"):
            for i in range(random.randint(2, 4)):
                # 屏幕水平 35%~65%、垂直 14%~15%（视频上方区域，避免误触导航条和底部）
                x = int(self.driver.screen_width * random.uniform(0.45, 0.55))
                y = int(self.driver.screen_height * random.uniform(0.14, 0.15))
                self.driver.tap_by_adb(x, y, n_clicks=2)
                self.driver.random_wait(2, 4)

    def _send_emoji(self):
        """打开表情面板并随机发送一个表情"""
        with self.driver.step("发送表情", "Send Emoji"):
            emoji_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, self._EMOJI_BTN_ID),
                    (AppiumBy.XPATH, f'//android.widget.ImageView[@resource-id="{self._EMOJI_BTN_ID}"]'),
                ],
                timeout=5,
                intent=("点击表情按钮", "Click emoji button"),
            ).element
            if not emoji_btn:
                logger.info("未找到表情按钮，跳过发送表情", "Emoji button not found, skip sending emoji")
                return
            emoji_btn.click()
            self.driver.random_wait(2, 4)

            emojis = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH,
                     f'//android.widget.GridView/android.view.ViewGroup'),
                ],
                timeout=5,
                intent=("查找表情列表", "Find emoji list"),
            ).elements
            if not emojis:
                logger.info("未找到可用表情", "No emoji items found")
                self.driver.press_keycode(AndroidKey.BACK)
                return

            emoji = random.choice(emojis)
            try:
                emoji.click()
            except Exception:
                rect = emoji.rect
                self.driver.tap_by_adb(rect['x'] + rect['width'] // 2, rect['y'] + rect['height'] // 2)
            # 发送：按回车键
            self.driver.press_keycode(AndroidKey.ENTER)
            logger.info("已发送一个表情", "Emoji sent")
            # 收起表情面板
            self.driver.random_wait(1, 2)

    def _pre_comment_interaction(self):
        """发评论前的互动：稍等一下，随机点赞或发表情"""
        self.driver.random_wait(2, 5)
        if random.random() < 0.5:
            self._like_live()
        else:
            self._send_emoji()

    def run_flow(self):
        """Main business flow"""
        with self.driver.step("验证参数", "Validate Parameters"):
            if not self.dispatch_content:
                raise Exception("评论内容为空 / Comment content is empty")

            # 按分隔符拆分多条评论，去除空项
            comments = parse_multiline(self.dispatch_content, self.dispatch_separator)
            if not comments:
                raise Exception("评论内容为空 / Comment content is empty")

            logger.info("项目ID: {}, 事件模式: {}, 进入模式: {}, 评论数: {}, 间隔: {}s",
                        "Project ID: {}, Event mode: {}, Entry mode: {}, Comments: {}, Interval: {}s",
                        self.project_id, self.event_mode, self.entry_mode,
                        len(comments), self.dispatch_interval)

            if self.entry_mode == "DIRECT_ENTRY" and not self.target_url.strip():
                raise Exception("DIRECT_ENTRY 模式需要提供 target_url")
            if self.entry_mode == "SEARCH_ENTRY" and not self.anchor_id.strip():
                raise Exception("SEARCH_ENTRY 模式需要提供 anchor_id")

        # 检查当前是否已经在目标直播间，如果在则不需要进入直播间，直接进行评论
        already_in_live = False
        with self.driver.step("检查是否已在目标直播间", "Check If Already In Target Live Room"):
            verify_result, view_button = self.entry_helper.verify_entered_live(expected_nickname=self.anchor_name)
            if verify_result:
                already_in_live = True
                logger.info("检测到当前已在目标直播间，跳过进入直播间步骤",
                            "Already in target live room, skip entering step")

        # 进入直播间（仅当尚未在直播间时）
        if not already_in_live:
            with self.driver.step("进入直播间", "Enter Live Stream"):
                success = self.entry_helper.enter(
                    entry_mode=self.entry_mode,
                    target_url=self.target_url,
                    unique_id=self.anchor_id,
                    anchor_name=self.anchor_name,
                )
                if not success:
                    raise Exception("无法进入直播间 / Failed to enter live stream")

        # 逐条发送评论，条之间按间隔等待
        self.driver.record(("发送直播评论", "send live comment"), subject=self.anchor_name or self.target_url,
                          result=f"准备发送 {len(comments)} 条评论")
        for idx, comment in enumerate(comments, 1):
            logger.info("准备发送第 {}/{} 条评论", "Preparing to send comment {}/{}", idx, len(comments))
            self._pre_comment_interaction()
            self._send_comment(comment)
            self.driver.record(("发送直播评论", "send live comment"), subject=comment, result="已提交")
            if idx < len(comments):
                logger.info("等待 {}s 后发送下一条评论", "Waiting {}s before next comment", self.dispatch_interval)
                time.sleep(self.dispatch_interval)
            self.driver.random_wait(20)

        self.driver.record(("完成直播评论", "live comment finished"), result=f"共发送 {len(comments)} 条评论")

        logger.info("=" * 60)
        logger.info("直播间评论完成，共 {} 条", "Live room comments completed, total {}", len(comments))
        logger.info("=" * 60)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokLiveCommentParams)

    args = parser.parse_args()

    # LONG_STAY 模式保活 App，ONE_TIME_TASK 不保活
    keep_app_alive = args.event_mode.upper() == "LONG_STAY"
    # LONG_STAY 模式增加超时时间，避免长时间运行时会话被销毁
    new_command_timeout = 2400 if keep_app_alive else 240  # 24h vs 40min


    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity, "com.ss.android.ugc.aweme.live.LivePlayActivity")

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
        "expectedActivity": package_info[2],
        "noReset": True,
        "fullReset": False,
        "forceAppLaunch": True,
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": new_command_timeout,
        "skipDeviceInitialization": True,
        "skipUnlock": True,
        "autoGrantPermissions": True,
        "disableWindowAnimation": True,
        "uiautomator2ServerLaunchTimeout": 300000,
    }


    # 2. 创建 Driver
    driver = Driver(
        device=device, appium_url=args.appium_url, job_id=args.job_id,
        desired_caps=desired_caps, app_name=Platform.TIKTOK.app_name, app_version="1.0.0",
        task_name=register_task_name("TikTok 直播间评论", "TikTok Live Room Comment"),
        keep_alive=keep_app_alive,
    )

    # 3. 实例化业务类
    comment_bot = TikTokLiveComment(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver, enable_report=False, keep_alive=keep_app_alive).run(
        task_func=comment_bot.run_flow,
    )
