"""
TikTok Account Health Check - 账号健康检测脚本

流程：
    1. 进入 Profile 页
    2. 点击右上角 Profile menu
    3. 点击 TikTok Studio
    4. 在 Studio 页滚动查找 Account check
    5. 点击 Account check，等待账号自检完成
    6. OCR 识别结果页文字，判断是否包含 "No outstanding issues"
    7. 截图随记录进任务报告，并把风险等级写入 Redis

风险等级规则：
    - 检测到 "No outstanding issues" → 无风险，risk_level = low
    - 未检测到 / 检测异常 → 有风险，risk_level = high
"""
import sys
import os
import time
import json
import base64
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

# 允许直接运行脚本时能够 import 到上一层的 sma_autoui
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.common.db import Database
from sma_autoui.platform import Platform
from sma_autoui.config import Config
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.vision.ocr import TextRecognizer


@dataclass
class TikTokAccountHealthCheckParams(BaseScriptArgs):
    """TikTok 账号健康检测脚本业务参数"""
    max_scrolls: int = field(default=20, metadata={"help": "Studio 页面最大滚动次数"})
    analysis_wait: int = field(default=40, metadata={"help": "点击 Account check 后等待分析的秒数"})
    no_issue_keyword: str = field(default="No outstanding issues", metadata={"help": "无风险判定关键词"})


