"""
Close App - 通用应用关闭脚本（兼容任意 Android 应用）

Features:
    - 使用框架原有 TaskRunner.normal_end 完成 HOME / 清理最近任务 / 清浏览器 / 断开 Appium
    - 无需指定 app_package，自动关闭当前前台应用
    - 浏览器标签页由 BrowserManager.clear_tabs 默认清理
"""
import sys
import os
from dataclasses import dataclass, field

# Allow importing sma_autoui from parent directory
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.platform import Platform
from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import register_task_name
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params


@dataclass
class CloseAppParams(BaseScriptArgs):
    """通用应用关闭脚本参数（业务类仅使用 driver/job_id，其余为 CLI 兼容保留）"""
    project_id: str = field(default="", metadata={"help": "直播间/项目 ID"})
    target_url: str = field(default="", metadata={"help": "直播间链接地址"})
    anchor_id: str = field(default="", metadata={"help": "目标主播 anchor_id"})
    anchor_name: str = field(default="", metadata={"help": "目标主播昵称"})


class CloseApp:
    """通用关闭业务类：复用框架 normal_end 完成所有清理"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CloseAppParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报

    def run_flow(self):
        """Main business flow: 实际清理由 TaskRunner.normal_end 负责"""
        # 业务层不做任何操作，依赖引擎的 normal_end 流程：
        #   1) 切回 NATIVE_APP
        #   2) 清空浏览器标签（BrowserManager.clear_tabs）
        #   3) 按 HOME 返回桌面
        #   4) APP_SWITCH + UP swipe 关闭最近任务（即当前应用）
        #   5) disconnect Appium（quit 销毁会话）
        self.driver.record(("关闭应用", "close app"), result="开始执行收尾")
        self.driver.record(("清理后台", "clean background apps"), result="返回桌面、清理最近任务并断开连接")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CloseAppParams)

    args = parser.parse_args()

    # 1. 初始化环境
    device = Device(device_name=args.deviceName, adb_port=args.adbPort)
    desired_caps = {
        "platformName": "Android",
        "platformVersion": args.platformVersion,
        "deviceName": args.deviceName,
        "udid": args.deviceName,
        "automationName": "UiAutomator2",
        "appPackage": "com.android.settings",
        "appActivity": ".Settings",
        "noReset": True,
        "fullReset": False,
        "forceAppLaunch": False,  # 不启动，只做关闭
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 60,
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
        task_name=register_task_name("关闭应用", "Close App"),
        keep_alive=False,  # 关闭 App 不需要保活
    )

    # 3. 实例化业务类
    close_bot = CloseApp(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    # keep_alive=False：normal_end 会执行 HOME / APP_SWITCH swipe / clear_tabs / disconnect
    TaskRunner(driver=driver, enable_report=False, keep_alive=False).run(
        task_func=close_bot.run_flow,
        max_retries=0,
    )
