# -*- coding: utf-8 -*-
"""小红书内容采集脚本（关键词搜索 / 自然流首页）。

一个脚本两种采集方式，通过 ``mode`` 切换：

- ``keyword``：搜索关键词 → 按发布时间筛选 → 结果本身就是高相关内容，直接全部采集；
- ``feed``：首页自然流 → 复用养号的内容识别 Agent 判断是否与关键词相关，再采集。

两种方式都只读，不点赞、不收藏、不评论；页面出现「直播」即视为直播间并跳过。
采集标题、正文和首屏截图（可开关的作品链接），过程写入框架任务报告；
关键结果只保留 4 列以内，完整字段（链接、媒体解析、截图路径）落 CSV。
``deep_parse`` 开启时额外输出 AI 内容摘要与画面文字。
"""
import csv
import os
import re
from dataclasses import dataclass, field
from typing import Optional

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey
from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name, task_display_name
from sma_autoui.common.report import TaskReport, register_document
from sma_autoui.platform import Platform, extract_short_url, resolve_unique_url
from sma_autoui.platform.xhs import XHSLoginChecker
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline,
)


@dataclass
class XHSContentCollectParams(BaseScriptArgs):
    """小红书内容采集参数。"""

    mode: str = field(default="keyword", metadata={
        "help": "采集方式：keyword=关键词搜索，feed=自然流（首页）",
        "choices": {"keyword": "关键词搜索", "feed": "自然流（首页）"},
    })
    search_keywords: str = field(default="", metadata={
        "help": "搜索/筛选关键词，换行分隔；keyword 模式必填，feed 模式留空表示不过滤",
        "required_when": "mode=keyword",
    })
    days: int = field(default=7, metadata={
        "help": "发布时间范围，仅 keyword 模式生效",
        "choices": {1: "一天内", 7: "一周内", 180: "半年内"},
        "min": 1,
        "max": 180,
        "step": 1,
        "unit": "天",
    })
    max_notes: int = field(default=10, metadata={
        "help": "最多采集篇数",
        "min": 1,
        "max": 50,
        "step": 1,
        "unit": "篇",
    })
    max_scrolls: int = field(default=10, metadata={
        "help": "最多下滑屏数",
        "min": 1,
        "max": 50,
        "step": 1,
        "unit": "屏",
    })
    collect_link: int = field(default=1, metadata={
        "help": "是否获取作品链接（分享→复制链接）；关闭可减少弹窗操作、提速",
        "choices": {1: "开启", 0: "关闭"},
    })
    deep_parse: int = field(default=0, metadata={
        "help": "是否对图片/视频画面做 AI 深度解析（摘要+画面文字）；默认关闭",
        "choices": {1: "开启", 0: "关闭"},
    })

    def __post_init__(self):
        mode = str(self.mode or "keyword").strip().lower()
        self.mode = {
            "0": "keyword", "search": "keyword", "关键词": "keyword",
            "1": "feed", "自然流": "feed",
        }.get(mode, mode)
        if self.mode not in ("keyword", "feed"):
            self.mode = "keyword"


