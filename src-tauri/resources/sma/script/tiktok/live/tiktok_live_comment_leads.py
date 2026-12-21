"""
TikTok Live Comment Leads - Scrape Live Comments and Report as Leads to Redis

Features:
    - 支持 entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ENTRY / SMART_MIXED
    - 支持 eventMode: ONE_TIME_TASK / LONG_STAY
    - 采集直播间评论用户并上报 Redis
"""
import sys
import os
import time
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

# Allow importing sma_autoui from parent directory
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.common.report import RedisReporter
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLiveEntryHelper


@dataclass
class TikTokLiveCommentLeadsParams(BaseScriptArgs):
    """TikTok 直播评论线索采集脚本业务参数"""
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
    scan_interval: int = field(default=30, metadata={"help": "每轮扫描间隔秒数（默认30秒）"})


class TikTokLiveCommentLeads:
    """Business class: Scrape TikTok live comments and report leads to Redis

    Required args:
        - project_id: 直播间ID（用于 Redis key）
        - target_url: DIRECT_ENTRY 直播间链接（可选）
        - anchor_id: SEARCH_ENTRY 要搜索的 anchor_id（可选）
    """

    # TikTok 评论相关元素 ID
    _PKG = "com.zhiliaoapp.musically"
    _COMMENT_LIST_ID = f"{_PKG}:id/ny4"
    _COMMENT_USERNAME_ID = f"{_PKG}:id/ona"
    _COMMENT_TEXT_ID = f"{_PKG}:id/eno"
    _USER_UNIQUE_ID = f"{_PKG}:id/user_name"

    # 上报间隔（秒）和总采集时长（秒）
    DEFAULT_SCAN_INTERVAL = 30
    DEFAULT_DURATION = 60

    KEY_RESULT_FIELDS = [
        {"key": "nickname", "label": "昵称", "type": "text"},
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokLiveCommentLeadsParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.project_id = self.params.project_id
        self.account_id = self.params.account_id
        self.target_url = self.params.target_url
        self.anchor_id = self.params.anchor_id
        self.anchor_name = self.params.anchor_name
        self.event_mode = (self.params.event_mode or "ONE_TIME_TASK").upper()
        self.entry_mode = (self.params.entry_mode or "DIRECT_ENTRY").upper()
        self.scan_interval = self.params.scan_interval or self.DEFAULT_SCAN_INTERVAL
        self.duration = self.DEFAULT_DURATION

        self.entry_helper = TikTokLiveEntryHelper(
            driver,
            project_id=self.project_id,
            account_id=self.account_id,
            job_id=self.job_id
        )

        self.lead_count = 0

        # Redis key: dispatch:clue:convert:{projectId}
        self.redis_key = f"dispatch:clue:convert:live_comment:{self.project_id}" if self.project_id else ""

        # Redis 上报器（仅在有 project_id 时启用）
        self.reporter = RedisReporter() if self.project_id else None

    # ================================================================
    #  Redis 上报
    # ================================================================
    def _report_lead(self, unique_id: str, display_name: str, comment: str):
        """上报单条线索到 Redis（仅在有 project_id 时上报）"""
        if not self.reporter:
            logger.debug("未提供 project_id，跳过 Redis 上报", "No project_id, skipping Redis report")
            return
        lead_data = {
            # "channel": "live_comment",
            "unique_id": unique_id,
            "display_name": display_name,
            "comment": comment,
        }
        self.reporter.report_set(self.redis_key, lead_data)
        self.lead_count += 1
        logger.info("上报线索 #{}: @{} - {}...",
                    "Lead reported #{}: @{} - {}...",
                    self.lead_count, unique_id, comment[:30])
        self.driver.record(("上报线索", "report lead"), subject=f"@{unique_id}",
                          result=f"已上报第 {self.lead_count} 条评论线索")
        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="lead")
            kr.add(action="lead", nickname=display_name,
                   comment_text=comment, result="已采集线索")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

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

    # ================================================================
    #  评论区操作
    # ================================================================
    def _open_comment_panel(self) -> bool:
        """打开评论区面板"""
        with self.driver.step("打开评论区", "Open Comment Panel"):
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"Comment")]'),
                    (AppiumBy.XPATH, '//*[contains(@text,"Comment")]'),
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
            ).element
            if comment_btn:
                comment_btn.click()
                self.driver.random_wait(3, 5)
                logger.info("评论区已打开", "Comment panel opened")
                return True
            logger.warning("未找到评论按钮", "Comment button not found")
            return False

    def _get_unique_id_from_profile(self) -> str:
        """从弹出的个人卡片中提取 unique_id"""
        unique_id_ele = self.driver.find_element(
            locators=[
                (AppiumBy.ID, self._USER_UNIQUE_ID),
            ],
            timeout=5,
            intent=("获取用户unique_id", "Get user unique_id"),
        ).element
        if unique_id_ele:
            text = unique_id_ele.text or ""
            return text.strip()
        return ""

    # ================================================================
    #  核心采集逻辑
    # ================================================================
    def _scan_one_round(self):
        """扫描当前屏所有评论，采集 unique_id + 内容并上报"""
        comment_items = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH,
                 f'//androidx.recyclerview.widget.RecyclerView[@resource-id="{self._COMMENT_LIST_ID}"]/android.view.ViewGroup'),
            ],
            timeout=10,
            intent=("获取评论列表", "Get comment list"),
        ).elements

        if not comment_items:
            logger.debug("当前屏未找到评论", "No comments on current screen")
            return

        logger.info("当前屏找到{}条评论", "Found {} comments on current screen", len(comment_items))

        for item in comment_items:
            try:
                # 提取用户名
                username_ele = item.find_element(AppiumBy.ID, self._COMMENT_USERNAME_ID)
                display_name = username_ele.text or ""

                # 提取评论文本
                comment_text = ""
                try:
                    text_ele = item.find_element(AppiumBy.ID, self._COMMENT_TEXT_ID)
                    comment_text = text_ele.text or ""
                except Exception:
                    pass

                if not display_name:
                    continue
                if username_ele:
                    # 点击用户名 → 弹出个人卡片 → 获取 unique_id
                    username_ele.click()
                    self.driver.random_wait(2, 4)

                    unique_id = self._get_unique_id_from_profile()

                    if unique_id:
                        self._report_lead(unique_id, display_name, comment_text.strip())
                        # 关闭个人卡片，回到评论列表
                        self.driver.press_keycode(AndroidKey.BACK)

                    else:
                        logger.debug("未获取到 @{} 的 unique_id", "No unique_id for @{}", display_name)

                    self.driver.random_wait(1, 2)

            except Exception as e:
                err_msg = str(e)
                if 'StaleElementReference' in err_msg or 'do not exist in DOM' in err_msg:
                    logger.info("评论列表已变动，本轮结束", "Comment list changed, ending this round")
                    break
                else:
                    logger.debug("[有可能是可接受的异常]处理单条评论异常: {}", "Comment processing error: {}",
                                 err_msg[10:])
                    continue

    def _scrape_and_report(self):
        """扫描评论区：ONE_TIME_TASK 扫一轮；LONG_STAY 按 duration 循环"""
        round_num = 0
        # LONG_STAY 模式：按 duration 循环
        start_time = time.time()
        logger.info("开始定时采集评论线索（每{}秒扫一轮，总时长{}秒）",
                    "Start periodic lead scraping (every {}s, total {}s)",
                    self.scan_interval, self.duration)

        while True:
            elapsed = time.time() - start_time
            if elapsed >= self.duration:
                logger.info("采集时长已到（{}秒），停止", "Duration reached ({}s), stopping",
                            self.duration)
                break

            round_num += 1
            logger.info("--- 第{}轮扫描（已运行{}秒） ---", "--- Round {} ({}s elapsed) ---",
                        round_num, int(elapsed))

            # 统一检查直播间存活与目标直播间
            verify_result, view_button = self.entry_helper.verify_entered_live(expected_nickname=self.anchor_name,
                                                                               report=True)

            if not verify_result:
                break

            # 扫描当前屏评论
            self._scan_one_round()

            # 等待下一轮（评论会自动滚动更新）
            logger.info("等待{}秒后下一轮扫描（已上报{}条线索）",
                        "Waiting {}s for next round ({} leads reported)",
                        self.scan_interval, self.lead_count)
            self.driver.random_wait(self.scan_interval)

        logger.info("评论线索采集完成，共上报{}条，运行{}轮",
                    "Done, {} leads in {} rounds",
                    self.lead_count, round_num)
        self.driver.record(("采集评论线索", "collect comment leads"), result=f"共上报 {self.lead_count} 条线索，运行 {round_num} 轮")

    # ================================================================
    #  主流程
    # ================================================================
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
                logger.info("未提供 project_id，仅采集不上报 Redis",
                            "No project_id, scraping only without Redis reporting")

            logger.info("扫描间隔: {}s, 总时长: {}s",
                        "Scan interval: {}s, duration: {}s",
                        self.scan_interval, self.duration)

        self.driver.record(("采集评论线索", "collect comment leads"), subject=self.anchor_name or self.target_url,
                          result="开始扫描直播间评论")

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

        # 打开评论区（若未打开）
        # self._open_comment_panel()

        # Scrape and report leads
        self._scrape_and_report()

        logger.info("=" * 60)
        logger.info("直播评论线索采集完成", "Live comment lead collection completed")
        logger.info("=" * 60)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokLiveCommentLeadsParams)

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
        task_name=register_task_name("TikTok 直播评论线索采集", "TikTok Live Comment Leads"),
        keep_alive=keep_app_alive,
    )

    # 3. 实例化业务类
    leads_bot = TikTokLiveCommentLeads(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver, enable_report=False, keep_alive=keep_app_alive).run(
        task_func=leads_bot.run_flow,
    )
