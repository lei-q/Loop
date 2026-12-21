"""
TikTok Live Room Like - 直播间自动点赞

Features:
    - 支持 entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ENTRY / SMART_MIXED
    - 支持 eventMode 参数统一接收
    - 进入直播间后，在视频区域双击点赞指定次数
"""
import sys
import os
import time
import random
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
class TikTokLiveLikeParams(BaseScriptArgs):
    """TikTok 直播间点赞脚本业务参数"""
    project_id: str = field(default="", metadata={"help": "直播间/项目 ID"})
    target_url: str = field(default="", metadata={"help": "直播间链接地址"})
    anchor_id: str = field(default="", metadata={"help": "要搜索的 anchor_id"})
    anchor_name: str = field(default="", metadata={"help": "目标主播昵称（用于进入后校验）"})
    like_count: int = field(default=10, metadata={"help": "点赞次数，默认 10"})
    event_mode: str = field(default="LONG_STAY", metadata={
        "help": "事件模式",
        "choices": {"ONE_TIME_TASK": "单次任务", "LONG_STAY": "长时间停留"},
    })
    entry_mode: str = field(default="DIRECT_ENTRY", metadata={
        "help": "进入模式",
        "choices": {"NATURAL_ENTRY": "自然进入", "DIRECT_ENTRY": "直接进入",
                    "SEARCH_ENTRY": "搜索进入", "SMART_MIXED": "智能混合"},
    })


class TikTokLiveLike:
    """Business class: 在 TikTok 直播间自动双击点赞

    Required args:
        - like_count: 点赞次数
        - target_url: DIRECT_ENTRY 直播间链接（可选）
        - anchor_id: SEARCH_ENTRY 要搜索的 anchor_id（可选）
        - anchor_name: 目标主播昵称（直播间 UI 显示的名字，用于进入后校验）
    """

    def __init__(self, driver: Driver,  **kwargs):
        self.params = build_params(TikTokLiveLikeParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.project_id = self.params.project_id
        self.account_id = self.params.account_id
        self.target_url = self.params.target_url
        self.anchor_id = self.params.anchor_id
        self.anchor_name = self.params.anchor_name
        self.like_count = self.params.like_count or 10
        self.event_mode = (self.params.event_mode or "ONE_TIME_TASK").upper()
        self.entry_mode = (self.params.entry_mode or "DIRECT_ENTRY").upper()

        # 每连续点赞后暂停的次数和时长（硬编码，不依赖外部参数）
        # 连点次数基础值 40，±10 随机浮动（30-50 之间）
        self.pause_after_likes_base = 40
        self.pause_after_likes_jitter = 10
        self.pause_duration_min = 30  # 最小暂停 30 秒
        self.pause_duration_max = 80  # 最大暂停 80 秒

        self.entry_helper = TikTokLiveEntryHelper(
            driver,
            project_id=self.project_id,
            account_id=self.account_id,
            job_id=self.job_id
        )

    def _get_next_pause_threshold(self):
        """获取下次触发暂停的连点次数（基础值 ± 抖动）"""
        return self.pause_after_likes_base + random.randint(-self.pause_after_likes_jitter,
                                                            self.pause_after_likes_jitter)

    def _get_actual_pause_duration(self):
        """获取实际暂停时长（随机区间）"""
        return random.uniform(self.pause_duration_min, self.pause_duration_max)

    # ================================================================
    #  点赞
    # ================================================================
    def _like_once(self):
        """在直播间视频区域双击点赞一次

        TikTok 双击点赞推荐参数：
        - 两次 tap 间隔：200-400ms（符合平台双击判定阈值）
        - 点赞触发：200-400ms 内完成两下才有烟花特效和计数器 +1
        - 过快的点击（<200ms）可能被识别为异常
        """
        # 屏幕水平 45%~55%、垂直 14%~15%（视频上方区域，避免误触导航条和底部）
        x = int(self.driver.screen_width * random.uniform(0.45, 0.55))
        y = int(self.driver.screen_height * random.uniform(0.14, 0.15))
        # 使用 ADB 直接注入点击，绕过不稳定的 W3C Actions
        self.driver.actions.tap_by_adb(x, y)
        time.sleep(random.uniform(0.20, 0.40))  # 调整为 200-400ms 符合 TikTok 双击判定
        self.driver.actions.tap_by_adb(x, y)
        # time.sleep(random.uniform(0.20, 0.40))

    def _like_live(self):
        """直播间双击点赞，按指定次数和间隔执行，每随机 N 次后暂停"""
        with self.driver.step("直播间自动点赞", "Auto Like in Live Room"):
            # 当前批次已点赞次数计数器，达到随机阈值后触发暂停并重置
            # current_batch = 0
            # next_pause_threshold = self._get_next_pause_threshold()
            min_like_count = self.like_count
            max_like_count = self.like_count + 20
            like_count = random.randint(min_like_count, max_like_count)
            for i in range(like_count):
                self._like_once()
                # current_batch += 1
                logger.info("第 {}/{} 次点赞完成", "Like {}/{} done", i + 1, like_count)
                #
                # # 当前批次达到随机阈值时暂停
                # if current_batch >= next_pause_threshold and i < self.like_count - 1:
                #     actual_pause = self._get_actual_pause_duration()
                #     logger.warning("本批次连续点赞 {} 次，休息 {:.0f}秒...",
                #                    "Liked {} times in this batch, resting {:.0f}s...",
                #                    current_batch, actual_pause)
                #     time.sleep(actual_pause)
                #     logger.info("休息结束，继续点赞", "Rest done, continue liking")
                #     # 重置计数器，生成新的随机阈值
                #     current_batch = 0
                #     next_pause_threshold = self._get_next_pause_threshold()
                #     continue  # 暂停后不需要再等待

            self.driver.record(("直播间点赞", "like in live room"), subject=self.anchor_name or self.target_url,
                              result=f"已完成 {like_count} 次点赞")

    def run_flow(self):
        """Main business flow"""
        self.driver.record(("直播间点赞", "like in live room"), subject=self.anchor_name or self.target_url,
                          result=f"准备点赞 {self.like_count} 次")
        with self.driver.step("验证参数", "Validate Parameters"):
            logger.info("项目ID: {}, 事件模式: {}, 进入模式: {}, 点赞次数: {}",
                        "Project ID: {}, Event mode: {}, Entry mode: {}, Like count: {}",
                        self.project_id, self.event_mode, self.entry_mode,
                        self.like_count)

            if self.entry_mode == "DIRECT_ENTRY" and not self.target_url.strip():
                raise Exception("DIRECT_ENTRY 模式需要提供 target_url")
            if self.entry_mode == "SEARCH_ENTRY" and not self.anchor_id.strip():
                raise Exception("SEARCH_ENTRY 模式需要提供 anchor_id")

        # 检查当前是否已经在目标直播间，如果在则不需要进入直播间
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

        # 执行点赞
        self._like_live()

        logger.info("=" * 60)
        logger.info("直播间点赞完成，共 {} 次", "Live room likes completed, total {}", self.like_count)
        logger.info("=" * 60)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokLiveLikeParams)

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
        task_name=register_task_name("TikTok 直播间点赞", "TikTok Live Room Like"),
        keep_alive=keep_app_alive,
    )

    # 3. 实例化业务类
    like_bot = TikTokLiveLike(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver, enable_report=False, keep_alive=keep_app_alive).run(
        task_func=like_bot.run_flow,
    )
