# -*- coding: utf-8 -*-
"""Threads 纯文字发帖脚本 - 发布一条纯文字帖子，可选追加 #话题

业务流程：
    登录检查 → 切到「我的」页 → 打开发帖入口 → 输入正文 → 追加话题 → 上传素材（images_nums 张）
    → 收起键盘 → 按 --- 分段追加 thread → 点击发布 → 校验发布结果
    → 回到「我的」页取第一条作品链接（more options → Copy link → 唯一链）
    → 记录证据与关键结果

``images_nums=0`` 时发纯文字帖；``content`` 用单独一行 ``---`` 分成多段时，
第一段留在主编辑框，其余每段自动 Add to thread 后填入，即平台上的 1/2、2/2 串帖。
``publish=False`` 时不点发布，只把内容填好停在编辑页，便于人工确认。
任何必需控件未命中都会抛出带「已尝试选择器」的中文异常，并先落一条失败证据。
"""
import os
import sys
from dataclasses import dataclass, field
from typing import Optional

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params,
)
from sma_autoui.platform.threads import ThreadsLoginChecker
from sma_autoui.platform.common.post_process import fetch_new_post_link

# 发帖入口：底部导航的创建按钮（文案随语言与版本变化，按顺序尝试）
_CREATE_ENTRY_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@content-desc="Create"]'),
    (AppiumBy.XPATH, '//*[@content-desc="Create"]'),
    (AppiumBy.XPATH, '//android.view.View[@resource-id="tabs_screen"]/android.widget.Button'),
]

# 正文输入框
_COMPOSER_LOCATORS = [
    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
    (AppiumBy.XPATH, '//android.widget.EditText'),
    (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="new_thread_screen_composer"]'),
]

# 发布按钮
_PUBLISH_BUTTON_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.TextView[ @text="Post"]'),
    (AppiumBy.XPATH, '//*[@text="Post"]'),
]

# 信息流帖子文本：回到信息流即视为发帖成功（与养号脚本同一 resource-id）
_FEED_TEXT_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@resource-id="feed_post_text"]'),
]

# 发帖页的图库入口（正文下方的图片按钮）
_MEDIA_ENTRY_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@resource-id="gallery"]'),
    (AppiumBy.XPATH, '//*[@content-desc="Gallery"]'),
]

# 图库页：可选图片格子 + 右上角 Done
_GALLERY_ITEM_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@resource-id="com.instagram.barcelona:id/gallery_picker_item_overlay"]'),
]
_GALLERY_DONE_LOCATORS = [
    (AppiumBy.XPATH, '//*[@text="Done"]'),
    (AppiumBy.XPATH, '//android.widget.Button[@text="Done"]'),
]

# 追加 thread 分段的入口
_ADD_THREAD_LOCATORS = [
    (AppiumBy.XPATH, '//*[@text="Add to thread"]'),
    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="text" and @text="Add to thread"]'),
]

# 底部导航「我的」页面（发帖前切到这里，发布后也从这里取第一条作品）
_PROFILE_TAB_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@resource-id="barcelona_tab_profile"]'),
]

# 作品右上角 more options（列表里第一条即刚发布的作品）
_POST_MORE_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@resource-id="feed_post_action_menu_button"]'),
    (AppiumBy.XPATH, '//android.view.View[@content-desc="More options"]'),
]