class TikTokAccountHealthCheck:
    """业务类：TikTok 账号健康检测"""

    _PKG = "com.zhiliaoapp.musically"

    # 数据库中 risk_level 的标准取值
    RISK_LOW = "LOW"
    RISK_HIGH = "HIGH"
    APP_NAME = "TikTok"

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokAccountHealthCheckParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id

        # 可配置参数
        self.max_scrolls = self.params.max_scrolls  # Studio 页最大滚动次数
        self.analysis_wait = self.params.analysis_wait  # 等待自检分析秒数
        self.no_issue_keyword = self.params.no_issue_keyword

        self.ocr = TextRecognizer(job_id=self.job_id)
        self.result = {
            "risk_level": "high",
            "has_issue": True,
            "issue_text": "",
            "screenshot_uploaded": False,
            "checked_at": 0,
        }

    # ================================================================
    #  入口流程
    # ================================================================
    def run_flow(self):
        """执行完整检测流程"""
        self.driver.record(("账号健康检测", "checking account health"),
                           result=("开始检测账号状态", "Started checking account status"))
        # try:
        self._enter_profile()
        self._open_profile_menu()
        self._open_tiktok_studio()
        self._find_and_click_account_check()
        self._analyze_result()
        # except Exception as e:
        #     logger.error("账号健康检测流程异常: {}", "Account health check flow error: {}", e)
        #     self.result["issue_text"] = f"检测流程异常: {e}"
        #     self._upload_result_screenshot("账号健康检测异常")
        # finally:
        self._report_result()
        self.driver.record(("账号健康检测", "checking account health"),
                      result=(("检测完成：未发现风险", "Check completed: no risks found")
                              if not self.result.get("has_issue")
                              else ("检测完成：存在风险提示",
                                    "Check completed: risk warning found")))
        # return self.result

    def _enter_profile(self):
        """点击底部导航栏 Profile 进入个人主页"""
        with self.driver.step("进入 Profile 页面", "Enter Profile page"):
            profile_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Profile"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="Profile"]'),
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[@content-desc="Profile"]'),
                ],
                timeout=10,
                intent=("点击底部 Profile", "Click bottom Profile"),
                critical=True,
            ).element
            profile_btn.click()
            self.driver.random_wait(3, 5)

    def _open_profile_menu(self):
        """点击右上角 Profile menu（三横按钮）"""
        with self.driver.step("打开 Profile menu", "Open Profile menu"):
            menu_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Profile menu"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="Profile menu"]'),
                ],
                timeout=10,
                intent=("点击 Profile menu", "Click Profile menu"),
                critical=True,
            ).element
            menu_btn.click()
            self.driver.random_wait(2, 4)

    def _open_tiktok_studio(self):
        """在侧边菜单中点击 TikTok Studio"""
        with self.driver.step("进入 TikTok Studio", "Enter TikTok Studio"):
            studio_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="TikTok Studio"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="TikTok Studio"]'),
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="TikTok Studio"]'),
                ],
                timeout=10,
                intent=("点击 TikTok Studio", "Click TikTok Studio"),
                critical=True,
            ).element
            studio_btn.click()
            logger.info("已进入 TikTok Studio", "Entered TikTok Studio")
            self.driver.random_wait(5, 8)

    # ================================================================
    #  查找并点击 Account check
    # ================================================================
    def _find_and_click_account_check(self):
        """在 TikTok Studio 页面滚动查找 Account check 并点击"""
        with self.driver.step("查找 Account check", "Find Account check"):
            for scroll_count in range(self.max_scrolls + 1):
                # 1) 优先通过 XPath / content-desc 定位
                account_check = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Account check"]'),
                        (AppiumBy.XPATH, '//*[@content-desc="Account check"]'),
                        (AppiumBy.XPATH, '//android.widget.TextView[@text="Account check"]'),
                    ],
                    timeout=3,
                    intent=("查找 Account check", "Find Account check"),
                ).element
                if account_check:
                    account_check.click()
                    logger.info("已点击 Account check", "Clicked Account check")
                    self.driver.random_wait(2, 4)
                    return

                # 2) 兜底：用 OCR 识别 "Account check" 文字并点击
                screenshot_b64 = self.driver.take_screenshot()
                x, y = self.ocr.find_text(screenshot_b64, "Account check")
                if x and y:
                    self.driver.tap(x, y)
                    logger.info("OCR 找到并点击 Account check ({}, {})",
                                "OCR found and tapped Account check ({}, {})", x, y)
                    self.driver.random_wait(2, 4)
                    return

                # 未找到则上滑继续查找
                if scroll_count < self.max_scrolls:
                    logger.info("未找到 Account check，第 {} 次上滑继续查找",
                                "Account check not found, scroll up #{}", scroll_count + 1)
                    self.driver.smart_swipe(direction='UP', degree='SMALL', duration=400)
                    self.driver.random_wait(2, 4)

            raise RuntimeError("滚动 {} 次后仍未找到 Account check".format(self.max_scrolls + 1))

    # ================================================================
    #  结果分析与上报
    # ================================================================
    def _analyze_result(self):
        """等待分析完成后 OCR 识别结果"""
        with self.driver.step("等待账号自检完成", "Wait for account self-check"):
            logger.info("等待 {} 秒让账号自检完成...", "Waiting {} seconds for account self-check...",
                        self.analysis_wait)
            self.driver.wait(self.analysis_wait)

        with (self.driver.step("OCR 识别检测结果", "OCR recognize check result")):
            screenshot_b64 = self.driver.take_screenshot()

            x, y = self.ocr.find_text(screenshot_b64, self.no_issue_keyword.lower())

            if x and y:
                logger.info("账号无风险提示: {}", "No risk warning: {}", self.no_issue_keyword)
                has_no_issue = True
            else:
                has_no_issue = False
                logger.warning("检测到账号风险，未找到 '{}'",
                               "Account risk detected, '{}' not found", self.no_issue_keyword)

            self.result.update({
                "risk_level": self.RISK_LOW if has_no_issue else self.RISK_HIGH,
                "has_issue": not has_no_issue,
                # "issue_text": recognized_text,
            })

    def _sync_risk_level_to_db(self):
        """把风险等级同步到 account 表（表名含环境前缀）

        通过 account_id + app_name 定位记录，先查询再更新，
        数据库中风险等级已一致时跳过写入。
        """
        if not self.account_id:
            logger.debug("未提供 account_id，跳过数据库风险等级同步",
                         "No account_id, skipping DB risk_level sync")
            return

        try:
            with Database() as db:
                row = db.fetch_one(
                    f"SELECT risk_level FROM {Config.db_table('account')} WHERE id = %s AND app_name = %s",
                    (self.account_id, self.APP_NAME),
                )
                if not row:
                    logger.warning("未找到账号记录 [id={}, app_name={}]，跳过风险等级同步",
                                   "Account record not found [id={}, app_name={}], skip risk_level sync",
                                   self.account_id, self.APP_NAME)
                    return

                db_risk_level = (row.get("risk_level") or "").upper()
                current_risk_level = self.result.get("risk_level", self.RISK_HIGH)

                if db_risk_level == current_risk_level:
                    logger.debug("数据库 risk_level 已是 {}，无需更新",
                                 "DB risk_level already {}, skip update", current_risk_level)
                    return

                affected = db.execute(
                    f"UPDATE {Config.db_table('account')} SET risk_level = %s WHERE id = %s AND app_name = %s",
                    (current_risk_level, self.account_id, self.APP_NAME),
                )
                logger.info("账号风险等级已更新 [id={}, app_name={}] → {} (影响 {} 行)",
                            "Account risk_level updated [id={}, app_name={}] → {} (affected {} rows)",
                            self.account_id, self.APP_NAME, current_risk_level, affected)
        except Exception as e:
            logger.warning("风险等级同步数据库失败: {}",
                           "Failed to sync risk_level to DB: {}", e)

    def _report_result(self):
        """把检测结果写入 Redis 并同步到数据库"""
        # self.result["checked_at"] = int(time.time() * 1000)

        # 1. 同步风险等级到数据库
        self._sync_risk_level_to_db()


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokAccountHealthCheckParams)

    args = parser.parse_args()

    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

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
                    app_name=Platform.TIKTOK.app_name, app_version='1.0.0', task_name=register_task_name("TikTok 账号健康检测", "TikTok Account Health Check"))

    # 2. 实例化业务类
    health_check = TikTokAccountHealthCheck(
        driver=driver,
        **vars(args)
    )

    # 3. 交给健壮的引擎运行
    TaskRunner(driver=driver).run(
        task_func=health_check.run_flow
    )
