# -*- coding: utf-8 -*-
"""酷安热榜采集脚本 - 采集热榜前 50 条内容并写入 MySQL"""

import sys
import os
import time
from dataclasses import dataclass

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name
from sma_autoui.common.db import Database
from sma_autoui.platform import Platform
from sma_autoui.config import Config
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params


@dataclass
class CoolapkHotRankLeadsParams(BaseScriptArgs):
    """酷安热点抓取脚本业务参数（仅通用参数）"""


class CoolapkDataScraper:
    """酷安热点抓取脚本：采集热榜前50条数据并存入MySQL"""

    KEY_RESULT_FIELDS = [
        {"key": "nickname", "label": "昵称", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CoolapkHotRankLeadsParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id

    def _ensure_table(self):
        """确保数据表存在"""
        with Database() as db:
            db.execute(f"""
                CREATE TABLE IF NOT EXISTS {Config.db_table('coolapk_hot_data')} (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    hot_rank INT NOT NULL COMMENT '热点排名',
                    content TEXT NOT NULL COMMENT '内容',
                    author VARCHAR(255) NOT NULL COMMENT '作者昵称',
                    collection_time DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '采集时间',
                    UNIQUE KEY uk_hot_rank (hot_rank),
                    INDEX idx_collection_time (collection_time)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='酷安热榜数据表';
            """)
        logger.info("MySQL 数据表已就绪", "MySQL table ready")

    def _insert_hot_data(self, hot_data):
        """插入或更新热榜数据"""
        current_time = now_str()

        insert_sql = f"""
            INSERT INTO {Config.db_table('coolapk_hot_data')} (hot_rank, content, author, collection_time)
            VALUES (%s, %s, %s, %s)
            ON DUPLICATE KEY UPDATE
            content = VALUES(content),
            author = VALUES(author),
            collection_time = VALUES(collection_time)
        """
        with Database() as db:
            db.execute(insert_sql, (
                hot_data['rank'],
                hot_data['content'],
                hot_data['author'],
                current_time,
            ))
        logger.info("同步第 {} 名数据", "Synced rank #{} data", hot_data['rank'])

    def _click_hot_tab(self):
        """点击热榜Tab"""
        hot_tab = self.driver.find_element(
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("热榜")'),
            ],
            timeout=10,
            intent=("点击热榜", "Click hot list"),
            critical=True,
        ).element
        hot_tab.click()
        self.driver.random_wait(8, 12)

    def _collect_hot_data(self):
        """采集热榜数据"""
        hot_data_list = []
        current_rank = 1
        retry_count = 0

        while current_rank <= 50:
            card_views = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.LinearLayout[@resource-id="com.coolapk.market:id/card_view"]'),
                ],
                timeout=5,
                intent=("获取热榜卡片", "Get hot list cards"),
            ).elements
            if card_views:
                found = False
                for card_view in card_views:
                    # 查找对应排名
                    try:
                        ranking_text = card_view.find_element(
                            AppiumBy.XPATH,
                            f'.//android.widget.TextView[@resource-id="com.coolapk.market:id/ranking_group_up_text" and @text="{current_rank:02d}"]'
                        )
                        # 获取内容
                        content_text = card_view.find_element(
                            AppiumBy.XPATH,
                            './/android.widget.TextView[@resource-id="com.coolapk.market:id/text_view"]'
                        )
                        # 获取作者
                        author_name = card_view.find_element(
                            AppiumBy.XPATH,
                            './/android.widget.TextView[@resource-id="com.coolapk.market:id/name_view"]'
                        )
                    except Exception as e:
                        continue

                    hot_data = {
                        "rank": current_rank,
                        "content": (content_text.text or "").replace("查看更多", ""),
                        "author": author_name.text or "",
                    }
                    logger.info("获取第 {} 名数据,内容内容: {}, 作者: {}", "Got rank #{} data, content: {}, author: {}",
                                current_rank, hot_data["content"], hot_data["author"])
                    hot_data_list.append(hot_data)
                    self._insert_hot_data(hot_data)
                    try:
                        kr = self.driver.key_result
                        if not getattr(self, "_key_result_registered", False):
                            kr.register_fields(self.KEY_RESULT_FIELDS)
                            self._key_result_registered = True
                        kr.configure(account_id=self.account_id, action="lead")
                        kr.add(action="lead", content=hot_data["content"],
                               nickname=hot_data["author"], result="已采集线索")
                    except Exception as e:
                        logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

                    if current_rank >= 50:
                        break

                    current_rank += 1
                    found = True
                    break

                if current_rank > 50:
                    break

                if not found:
                    retry_count += 1
                    if retry_count < 3:
                        logger.info("未找到第 {} 名，重试第 {} 次", "Rank #{} not found, retry #{}", current_rank,
                                    retry_count)
                        self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
                        self.driver.random_wait(5, 8)
                    else:
                        logger.info("第 {} 名跳过", "Rank #{} skipped", current_rank)
                        current_rank += 1
                        retry_count = 0
                else:
                    retry_count = 0
            else:
                logger.info("未找到热榜数据", "No hot list data found")
                break

        return hot_data_list

    def run_flow(self):
        """主业务流程"""
        self.driver.record(("开始采集", "starting the collection"),
                           subject=("酷安热榜", "Coolapk hot list"),
                           result=("已进入采集流程", "Collection flow started"))

        with self.driver.step("初始化数据表", "Initialize database table"):
            self._ensure_table()

        with self.driver.step("等待首页加载", "Wait for home page to load"):
            self.driver.random_wait(8, 12)

        with self.driver.step("进入热榜页面", "Enter hot list page"):
            self._click_hot_tab()

        with self.driver.step("采集热榜数据", "Collect hot list data"):
            hot_data_list = self._collect_hot_data()

        logger.info("热榜数据采集完成，共 {} 条",
                    "Hot list scraping done, collected {} items",
                    len(hot_data_list))
        self.driver.record(("采集数据", "collecting data"),
                           subject=("酷安热榜", "Coolapk hot list"),
                           result=(f"共采集 {len(hot_data_list)} 条",
                                   f"Collected {len(hot_data_list)} items"))
        self.driver.record(("保存结果", "saving results"),
                           result=("已写入 MySQL 热榜表", "Written to the MySQL hot list table"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CoolapkHotRankLeadsParams)

    args = parser.parse_args()


    package_info = (Platform.COOLAPK.package, Platform.COOLAPK.activity)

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
                    app_name=Platform.COOLAPK.app_name, app_version='1.0.0', task_name=register_task_name("酷安热榜采集", "Coolapk Data Scraper"))

    biz = CoolapkDataScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