class XHSContentCollect:
    """小红书内容采集：关键词搜索与自然流首页共用一套采集动作。"""

    # 关键结果业务列：控制在 4 列以内，完整字段放 CSV
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "screenshot", "label": "内容截图", "type": "attachment"},
    ]

    CSV_HEADER = ["source", "title", "content", "link", "short_link", "media_kind",
                  "media_summary", "media_texts", "screenshot", "collected_at"]

    # 笔记详情页里不属于正文的常见控件文案
    _CHROME_TEXTS = {
        "关注", "已关注", "点赞", "收藏", "评论", "分享", "说点什么...",
        "发送", "展开", "收起", "回复",
    }

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSContentCollectParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.mode = self.params.mode
        self.search_keywords = [k.strip() for k in parse_multiline(self.params.search_keywords) if k.strip()]
        self.days = max(1, self.params.days)
        self.max_notes = max(1, self.params.max_notes)
        self.max_scrolls = max(1, self.params.max_scrolls)
        self.collect_link = bool(self.params.collect_link)
        # AI 深度解析（默认关）：开启后才截图送视觉模型，输出摘要/画面文字
        self.deep_parse = bool(self.params.deep_parse)
        self._key_result_registered = False
        # 任务过程报告：脚本只调 record，收尾由 bind(runner) 统一落 Markdown 并上传
        self.report = TaskReport(task_display_name(self.driver.task_name),
                                 job_id=self.job_id, scope=self.account_id)
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 产出文件：关键结果只留 4 列以内，完整字段（链接/媒体解析）落 CSV
        self.csv_path = register_document(
            "xhs_content_collect.csv", self.job_id, "小红书内容采集")
        self._init_csv()

    # ------------------------------------------------------------------
    #  CSV 产出
    # ------------------------------------------------------------------
    def _init_csv(self):
        """建表：文件不存在或为空时写 BOM + 表头（Excel 打开中文不乱码）。"""
        if not self.csv_path:
            logger.warning("产出文件未登记，CSV 只落本地", "CSV not registered, local only")
            return
        try:
            need_header = (not os.path.exists(self.csv_path)
                           or os.path.getsize(self.csv_path) == 0)
            with open(self.csv_path, "a", newline="", encoding="utf-8") as fp:
                if need_header:
                    fp.write("\ufeff")
                    csv.writer(fp).writerow(self.CSV_HEADER)
        except Exception as exc:
            logger.warning("初始化 CSV 失败: {}", "Init CSV failed: {}", exc)

    def _append_csv(self, row: dict):
        """追加一行完整内容数据（关键结果里放不下的字段都在这里）。"""
        if not self.csv_path:
            return
        try:
            with open(self.csv_path, "a", newline="", encoding="utf-8") as fp:
                csv.writer(fp).writerow([row.get(key, "") for key in self.CSV_HEADER])
        except Exception as exc:
            logger.warning("写入 CSV 失败: {}", "Append CSV failed: {}", exc)

    # ------------------------------------------------------------------
    #  页面导航
    # ------------------------------------------------------------------
    def go_home(self) -> bool:
        """回到首页（出现「发现」/「推荐」tab），最多回退 3 次。

        不使用「关注」判断：笔记详情页的关注按钮同样是「关注」，会误判成首页。
        """
        for _ in range(3):
            tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="发现"]'),
                ],
                timeout=3,
                intent=("检测首页 tab", "Detect home tabs"),
            ).element
            if tab:
                return True
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
        logger.warning("未能确认回到首页", "Could not confirm home page")
        return False

    def open_search(self, keyword: str) -> bool:
        """从首页进入搜索并提交关键词。"""
        with self.driver.step(f"搜索关键词: {keyword}", f"Search keyword: {keyword}"):
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="搜索"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="搜索"]'),
                    (AppiumBy.XPATH,
                     '(//android.view.ViewGroup[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[2]'
                     '/android.widget.TextView[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"]'),
                ],
                timeout=8,
                intent=("点击搜索入口", "Click search entry"),
                critical=True,
            ).element
            search_btn.click()
            self.driver.random_wait(2, 3)

            search_edit = self.driver.find_element(
                locators=[(AppiumBy.CLASS_NAME, "android.widget.EditText")],
                timeout=8,
                intent=("输入搜索词", "Input keyword"),
                critical=True,
            ).element
            try:
                search_edit.clear()
            except Exception:
                pass
            search_edit.send_keys(keyword)
            self.driver.random_wait(1, 2)

            confirm = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("搜索")'),
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="搜索"]'),
                ],
                timeout=5,
                intent=("提交搜索", "Submit search"),
            ).element
            if confirm:
                confirm.click()
            else:
                self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(4, 6)
            logger.info("已搜索: {}", "Searched: {}", keyword)
            return True

    def apply_time_filter(self, days: int) -> bool:
        """尽量选择「发布时间」筛选；找不到时保持默认排序并记录。

        Args:
            days: 需要覆盖的天数，映射到小红书筛选项（一天内/一周内/半年内）。
        """

        self.driver.random_wait(2, 4)
        if days <= 0:
            label = "不限"
        elif days <= 1:
            label = "一天内"
        elif days <= 7:
            label = "一周内"
        elif days <= 180:
            label = "半年内"
        else:
            label = "不限"

        if label == "不限":
            return False

        with self.driver.step(f"筛选发布时间: {label}", f"Filter publish time: {label}"):
            # 结果页顶部偶尔直接出现时间 chip
            chip = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.widget.TextView[@text="{label}"]'),
                    (AppiumBy.XPATH, f'//android.widget.TextView[@text="最近{label}"]'),
                ],
                timeout=3,
                intent=("查找时间筛选", "Find time filter"),
            ).element
            if chip:
                chip.click()
                self.driver.random_wait(2, 4)
                self.report.record(("筛选发布时间", "filter publish time"),
                                   result=(label, label))
                return True

            # 常规路径：筛选面板 → 发布时间 → 确定
            filter_btn = self.driver.find_element(locators=[
                (
                    AppiumBy.XPATH,
                    '//android.widget.TextView[@text="全部"]'),
                (
                    AppiumBy.XPATH,
                    '//android.widget.HorizontalScrollView/android.widget.LinearLayout/androidx.appcompat.app.ActionBar.Tab[1]')],
                timeout=3,
                intent=("打开筛选面板", "Open filter panel"),
                critical=True
            ).element
            filter_btn.click()
            self.driver.random_wait(2, 3)

            option = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.widget.TextView[@text="{label}"]'),
                    (AppiumBy.XPATH, f'//android.widget.Button[@text="{label}"]'),
                ],
                timeout=4,
                intent=("选择时间范围", "Select time range"),
            ).element
            if not option:
                self.driver.press_keycode(AndroidKey.BACK)
                self.report.record(("筛选发布时间", "filter publish time"),
                                   result=("筛选面板无「%s」，按默认排序采集" % label,
                                           "No '%s' option, using default order" % label))
                return False
            option.click()
            self.driver.random_wait(1, 2)

            collapse_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="收起"]'),
                ],
                timeout=3,
                intent=("收起", "collapse btn"),
                critical=True
            ).element
            collapse_btn.click()

            self.report.record(("筛选发布时间", "filter publish time"),
                               result=(label, label))
            return True

    def scroll_feed(self):
        """下滑一屏内容（列表 / 搜索结果通用）。"""
        self.driver.smart_swipe(direction='UP', degree='MIDDLE')
        self.driver.random_wait(2, 3)

    def back_to_feed(self):
        """从笔记详情回到列表，必要时补一次返回。"""
        with self.driver.step("确认回到列表", "Confirm back to feed"):
            self.driver.random_wait(2, 3)
            feed = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//androidx.viewpager.widget.ViewPager'),
                ],
                timeout=3,
                intent=("确认回到列表", "Confirm back to feed"),
            ).element
            if not feed:
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 3)

    # ------------------------------------------------------------------
    #  列表扫描
    # ------------------------------------------------------------------
    def _card_texts(self, item) -> list:
        """卡片内可见文字与 content-desc，可见文字优先用于标题。"""
        texts, descs = [], []
        for node in item.find_elements(AppiumBy.XPATH, './/android.widget.TextView'):
            try:
                text = (node.text or "").strip()
                desc = (node.get_attribute("content-desc") or "").strip()
            except Exception:
                continue
            if text and text not in texts:
                texts.append(text)
            if desc and desc not in descs:
                descs.append(desc)
        return texts + [desc for desc in descs if desc not in texts]

    @staticmethod
    def _is_live(texts) -> bool:
        """页面/卡片文本包含「直播」即视为直播间。"""
        return any("直播" in text for text in texts)

    def scan_visible_notes(self):
        """只是适用于搜索页"""
        """扫描当前屏幕的笔记卡片，返回 [(元素, 标题)]；直播间直接跳过。"""
        min_y = self.driver.screen_height * 0.2
        with self.driver.step("扫描可见笔记卡片", 'Scan visible notes on screen'):
            feeds = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH,
                     '//androidx.recyclerview.widget.RecyclerView/android.widget.FrameLayout/android.widget.RelativeLayout/android.widget.TextView'),
                ],
                timeout=5,
                intent=("检测笔记列表", "Detect note list"),
            ).elements

            notes, seen = [], set()
            for feed in feeds:
                try:
                    if not feed.text:
                        continue
                    title = feed.text
                    if title in seen or feed.rect['y'] < min_y or len(title) < 8:
                        continue
                    seen.add(title)
                    center_x, center_y = self.driver.element_center(feed)
                    notes.append(((center_x, center_y), title))
                except Exception:
                    continue
            logger.info("扫描到 %d 个可见笔记卡片" % len(notes),
                        "Scanned %d visible note cards" % len(notes))
            self.report.record(("扫描可见笔记卡片", "Scan visible notes on screen"),
                               result=len(notes))
            return notes

    # ------------------------------------------------------------------
    #  详情采集
    # ------------------------------------------------------------------
    def is_video_note(self) -> bool:
        try:
            is_video = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]')],
                timeout=1,
                intent=("识别视频笔记", "Detect video note"),
            ).element
            if is_video:
                logger.info("识别到视频笔记", "Detected video note")
                return True
            else:
                logger.info("未识别到视频笔记", "Not detected video note")
                return False
        except Exception:
            return False

    def _is_live_page(self) -> bool:
        """详情页文本包含「直播」时判定为直播间。"""
        try:
            nodes = self.driver.find_element(
                find_all=True,
                locators=[(AppiumBy.CLASS_NAME, "android.widget.TextView")],
                timeout=2,
                intent=("检测直播间", "Detect live room"),
            ).elements
        except Exception:
            return False
        for node in nodes:
            try:
                if self._is_live([node.text or "",
                                  node.get_attribute("content-desc") or ""]):
                    return True
            except Exception:
                continue
        return False

    def _try_copy_link(self, is_video: bool) -> tuple:
        """尽力取作品链接：分享/更多 → 复制链接 → 剪贴板。

        Returns:
            ``(分享短链, 唯一长链)``；没有则对应位置为空串，失败只记 debug 日志，不打断采集。
        """
        try:
            if is_video:
                share_locators = [
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="分享"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("分享")'),
                ]
            else:
                share_locators = [
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId("com.xingin.xhs:id/moreOperateIV")'),
                ]
            share_btn = self.driver.find_element(
                locators=share_locators,
                timeout=2,
                intent=("点击分享入口", "Click share entry"),
            ).element
            if not share_btn:
                return "", ""
            share_btn.click()
            self.driver.random_wait(2, 3)

            copy_link = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("复制链接")')],
                timeout=3,
                intent=("点击复制链接", "Click copy link"),
            ).element
            if not copy_link:
                # 关掉分享面板，避免影响后续返回
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(1, 2)
                return "", ""
            copy_link.click()
            self.driver.random_wait(2, 3)
            clipboard = self.driver.get_clipboard_by_scrcpy()
            # 剪贴板分享文案里同时含分享短链；短链无法由长链反推，只能在复制时留存
            return (extract_short_url(clipboard, platform=Platform.XHS),
                    resolve_unique_url(clipboard, platform=Platform.XHS))
        except Exception as exc:
            logger.debug("获取作品链接失败，忽略: {}", "Get note link failed, ignored: {}", exc)
            return "", ""

    def _parse_media(self, is_video: bool, first_shot: str = ""):
        """可选：调用框架媒体解析，返回本次内容的 AI 摘要与画面文字。

        只认「有暂停控件」为明确的视频；其余交给框架用前后两帧画面差异自动判断，
        图文只取一帧，视频再多抽几帧，避免把图文误判成视频。
        """
        if not self.deep_parse:
            return None
        return self.driver.media.analyze(kind="video" if is_video else "auto",
                                         first_shot=first_shot)

    def collect_current_note(self, fallback_title: str = "") -> Optional[dict]:
        """采集当前笔记的标题、正文与首屏截图；直播间返回 None。"""
        with self.driver.step('检测当前是否是直播页面', 'Detect if current page is live room'):
            if self._is_live_page():
                logger.info("当前页面包含「直播」，按直播间跳过",
                            "Page contains live text, skip live room")
                return None

        with self.driver.step("采集笔记正文与截图", "Collect note text and screenshot"):
            is_video = self.is_video_note()
            screenshot = self.driver.take_screenshot(
                purpose=("采集首屏画面", "capture first screen"))
            insight = self._parse_media(is_video, screenshot)
            texts = []

            if is_video:
                node = self.driver.find_element(
                    locators=[(AppiumBy.XPATH,
                               '//android.widget.TextView[@resource-id="com.xingin.xhs:id/noteContentText"]')],
                    timeout=5,
                    intent=("读取视频笔记文案", "Read video note caption"),
                ).element
                if node:
                    text = (node.get_attribute("content-desc") or "").strip()
                    if text:
                        texts.append(text)
            else:
                # 上滑一点，让标题/正文进入可读区域
                # 多图滚动，直到找到标题/正文
                mutil_images_note = self.driver.find_element(
                    locators=[(AppiumBy.XPATH,
                               '//android.widget.TextView[@resource-id="com.xingin.xhs:id/noteContentText"]')],
                    timeout=5,
                    intent=("读取图文笔记文案", "Read image note caption"),
                ).element
                if mutil_images_note:
                    text = (mutil_images_note.get_attribute("content-desc") or "").strip()
                    if text:
                        texts.append(text)
                else:

                    self.driver.smart_swipe(direction='UP', degree='SMALL', duration=400)
                    self.driver.random_wait(2, 4)
                    views = self.driver.find_element(
                        find_all=True,
                        locators=[(AppiumBy.CLASS_NAME, "android.widget.TextView")],
                        timeout=5,
                        intent=("读取笔记文本", "Read note text"),
                    ).elements
                    for view in views:
                        try:
                            text = (view.text or "").strip()
                        except Exception:
                            continue
                        if not text or text in self._CHROME_TEXTS:
                            continue
                        if len(text.encode("utf-8")) < 18:
                            continue
                        if text not in texts:
                            texts.append(text)
                        if len(texts) >= 3:
                            break

            title = (texts[0] if texts else fallback_title).strip()
            content = "\n".join(t for t in texts[1:] if t).strip()
            if self.collect_link:
                short_link, link = self._try_copy_link(is_video)
            else:
                short_link, link = "", ""
            note = {
                "title": title or fallback_title,
                "content": content,
                "link": link,
                "short_link": short_link,
                "screenshot": screenshot,
                "is_video": is_video,
            }
            if insight is not None and insight.available:
                note.update(insight.key_result_values())
            return note

    # ------------------------------------------------------------------
    #  结果落库
    # ------------------------------------------------------------------
    def _register_key_result(self):
        if self._key_result_registered:
            return
        kr = self.driver.key_result
        fields = list(self.KEY_RESULT_FIELDS)
        if self.deep_parse:
            # 深度解析只增加「AI 内容摘要」一列，画面文字/链接留在 CSV
            fields.append({"key": "media_summary", "label": "AI 内容摘要", "type": "text"})
        kr.register_fields(fields)
        kr.configure(account_id=self.account_id)
        self._key_result_registered = True

    def save_note(self, note: dict, source: str) -> bool:
        """写任务报告 + 关键结果；截图只暂存一次，两处共用。"""
        title = (note.get("title") or "").strip() or "未命名笔记"
        content = (note.get("content") or "").strip()
        screenshot = note.get("screenshot") or ""

        try:
            self._register_key_result()
            staged = self.driver.key_result.stage_image(
                screenshot, desc=re.sub(r'[\\/:*?"<>|]', "_", title)[:24]) if screenshot else ""
        except Exception as exc:
            logger.warning("关键结果截图暂存失败: {}", "Stage screenshot failed: {}", exc)
            staged = ""

        evidence = None
        if staged and isinstance(staged, dict) and staged.get("file"):
            evidence = ("内容截图", staged["file"])
        elif screenshot:
            evidence = ("内容截图", screenshot)

        self.report.record(
            ("采集内容", "collect content"),
            subject=title[:40],
            result=("%s｜正文 %d 字" % (source, len(content)),
                    "%s | %d chars" % (source, len(content))),
            evidence=evidence,
        )

        row = {
            "title": note["title"],
            "content": note["content"],
            "screenshot": staged,
        }
        if self.deep_parse and note.get("media_summary"):
            row["media_summary"] = note["media_summary"]
        try:
            self.driver.key_result.add(**row)
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Write key result failed: {}", exc)

        # 完整字段落 CSV（关键结果只展示 4 列以内）
        self._append_csv({
            "source": source,
            "title": note["title"],
            "content": note["content"],
            "link": note.get("link", ""),
            "short_link": note.get("short_link", ""),
            "media_kind": note.get("media_kind", ""),
            "media_summary": note.get("media_summary", ""),
            "media_texts": note.get("media_texts", ""),
            "screenshot": staged.get("file", "") if isinstance(staged, dict) else "",
            "collected_at": now_str(),
        })

        return True

    # ------------------------------------------------------------------
    #  两种采集方式
    # ------------------------------------------------------------------
    def collect_notes(self, source: str, cards, empty_limit: int = 2) -> int:
        """统一的列表采集循环：扫描 → 点击 → 采集 → 返回列表。

        ``cards`` 返回 ``[(元素, 标题)]``；关键词模式直接传 ``scan_visible_notes``，
        自然流模式传带内容识别过滤的 ``relevant_feed_cards``。
        """
        seen, collected = set(), 0
        scrolls, empty_rounds = 0, 0
        while collected < self.max_notes and scrolls < self.max_scrolls:
            if self.driver.expired:
                break
            cards_now = [c for c in cards() if c[1] not in seen]
            if not cards_now and source != "HomePage":
                empty_rounds += 1
                if empty_rounds >= empty_limit:
                    logger.info("连续无新内容，结束采集", "No new notes, stop")
                    break
                self.scroll_feed()
                scrolls += 1
                continue

            empty_rounds = 0
            for (center_x, center_y), title in cards_now:
                with self.driver.step(f"采集笔记「{title}」", "collect note"):
                    if collected >= self.max_notes:
                        break
                    seen.add(title)
                    try:
                        self.driver.tap_by_appium(center_x, center_y)
                        self.driver.random_wait(3, 5)
                        note = self.collect_current_note()
                        if note is None:
                            self.report.record(("跳过直播间", "skip live room"), subject=title[:40],
                                               result=("页面包含「直播」，已跳过",
                                                       "Page contains live text, skipped"))
                            continue
                        self.save_note(note, source)
                        collected += 1
                    except Exception as exc:
                        logger.warning("采集笔记失败「{}」: {}",
                                       "Failed to collect note '{}': {}", title, exc)
                        self.report.record(("采集内容", "collect content"), subject=title[:40],
                                           result=("打开或读取失败，已跳过", "Open/read failed, skipped"))
                    finally:
                        self.back_to_feed()

            self.scroll_feed()
            scrolls += 1

        return collected

    def collect_by_keyword(self) -> int:
        """采集单个关键词的搜索结果。

        搜索结果本身就是高相关内容，直接全部采集，不再按搜索词二次过滤。
        """
        self.open_search(self.current_keyword)
        self.driver.smart_swipe("UP", "SMALL")
        self.apply_time_filter(self.days)
        collected = self.collect_notes(self.current_keyword, self.scan_visible_notes)

        logger.info("关键词「{}」采集 {} 篇", "Keyword '{}' collected {} notes",
                    self.current_keyword, collected)
        self.report.record(("完成关键词采集", "finish keyword collection"),
                           subject=self.current_keyword,
                           result=("共 %d 篇" % collected, "%d notes" % collected), count=False)
        return collected

    def _is_relevant(self, title: str) -> bool:
        """本地兜底：内容识别 Agent 不可用或结果未对齐时按标题匹配。"""
        if not self.search_keywords:
            return True
        text = title.lower()
        return any(keyword.lower() in text for keyword in self.search_keywords)

    def relevant_feed_cards(self):
        """首页自然流：复用养号的内容识别 Agent 判断相关性后再采集。"""

        intent = (
            "找出与「%s」相关、值得采集的笔记；跳过直播间和广告，每篇只给一段屏幕上可见的代表文字"
            % "、".join(self.search_keywords),
            "Find notes related to '%s'; skip live rooms and ads; one visible text per note"
            % ", ".join(self.search_keywords),
        )
        result = self.driver.find_semantic(
            intent, mode="ocr", find_all=True,
            screenshot_b64=self.driver.take_screenshot(),
        )
        # 语义识别结果中提取所有文本
        # texts = []
        elements = []
        for target in getattr(result, "targets", []) or []:
            bbox_center = getattr(target, "point", )
            text = getattr(target, "label_text", "")
            elements.append((bbox_center, text))
        return elements
        #     value = (getattr(target, "value", "")
        #              or getattr(target, "label_text", "")).strip()
        #     if value:
        #         texts.append(value)
        #
        # if texts:
        #     matched = []
        #     for element, title in cards:
        #         card_text = " ".join(self._card_texts(element))
        #         if any(text in card_text for text in texts):
        #             matched.append((element, title))
        #     if matched:
        #         logger.info("内容识别 Agent 命中 {} 篇相关内容",
        #                     "Content agent matched {} notes", len(matched))
        #         return matched
        #     logger.info("内容识别结果与卡片未对齐，回退标题匹配",
        #                 "Content recognition not aligned, fallback to title match")

        # return [(element, title) for element, title in cards if self._is_relevant(title)]

    def collect_by_feed(self) -> int:
        """采集首页信息流（养号式内容识别）。"""
        return self.collect_notes("HomePage", self.relevant_feed_cards, empty_limit=3)

    # ------------------------------------------------------------------
    #  主流程
    # ------------------------------------------------------------------
    def run_flow(self):
        self.login_checker.ensure_logged_in()

        self.driver.smart_swipe(direction='UP', degree='SMALL', duration=400)

        if self.mode == "keyword":
            self._run_keyword()
        else:
            self._run_feed()

    def _run_keyword(self):
        if not self.search_keywords:
            logger.error("未配置搜索关键词", "No keywords configured")
            self.report.record(("关键词搜索采集", "keyword search collection"),
                               result=("未配置关键词，任务结束", "No keywords, task ends"))
            return

        self.report.record(
            ("开始关键词搜索采集", "start keyword search collection"),
            subject="、".join(self.search_keywords),
            result=(("近 %d 天，每个关键词最多 %d 篇" % (self.days, self.max_notes)),
                    "last %d days, up to %d notes per keyword" % (self.days, self.max_notes)),
        )

        total = 0
        for keyword in self.search_keywords:
            self.current_keyword = keyword
            try:
                self.go_home()
                total += self.collect_by_keyword()
            except Exception as exc:
                logger.error("关键词「{}」采集失败: {}", "Keyword '{}' failed: {}", keyword, exc)
                self.report.record(("关键词采集失败", "keyword collection failed"), subject=keyword,
                                   result=(str(exc)[:80], str(exc)[:80]))

        self.report.record(("完成关键词搜索采集", "finish keyword search collection"),
                           result=("共采集 %d 篇" % total, "%d notes collected" % total),
                           count=False)
        logger.info("关键词搜索采集完成，共 {} 篇", "Keyword collection done, {} notes", total)

    def _run_feed(self):
        self.report.record(
            ("开始自然流采集", "start feed collection"),
            result=("关键词：%s；内容识别后最多 %d 篇"
                    % ("、".join(self.search_keywords) or "不限", self.max_notes),
                    "keywords: %s; up to %d notes after content recognition"
                    % ("、".join(self.search_keywords) or "all", self.max_notes)),
        )

        total = 0
        try:
            self.go_home()
            total = self.collect_by_feed()
        except Exception as exc:
            logger.error("自然流采集失败: {}", "Feed collection failed: {}", exc)
            self.report.record(("自然流采集失败", "feed collection failed"),
                               result=(str(exc)[:80], str(exc)[:80]))

        self.report.record(("完成自然流采集", "finish feed collection"),
                           result=("共采集 %d 篇" % total, "%d notes collected" % total),
                           count=False)
        logger.info("自然流采集完成，共 {} 篇", "Feed collection done, {} notes", total)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XHSContentCollectParams)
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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps, app_name=Platform.XHS.app_name,
                    app_version="1.0.0",
                    task_name=register_task_name("小红书内容采集", "XHS Content Collector"))

    scraper = XHSContentCollect(driver=driver, **vars(args))
    runner = TaskRunner(driver=driver)
    scraper.report.bind(runner)  # 收尾自动生成任务过程报告
    runner.run(task_func=scraper.run_flow)
