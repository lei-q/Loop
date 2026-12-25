"""
小红书 直播间评论脚本 - 在直播间中批量发送评论

Features:
    - 通过浏览器打开链接跳转到小红书直播间
    - 在直播间中循环发送多条评论
    - 支持自定义评论间隔时间
    - 截图作为记录证据，收尾统一上传
"""
import sys
import os
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import extract_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.xhs import XHSLoginChecker


@dataclass
class XHSLiveCommitParams(BaseScriptArgs):
    """小红书直播间评论脚本业务参数"""
    target_url: str = field(default="", metadata={"help": "直播间链接", "required": True,})
    comment_list: str = field(default="这个真的有意思\n主播讲得好细\n刚来，学到东西了", metadata={"help": "评论列表（换行分隔）",})
    min_interval: int = field(default=30, metadata={"help": "最小评论间隔（秒）"})
    max_interval: int = field(default=60, metadata={"help": "最大评论间隔（秒）"})

    # def __post_init__(self):
    #     super().__post_init__()
    #     self.comment_list = self.comment_list.replace("\\n", "\n")


class XHSLiveCommit:
    """业务类：小红书直播间评论"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSLiveCommitParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url = self.params.target_url
        self.comment_list_text = parse_multiline(self.params.comment_list)
        self.min_interval = self.params.min_interval
        self.max_interval = self.params.max_interval

        # 评论输入框位置缓存
        self.comment_input_location = None

        # 状态变量（统一统计口径）
        self.comment_count = 0

    def _open_link(self, url):
        """通过浏览器打开链接，由系统 deep link 跳转到小红书直播间"""
        with self.driver.step("浏览器打开链接", "Open Link via Browser"):
            self.driver.browser.open_url(url)
            self.driver.random_wait(8, 12)

            open_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "打开")]'),
                    (AppiumBy.XPATH,
                     '//android.widget.Button[@resource-id="com.android.chrome:id/message_primary_button"]'),
                ],
                timeout=10,
                intent=("点击在小红书打开", "Click open in XHS"),
            ).element
            if open_btn:
                open_btn.click()
                self.driver.random_wait(3)
                logger.info("已点击在小红书打开", "Clicked open in XHS")
            else:
                go_to_app = self.driver.find_ocr(['去APP看更多', '内打开'],
                                                 intent=("点击去APP看更多", "Click 'Go to App'"))
                if go_to_app.point:
                    x, y = go_to_app.point
                    self.driver.tap_by_adb(x, y)


    def _find_comment_input(self):
        """查找并点击评论输入框，缓存位置"""
        if self.comment_input_location:
            x, y = self.comment_input_location
            self.driver.tap_by_adb(x, y)
            logger.info("使用缓存位置点击评论输入框: ({}, {})", "Using cached position: ({}, {})", x, y)
            self.driver.random_wait(3)
            return True

        # 首次查找评论输入框
        comment_input = self.driver.find_element(
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("说点什么")'),
                (AppiumBy.XPATH, '//android.widget.Button[@content-desc="评论输入框"]'),
            ],
            timeout=5,
            intent=("查找评论输入框", "Find comment input"),
        ).element

        if comment_input:
            center_x, center_y = self.driver.element_center(comment_input)
            self.comment_input_location = (center_x, center_y)

            self.driver.tap_by_adb(center_x, center_y)
            logger.info("找到评论输入框并保存位置: ({}, {})", "Found input and saved: ({}, {})", center_x, center_y)
            self.driver.random_wait(3)
            return True

        return False

    def _leave_comment(self, comment_text):
        """在直播间发送一条评论"""
        with self.driver.step(f"发送评论: {comment_text}", f"Send comment: {comment_text}"):
            if not self._find_comment_input():
                raise Exception("未找到评论输入框")

            # 输入评论内容
            input_box = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入评论", "Type comment"),
                critical=True,
            ).element
            input_box.send_keys(str(comment_text))
            self.driver.random_wait(3, 5)

            # 点击发送
            send_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("发送")'),
                ],
                timeout=5,
                intent=("点击发送", "Click send"),
                critical=True,
            ).element
            send_btn.click()
            self.driver.random_wait(2)
            self.comment_count += 1
            logger.info("评论发送成功: {}", "Comment sent: {}", comment_text)
            # 截图作为这条记录的佐证，收尾统一上传并渲染在记录下面
            try:
                screenshot_b64 = self.driver.take_screenshot()
            except Exception as e:
                logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                screenshot_b64 = ""
            self.driver.record(("发送评论", "sending comment"), subject=str(comment_text),
                               result=("已发送", "Sent"),
                               evidence=(f"直播间互动_{comment_text}", screenshot_b64))

    def run_flow(self):
        """主业务流"""

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始直播评论", "starting live commenting"),
                           result=("准备进入目标直播间", "Ready to enter target live room"))

        # 解析并打开链接
        url = extract_url(self.target_url, platform=Platform.XHS)
        if not url:
            raise ValueError("未找到有效的小红书链接")

        self._open_link(url)
        self.driver.random_wait(3)

        # 解析评论列表
        comments = self.comment_list_text
        if not comments:
            logger.error("没有可用的评论内容", "No comments available")
            return

        logger.info("共 {} 条评论待发送", "{} comments to send", len(comments))

        # 循环发送评论
        for i, comment in enumerate(comments):
            try:
                # 等待随机间隔（非首条评论）
                if i > 0:
                    wait_time = random.randint(self.min_interval, self.max_interval)
                    logger.info("等待 {} 秒后发送评论", "Wait {} seconds before comment", wait_time)

                    # 分段等待，模拟真实浏览
                    iter_times = random.randint(3, 10)
                    for _ in range(iter_times):
                        self.driver.tap_by_adb(
                            int(self.driver.screen_width * 0.15),
                            int(self.driver.screen_height * 0.5)
                        )
                        self.driver.random_wait(
                            int(wait_time / iter_times) + 3,
                            int(wait_time / iter_times) + 20
                        )

                logger.info("发送第 {}/{} 条评论", "Sending comment {}/{}", i + 1, len(comments))
                self._leave_comment(comment)

            except Exception as e:
                logger.error("发送评论 '{}' 失败: {}", "Failed to send '{}': {}", comment, e)
                self.driver.record(("发送评论", "sending comment"), subject=str(comment),
                                   result=("失败：%s" % str(e)[:60],
                                           "Failed: %s" % str(e)[:60]))
                continue

        self.driver.record(("完成直播评论", "finishing live commenting"),
                           result=("共发送 %d 条评论" % self.comment_count,
                                   "%d comments sent" % self.comment_count))
        logger.info("直播间评论任务完成", "Live comment task completed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSLiveCommitParams)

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
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书直播间评论", "XHS Live Scraper"))

    # 2. 实例化业务类
    scraper = XHSLiveCommit(driver=driver, **vars(args))

    # 3. 交给健壮的引擎运行
    TaskRunner(driver=driver).run(
        task_func=scraper.run_flow
    )
