"""
TikTok 群聊信息抓取脚本 - 基于真实 TikTok UI 结构扫描群聊并采集聊天记录

Features:
    - 点击底部 Inbox 进入消息列表
    - 根据群名称定位并进入群聊
    - 在聊天页向上滑动，全局扫描消息（IMTuxTextLayoutView）
    - 消息去重
    - 数据同步到 MySQL 数据库（与 xhs_group_chat_scraper.py 同一个库/表）
"""
import sys
import os
import re
import json
import datetime
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name
from sma_autoui.common.db import Database
from sma_autoui.platform import Platform
from sma_autoui.config import Config
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline


@dataclass
class TikTokGroupChatScraperParams(BaseScriptArgs):
    """TikTok 群聊信息抓取脚本业务参数"""
    group_names: str = field(default="", metadata={"help": "群名称（换行分隔）",})
    time_interval_days: int = field(default=7, metadata={"help": "采集时间范围（天）"})
    max_scrolls: int = field(default=100, metadata={"help": "最大滚动次数"})


class TikTokGroupChatScraper:
    """业务类：TikTok 群聊信息抓取"""

    # TikTok 平台固定 app_id
    APP_ID = "1866687481668411393"

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "内容", "type": "text"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, job_id=None, **kwargs):
        self.params = build_params(TikTokGroupChatScraperParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.device_name = self.params.deviceName

        # 业务参数
        self.group_names_str = parse_multiline(self.params.group_names)
        self.time_interval_days = self.params.time_interval_days
        self.max_scrolls = self.params.max_scrolls

        # TikTok 元素 ID
        self._PKG = "com.zhiliaoapp.musically"

    def _insert_or_update_data(self, data):
        """插入或更新舆情分析数据（与 xhs_group_chat_scraper.py 同一个表）"""
        collection_time = now_str()

        insert_data = (
            self.APP_ID,
            self.device_name,
            self.job_id,
            self.account_id,
            data['group_name'],
            data['group_member_count'],
            str(data['collection_cycle']),
            collection_time,
            collection_time,
            data['message'],
            data['message_volume'],
        )

        insert_sql = f"""
        INSERT INTO {Config.db_table('internet_public_opinion_analysis')}
        (app_id, device_ip, job_id, acc_id, group_name, group_member_count, 
         collection_cycle, update_time, create_time, message, message_volume)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
        app_id = VALUES(app_id),
        device_ip = VALUES(device_ip),
        group_name = VALUES(group_name),
        group_member_count = VALUES(group_member_count),
        collection_cycle = VALUES(collection_cycle),
        update_time = VALUES(update_time),
        message = VALUES(message),
        message_volume = VALUES(message_volume)
        """
        with Database() as db:
            db.insert(insert_sql, insert_data)


    # ================================================================
    #  进入消息页面与群聊列表
    # ================================================================
    def _go_to_inbox(self):
        """点击底部 Inbox 进入消息页面"""
        with self.driver.step("进入 Inbox", "Go to Inbox"):
            inbox_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Inbox"]'),
                    (AppiumBy.ACCESSIBILITY_ID, "Inbox"),
                    (AppiumBy.XPATH, '//*[@text="Inbox"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("Inbox")'),
                ],
                timeout=10,
                intent=("点击 Inbox 标签", "Click Inbox tab"),
                critical=True,
            ).element
            inbox_tab.click()
            self.driver.random_wait(3, 5)
            logger.info("已进入 Inbox", "Navigated to Inbox")

    def _find_group_in_list(self, group_name: str):
        """在消息列表中查找目标群聊"""
        # safe_name = group_name.replace('"', '\\"')
        with self.driver.step(f"查找群聊：{group_name}", f"Find group chat: {group_name}"):
            # 先尝试直接查找
            group_element = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     f'//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/user_name" and contains(@text, "{group_name}")]'),
                ],
                timeout=5,
                intent=("查找群聊", "Find group chat"),
                critical=False,
            ).element

            # 如果未找到，尝试滚动列表
            if not group_element:
                logger.info("尝试滚动查找群聊：{}", "Try scrolling to find group: {}", group_name)
                for _ in range(10):
                    self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                    self.driver.random_wait(1, 2)
                    group_element = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH,
                             f'//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/user_name" and contains(@text, "{group_name}")]'),
                        ],
                        timeout=3,
                        intent=("滚动查找群聊", "Scroll to find group chat"),
                        critical=False,
                    ).element
                    if group_element:
                        break

            if group_element:
                actual_name = group_element.text or group_name
                logger.info("已找到群聊：{}", "Found group: {}", actual_name)
                return group_element, actual_name
            logger.warning("未找到群聊：{}", "Group not found: {}", group_name)
            return None, None

    # ================================================================
    #  群成员数提取
    # ================================================================
    def _get_member_count(self) -> int:
        """进入群聊后提取群成员数"""
        member_count = 0
        try:
            # 顶部标题附近通常会显示 "群名 及 2" 等格式，尝试提取数字
            title_elements = self.driver.driver.find_elements(
                AppiumBy.CLASS_NAME, "android.widget.TextView"
            )
            for tv in title_elements[:5]:
                text = (tv.text or "").strip()
                match = re.search(r'(\d+)\s*(members?|人)?', text)
                if match:
                    member_count = int(match.group(1))
                    logger.info("群成员数：{}", "Group member count: {}", member_count)
                    break
        except Exception as e:
            logger.warning("获取群成员数失败：{}", "Failed to get member count: {}", e)
        return member_count

    # ================================================================
    #  时间范围判断
    # ================================================================
    def _should_stop_collecting(self, collected_texts, target_days):
        """根据消息时间戳判断是否停止采集"""
        if not collected_texts:
            return False

        now = datetime.datetime.now()
        target_time = now - datetime.timedelta(days=target_days)

        time_patterns = [
            (r'(\d{1,2}):(\d{1,2})\s*(AM|PM)?', False),
            (r'(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})', False),
            (r'(\d{1,2})月(\d{1,2})日 (\d{1,2}):(\d{1,2})', False),
            (r'(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})', True),
            (r'(\d{1,2}) hours? ago', False),
            (r'(\d{1,2}) days? ago', False),
        ]

        for text in collected_texts:
            text_lower = text.lower()
            for pattern, has_year in time_patterns:
                match = re.search(pattern, text_lower)
                if not match:
                    continue
                try:
                    if has_year:
                        year, month, day, hour, minute = map(int, match.groups()[:5])
                        msg_time = datetime.datetime(year, month, day, hour, minute)
                    elif 'hours?' in pattern:
                        hours = int(match.group(1))
                        msg_time = now - datetime.timedelta(hours=hours)
                    elif 'days?' in pattern:
                        days = int(match.group(1))
                        msg_time = now - datetime.timedelta(days=days)
                    else:
                        groups = match.groups()
                        if len(groups) == 3:
                            hour, minute, ampm = groups
                            hour = int(hour)
                            if ampm and ampm.upper() == 'PM' and hour != 12:
                                hour += 12
                            msg_time = now.replace(hour=hour, minute=int(minute), second=0, microsecond=0)
                        else:
                            month, day, hour, minute = map(int, groups[:4])
                            msg_time = datetime.datetime(now.year, month, day, hour, minute)

                    if msg_time <= target_time:
                        return True
                except Exception:
                    continue
        return False

    # ================================================================
    #  采集群聊消息
    # ================================================================
    def _collect_chat_messages(self, group_name: str):
        """收集群聊中的消息内容"""
        with self.driver.step(f"采集群聊 {group_name} 消息", f"Collect messages from {group_name}"):
            member_count = self._get_member_count()

            seen_messages = set()
            all_messages = []
            scroll_count = 0
            no_new_count = 0

            while scroll_count < self.max_scrolls and no_new_count < 3:
                try:
                    # 使用 IMTuxTextLayoutView 抓取消息文本
                    msg_elements = self.driver.driver.find_elements(
                        AppiumBy.CLASS_NAME,
                        "com.ss.android.ugc.aweme.im.messagelist.api.ui.IMTuxTextLayoutView"
                    )

                    new_count = 0
                    for elem in msg_elements:
                        try:
                            text = elem.text.strip()
                            if not text:
                                continue
                            if text in seen_messages:
                                continue
                            logger.info("采集到新的消息文本：{}","scrapy new text：{}",text)
                            seen_messages.add(text)
                            all_messages.append(text)
                            new_count += 1
                        except Exception:
                            continue

                    if new_count > 0:
                        logger.info("本次滚动收集到 {} 条新消息，累计 {}",
                                    "Collected {} new messages, total {}",
                                    new_count, len(all_messages))
                        no_new_count = 0
                    else:
                        no_new_count += 1
                        logger.info("本次滚动未发现新内容", "No new content found")

                    # 向上滑动加载更早消息
                    self.driver.smart_swipe(direction='DOWN', degree='SMALL', duration=400)
                    scroll_count += 1
                    self.driver.random_wait(2, 3)

                except Exception as e:
                    logger.error("收集消息时出错：{}", "Error collecting messages: {}", e)
                    break

            logger.info("群聊 {} 共收集到 {} 条消息", "Group {} collected {} messages", group_name, len(all_messages))

            data = {
                'group_name': group_name,
                'group_member_count': member_count,
                'collection_cycle': self.time_interval_days,
                'message': '\n'.join(all_messages),
                'message_volume': len(all_messages),
            }
            self._insert_or_update_data(data)
            self.driver.record(("采集群聊消息", "collecting group messages"), subject=group_name,
                              result=(f"共采集 {len(all_messages)} 条消息并入库",
                                      f"Collected {len(all_messages)} messages into the store"))
            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="collect")
                kr.add(action="collect", title=group_name, content=data['message'],
                       content_type="群聊",
                       metrics_text=json.dumps({"group_member_count": member_count,
                                                "message_volume": len(all_messages)},
                                               ensure_ascii=False),
                       result=f"共采集 {len(all_messages)} 条消息")
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    # ================================================================
    #  扫描单个群聊
    # ================================================================
    def _scan_group(self, group_name: str):
        """扫描单个群聊"""
        with self.driver.step(f"扫描群聊：{group_name}", f"Scan group: {group_name}"):
            group_elem, actual_name = self._find_group_in_list(group_name)
            if not group_elem:
                logger.warning("跳过该群聊", "Skipping group: {}", group_name)
                self.driver.record(("扫描群聊", "scanning group chats"), subject=group_name,
                                   result=("未在消息列表中找到，已跳过",
                                           "Not found in the message list, skipped"))
                return

            group_elem.click()
            self.driver.random_wait(3, 5)

            try:
                self._collect_chat_messages(actual_name)
            except Exception as e:
                logger.error("处理群聊 {} 时出错：{}", "Error processing group {}: {}", group_name, e)
            finally:
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 3)

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """主业务流"""
        # 进入 Inbox
        self._go_to_inbox()

        # 解析群聊列表
        group_names = [name.strip() for name in self.group_names_str if name.strip()]
        logger.info("需要扫描的群聊列表：{}", "Groups to scan: {}", group_names)
        self.driver.record(("启动群聊采集", "starting group chat collection"),
                          subject="、".join(group_names) or "-",
                          result=(f"开始扫描 {len(group_names)} 个群聊",
                                  f"Started scanning {len(group_names)} groups"))

        # 逐个扫描群聊
        for group_name in group_names:
            self._scan_group(group_name)

        logger.info("群聊信息抓取完成", "Group chat scraping completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokGroupChatScraperParams)

    args = parser.parse_args()

    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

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
        app_name=Platform.TIKTOK.app_name,
        app_version="1.0.0",
        task_name=register_task_name("TikTok 群聊信息采集", "TikTok Group Chat Scraper"),
    )

    scraper = TikTokGroupChatScraper(
        driver=driver,
        job_id=args.job_id,
        groupNames=args.groupNames,
        time_interval_days=args.time_interval_days,
        max_scrolls=args.max_scrolls,
        accountId=args.accountId,
        deviceName=args.deviceName,
    )

    TaskRunner(driver=driver).run(
        task_func=scraper.run_flow,
    )
