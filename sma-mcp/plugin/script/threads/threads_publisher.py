# -*- coding: utf-8 -*-
"""Threads 纯文字发帖脚本 - 发布一条纯文字帖子，可选追加 #话题

业务流程：
    登录检查 → 打开发帖入口 → 选择文字帖 → 输入正文 → 追加话题
    → 点击发布 → 校验发布结果 → 记录证据与关键结果

``publish=False`` 时不点发布，只把内容填好停在编辑页，便于人工确认。
任何必需控件未命中都会抛出带「已尝试选择器」的中文异常，并先落一条失败证据。
"""
import os
import sys
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params,
)
from sma_autoui.platform.threads import ThreadsLoginChecker


# 发帖入口：底部导航的创建按钮（文案随语言与版本变化，按顺序尝试）
_CREATE_ENTRY_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Create"]'),
    (AppiumBy.ACCESSIBILITY_ID, 'Create'),
    (AppiumBy.XPATH, '//*[@content-desc="Create"]'),
    (AppiumBy.XPATH, '//*[@content-desc="创建"]'),
    (AppiumBy.XPATH, '//*[@content-desc="发帖"]'),
    (AppiumBy.XPATH, '//*[@content-desc="新帖"]'),
    (AppiumBy.XPATH, '//*[@content-desc="Post"]'),
    (AppiumBy.XPATH, '//*[@content-desc="Write"]'),
]

# 文字帖选项：部分版本点击创建后先弹出「文字 / 图片」选择面板
_TEXT_POST_OPTION_LOCATORS = [
    (AppiumBy.XPATH, '//*[@content-desc="Text"]'),
    (AppiumBy.XPATH, '//*[@content-desc="文字"]'),
    (AppiumBy.XPATH, '//*[@text="Text"]'),
    (AppiumBy.XPATH, '//*[@text="文字"]'),
]

# 正文输入框
_COMPOSER_LOCATORS = [
    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
    (AppiumBy.XPATH, '//android.widget.EditText'),
    (AppiumBy.XPATH, '//*[@content-desc="Write something..."]'),
    (AppiumBy.XPATH, '//*[contains(@content-desc,"说点什么")]'),
]

# 发布按钮
_PUBLISH_BUTTON_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@content-desc="Post"]'),
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Post"]'),
    (AppiumBy.XPATH, '//*[@content-desc="Post"]'),
    (AppiumBy.XPATH, '//*[@content-desc="发布"]'),
    (AppiumBy.XPATH, '//*[@content-desc="发帖"]'),
    (AppiumBy.XPATH, '//*[@text="Post"]'),
    (AppiumBy.XPATH, '//*[@text="发布"]'),
]

# 发布成功提示（Toast / 顶部提示条，文案随语言变化）
_POSTED_TOAST_LOCATORS = [
    (AppiumBy.XPATH, '//*[contains(@text,"已发布")]'),
    (AppiumBy.XPATH, '//*[contains(@text,"发布成功")]'),
    (AppiumBy.XPATH, '//*[contains(@text,"Your thread was posted")]'),
    (AppiumBy.XPATH, '//*[contains(@text,"Your post was posted")]'),
    (AppiumBy.XPATH, '//*[contains(@content-desc,"Your thread was posted")]'),
]

# 信息流帖子文本：回到信息流即视为发帖成功（与养号脚本同一 resource-id）
_FEED_TEXT_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@resource-id="feed_post_text"]'),
]


def _format_locators(locators) -> str:
    """把选择器列表拼成可读字符串，用于失败时的中文报错。"""
    return "、".join("%s=%s" % (by, value) for by, value in locators)


def _parse_topics(raw) -> list:
    """话题词解析：兼容换行、英文逗号、中文逗号与字面量 \\n，自动去掉已有 # 前缀。"""
    if not raw:
        return []
    text = str(raw).replace("\\n", "\n").replace("，", ",")
    topics = []
    for chunk in text.replace(",", "\n").splitlines():
        tag = chunk.strip().lstrip("#").strip()
        if tag and tag not in topics:
            topics.append(tag)
    return topics