# more options 面板里的 Copy link
_COPY_LINK_LOCATORS = [
    (AppiumBy.XPATH, '//*[@content-desc="Copy link"]'),
    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Copy link")'),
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


def _split_threads(raw) -> list:
    """按「单独一行 ---」切分 thread 分段，段内换行保留。

    只有一段时就是普通单帖；多段时第一段留在主编辑框，其余每段自动
    Add to thread 后填入，等价于平台上的 1/2、2/2 串帖。
    """
    if not raw:
        return []
    segments, buf = [], []
    for line in str(raw).splitlines():
        if line.strip() == "---":
            text = "\n".join(buf).strip()
            if text:
                segments.append(text)
            buf = []
            continue
        buf.append(line)
    text = "\n".join(buf).strip()
    if text:
        segments.append(text)
    return segments


@dataclass
class ThreadsPublisherParams(BaseScriptArgs):
    """Threads 纯文字发帖脚本业务参数"""
    content: str = field(default="", metadata={
        "help": "帖子正文，支持换行；需要发串帖（thread）时用单独一行 --- 分隔，"
                "后续每段自动 Add to thread 后填入",
        "required": True,
    })
    topic_or_community: str = field(default="", metadata={
        "help": "话题词，thread话题只能有一个，可选；自动追加为 #话题 形式",
    })
    publish: int = field(default=1, metadata={
        "help": "1=填写后点击发布（默认）；0=只填好内容停在编辑页，便于人工确认",
        "choices": {0: "只填写不发布", 1: "填写后发布"},
    })

    folder_name: str = field(default="Movies", metadata={"help": "图片文件夹名（保留参数）"})
    images_nums: int = field(default=1, metadata={
        "help": "从设备相册选几张素材随帖发出，0=纯文字帖", "min": 0, "max": 18, "example": 3})
    file: Optional[str] = field(default=None, metadata={"help": "素材文件路径（保留参数）"})


class ThreadsPublisher:
    """Threads 纯文字发帖业务类"""

    # 关键结果业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "topics", "label": "话题", "type": "text"},
        {"key": "published", "label": "是否已发布", "type": "checkbox"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "screenshot", "label": "发布截图", "type": "attachment"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(ThreadsPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 留痕与产物上传都依赖它
        self.account_id = self.params.account_id
        self.login_checker = ThreadsLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.content = (self.params.content or "").strip()
        self.topic_or_community = self.params.topic_or_community
        self.publish = bool(int(self.params.publish or 0))
        self.images_nums = max(0, int(self.params.images_nums or 0))
        self.topics = _parse_topics(self.topic_or_community)
        # 串帖分段：第一段是主帖，其余按顺序 Add to thread
        self.threads = _split_threads(self.content)

        # 状态
        self.published = False
        self.source_url = ""
        self._key_result_registered = False

    # ================================================================
    #  页面操作
    # ================================================================
    def _open_profile(self):
        """切到「我的」页面：发帖入口在这里，发布后也从这里取第一条作品。"""
        tab = self.driver.find_element(
            locators=_PROFILE_TAB_LOCATORS,
            timeout=8,
            intent=("切到我的页面", "open profile tab"),
            critical=True,
        ).element
        tab.click()
        self.driver.random_wait(3, 5)

    def _open_composer(self):
        """打开发帖页：优先元素定位，其次 OCR 文案兜底。"""
        entry = self.driver.find_element(
            locators=_CREATE_ENTRY_LOCATORS,
            timeout=8,
            intent=("发帖入口", "composer entry"),
            critical=True
        )
        entry.element.click()

        self.driver.random_wait(3, 5, description=("等待发帖页加载", "Wait for composer"))

    def _fetch_post_link(self) -> str:
        """我的页第一条作品的更多操作 → Copy link → 剪贴板 → 唯一链。

        链接只在「我的」列表里最靠上的那条作品上取，与小红书发布脚本同一套解析：
        ``fetch_new_post_link`` 负责提取、短链转长链、去 query，并打 TEXT_LINK 标记。
        """
        self.driver.smart_swipe("UP", "SMALL")
        self.driver.random_wait(3)

        more = self.driver.find_element(
            find_all=True,
            locators=_POST_MORE_LOCATORS,
            timeout=8,
            intent=("第一条作品的更多操作", "first post more options"),
        ).elements
        if not more:
            raise RuntimeError("我的页面没有找到作品更多操作按钮")
        more[0].click()
        self.driver.random_wait(1, 2)

        copy_link = self.driver.find_element(
            locators=_COPY_LINK_LOCATORS,
            timeout=8,
            intent=("点击复制链接", "click copy link"),
            critical=True,
        ).element
        copy_link.click()
        self.driver.random_wait(2, 3)

        text_link = ""
        try:
            text_link = self.driver.get_clipboard_by_scrcpy() or ""
        except Exception as exc:
            logger.warning("读取剪贴板失败: {}", "Read clipboard failed: {}", exc)
        if text_link:
            self.source_url = fetch_new_post_link(self.driver, Platform.THREADS, text=text_link)
        else:
            logger.warning("剪贴板为空，未取得作品链接", "Clipboard empty, no post link")

        self.driver.record(
            ("获取作品链接", "fetch post link"),
            subject=self.content[:20],
            result=((self.source_url or "未获取到链接"),
                    (self.source_url or "No link resolved")),
        )
        return self.source_url

    def _composer_boxes(self, timeout: int = 8) -> list:
        """当前编辑页的所有正文输入框（串帖时会有多个，按屏幕顺序排列）。"""
        found = self.driver.find_element(
            find_all=True,
            locators=_COMPOSER_LOCATORS,
            timeout=timeout,
            intent=("定位正文输入框", "locate composer boxes"),
        )
        return found.elements

    def _fill_content(self, text: str, last: bool = False):
        """输入一段正文；``last=True`` 时填到最新出现的那个输入框（串帖分段）。"""
        boxes = self._composer_boxes()
        if not boxes:
            raise RuntimeError("未找到正文输入框（提示选择器：%s）"
                               % _format_locators(_COMPOSER_LOCATORS))
        box = boxes[-1] if last else boxes[0]
        box.click()
        self.driver.random_wait(1, 2)
        box.send_keys(text)
        self.driver.record(("填写正文", "fill content"), subject=text[:20],
                           result=("正文已填入编辑框", "Content filled"))
        self.driver.random_wait(2, 3)

    def _upload_media(self):
        """从发帖页图库选 ``images_nums`` 张素材，Done 后回到编辑页。"""
        if self.images_nums <= 0:
            logger.info("images_nums=0，按纯文字帖处理", "images_nums=0, text only")
            return

        entry = self.driver.find_element(
            locators=_MEDIA_ENTRY_LOCATORS,
            timeout=8,
            intent=("发帖页图库入口", "gallery entry"),
            critical=True,
        ).element
        entry.click()
        self.driver.random_wait(3, 5)

        items = self.driver.find_element(
            find_all=True,
            locators=_GALLERY_ITEM_LOCATORS,
            timeout=10,
            intent=("相册图片格子", "gallery items"),
        ).elements
        if not items:
            raise RuntimeError("素材选择页没有可用图片（提示选择器：%s）"
                               % _format_locators(_GALLERY_ITEM_LOCATORS))

        count = min(self.images_nums, len(items))
        if count < self.images_nums:
            logger.warning("相册只有 {} 张，少于需要的 {} 张",
                           "Only {} photos available, need {}", len(items), self.images_nums)
        logger.info("准备选择 {} 张素材", "Select {} media items", count)
        for item in items[:count]:
            item.click()
            self.driver.random_wait(1, 2)

        done = self.driver.find_element(
            locators=_GALLERY_DONE_LOCATORS,
            timeout=8,
            intent=("确认素材选择", "confirm media selection"),
            critical=True,
        ).element
        done.click()
        self.driver.random_wait(3, 5)
        self.driver.record(("上传素材", "upload media"), subject=self.content[:20],
                           result=(f"已选择 {count} 张图片", f"{count} items selected"))

    def _add_thread_segments(self):
        """串帖：逐段点 Add to thread 并填入后续分段（第一段已在主编辑框）。"""
        for idx, text in enumerate(self.threads[1:], start=2):
            add = self.driver.find_element(
                locators=_ADD_THREAD_LOCATORS,
                timeout=8,
                intent=(f"追加第 {idx} 段 thread", f"add thread segment {idx}"),
                critical=True,
            ).element
            add.click()
            self.driver.random_wait(1, 2)
            if len(self._composer_boxes(timeout=5)) < idx:
                raise RuntimeError("点击 Add to thread 后未出现第 %d 段输入框" % idx)
            self._fill_content(text, last=True)
            logger.info("已填入 thread 第 {} 段", "Thread segment {} filled", idx)

    def _append_topics(self):
        """追加话题：在正文后另起一行，以 #话题 形式拼接。"""
        if not self.topics:
            logger.info("未配置话题词，跳过话题追加", "No topics configured, skip appending")
            return

        suffix = "\n\n" + " ".join("#%s" % tag for tag in self.topics)
        # box = self.driver.find_element(
        #     locators=_COMPOSER_LOCATORS,
        #     timeout=5,
        #     intent=("话题追加输入框", "composer for topics"),
        #     critical=True
        # ).element
        # box.click()
        self.driver.random_wait(2, 3)
        # 复制
        self.driver.driver.set_clipboard_text(suffix)
        # 粘贴
        self.driver.press_keycode(AndroidKey.V, 28672)
        self.driver.random_wait(3)

        topic = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH,
                 f'//android.widget.TextView[contains(@text, "{self.topics[0]}")]'),
            ],
            timeout=5,
            intent=("追加的话题", "appended topic"),
            critical=True
        ).element
        topic.click()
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
            critical=True
        )
        btn.element.click()
        self.driver.random_wait(20, description=("等待发布结果", "Wait for publish result"))

    def _composer_visible(self) -> bool:
        """编辑框仍在屏上，说明还停在发帖页。"""
        return bool(self.driver.find_element(
            locators=_COMPOSER_LOCATORS,
            timeout=2,
            intent=("检查发帖页是否关闭", "Check composer closed"),
        ).element)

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
                content="\n---\n".join(self.threads),
                topics=" ".join("#%s" % tag for tag in self.topics),
                published=self.published,
                source_url=self.source_url,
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
        """组合业务流：登录 → 我的页 → 开写 → 填正文 → 加话题 → 传素材 → 收键盘
        → 串帖 → 发布 → 校验 → 取链接 → 留痕"""
        if not self.content:
            raise ValueError("正文为空：content 参数必填")
        self.driver.random_wait(10)
        self.login_checker.ensure_logged_in()

        self.driver.record(
            ("开始发帖", "start publishing"),
            subject=self.content[:20],
            result=(f"正文 {len(self.content)} 字，{len(self.threads)} 段 thread，"
                    f"素材 {self.images_nums} 张，话题 {len(self.topics)} 个，"
                    f"{'发布' if self.publish else '不发布只填写'}",
                    f"{len(self.content)} chars, {len(self.threads)} thread segments, "
                    f"{self.images_nums} media items, {len(self.topics)} topics, "
                    f"{'publish' if self.publish else 'fill only'}"),
        )

        try:
            # 先切到「我的」页：发帖入口在这里，发布后也用这一页取第一条作品的链接
            with self.driver.step("切到我的页面", "Open profile tab"):
                self._open_profile()

            with self.driver.step("打开发帖入口", "Open composer"):
                self._open_composer()

            with self.driver.step("输入正文", "Fill content"):
                self._fill_content(self.threads[0])

            with self.driver.step("追加话题", "Append topics"):
                self._append_topics()

            with self.driver.step("上传素材", "Upload media"):
                self._upload_media()

            # 素材确认后键盘仍可能弹出，先收起，避免遮挡底部按钮
            with self.driver.step("收起键盘", "Hide keyboard"):
                self.driver.hide_keyboard()

            with self.driver.step("追加 thread 分段", "Append thread segments"):
                self._add_thread_segments()

            # 填完最后一段键盘会重新弹出，发布前再收一次
            with self.driver.step("发布前收起键盘", "Hide keyboard before publish"):
                self.driver.hide_keyboard()

            if self.publish:
                with self.driver.step("发布帖子", "Publish thread"):
                    self._publish()

                with self.driver.step("校验发布结果", "Verify publish result"):
                    tab = self.driver.find_element(
                        locators=_PROFILE_TAB_LOCATORS,
                        timeout=8,
                        intent=("切到我的页面", "open profile tab"),
                        critical=True,
                    ).element

                    if tab:
                        tab.click()
                        self.published = True
                        logger.info("发帖页已关闭并回到信息流", "Composer closed, back to feed")
                # 回到「我的」页，取第一条作品的分享链接（失败只告警，不影响发帖结果）
                with self.driver.step("获取作品链接", "Fetch post link"):
                    try:
                        self._fetch_post_link()
                    except Exception as exc:
                        logger.warning("获取作品链接失败: {}", "Fetch post link failed: {}", exc)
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
