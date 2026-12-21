"""
小红书 楼中楼评论脚本 - 在笔记/视频评论区回复含关键词的评论

Features:
    - 打开链接后自动识别视频/图文
    - 展开评论区回复，扫描匹配关键词
    - 支持最大回复次数限制
    - 支持评论文本随机选择和去重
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
from sma_autoui.platform import extract_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.xhs import XHSLoginChecker


@dataclass
class XHSNestedCommentParams(BaseScriptArgs):
    """小红书楼中楼评论脚本业务参数"""
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True, })
    comment_list: str = field(default="", metadata={"help": "二级评论内容,换行分隔多条", "required": True})
    comment_match_keywords: str = field(default="", metadata={"help": "评论匹配关键词（换行分隔）", })
    comment_max_retries: int = field(default=0, metadata={"help": "评论最大重复次数（0=不限制）", })
    max_reply_count: int = field(default=0, metadata={"help": "最大评论次数（0=无限制）"})
    enable_like_collect: int = field(default=0, metadata={
        "help": "是否点赞收藏",
        "choices": {0: "关闭", 1: "开启"},
    })

    # def __post_init__(self):
    #     super().__post_init__()
    #     self.comment_match_keywords = self.comment_match_keywords)


class XHSNestedComment:
    """业务类：小红书楼中楼评论"""

    # 关键结果业务列（评论类：动作/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSNestedCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.comment_list = parse_multiline(self.params.comment_list)
        self.comment_max_retries = self.params.comment_max_retries
        self.max_reply_count = self.params.max_reply_count
        self.comment_match_keywords = parse_multiline(self.params.comment_match_keywords)
        self.enable_like_collect = self.params.enable_like_collect != 0

        # 状态变量（统一统计口径）
        self.used_comments = []
        self.committed_texts = []
        self.reply_count = 0

    def _get_comment_text(self):
        """获取评论文本（避免重复）"""
        comment_list = self.comment_list
        if not comment_list:
            return None

        available = [t for t in comment_list if
                     self.comment_max_retries == 0 or self.used_comments.count(t) < self.comment_max_retries]
        if not available:
            # self.used_comments.clear()
            # available = texts
            return None

        comment = random.choice(available)
        if self.comment_max_retries > 0:
            self.used_comments.append(comment)
        return comment

    def _open_link(self, url):
        """通过 ADB 直接打开链接跳转到小红书"""
        with self.driver.step("打开链接", "Open Link"):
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

    def _try_expand_replies(self, recycler_view):
        with self.driver.step("尝试展开回复", "Try Expand Replies"):
            """尝试展开回复"""
            for locator in [
                '//android.widget.TextView[contains(@text,"展开")]',
                '//android.widget.Button[contains(@text,"展开")]',
            ]:
                try:
                    expand = recycler_view.find_element(AppiumBy.XPATH, locator)
                    expand.click()
                    logger.info("已展开回复", "Expanded replies")
                    self.driver.random_wait(2)
                    return
                except Exception:
                    continue

    def _scan_and_reply(self, recycler_view):
        """扫描评论并回复匹配关键词的评论"""
        keywords = self.comment_match_keywords

        items = recycler_view.find_elements(AppiumBy.XPATH, "./*")
        for item in items:
            if self.max_reply_count > 0 and self.reply_count >= self.max_reply_count:
                logger.info("已达到最大回复次数 {}，停止回复", "Reached max reply count {}", self.max_reply_count)
                return True  # 信号停止

            text_views = item.find_elements(AppiumBy.CLASS_NAME, "android.widget.TextView")
            for tv in text_views:
                try:
                    text = tv.text
                    logger.debug("评论内容: {}", "Comment text: {}", text)
                    if text and any(kw in text for kw in keywords):
                        if text not in self.committed_texts:
                            comment_text = self._get_comment_text()
                            if not comment_text:
                                logger.info("评论文本已经全部使用", "All comment texts have been used")
                                return True
                            with self.driver.step("浏览评论进行构建子评论", "Browse comments to reply"):
                                self.driver.tap_element(tv, position=(0, 0))

                                self.driver.random_wait(1)

                                input_box = self.driver.find_element(
                                    locators=[
                                        (AppiumBy.XPATH, '//android.widget.EditText'),
                                    ],
                                    timeout=5,
                                    intent=("查找评论输入框", "Type reply"),
                                    critical=True,
                                ).element
                                if not input_box:
                                    logger.info("未找到输入框，可能是头像包含关键字",
                                                "Input box not found, may be avatar contains keyword")
                                    if self.driver.find_element(
                                            locators=[
                                                (AppiumBy.XPATH,
                                                 "//android.widget.ImageView[@content-desc='个人页头图']"),
                                            ],
                                            timeout=5,
                                            intent=("查找个人页头图", "Find profile header"),
                                    ).element:
                                        self.driver.press_keycode(AndroidKey.BACK)
                                    continue
                                input_box.send_keys(comment_text)
                                self.driver.random_wait(1)

                                send_btn = self.driver.find_element(
                                    locators=[
                                        (AppiumBy.XPATH, '//android.widget.TextView[@text="发送"]'),
                                    ],
                                    timeout=5,
                                    intent=("点击发送", "Click send"),
                                ).element
                                if send_btn:
                                    send_btn.click()
                                    self.driver.random_wait(2)
                                    logger.info("回复成功: {}", "Reply sent: {}", comment_text)
                                    try:
                                        screenshot_b64 = self.driver.take_screenshot()
                                    except Exception as e:
                                        logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                                        screenshot_b64 = ""
                                    self.driver.record(("提交二级评论", "submitting nested comment"),
                                                       subject=text.strip()[:40],
                                                       result=("已回复匹配评论",
                                                               "Matched comment replied"),
                                                       evidence=(f"评论_{comment_text}", screenshot_b64))
                                    try:
                                        kr = self.driver.key_result
                                        if not getattr(self, "_key_result_registered", False):
                                            kr.register_fields(self.KEY_RESULT_FIELDS)
                                            self._key_result_registered = True
                                        kr.configure(account_id=self.account_id, action="comment")
                                        kr.add(action="comment", comment_text=comment_text, result="已发送评论")
                                    except Exception as e:
                                        logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

                                self.committed_texts.append(text)

                                self.reply_count += 1

                                if self.max_reply_count > 0 and self.reply_count >= self.max_reply_count:
                                    return True
                except Exception:
                    continue
        return False

    def _check_reached_bottom(self):
        """检查是否到底"""
        bottom = self.driver.find_element(
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("到底")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("被折叠的评论")'),
            ],
            timeout=2,
            intent=("检查是否到底", "Check if reached bottom"),
        ).element
        return bottom is not None

    def _process_video_comments(self):
        """处理视频评论区回复"""
        with self.driver.step("处理视频评论区", "Process Video Comments"):
            # 尝试点赞和收藏

            # 进入评论区
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"评论")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().className("android.widget.Button").descriptionContains("评论")'),
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
                critical=True,
            ).element
            comment_btn.click()
            self.driver.random_wait(2)

            scroll_count = 0
            while True:
                view = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH, '(//androidx.recyclerview.widget.RecyclerView)[1]'),
                    ],
                    timeout=5,
                    intent=("查找评论列表", "Find comment list"),
                ).elements
                if not view:
                    break

                self._try_expand_replies(view[-1])

                # 重新获取
                view = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH, '(//androidx.recyclerview.widget.RecyclerView)[1]'),
                    ],
                    timeout=5,
                    intent=("刷新评论列表", "Refresh comment list"),
                ).elements
                if view and self._scan_and_reply(view[-1]):
                    break

                self.driver.scroll_from_to(start_x_ratio=0.5, start_y_ratio=0.8, end_x_ratio=0.5, end_y_ratio=0.6)
                scroll_count += 1

                if scroll_count > 3 and self._check_reached_bottom():
                    logger.info("评论已到底", "Reached comment bottom")
                    break

    def _process_article_comments(self):
        """处理图文评论区回复"""
        with self.driver.step("处理图文评论区", "Process Article Comments"):
            # 滚动到评论区
            self._scroll_to_comment_section()

            scroll_count = 0
            while True:
                if self.max_reply_count > 0 and self.reply_count >= self.max_reply_count:
                    break

                recycler = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH, '(//androidx.recyclerview.widget.RecyclerView)[1]'),
                    ],
                    timeout=5,
                    intent=("查找评论列表", "Find comment list"),
                ).elements
                if not recycler:
                    break

                self._try_expand_replies(recycler[-1])

                recycler = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH, '(//androidx.recyclerview.widget.RecyclerView)[1]'),
                    ],
                    timeout=5,
                    intent=("刷新评论列表", "Refresh comment list"),
                ).elements
                if recycler and self._scan_and_reply(recycler[-1]):
                    break

                self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                scroll_count += 1

                if scroll_count > 3 and self._check_reached_bottom():
                    logger.info("评论已到底", "Reached comment bottom")
                    break

    def _scroll_to_comment_section(self):
        """滚动到评论区域"""
        with self.driver.step("滚动到评论区域", "Scroll to comment section"):
            keywords = ["评论", "说出你的想法"]
            keyword_conditions = " or ".join([f"contains(@text, '{kw}')" for kw in keywords])

            for _ in range(10):
                elem = self.driver.find_element(
                    locators=[(AppiumBy.XPATH,
                               f'//android.widget.TextView[({keyword_conditions})]')],
                    timeout=3,
                    intent=("查找评论区域", "Find comment section"),
                ).element
                if elem:
                    self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                    return
                self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                self.driver.random_wait(1)

    def _try_like_and_collect(self):
        """尝试点赞和收藏"""
        with self.driver.step("进行点赞操作", "Perform like action"):
            # jitter=10 让双击落点在屏幕中心 ±10px 内随机，避免固定坐标被风控识别
            self.driver.tap_by_adb(self.driver.screen_width // 2, self.driver.screen_height // 2,
                                   n_clicks=2, jitter=10)
            self.driver.random_wait(1, 3)
            logger.info("点赞完成", "Liked")

        with self.driver.step("进行收藏操作", "Perform collect action"):
            collect_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc, "收藏")]'),
                    (AppiumBy.XPATH, '//android.widget.LinearLayout[contains(@content-desc, "收藏")]')
                          ],
                timeout=3,
                intent=("点击收藏", "Click collect"),
                critical=True,
            ).element
            if collect_btn and "已收藏" not in (collect_btn.get_attribute("content-desc") or ""):
                collect_btn.click()
                self.driver.random_wait(1, 3)
                logger.info("收藏完成", "Collected")

    def _leave_comment(self):
        """判断视频/图文并进入评论区回复"""
        with self.driver.step("进入评论区并回复", "Enter comments and reply"):
            if self.enable_like_collect:
                self._try_like_and_collect()
            # 检测是否为视频
            is_video = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]'),
                ],
                timeout=2,
                intent=("检测视频页面", "Detect video page"),
            ).element
            if is_video:
                logger.info("检测为视频页面", "Detected as video page")
                self._process_video_comments()
            else:
                logger.info("检测为图文页面", "Detected as article page")
                self._process_article_comments()

    def _process_single_url(self, url):
        """处理单个链接"""
        with self.driver.step(f"处理链接: {url}", f"Process URL: {url}"):
            self.reply_count = 0
            self._open_link(url)
            self.driver.random_wait(2)
            self._leave_comment()
            self.driver.random_wait(3, 5)

    def run_flow(self):
        """主业务流"""

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()


        # 解析链接
        url_lines = self.target_url_list
        target_urls = [extract_url(line, platform=Platform.XHS) for line in url_lines]
        target_urls = [url for url in target_urls if url]

        if not target_urls:
            logger.error("未找到有效链接", "No valid URLs found")
            return

        logger.info("共 {} 个有效链接", "{} valid URLs", len(target_urls))
        self.driver.record(("开始楼中楼评论", "starting nested comment"),
                           result=("共 %d 个链接待处理" % len(target_urls),
                                   "%d links to process" % len(target_urls)))

        for i, url in enumerate(target_urls):
            logger.info("处理第 {}/{} 个链接", "Processing {}/{}", i + 1, len(target_urls))
            max_retries = 2
            for attempt in range(max_retries + 1):
                try:
                    self._process_single_url(url)
                    break
                except Exception as e:
                    if attempt < max_retries:
                        logger.warning("重试 {}/{}", "Retry {}/{}", attempt + 1, max_retries)
                        self.driver.random_wait(3)
                    else:
                        logger.error("处理链接最终失败: {}", "Final failure: {}", e)
                        self.driver.record(("处理链接", "processing link"),
                                           result=("最终失败：%s" % str(e)[:60],
                                                   "Failed after retries: %s" % str(e)[:60]))

        self.driver.record(("完成楼中楼评论", "finishing nested comment"),
                           result=("共回复 %d 条评论" % self.reply_count,
                                   "%d comments replied" % self.reply_count))
        logger.info("楼中楼评论任务完成", "Nested comment task completed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSNestedCommentParams)

    args = parser.parse_args()

    package_info = (Platform.XHS.package, Platform.XHS.activity)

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
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书楼中楼评论", "XHS Nested Comment"))

    commenter = XHSNestedComment(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(
        task_func=commenter.run_flow
    )
