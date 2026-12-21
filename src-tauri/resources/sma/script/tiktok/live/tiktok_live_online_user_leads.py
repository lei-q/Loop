"""
TikTok Live Online User Leads - Scrape Online Viewers and Report as Leads to Redis

Features:
    - 支持 entryMode: NATURAL_ENTRY / DIRECT_ENTRY / SEARCH_ENTRY / SMART_MIXED
    - 支持 eventMode: ONE_TIME_TASK / LONG_STAY
    - 采集直播间在线用户并上报 Redis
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
from sma_autoui.platform.tiktok import TikTokLiveEntryHelper, parse_tiktok_view_count


@dataclass
class TikTokLiveOnlineUserLeadsParams(BaseScriptArgs):
    """TikTok 直播在线用户线索采集脚本业务参数"""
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


class TikTokLiveOnlineUserLeads:
    """Business class: Scrape TikTok live online users and report leads to Redis

    Required args:
        - project_id: 直播间ID（用于 Redis key）
        - target_url: DIRECT_ENTRY 直播间链接（可选）
        - anchor_id: SEARCH_ENTRY 要搜索的 anchor_id（可选）
    """

    # 总采集时长（秒）
    DEFAULT_DURATION = 60

    KEY_RESULT_FIELDS = [
        {"key": "nickname", "label": "昵称", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokLiveOnlineUserLeadsParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.project_id = self.params.project_id
        self.account_id = self.params.account_id
        self.target_url = self.params.target_url
        self.anchor_id = self.params.anchor_id
        self.anchor_name = self.params.anchor_name
        self.event_mode = (self.params.event_mode or "ONE_TIME_TASK").upper()
        self.entry_mode = (self.params.entry_mode or "DIRECT_ENTRY").upper()
        self.duration = self.DEFAULT_DURATION

        self.entry_helper = TikTokLiveEntryHelper(
            driver,
            project_id=self.project_id,
            account_id=self.account_id,
            job_id=self.job_id
        )

        self.lead_count = 0

        # Redis key: dispatch:clue:convert:{projectId}
        self.redis_key = f"dispatch:clue:convert:online_user:{self.project_id}" if self.project_id else ""

        # Redis 上报器（仅在有 project_id 时启用）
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

    # ================================================================
    #  Redis 上报
    # ================================================================
    def _report_lead(self, unique_id: str, display_name: str, can_dm: bool = False):
        """上报单条线索到 Redis List（仅在有 project_id 时上报）

        只负责追加，不维护 count，消费端自行按 unique_id 汇总。
        """
        if not self.reporter:
            logger.debug("未提供 project_id，跳过 Redis 上报", "No project_id, skipping Redis report")
            return
        lead_data = {
            # "channel": "online_user",
            "unique_id": unique_id,
            "display_name": display_name,
        }
        self.reporter.report_list(self.redis_key, lead_data)
        self.lead_count += 1
        logger.info("上报线索 #{}: @{}", "Lead reported #{}: @{}", self.lead_count, unique_id)
        self.driver.record(("上报线索", "report lead"), subject=f"@{unique_id}",
                          result=f"已上报第 {self.lead_count} 条在线用户线索")
        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="lead")
            kr.add(action="lead", nickname=display_name, result="已采集线索")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    # ================================================================
    #  用户详情页处理
    # ================================================================
    def _get_unique_id_and_display_name(self) -> (str, str):
        """从用户详情页获取 unique_id"""
        # 等待详情页加载
        time.sleep(2)

        # 优先使用特定 ID 查找
        unique_id_ele = self.driver.find_element(
            locators=[
                (AppiumBy.ID, "com.zhiliaoapp.musically:id/user_name"),
                (AppiumBy.XPATH, '//*[contains(@resource-id,"user_name")]'),
                (AppiumBy.XPATH, '//*[contains(@content-desc,"@")]'),
            ],
            timeout=5,
            intent=("获取用户unique_id", "Get user unique_id"),
        ).element

        display_name_ele = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/owa"]'),
            ],
            timeout=5,
            intent=("获取用户昵称", "Get user nickname"),
        ).element
        unique_id, display_name = "", ""
        if display_name_ele:
            text = display_name_ele.text or display_name_ele.get_attribute('content-desc') or ""
            display_name = text.strip()
        if unique_id_ele:
            text = unique_id_ele.text or unique_id_ele.get_attribute('content-desc') or ""
            unique_id = text.strip().lstrip('@')

        return unique_id, display_name

    def _check_dm_available(self) -> bool:
        """检查用户是否可发送私信"""
        try:
            dm_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"Mention")]'),
                ],
                timeout=3,
                intent=("检查私信按钮", "Check DM button"),
            ).element
            return dm_btn is not None
        except Exception:
            return False

    def _process_user_node(self, user_node) -> bool:
        """处理单个用户节点：点击 → 获取 unique_id → 检查 DM → 上报

        Returns:
            True if user was processed successfully
        """
        user_node.click()
        self.driver.random_wait(2, 3)

        # 获取 unique_id
        unique_id, display_name = self._get_unique_id_and_display_name()

        if not unique_id:
            logger.debug("未获取到用户id", "User unique id not detected")
            return False
        if not display_name:
            logger.debug("未获取到用户昵称", "User nickname not detected")
            return False

        can_dm = self._check_dm_available()
        self._report_lead(unique_id, display_name, can_dm)

        # 返回用户列表
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(1, 2)
        return True

    def _get_view_button(self):
        """获取直播间在线人数按钮"""
        return self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"views")]'),
            ],
            timeout=10,
            intent=("检测在线人数", "Check live viewer count"),
        ).element

    def _collect_one_batch(self, view_count: int) -> bool:
        """采集一批在线用户，返回是否完成了完整一轮"""
        max_users = min(view_count, 99)
        users_per_screen = 5
        swipe_times = max(1, max_users // users_per_screen)

        for swipe_round in range(swipe_times):
            self.driver.random_wait(8)

            # 逐个处理子节点
            for index in range(1, 6):
                user_xpath_1 = f'//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/gb8"]/android.widget.FrameLayout/android.widget.FrameLayout/android.widget.FrameLayout/android.widget.LinearLayout/android.view.ViewGroup[{index}]'
                user_xpath_2 = f'//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/gwo"]/android.widget.FrameLayout/android.widget.FrameLayout/android.widget.FrameLayout/android.widget.LinearLayout/android.view.ViewGroup[{index}]'
                user_xpath_3 = f"//android.widget.FrameLayout[@resource-id='com.zhiliaoapp.musically:id/gwo']/android.widget.FrameLayout/android.widget.FrameLayout/android.view.ViewGroup[1]/android.view.ViewGroup/android.widget.FrameLayout/android.widget.LinearLayout/android.view.ViewGroup[{index}]"

                user_node = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, user_xpath_1),
                        (AppiumBy.XPATH, user_xpath_2),
                        (AppiumBy.XPATH, user_xpath_3)
                    ],
                    timeout=10,
                    intent=(f"查找第{index}个用户", f"Find user #{index}"),
                ).element

                if user_node:
                    if not self._process_user_node(user_node):
                        logger.debug("第{}个节点处理失败",
                                     "Node #{} processing failed", index + 1)

            # 滑动查看更多用户
            self.driver.scroll_from_to(0.5, 0.8, 0.5, 0.55, duration=2000)

        return True

    def _collect_online_users(self):
        """持续采集在线用户列表，总时长受 duration 限制"""
        with self.driver.step("持续采集在线用户线索", "Continuously Collect Online User Leads"):
            start_time = time.time()
            logger.info("开始定时采集在线用户线索（总时长{}秒）",
                        "Start timed online user lead scraping (total {}s)",
                        self.duration)

            while True:
                elapsed = time.time() - start_time
                if elapsed >= self.duration:
                    logger.info("采集时长已到（{}秒），停止",
                                "Duration reached ({}s), stopping",
                                self.duration)
                    break

                self.driver.random_wait(2)

                # 统一检查直播间存活与目标直播间，并复用返回的在线人数按钮
                verify_result, view_button = self.entry_helper.verify_entered_live(expected_nickname=self.anchor_name,
                                                                                   report=True)
                if not verify_result:
                    break

                # 解析在线人数
                content_desc = view_button.get_attribute('content-desc')
                view_count = parse_tiktok_view_count(content_desc)
                if view_count > 0:
                    logger.info("直播间在线人数: {}", "Live viewer count: {}", view_count)

                if view_count == 0:
                    logger.info("在线人数为0，可能已下播", "Viewer count is 0, may have ended")
                    break

                # 点击在线人数打开用户列表
                view_button.click()

                # 采集一批用户
                self._collect_one_batch(view_count)

                # 关闭用户列表面板
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(3)

            logger.info("在线用户线索采集完成，共上报{}条",
                        "Online user lead collection done, {} leads reported",
                        self.lead_count)
            self.driver.record(("采集在线用户", "collect online users"), result=f"共上报 {self.lead_count} 条线索")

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
            logger.info("渠道: online_user", "Channel: online_user")

        self.driver.record(("采集在线用户", "collect online users"), subject=self.anchor_name or self.target_url,
                          result="开始采集直播间在线用户")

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

        # Collect online users
        self._collect_online_users()

        logger.info("=" * 60)
        logger.info("在线用户线索采集完成", "Online user lead collection completed")
        logger.info("=" * 60)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokLiveOnlineUserLeadsParams)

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
        task_name=register_task_name("TikTok 直播在线用户线索采集", "TikTok Live Online User Leads"),
        keep_alive=keep_app_alive,
    )

    # 3. 实例化业务类
    leads_bot = TikTokLiveOnlineUserLeads(
        driver=driver,
        **vars(args),
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver, enable_report=False, keep_alive=keep_app_alive).run(
        task_func=leads_bot.run_flow,
    )
