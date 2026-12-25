"""
TikTok Bulk DM - Send bulk direct messages to TikTok users
"""
import sys
import os
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import TikTokLoginChecker


@dataclass
class TikTokBulkDMParams(BaseScriptArgs):
    """TikTok 批量私信脚本业务参数"""
    user_id_list: str = field(default="", metadata={"help": "用户 ID 列表（换行分隔）",})
    message_list: str = field(default="", metadata={"help": "私信话术列表（换行分隔）",})


class TikTokBulkDM:
    """Business class: TikTok bulk direct messaging"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokBulkDMParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)

        # Parse user ID list and message list
        self.user_id_list = parse_multiline(self.params.user_id_list)
        self.message_list = parse_multiline(self.params.message_list)

        if not self.message_list:
            logger.warning("未提供私信话术列表，使用默认话术", "No message list provided, using default message")
            # 仅兜底：默认给几句日常招呼，避免固定「你好！」显得机械；按目标用户语言自行覆盖
            self.message_list = [
                "你好，看到你的主页，来打个招呼",
                "嗨，刚好刷到你，感觉挺有意思",
                "你好呀，之前看到你的内容，印象挺深",
            ]

    def _search_user(self, user_id: str):
        """Search for a user by ID"""
        with self.driver.step(f"搜索用户: {user_id}", f"Search User: {user_id}"):
            # Click search button
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Search"]')
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=True
            ).element
            search_btn.click()
            self.driver.random_wait(2)

            # Input user ID
            search_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText')
                ],
                timeout=5,
                intent=("点击搜索框", "Click search box"),
                critical=True
            ).element
            search_edit.clear()
            search_edit.send_keys(user_id)
            self.driver.random_wait(2)

            # Click search confirm
            search_confirm = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@text="Search"]')
                ],
                timeout=5,
                intent=("确认搜索", "Confirm search"),
                critical=True
            ).element
            search_confirm.click()
            logger.info("搜索已提交", "Search submitted")
            self.driver.random_wait(8, 10)

    def _switch_to_users_tab(self):
        """Switch to Users tab"""
        with self.driver.step("切换到用户标签页", "Switch to Users Tab"):
            users_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Users"]')
                ],
                timeout=5,
                intent=("点击Users标签", "Click Users tab"),
                critical=True
            ).element
            users_tab.click()
            self.driver.random_wait(3, 5)

    def _enter_user_profile(self):
        """Enter user profile page"""
        with self.driver.step("进入用户主页", "Enter User Profile"):
            user_item = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//androidx.recyclerview.widget.RecyclerView/android.widget.Button[1]')
                ],
                timeout=5,
                intent=("点击第一个用户", "Click first user"),
                critical=True
            ).element
            user_item.click()
            logger.info("已进入用户主页", "Entered user profile")
            self.driver.random_wait(3, 5)

    def _click_message_button(self) -> bool:
        """Click message button"""
        with self.driver.step("点击私信按钮", "Click Message Button"):
            message_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Message"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[@text="Message"]'),
                ],
                timeout=5,
                intent=("点击私信按钮", "Click message button")
            ).element

            if message_btn:
                message_btn.click()
                logger.info("已点击私信按钮", "Clicked message button")
                self.driver.random_wait(3, 5)
                return True

            logger.info("用户不允许私信", "User does not allow DM")
            return False

    def _send_random_message(self):
        """Send random message"""
        with self.driver.step("发送私信", "Send DM"):
            # Random select message
            message = random.choice(self.message_list)
            logger.info(f"准备发送消息: {message[:30]}...", f"Preparing to send: {message[:30]}...")

            # Find input box
            input_box = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText')
                ],
                timeout=5,
                intent=("点击输入框", "Click input box"),
                critical=True
            ).element
            self.driver.random_wait(1, 8)

            if input_box:
                input_box.click()

                input_box = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.EditText')
                    ],
                    timeout=5,
                    intent=("再次点击输入框", "Click input box again"),
                    critical=True
                ).element

                # Input message
                input_box.clear()
                input_box.send_keys(message)
                self.driver.random_wait(1, 2)

                # Click send button
                send_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Send"]'),
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("Send")')
                    ],
                    timeout=5,
                    intent=("点击发送按钮", "Click send button"),
                    critical=True
                ).element
                send_btn.click()
                logger.info("消息发送成功", "Message sent successfully")
                self.driver.random_wait(2, 4)

    def _go_back(self):
        """Go back twice"""
        with self.driver.step("返回上一页", "Go Back"):
            try:
                self.driver.press_keycode(AndroidKey.BACK)
                logger.info("已返回上一页", "Went back")
                self.driver.random_wait(4)
                self.driver.press_keycode(AndroidKey.BACK)
                logger.info("已返回上一页", "Went back again")
                self.driver.random_wait(2)
            except Exception as e:
                logger.warning("返回失败: {}", "Failed to go back: {}", str(e))

    def run_flow(self):
        """Main business flow"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        if not self.user_id_list:
            logger.error("未提供用户ID列表", "No user ID list provided")
            return

        logger.info(f"共 {len(self.user_id_list)} 个用户需要处理",
                    f"Total {len(self.user_id_list)} users to process")
        self.driver.record(("批量发送私信", "sending bulk DMs"),
                          subject=(f"{len(self.user_id_list)} 个用户",
                                   f"{len(self.user_id_list)} users"),
                          result=("开始逐个搜索并私信", "Started searching and DMing one by one"))

        # Process each user
        for i, user_id in enumerate(self.user_id_list, 1):
            with self.driver.step(f"处理第{i}/{len(self.user_id_list)}个用户",
                                  f"Processing user {i}/{len(self.user_id_list)}"):
                logger.info(f"处理用户: {user_id}", f"Processing user: {user_id}")

                # Search user
                self._search_user(user_id)

                # Switch to users tab
                self._switch_to_users_tab()

                # Enter user profile
                self._enter_user_profile()

                # Click message button
                if self._click_message_button():
                    # Send random message
                    self._send_random_message()
                    self.driver.record(("发送私信", "sending DM"), subject=user_id,
                                       result=("已发送", "Sent"))
                else:
                    self.driver.record(("发送私信", "sending DM"), subject=user_id,
                                       result=("该用户不允许私信，已跳过",
                                               "This user does not accept DMs, skipped"))

                # Go back
                self._go_back()
                self.driver.random_wait(2, 10)

        logger.info("全部任务执行完毕", "All tasks completed")


# ==============================================================
# Program entry
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokBulkDMParams)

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
        "noReset": True,  # 不重置 App 数据
        "fullReset": False,  # 完全重置（卸载重装）
        "forceAppLaunch": True,  # 重新启动，确保从指定 Activity 启动
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 2400,
        "skipDeviceInitialization": True,
        "skipUnlock": True,  # 跳过解锁，节省时间
        "autoGrantPermissions": True,  # 自动授权
        # "ignoreUnimportantViews": True,  # 提升性能:忽略不可见元素，没有文本、没有id和描述的空元素、纯装饰性元素、没有交互功能的元素
        "disableWindowAnimation": True,  # 禁用动画，加速操作
        "uiautomator2ServerLaunchTimeout": 300000,  # 增加超时时间
    }

    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps,
                    app_name=Platform.TIKTOK.app_name, app_version="1.0.0", task_name=register_task_name("TikTok 批量私信", "TikTok Bulk DM"))

    dm = TikTokBulkDM(
        driver=driver,
        **vars(args)
    )

    TaskRunner(driver=driver).run(
        task_func=dm.run_flow
    )
