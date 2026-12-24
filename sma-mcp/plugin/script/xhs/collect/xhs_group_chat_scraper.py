"""
小红书 群聊信息抓取脚本 - 扫描群聊并采集聊天记录

Features:
    - 遍历指定群聊列表
    - 滚动采集聊天记录（按时间范围过滤）
    - 获取群成员数
    - 数据同步到 MySQL 数据库
"""
import sys
import os
import re
import json
import datetime
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name
from sma_autoui.common.db import Database
from sma_autoui.platform import Platform
from sma_autoui.config import Config
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.xhs import XHSLoginChecker


@dataclass
class XHSGroupChatScraperParams(BaseScriptArgs):
    """小红书群聊信息抓取脚本业务参数"""
    group_names: str = field(default="", metadata={"help": "群名称（换行分隔）",})
    time_interval_minutes: int = field(default=1, metadata={"help": "采集时间范围（天）"})


class XHSGroupChatScraper:
    """业务类：小红书群聊信息抓取"""

    # 小红书平台固定 app_id
    APP_ID = "1894230222988058625"

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "内容", "type": "text"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSGroupChatScraperParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.group_names_str = parse_multiline(self.params.group_names)
        self.time_interval_minutes = self.params.time_interval_minutes
        self.device_name = self.params.deviceName or ""


    def _insert_or_update_data(self, data):
        """插入或更新舆情分析数据"""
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

    def _go_to_messages(self):
        """进入消息页面"""
        with self.driver.step("进入消息页面", "Go to Messages"):
            msg_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[@text="消息"]'),
                ],
                timeout=10,
                intent=("点击消息页面", "Click messages tab"),
                critical=True,
            ).element
            msg_tab.click()
            self.driver.random_wait(5)
            logger.info("已进入消息页面", "Navigated to messages page")

    def _get_group_member_count(self, group_name):
        """从群聊条目中获取群成员数"""
        group_member_count = 0
        try:
            group_element = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.widget.TextView[contains(@text, "{group_name}")]'),
                ],
                timeout=5,
                intent=("查找群聊", "Find group chat"),
            ).element
            if group_element:
                parent = group_element.parent
                if parent:
                    text_views = parent.find_elements(AppiumBy.CLASS_NAME, "android.widget.TextView")
                    for tv in text_views:
                        text = tv.text.strip()
                        if not text:
                            continue
                        pattern = r'\((\d+\.?\d*)\)'
                        matches = re.findall(pattern, text)
                        for match in matches:
                            try:
                                group_member_count = float(match) if '.' in match else int(match)
                                logger.info("群名称: {}, 群成员数: {}", "Group: {}, Members: {}", group_name, group_member_count)
                            except ValueError:
                                pass
        except Exception as e:
            logger.warning("获取群成员数失败: {}", "Failed to get member count: {}", e)
        return group_member_count

    def _should_stop_collecting(self, collected_texts, time_interval_days):
        """判断是否应该停止采集（根据消息时间戳）"""
        if not collected_texts:
            return False

        now = datetime.datetime.now()
        target_time = now - datetime.timedelta(days=time_interval_days)
        logger.info("数据抓取范围: {} - {}天 = {}", "Scrape range: {} - {}days = {}", now, time_interval_days, target_time)

        time_patterns = [
            (r'(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})', False),
            (r'(\d{1,2})月(\d{1,2})日 (\d{1,2}):(\d{1,2})', False),
            (r'(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{1,2})', True),
        ]

        for text in collected_texts:
            for pattern, has_year in time_patterns:
                match = re.search(pattern, text)
                if match:
                    try:
                        if has_year:
                            year, month, day, hour, minute = map(int, match.groups())
                            msg_time = datetime.datetime(year, month, day, hour, minute)
                        else:
                            month, day, hour, minute = map(int, match.groups())
                            msg_time = datetime.datetime(now.year, month, day, hour, minute)

                        if msg_time <= target_time:
                            return True
                    except Exception:
                        continue
        return False

    def _collect_chat_messages(self, group_name):
        """收集群聊中的消息内容"""
        with self.driver.step(f"采集群聊 {group_name} 消息", f"Collect messages from {group_name}"):
            group_member_count = self._get_group_member_count(group_name)

            collected_texts = []
            scroll_count = 0
            max_scrolls = 50
            no_new_content_count = 0

            while scroll_count < max_scrolls and no_new_content_count < 2:
                try:
                    text_elements = self.driver.driver.find_elements(
                        AppiumBy.CLASS_NAME, "android.widget.TextView"
                    )
                    current_texts = [elem.text.strip() for elem in text_elements if elem.text.strip()]

                    new_texts = [text for text in current_texts if text not in collected_texts][5:]

                    if new_texts:
                        collected_texts = new_texts + collected_texts
                        logger.info("本次滚动收集到 {} 条新消息", "Collected {} new messages", len(new_texts))

                        if self._should_stop_collecting(new_texts, self.time_interval_minutes):
                            logger.info("已采集到指定时间范围内的消息，停止采集", "Reached time range limit, stopping")
                            break
                        no_new_content_count = 0
                    else:
                        no_new_content_count += 1
                        logger.info("本次滚动未发现新内容", "No new content found")

                    self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                    scroll_count += 1
                    self.driver.random_wait(2, 3)

                except Exception as e:
                    logger.error("收集消息时出错: {}", "Error collecting messages: {}", e)
                    raise

            logger.info("群聊 {} 共收集到 {} 条消息", "Group {} collected {} messages", group_name, len(collected_texts))

            data = {
                'group_name': group_name,
                'group_member_count': group_member_count,
                'collection_cycle': self.time_interval_minutes,
                'message': '\n'.join(collected_texts),
                'message_volume': len(collected_texts),
            }
            self._insert_or_update_data(data)
            self.driver.record(("保存群聊记录", "saving group chat log"), subject=group_name,
                               result=("共采集 %d 条消息" % len(collected_texts),
                                       "%d messages collected" % len(collected_texts)))
            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="collect")
                kr.add(action="collect", title=group_name, content=data['message'],
                       content_type="群聊",
                       metrics_text=json.dumps({"group_member_count": group_member_count,
                                                "message_volume": len(collected_texts)},
                                               ensure_ascii=False),
                       result="共采集 %d 条消息" % len(collected_texts))
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    def _scan_group(self, group_name):
        """扫描单个群聊"""
        with self.driver.step(f"扫描群聊: {group_name}", f"Scan group: {group_name}"):
            group_element = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.widget.TextView[contains(@text, "{group_name}")]'),
                ],
                timeout=5,
                intent=("查找群聊", "Find group chat"),
            ).element
            if not group_element:
                logger.warning("未找到群聊: {}", "Group not found: {}", group_name)
                self.driver.record(("打开群聊", "opening group chat"), subject=group_name,
                                   result=("未找到该群聊", "Group chat not found"))
                return

            actual_name = group_element.text
            logger.info("已找到群聊: {}", "Found group: {}", actual_name)
            group_element.click()
            self.driver.random_wait(3)
            try:
                self._collect_chat_messages(actual_name)
            except Exception as e:
                logger.error("处理群聊 {} 时出错: {}", "Error processing group {}: {}", group_name, e)
            finally:
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2)

    def run_flow(self):
        """主业务流"""

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始抓取群聊", "starting group chat scraping"),
                           result=("准备进入消息页面扫描群聊",
                                   "Ready to open messages and scan group chats"))

        # 进入消息页面
        self._go_to_messages()

        # 解析群聊列表
        group_names = [name.strip() for name in self.group_names_str if name.strip()]
        logger.info("需要扫描的群聊列表: {}", "Groups to scan: {}", group_names)

        # 逐个扫描群聊
        for group_name in group_names:
            self._scan_group(group_name)

        self.driver.record(("完成群聊抓取", "finishing group chat scraping"),
                           result=("已处理 %d 个群聊" % len(group_names),
                                   "%d group chats processed" % len(group_names)))
        logger.info("群聊信息抓取完成", "Group chat scraping completed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSGroupChatScraperParams)

    args = parser.parse_args()


    package_info = (Platform.XHS.package, Platform.XHS.activity)

    # 1. 初始化环境
    device = Device(device_name=args.deviceName,adb_port=args.adbPort)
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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书群聊抓取", "XHS Group Chat Scraper"))

    # 2. 实例化业务类
    scraper = XHSGroupChatScraper(driver=driver, **vars(args))

    # 3. 交给健壮的引擎运行
    TaskRunner(driver=driver).run(
        task_func=scraper.run_flow
    )
