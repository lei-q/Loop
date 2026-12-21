"""
通用输入发送 - 在当前屏幕上点击输入框、输入内容并发送

不启动、不关闭目标 App，也不要求指定包名或控件 ID：
    - 自动读取当前前台包名并附着到该 App；
    - 优先找 EditText，其次按提示文案 / 坐标定位输入框；
    - 支持回车发送或点击「发送」按钮；
    - 多条内容用 | 分隔，按间隔逐条发送。

适用于 AI 客服、直播间评论、私信等任意「输入框 + 发送」界面。
"""
import os
import sys
import time
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params


@dataclass
class GenericSendParams(BaseScriptArgs):
    """通用输入发送业务参数"""
    content: str = field(default="", metadata={
        "help": "要发送的内容，多条用 | 分隔", "required": True})
    package: str = field(default="", metadata={
        "help": "目标包名；留空则自动读取当前前台 App"})
    input_hint: str = field(default="", metadata={
        "help": "输入框提示文案，用于定位（可选）"})
    input_ratio: str = field(default="", metadata={
        "help": "输入框坐标兜底，格式 x,y，取值 0~1，例如 0.5,0.93"})
    send_mode: str = field(default="enter", metadata={
        "help": "发送方式",
        "choices": {"enter": "回车发送", "button": "点击发送按钮"},
    })
    send_button_text: str = field(default="发送", metadata={
        "help": "发送按钮文案（send_mode=button 时使用）"})
    interval: float = field(default=6.0, metadata={
        "help": "多条内容之间的间隔秒数，默认 6s"})


class GenericSend:
    """在当前屏幕上完成一次或多次「输入 → 发送」。"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(GenericSendParams, kwargs)
        self.driver = driver
        self.content = self.params.content
        self.package = self.params.package
        self.input_hint = self.params.input_hint
        self.input_ratio = self.params.input_ratio
        self.send_mode = (self.params.send_mode or "enter").lower()
        self.send_button_text = self.params.send_button_text or "发送"
        self.interval = self.params.interval or 6.0

    # ------------------------------ 定位 ------------------------------ #
    def _find_input(self):
        """按 EditText → 提示文案 → 坐标的顺序定位输入框。"""
        locators = [(AppiumBy.CLASS_NAME, "android.widget.EditText")]
        if self.input_hint:
            hint = self.input_hint.replace('"', '')
            locators.insert(0, (AppiumBy.XPATH,
                                '//*[contains(@text,"%s") or contains(@hint,"%s")]'
                                % (hint, hint)))
        element = self.driver.find_element(
            locators=locators, timeout=5,
            intent=("定位输入框", "Locate input box"))
        return element.element if element else None

    def _tap_by_ratio(self) -> bool:
        if not self.input_ratio:
            return False
        try:
            x_ratio, y_ratio = [float(item) for item in self.input_ratio.split(",")[:2]]
        except (TypeError, ValueError):
            return False
        x = int(self.driver.screen_width * min(max(x_ratio, 0.0), 1.0))
        y = int(self.driver.screen_height * min(max(y_ratio, 0.0), 1.0))
        self.driver.tap_by_adb(x, y)
        self.driver.random_wait(1, 2)
        return True

    def _click_send(self) -> bool:
        """点击发送按钮；找不到时回退到回车。"""
        text = self.send_button_text.replace('"', '')
        button = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[@text="%s"]' % text),
                (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.ss.android.lark:id/btn_send"]'),
                (AppiumBy.XPATH, '//*[@content-desc="%s"]' % text),
                (AppiumBy.XPATH, '//*[contains(@text,"%s")]' % text),
            ],
            timeout=3, intent=("定位发送按钮", "Locate send button"))
        if button:
            button.element.click()
            return True
        self.driver.press_keycode(AndroidKey.ENTER)
        return True

    # ------------------------------ 发送 ------------------------------ #
    def _send_one(self, text: str) -> bool:
        with self.driver.step("输入并发送", "Type and send"):
            element = self._find_input()
            if element is not None:
                element.click()
                self.driver.random_wait(1, 2)
                element = self._find_input() or element
                element.send_keys(text)
            elif not self._tap_by_ratio():
                raise RuntimeError("未找到输入框，请填写 input_hint 或 input_ratio")
            else:
                self.driver.send_keys(text)
            self.driver.random_wait(1, 2)

            if self.send_mode == "button":
                self._click_send()
            else:
                self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(2, 3)
            self.driver.record(("通用输入发送", "send input"), subject=text[:40],
                               result=("已发送", "Sent"),
                               evidence=("发送截图", self.driver.take_screenshot()))
            return True

    def run_flow(self):
        items = parse_multiline(self.content, "|")
        if not items:
            raise Exception("发送内容为空")
        logger.info("通用发送：设备 {}，包名 {}，共 {} 条",
                    "Generic send: device {}, package {}, {} items",
                    self.driver.device_name, self.package or "当前前台", len(items))
        for index, text in enumerate(items, 1):
            logger.info("发送第 {}/{} 条：{}", "Sending {}/{}: {}", index, len(items), text[:40])
            self._send_one(text)
            if index < len(items):
                time.sleep(self.interval)
        self.driver.record(("通用输入发送完成", "finish generic send"),
                           result=("共发送 %d 条" % len(items), "%d items sent" % len(items)))


def _foreground_package(device: Device) -> str:
    """读取当前前台包名；失败返回空串。"""
    output = device.adb.execute("shell dumpsys window", allow_failure=True) or ""
    for line in output.splitlines():
        if "mCurrentFocus=" in line and "/" in line:
            part = line.split("mCurrentFocus=", 1)[1].strip()
            return part.split("/", 1)[0].strip()
    return ""


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, GenericSendParams)
    args = parser.parse_args()

    device = Device(device_name=args.deviceName, adb_port=args.adbPort)
    package = args.package or _foreground_package(device)
    if not package:
        raise SystemExit("无法读取当前前台 App，请用 package 参数指定包名")

    desired_caps = {
        "platformName": "Android",
        "platformVersion": args.platformVersion,
        "deviceName": args.deviceName,
        "udid": args.deviceName,
        "automationName": "UiAutomator2",
        "appPackage": package,
        "noReset": True,
        "fullReset": False,
        "autoLaunch": False,
        "forceAppLaunch": False,
        "dontStopAppOnReset": True,
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 600,
        "skipDeviceInitialization": True,
        "skipUnlock": True,
        "autoGrantPermissions": True,
        "disableWindowAnimation": True,
        "uiautomator2ServerLaunchTimeout": 300000,
    }

    driver = Driver(
        device=device, appium_url=args.appium_url, job_id=args.job_id,
        desired_caps=desired_caps, app_name=package, app_version="1.0.0",
        task_name=register_task_name("通用输入发送", "Generic Send"),
        keep_alive=True,
    )

    bot = GenericSend(driver=driver, **vars(args))
    TaskRunner(driver=driver, enable_report=False, keep_alive=True).run(
        task_func=bot.run_flow)