@dataclass
class ThreadsPublisherParams(BaseScriptArgs):
    """Threads 纯文字发帖脚本业务参数"""
    content: str = field(default="", metadata={
        "help": "帖子正文，支持换行（多段正文用换行分隔）",
        "required": True,
    })
    topics: str = field(default="", metadata={
        "help": "话题词，换行或逗号分隔，可选；自动追加为 #话题 形式",
    })
    publish: bool = field(default=True, metadata={
        "help": "True=填写后点击发布；False=只填好内容停在编辑页，便于人工确认",
    })


class ThreadsPublisher:
    """Threads 纯文字发帖业务类"""

    # 关键结果业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "topics", "label": "话题", "type": "text"},
        {"key": "published", "label": "是否已发布", "type": "checkbox"},
        {"key": "screenshot", "label": "发布截图", "type": "attachment"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(ThreadsPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id          # 留痕与产物上传都依赖它
        self.account_id = self.params.account_id
        self.login_checker = ThreadsLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.content = (self.params.content or "").strip()
        self.topics = _parse_topics(self.params.topics)
        self.publish = bool(self.params.publish)

        # 状态
        self.published = False
        self._key_result_registered = False

    # ================================================================
    #  页面操作
    # ================================================================
    def _open_composer(self):
        """打开发帖页：优先元素定位，其次 OCR 文案兜底。"""
        entry = self.driver.find_element(
            locators=_CREATE_ENTRY_LOCATORS,
            timeout=8,
            intent=("发帖入口", "composer entry"),
        )
        if entry.found:
            entry.element.click()
            logger.info("已点击发帖入口（元素定位）", "Composer entry clicked (element)")
        else:
            ocr = self.driver.find_ocr(
                ["Create", "创建", "Post", "发帖", "新帖", "Write"],
                intent=("发帖入口", "composer entry"),
            )
            if not ocr.found:
                raise RuntimeError(
                    "未找到发帖入口，已尝试选择器：%s；OCR 文案：Create/创建/Post/发帖/新帖/Write"
                    % _format_locators(_CREATE_ENTRY_LOCATORS))
            self.driver.tap_by_adb(*ocr.point)
            logger.info("已点击发帖入口（OCR 兜底）", "Composer entry clicked (OCR fallback)")

        self.driver.random_wait(3, 5, description=("等待发帖页加载", "Wait for composer"))
        self._choose_text_post()

    def _choose_text_post(self):
        """选择文字帖：多数版本点创建后直接进入文字编辑页，没有独立选项。"""
        option = self.driver.find_element(
            locators=_TEXT_POST_OPTION_LOCATORS,
            timeout=3,
            intent=("文字帖选项", "text post option"),
        )
        if option.found:
            option.element.click()
            self.driver.random_wait(1, 3)
            logger.info("已选择文字帖选项", "Text post option selected")
            return
        # 没有独立选项属正常情况，继续走默认文字编辑页，但要在日志里说清楚
        logger.info("未发现独立的文字帖选项，按默认文字编辑页继续",
                    "No standalone text option, continue with default text composer")

    def _fill_content(self):
        """输入正文：优先 EditText，找不到时回退 mobile: type。"""
        box = self.driver.find_element(
            locators=_COMPOSER_LOCATORS,
            timeout=8,
            intent=("正文输入框", "content input box"),
        )
        if box.found:
            box.element.click()
            self.driver.random_wait(1, 2)
            box.element.send_keys(self.content)
            logger.info("正文已输入（{} 字）", "Content typed ({} chars)", len(self.content))
            self.driver.record(("填写正文", "fill content"), subject=self.content[:20],
                               result=("正文已填入编辑框", "Content filled"))
            self.driver.random_wait(2, 3)
            return

        # 兜底：先点编辑区拿焦点，再用 mobile: type 注入文本
        logger.warning("未找到正文输入框，回退 mobile: type 输入",
                       "Composer not found, fallback to mobile: type")
        placeholder = self.driver.find_ocr(
            ["Write something", "说点什么", "Start a thread", "分享你的想法"],
            intent=("编辑区占位文案", "composer placeholder"),
        )
        if placeholder.found:
            self.driver.tap_by_adb(*placeholder.point)
        else:
            self.driver.tap_by_adb(self.driver.screen_width // 2,
                                   int(self.driver.screen_height * 0.35))
        self.driver.random_wait(1, 2)
        try:
            self.driver.driver.execute_script("mobile: type", {"text": self.content})
        except Exception as exc:
            raise RuntimeError(
                "未找到正文输入框且 mobile: type 输入失败，已尝试选择器：%s（错误：%s）"
                % (_format_locators(_COMPOSER_LOCATORS), exc))
        logger.info("正文已通过 mobile: type 输入（{} 字）",
                    "Content typed via mobile: type ({} chars)", len(self.content))
        self.driver.record(("填写正文", "fill content"), subject=self.content[:20],
                           result=("正文已通过 mobile: type 填入", "Content filled via mobile: type"))
        self.driver.random_wait(2, 3)

    def _append_topics(self):
        """追加话题：在正文后另起一行，以 #话题 形式拼接。"""
        if not self.topics:
            logger.info("未配置话题词，跳过话题追加", "No topics configured, skip appending")
            return

        suffix = "\n\n" + " ".join("#%s" % tag for tag in self.topics)
        box = self.driver.find_element(
            locators=_COMPOSER_LOCATORS,
            timeout=5,
            intent=("话题追加输入框", "composer for topics"),
        )
        if not box.found:
            raise RuntimeError(
                "追加话题时未找到正文输入框，已尝试选择器：%s"
                % _format_locators(_COMPOSER_LOCATORS))
        box.element.click()
        self.driver.random_wait(1, 2)
        box.element.send_keys(suffix)
        self.driver.random_wait(2, 3)
        logger.info("已追加 {} 个话题: {}", "Appended {} topics: {}",
                    len(self.topics), self.topics)
        self.driver.record(("追加话题", "append topics"),
                           subject=" ".join("#%s" % t for t in self.topics),
                           result=(f"已追加 {len(self.topics)} 个话题",
                                   f"{len(self.topics)} topics appended"))

    def _publish(self):
        """点击发布按钮。"""
        btn = self.driver.find_element(
            locators=_PUBLISH_BUTTON_LOCATORS,
            timeout=8,
            intent=("发布按钮", "publish button"),
        )
        if btn.found:
            btn.element.click()
            logger.info("已点击发布按钮（元素定位）", "Publish button clicked (element)")
        else:
            ocr = self.driver.find_ocr(
                ["Post", "发布", "发帖", "Publish"],
                intent=("发布按钮", "publish button"),
            )
            if not ocr.found:
                raise RuntimeError(
                    "未找到发布按钮，已尝试选择器：%s；OCR 文案：Post/发布/发帖/Publish"
                    % _format_locators(_PUBLISH_BUTTON_LOCATORS))
            self.driver.tap_by_adb(*ocr.point)
            logger.info("已点击发布按钮（OCR 兜底）", "Publish button clicked (OCR fallback)")
        self.driver.random_wait(3, 6, description=("等待发布结果", "Wait for publish result"))

    def _composer_visible(self) -> bool:
        """编辑框仍在屏上，说明还停在发帖页。"""
        return bool(self.driver.find_element(
            locators=_COMPOSER_LOCATORS,
            timeout=2,
            intent=("检查发帖页是否关闭", "Check composer closed"),
        ).element)

    def _verify_published(self):
        """校验发布结果：出现发布成功提示，或发帖页关闭且回到信息流。"""
        for _ in range(4):
            toast = self.driver.find_element(
                locators=_POSTED_TOAST_LOCATORS,
                timeout=2,
                intent=("发布成功提示", "posted toast"),
            )
            if toast.found:
                self.published = True
                logger.info("检测到发布成功提示", "Posted toast detected")
                return

            feed = self.driver.find_element(
                locators=_FEED_TEXT_LOCATORS,
                timeout=2,
                intent=("信息流帖子", "feed posts"),
            )
            if feed.found and not self._composer_visible():
                self.published = True
                logger.info("发帖页已关闭并回到信息流", "Composer closed, back to feed")
                return

            self.driver.random_wait(2, 3)

        raise RuntimeError(
            "发布结果校验失败：未检测到发布成功提示，也未回到信息流（提示选择器：%s）"
            % _format_locators(_POSTED_TOAST_LOCATORS))

    # ================================================================
    #  结果落地
    # ================================================================
    def _register_key_result(self):
        if self._key_result_registered:
            return
        kr = self.driver.key_result
        kr.register_fields(self.KEY_RESULT_FIELDS)
        kr.configure(account_id=self.account_id)
        self._key_result_registered = True

    def _save_result(self):
        """关键节点截图 + 关键结果：截图只暂存一次，报告与关键结果共用。"""
        screenshot = ""
        try:
            screenshot = self.driver.take_screenshot()
        except Exception as exc:
            logger.warning("发布截图失败: {}", "Failed to capture screenshot: {}", exc)

        staged = ""
        if screenshot:
            try:
                self._register_key_result()
                staged = self.driver.key_result.stage_image(screenshot, desc="发布结果")
            except Exception as exc:
                logger.warning("关键结果截图暂存失败: {}", "Stage screenshot failed: {}", exc)

        evidence = [("发布结果", screenshot)] if screenshot else None
        self.driver.record(
            ("发布帖文", "publish thread"),
            subject=self.content[:20],
            result=(("已发布" if self.published else "内容已填好，停在编辑页未发布"),
                    "Published" if self.published else "Filled but not published"),
            evidence=evidence,
        )

        try:
            self.driver.key_result.add(
                content=self.content,
                topics=" ".join("#%s" % tag for tag in self.topics),
                published=self.published,
                screenshot=staged,
            )
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", exc)

    def _record_failure(self, exc: Exception):
        """失败证据：先截图再记一条失败记录，随后由调用方继续上抛。"""
        evidence = None
        try:
            evidence = [("失败页面", self.driver.take_screenshot())]
        except Exception as shot_exc:
            logger.warning("失败截图获取失败: {}", "Failed to capture failure screenshot: {}", shot_exc)
        self.driver.record(
            ("发帖失败", "publish failed"),
            subject=self.content[:20],
            result=(str(exc)[:120], str(exc)[:120]),
            evidence=evidence,
            error=str(exc),
        )

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """组合业务流：登录 → 开写 → 填正文 → 加话题 → 发布 → 校验 → 留痕"""
        if not self.content:
            raise ValueError("正文为空：content 参数必填")

        self.login_checker.ensure_logged_in()

        self.driver.record(
            ("开始发帖", "start publishing"),
            subject=self.content[:20],
            result=(f"正文 {len(self.content)} 字，话题 {len(self.topics)} 个，"
                    f"{'发布' if self.publish else '不发布只填写'}",
                    f"{len(self.content)} chars, {len(self.topics)} topics, "
                    f"{'publish' if self.publish else 'fill only'}"),
        )

        try:
            with self.driver.step("打开发帖入口", "Open composer"):
                self._open_composer()

            with self.driver.step("输入正文", "Fill content"):
                self._fill_content()

            with self.driver.step("追加话题", "Append topics"):
                self._append_topics()

            if self.publish:
                with self.driver.step("发布帖子", "Publish thread"):
                    self._publish()
                with self.driver.step("校验发布结果", "Verify publish result"):
                    self._verify_published()
            else:
                logger.info("publish=False，内容已填好，停在编辑页等待人工确认",
                            "publish=False, content filled and staying on composer")
                self.driver.record(("暂不发布", "skip publishing"), subject=self.content[:20],
                                   result=("内容已填好，停在编辑页", "Content filled, composer kept open"))

            with self.driver.step("记录发布结果", "Capture publish result"):
                self._save_result()

        except Exception as exc:
            self._record_failure(exc)
            raise

        logger.info("发帖流程结束，published={}", "Publish flow finished, published={}",
                    self.published)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, ThreadsPublisherParams)

    args = parser.parse_args()

    package_info = (Platform.THREADS.package, Platform.THREADS.activity)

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
        app_name=Platform.THREADS.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Threads 发帖", "Threads Publisher"),
    )

    publisher = ThreadsPublisher(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(
        task_func=publisher.run_flow,
    )
