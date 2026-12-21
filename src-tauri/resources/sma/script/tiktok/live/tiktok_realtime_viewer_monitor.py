"""
TikTok Realtime Viewer Monitor - Report Live Stream Viewer Count to Redis

Features:
    - 支持 entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ENTRY / SMART_MIXED
    - 支持 eventMode: ONE_TIME_TASK / LONG_STAY
    - 定时上报直播间在线人数到 Redis
"""
import sys
import os
import time
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

# Allow importing sma_autoui from parent directory
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.common.report import RedisReporter
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLiveEntryHelper, parse_tiktok_view_count


@dataclass
class TikTokRealtimeViewerMonitorParams(BaseScriptArgs):
    """TikTok 直播在线人数实时监控脚本业务参数"""
    project_id: str = field(default="", metadata={"help": "直播间/项目 ID"})
    target_url: str = field(default="", metadata={"help": "直播间链接地址"})
    anchor_id: str = field(default="", metadata={"help": "要搜索的 anchor_id"})
    anchor_name: str = field(default="", metadata={"help": "目标主播昵称（用于进入后校验）"})
    event_mode: str = field(default="ONE_TIME_TASK", metadata={
        "help": "事件模式",
        "choices": {"ONE_TIME_TASK": "单次任务", "LONG_STAY": "长时间停留"},
    })
    entry_mode: str = field(default="DIRECT_ENTRY", metadata={
        "help": "进入模式",
        "choices": {"NATURAL_ENTRY": "自然进入", "DIRECT_ENTRY": "直接进入",
                    "SEARCH_ENTRY": "搜索进入", "SMART_MIXED": "智能混合"},
    })


