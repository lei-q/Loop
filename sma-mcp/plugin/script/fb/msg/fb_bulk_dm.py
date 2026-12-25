"""
Facebook Bulk DM - 基于新框架的 Facebook 批量私信脚本

业务流程：
    - 登录检查
    - 逐个目标用户名：搜索人名（下拉唤出顶部搜索栏 → Search → 输入 → ENTER）
    - 搜索结果页切换 People 标签
    - 在结果列表中查找 content-desc 与用户名完全一致的行（找不到则跳过该用户）
    - 点击精确匹配行进入主页，点击 Message 按钮（没有则跳过该用户）
    - 在 Messenger 输入框输入话术（随机选一条）并发送
    - 返回搜索结果页，清空顶部搜索框继续搜索下一个用户（无需回首页）
    - 全程在内存记录结果（SUCCESS / PROFILE_NOT_FOUND / MESSAGE_BUTTON_NOT_FOUND / SEND_FAILED / ERROR），结束日志汇总

UI 结构（com.facebook.katana，Inspector 实测）：
    - People 标签：android.widget.Button，content-desc="People"
    - People 结果行：android.widget.Button，content-desc 恰为人名即精确行
      （非精确行带后缀，如 "AdamW, Comedian · 10M Followers · 10M followers"）
    - 主页 Message 按钮：android.widget.Button，content-desc="Message"
    - 聊天输入框：android.widget.EditText，content-desc="Type a message"
    - 搜索结果页判据：People 结果列表 androidx.recyclerview.widget.StaggeredGridLayoutManager
      （发送完成后返回该页，复用顶部搜索框继续搜索，无需回首页）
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
from sma_autoui.common import logger, now_str, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.fb import FacebookLoginChecker

# 搜索结果页顶部 People 标签按钮（accessibility id = "People"）
_PEOPLE_TAB_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="People"]'),
]

# 主页 Message 按钮
_MESSAGE_BTN_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Message"]'),
]

# Messenger 聊天输入框
_CHAT_INPUT_LOCATORS = [
    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
]

# 发送按钮（输入内容后才出现）
_SEND_BTN_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Send"]'),
    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("Send")'),
]

# 搜索结果页 People 结果列表（仅结果页存在，作为返回结果页继续搜索的判据）
_RESULTS_LIST_LOCATORS = [
    (AppiumBy.XPATH, '//androidx.recyclerview.widget.StaggeredGridLayoutManager'),
    (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.StaggeredGridLayoutManager'),
]


@dataclass
class FacebookBulkDMParams(BaseScriptArgs):
    """Facebook 批量私信脚本业务参数"""
    user_name_list: str = field(default="", metadata={"help": "目标用户名列表（换行分隔，逐个搜索并私信）",})
    message_list: str = field(default="", metadata={"help": "私信话术列表（换行分隔，每次随机选一条）",})


class FacebookBulkDM:
    """Facebook 批量私信业务类"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookBulkDMParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.user_name_list = parse_multiline(self.params.user_name_list)
        self.message_list = parse_multiline(self.params.message_list)
        if not self.message_list:
            logger.warning("未提供私信话术列表，使用默认话术", "No message list provided, using default message")
            # 仅兜底：默认给几句日常招呼，避免固定「你好！」显得机械；按目标用户语言自行覆盖
            self.message_list = [
                "你好，看到你的主页，来打个招呼",
                "嗨，刚好刷到你，感觉挺有意思",
                "你好呀，之前看到你的内容，印象挺深",
            ]

        # 结果记录
        self.results = []

    # ================================================================
    #  搜索与结果匹配
    # ================================================================
    def _open_search(self, word: str):
        """打开搜索框并执行搜索，停留在搜索结果页"""
        with self.driver.step(f"搜索: {word}", f"Search: {word}"):

            # 已在搜索结果页（非首个关键词）：清空顶部搜索框直接续搜，无需回首页重走入口
            if self.driver.find_element(
                    locators=_RESULTS_LIST_LOCATORS,
                    timeout=3,
                    intent=("判断是否已在搜索结果页", "Check if on search results page"),
                    critical=False,
            ).element:
                logger.info("已在搜索结果页，复用顶部搜索框续搜", "On results page, reuse top search box")
                edit_view = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                        (AppiumBy.XPATH, '//android.widget.EditText'),
                    ],
                    timeout=5,
                    intent=("点击顶部搜索框", "Click top search box"),
                    critical=True,
                ).element
                edit_view.click()
                self.driver.random_wait(1, 2)
                # 点击后可能原地编辑或跳输入页，重新取输入框防元素失效
                edit_view = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                        (AppiumBy.XPATH, '//android.widget.EditText'),
                    ],
                    timeout=5,
                    intent=("清空并输入搜索词", "Clear and input search word"),
                    critical=True,
                ).element
                edit_view.clear()
                edit_view.send_keys(word)
                self.driver.press_keycode(AndroidKey.ENTER)
                self.driver.random_wait(6, 9, description=("等待搜索结果加载", "Wait for search results"))
                return

            self.driver.random_wait(3, 5, description=("等待信息流稳定", "Wait for feed to settle"))

            # 慢速长距离下拉，唤出被收起的顶部搜索栏（过短过快会被当成 fling，顶栏不联动）
            self.driver.scroll_from_to(0.9, 0.55, 0.87, 0.85, duration=200)
            self.driver.random_wait(3, 5)


            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Search"]'),
                    (AppiumBy.ACCESSIBILITY_ID, 'Search'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=True,
            ).element
            search_btn.click()
            self.driver.random_wait(2, 4)

            edit_view = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                    (AppiumBy.XPATH, '//android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索词", "Input search word"),
                critical=True,
            ).element
            edit_view.send_keys(word)
            self.driver.press_keycode(AndroidKey.ENTER)
            # 搜索结果页加载较慢，给足等待
            self.driver.random_wait(6, 9, description=("等待搜索结果加载", "Wait for search results"))

    def _switch_to_people_tab(self) -> bool:
        """搜索结果页切换到 People 标签"""
        with self.driver.step("切换 People 标签", "Switch to People tab"):
            tab = self.driver.find_element(
                locators=_PEOPLE_TAB_LOCATORS,
                timeout=8,
                intent=("点击 People 标签", "Click People tab"),
                critical=False,
            ).element
            if not tab:
                logger.warning("未找到 People 标签", "People tab not found")
                return False
            tab.click()
            self.driver.random_wait(3, 5, description=("等待 People 结果加载", "Wait for People results"))
            return True

    def _find_exact_row(self, name: str):
        """在 People 结果中查找 content-desc 与用户名完全一致的行，找不到返回 None"""
        with self.driver.step(f"查找精确匹配: {name}", f"Find exact match: {name}"):
            locators = [(AppiumBy.XPATH, f'//android.widget.Button[contains(@content-desc,"{name},")]')]

            row = self.driver.find_element(
                locators=locators,
                timeout=5,
                intent=("查找人名完全一致的结果行", "Find exact-match result row"),
                critical=False,
            ).element
            if row:
                logger.info("找到完全一致的结果行：{}", "Exact-match row found: {}", name)
                return row

            logger.warning("未找到人名完全一致的结果：{}", "No exact-match result for: {}", name)
            return None

    # ================================================================
    #  主页私信
    # ================================================================
    def _click_message_button(self) -> bool:
        """主页点击 Message 按钮进入聊天页，没有 Message 按钮返回 False"""
        with self.driver.step("点击 Message 按钮", "Click Message button"):
            message_btn = self.driver.find_element(
                locators=_MESSAGE_BTN_LOCATORS,
                timeout=8,
                intent=("点击 Message 按钮", "Click Message button"),
                critical=False,
            ).element
            if not message_btn:
                logger.warning("主页无 Message 按钮", "Message button not found on profile")
                return False
            message_btn.click()
            self.driver.random_wait(4, 6, description=("等待聊天页加载", "Wait for chat page"))
            return True

    def _send_message(self, message: str) -> bool:
        """聊天页输入话术并发送"""
        with self.driver.step("发送私信", "Send DM"):
            input_box = self.driver.find_element(
                locators=_CHAT_INPUT_LOCATORS,
                timeout=8,
                intent=("定位私信输入框", "Find message input box"),
                critical=False,
            ).element
            if not input_box:
                logger.warning("未找到私信输入框", "Message input box not found")
                return False

            # 逐字符模拟真人输入，避免一次性注入被风控检测
            # self.driver.type_text(input_box, message)
            input_box.send_keys(message)
            logger.info("话术已输入：{}", "Message typed: {}", message[:30])
            self.driver.random_wait(1, 2)

            send_btn = self.driver.find_element(
                locators=_SEND_BTN_LOCATORS,
                timeout=8,
                intent=("点击发送按钮", "Click send button"),
                critical=False,
            ).element
            if not send_btn:
                logger.warning("未找到发送按钮", "Send button not found")
                return False
            send_btn.click()
            logger.info("私信已发送", "DM sent")
            self.driver.random_wait(2, 4)
            return True

    # ================================================================
    #  返回与记录
    # ================================================================
    def _back_to_results(self, depth: int):
        """按已进入的页面层数返回搜索结果页（结果页=0，主页=1，聊天=2），以结果列表为判据防过冲"""
        if depth <= 0:
            return
        with self.driver.step("返回搜索结果页", "Back to search results"):
            self.driver.back_until(
                target_locators=_RESULTS_LIST_LOCATORS,
                max_presses=depth,
                interval=1.5,
                description=("返回搜索结果页", "back to search results"),
            )
            self.driver.random_wait(2, 4)

    def _record(self, user: str, message: str, status: str, error_info: str = "",
                evidence=None):
        """记录一条处理结果"""
        self.results.append({
            "job_id": self.job_id or "",
            "account_id": self.account_id,
            "target_user": user,
            "message": message,
            "status": status,
            "error_info": error_info,
            "sent_at": now_str(),
        })
        if status == "SUCCESS":
            self.driver.record(("发送私信", "sending DM"), subject=user,
                               result=("私信已发送", "DM sent"), evidence=evidence)
        else:
            self.driver.record(("发送私信", "sending DM"), subject=user,
                               result=(f"未发送：{error_info or status}",
                                       f"Not sent: {error_info or status}"))

    # ================================================================
    #  单个用户处理
    # ================================================================
    def _process_user(self, name: str):
        """处理单个目标用户：搜索 → 精确匹配 → 主页 Message → 发送 → 返回"""
        message = random.choice(self.message_list)
        try:
            self._open_search(name)

            if not self._switch_to_people_tab():
                self._record(name, message, "PROFILE_NOT_FOUND", "未找到 People 标签")
                return

            row = self._find_exact_row(name)
            if not row:
                self._record(name, message, "PROFILE_NOT_FOUND", "未找到人名完全一致的结果")
                return

            row.click()
            self.driver.random_wait(4, 7, description=("等待主页加载", "Wait for profile page"))
            # depth = 1

            if not self._click_message_button():
                self._record(name, message, "MESSAGE_BUTTON_NOT_FOUND", "主页无 Message 按钮")
                return

            if self._send_message(message):
                self._record(name, message, "SUCCESS",
                             evidence=(f"私信_{name[:15]}",
                                       self.driver.take_screenshot()))
            else:
                self._record(name, message, "SEND_FAILED", "消息发送失败")

        except Exception as e:
            logger.error("处理用户 [{}] 时出错: {}", "Error processing user [{}]: {}", name, e)
            self._record(name, message, "ERROR", str(e))
        finally:
            self._back_to_results(3)

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """Facebook 批量私信主流程"""
        self.login_checker.ensure_logged_in()

        if not self.user_name_list:
            logger.error("未提供用户名列表", "No user name list provided")
            return

        logger.info("共 {} 个用户需要处理", "Total {} users to process", len(self.user_name_list))

        self.driver.record(("开始私信", "starting DM"),
                           subject=(f"{len(self.user_name_list)} 个目标用户",
                                    f"{len(self.user_name_list)} target users"),
                           result=("已进入私信流程", "DM flow started"))

        for i, name in enumerate(self.user_name_list, 1):
            with self.driver.step(f"处理第{i}/{len(self.user_name_list)}个用户",
                                  f"Processing user {i}/{len(self.user_name_list)}"):
                logger.info("处理用户: {}", "Processing user: {}", name)
                self._process_user(name)
                self.driver.random_wait(2, 6)

        success = sum(1 for r in self.results if r["status"] == "SUCCESS")
        logger.info("任务完成 - 共处理 {} 个用户，成功发送 {} 条私信",
                    "Task completed - processed {} users, sent {} DMs",
                    len(self.results), success)
        self.driver.record(("结束私信", "finishing DM"),
                           result=(f"处理 {len(self.results)} 个用户，成功 {success} 条",
                                   f"Processed {len(self.results)} users, {success} sent"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookBulkDMParams)

    args = parser.parse_args()

    package_info = (Platform.FB.package, Platform.FB.activity)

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
        app_name=Platform.FB.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Facebook 批量私信", "Facebook Bulk DM"),
    )

    dm = FacebookBulkDM(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=dm.run_flow,
    )
