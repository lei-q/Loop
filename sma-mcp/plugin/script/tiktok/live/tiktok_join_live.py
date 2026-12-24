"""
TikTok Join Live - 进入直播间（支持链接 / 搜索 / 自然进入）

Features:
    - 支持 entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ENTRY / SMART_MIXED
    - 支持 eventMode 参数统一接收
    - 进入成功后退出（纯进入任务）
"""
import sys
import os
from dataclasses import dataclass, field

# Allow importing sma_autoui from parent directory
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLiveEntryHelper


@dataclass
class TikTokJoinLiveParams(BaseScriptArgs):
    """TikTok 进入直播间脚本业务参数"""
    project_id: str = field(default="", metadata={"help": "直播间/项目 ID"})
    target_url: str = field(default="", metadata={"help": "直播间链接地址"})
    anchor_id: str = field(default="", metadata={"help": "目标主播 anchor_id"})
    anchor_name: str = field(default="", metadata={"help": "目标主播昵称（用于进入后校验）"})
    event_mode: str = field(default="LONG_STAY", metadata={
        "help": "事件模式",
        "choices": {"ONE_TIME_TASK": "单次任务", "LONG_STAY": "长时间停留"},
    })
    entry_mode: str = field(default="DIRECT_ENTRY", metadata={
        "help": "进入模式",
        "choices": {"NATURAL_ENTRY": "自然进入", "DIRECT_ENTRY": "直接进入",
                    "SEARCH_ENTRY": "搜索进入", "SMART_MIXED": "智能混合"},
    })


class TikTokJoinLive:
    """Business class: TikTok 进入直播间

    Required args (根据 entryMode 二选一):
        - entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ENTRY
        - entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ANCHOR_ENTRY / SEARCH_LIVE_ENTRY
        - target_url: DIRECT_ENTRY 模式下的直播间链接
        - anchor_id:  SEARCH_ENTRY / NATURAL_ENTRY 模式下要匹配的主播 anchor_id
    """

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokJoinLiveParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.project_id = self.params.project_id
        self.account_id = self.params.account_id
        self.target_url = self.params.target_url
        self.anchor_id = self.params.anchor_id
        self.anchor_name = self.params.anchor_name
        self.event_mode = (self.params.event_mode or "ONE_TIME_TASK").upper()
        self.entry_mode = (self.params.entry_mode or "NATURAL_ENTRY").upper()

        self.entry_helper = TikTokLiveEntryHelper(
            driver,
            project_id=self.project_id,
            account_id=self.account_id,
            job_id=self.job_id
        )

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """Main business flow"""
        self.driver.record(("进入直播间", "enter live room"), subject=self.anchor_name or self.target_url,
                          result=f"以 {self.entry_mode} 模式开始进入")
        with self.driver.step("验证参数", "Validate Parameters"):
            logger.info("项目ID: {}, 事件模式: {}, 进入模式: {}",
                        "Project ID: {}, Event mode: {}, Entry mode: {}",
                        self.project_id, self.event_mode, self.entry_mode)

            if self.entry_mode == "DIRECT_ENTRY" and not self.target_url.strip():
                raise Exception("DIRECT_ENTRY 模式需要提供 target_url")
            if self.entry_mode == "SEARCH_ENTRY" and not self.anchor_id.strip():
                raise Exception("SEARCH_ENTRY 模式需要提供 anchor_id")

        # 进入直播间
        with self.driver.step("进入直播间", "Enter Live Stream"):
            success = self.entry_helper.enter(
                entry_mode=self.entry_mode,
                target_url=self.target_url,
                unique_id=self.anchor_id,
                anchor_name=self.anchor_name,
            )
            if not success:
                self.driver.record(("进入直播间", "enter live room"), subject=self.anchor_name or self.target_url,
                              result="进入失败，未匹配到目标直播间")
                raise Exception("无法进入直播间 / Failed to enter live stream")

        self.driver.record(("进入直播间", "enter live room"), subject=self.anchor_name or self.target_url,
                      result="已进入目标直播间")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokJoinLiveParams)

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
        task_name=register_task_name("TikTok 进入直播间", "TikTok Join Live"),
        keep_alive=keep_app_alive,
    )

    # 3. 实例化业务类
    join_bot = TikTokJoinLive(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver, enable_report=False, keep_alive=keep_app_alive).run(
        task_func=join_bot.run_flow,
    )