class TikTokRealtimeViewerMonitor:
    """Business class: Monitor and report TikTok live stream viewer count to Redis

    Required args:
        - project_id: 直播间ID（用于 Redis key）
        - target_url: DIRECT_ENTRY 直播间链接（可选）
        - anchor_id: SEARCH_ENTRY 要搜索的 anchor_id（可选）
    """

    # 上报间隔（秒）
    REPORT_INTERVAL = 10
    # 默认监控持续时长（秒），到时即停止循环
    DEFAULT_DURATION = 600

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokRealtimeViewerMonitorParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.project_id = self.params.project_id
        self.account_id = self.params.account_id
        self.target_url = self.params.target_url
        self.anchor_id = self.params.anchor_id
        self.anchor_name = self.params.anchor_name
        self.event_mode = (self.params.event_mode or "ONE_TIME_TASK").upper()
        self.entry_mode = (self.params.entry_mode or "DIRECT_ENTRY").upper()
        # 监控持续时长（秒）
        self.duration = self.DEFAULT_DURATION

        self.entry_helper = TikTokLiveEntryHelper(
            driver,
            project_id=self.project_id,
            account_id=self.account_id,
            job_id=self.job_id
        )

        # Redis key: dispatch:live:room:viewer:{projectId}
        self.redis_key = f"dispatch:live:room:viewer:{self.project_id}" if self.project_id else ""
        # Redis 上报器（仅在有 projectId 时启用）
        self.reporter = RedisReporter() if self.project_id else None

    # ================================================================
    #  截图记录
    # ================================================================
    def _record_screenshot(self, reason: str):
        """截取当前屏幕，作为任务报告的一条佐证（收尾统一上传）"""
        try:
            self.driver.record(("记录截图", "captured screenshot"), subject=reason,
                               result=("已记录", "Captured"),
                               evidence=(reason, self.driver.take_screenshot()),
                               count=False)
        except Exception as e:
            logger.error("截图失败: {}", "Screenshot failed: {}", e)

    def _report_viewer_count(self, viewer_count: int):
        """上报在线人数到 Redis 列表（追加保留历史并附带时间戳）"""
        if not self.reporter:
            logger.debug("未提供 project_id，跳过 Redis 上报", "No project_id, skipping Redis report")
            return
        self.reporter.report_list_with_timestamp(self.redis_key, {"viewerCount": viewer_count})
        logger.info("已上报在线人数: {} (key: {})",
                    "Viewer count reported: {} (key: {})",
                    viewer_count, self.redis_key)

    def _extract_viewer_count(self) -> int:
        """Extract current viewer count from live stream UI"""
        view_button = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"views")]'),
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"view")]'),
            ],
            timeout=15,
            intent=("检测在线用户数", "Check online user count"),
            ai_recovery=True,
            critical=False
        ).element

        if not view_button:
            return -1

        content_desc = view_button.get_attribute('content-desc')
        viewer_count = parse_tiktok_view_count(content_desc)
        return viewer_count if viewer_count > 0 else -1

    def _monitor_viewers(self):
        """Continuously monitor and report viewer count until duration elapses"""
        with self.driver.step("持续监控直播间在线人数", "Continuously Monitor Live Stream Viewer Count"):
            report_count = 0
            start_time = time.time()
            logger.info("开始监控在线人数，持续 {}s（每 {}s 上报一次）",
                        "Start monitoring viewer count for {}s (report every {}s)",
                        self.duration, self.REPORT_INTERVAL)

            while True:
                elapsed = time.time() - start_time
                if elapsed >= self.duration:
                    logger.info("监控时长已到（{}s），停止上报",
                                "Duration reached ({}s), stop reporting", self.duration)
                    break

                # 统一检查直播间存活与目标直播间
                verify_result, view_button = self.entry_helper.verify_entered_live(expected_nickname=self.anchor_name,
                                                                                   report=True)

                if not verify_result:
                    self.driver.record(("监控在线人数", "monitor viewer count"), subject=self.anchor_name or self.target_url,
                                      result="直播间校验失败，提前结束监控")
                    break

                viewer_count = self._extract_viewer_count()

                if viewer_count < 0:
                    logger.info("直播间校验通过但读取人数失败，跳过本轮上报",
                                "Live room valid but viewer count read failed, skip this round")
                    continue

                logger.info("当前直播间在线人数: {}", "Current live viewer count: {}", viewer_count)

                self._report_viewer_count(viewer_count)
                report_count += 1

                logger.info("等待 {}s 后再次读取...", "Waiting {}s before next read...", self.REPORT_INTERVAL)
                time.sleep(self.REPORT_INTERVAL)

            logger.info("共上报 {} 次在线人数", "Total {} reports sent", report_count)
            self.driver.record(("上报在线人数", "report viewer count"), result=f"共上报 {report_count} 次")

    def run_flow(self):
        """Main business flow"""
        with self.driver.step("验证参数", "Validate Parameters"):
            logger.info("项目ID: {}, 事件模式: {}, 进入模式: {}",
                        "Project ID: {}, Event mode: {}, Entry mode: {}",
                        self.project_id, self.event_mode, self.entry_mode)

            if self.entry_mode == "DIRECT_ENTRY" and not self.target_url.strip():
                raise Exception("DIRECT_ENTRY 模式需要提供 target_url")
            if self.entry_mode == "SEARCH_ENTRY" and not self.anchor_id.strip():
                raise Exception("SEARCH_ENTRY 模式需要提供 anchor_id")

            if self.project_id:
                logger.info("Redis Key: {}", "Redis Key: {}", self.redis_key)
            else:
                logger.info("未提供 project_id，仅监控不上报 Redis",
                            "No project_id, monitoring only without Redis reporting")

        self.driver.record(("监控在线人数", "monitor viewer count"), subject=self.anchor_name or self.target_url,
                          result=f"开始监控 {self.duration} 秒")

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

        # Monitor and report viewer count
        self._monitor_viewers()

        logger.info("=" * 60)
        logger.info("直播在线人数监控结束", "Live viewer monitoring ended")
        logger.info("=" * 60)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokRealtimeViewerMonitorParams)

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
        task_name=register_task_name("TikTok 直播在线人数监控", "TikTok Realtime Viewer Monitor"),
        keep_alive=keep_app_alive,
    )

    # 3. 实例化业务类
    monitor = TikTokRealtimeViewerMonitor(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver, enable_report=False, keep_alive=keep_app_alive).run(
        task_func=monitor.run_flow,
    )
