# -*- coding: utf-8 -*-
"""小红书作者主页作品采集。

流程：
    1. 登录检查；
    2. 进作者主页：``author_id`` 是主页链接就直接打开，
       是小红书号就走「搜索 → 点『小红书号：xxx』」；搜不到时切「用户」tab 再试一次；
    3. 主页循环：扫描当前屏作品卡片 → 逐条点进详情 → 采集标题 / 正文 /
       点赞 / 收藏 / 评论数 / 首屏截图（尽力再取链接）→ BACK 回主页 → 下滑一屏；
    4. 达到 ``max_notes``、滑完 ``max_scrolls`` 或连续两屏没有新作品即结束。

``deep_parse`` 开启时，每篇额外调用框架媒体解析（视频抽 3 帧）输出
AI 内容摘要与画面文字，作为业务方快速了解内容的增强列；默认关闭。
全程只读：不点赞、不收藏、不评论、不关注。
结构化数据落 CSV（作者 / 标题 / 正文 / 互动数 / 链接 / 采集时间），
截图走框架产物暂存，收尾统一上传。
"""
import csv
import os
import re
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.models import parse_social_number
from sma_autoui.platform import Platform, extract_short_url, extract_url, resolve_unique_url
from sma_autoui.platform.xhs import XHSLoginChecker
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params,
)


# ==============================================================
#  1. 参数
# ==============================================================
@dataclass
class XHSAuthorNotesParams(BaseScriptArgs):
    """小红书作者主页作品采集参数。"""

    author_id: str = field(default="", metadata={
        "help": "作者小红书号或主页链接",
        "required": True,
        "example": "9436115239 或 https://www.xiaohongshu.com/user/profile/xxx",
    })
    max_notes: int = field(default=20, metadata={
        "help": "最多采集作品数",
        "min": 1,
        "max": 200,
        "step": 1,
        "unit": "篇",
    })
    max_scrolls: int = field(default=10, metadata={
        "help": "主页最多下滑屏数",
        "min": 1,
        "max": 100,
        "step": 1,
        "unit": "屏",
    })
    collect_content: int = field(default=1, metadata={
        "help": "是否进入每篇详情取正文（关闭则只采卡片上可见的信息，速度快）",
        "choices": {1: "开启", 0: "关闭"},
    })
    collect_link: int = field(default=1, metadata={
        "help": "是否获取作品链接（分享→复制链接）；关闭可减少弹窗操作、提速",
        "choices": {1: "开启", 0: "关闭"},
    })
    deep_parse: int = field(default=0, metadata={
        "help": "是否对图片/视频画面做 AI 深度解析（摘要+画面文字）；默认关闭",
        "choices": {1: "开启", 0: "关闭"},
    })

# ==============================================================
#  2. 业务
# ==============================================================
class XHSAuthorNotesCollector:
    """业务类：遍历作者主页作品并采集数据。"""

    # 关键结果业务列：控制在 4 列以内，完整字段放 CSV
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "screenshot", "label": "首屏截图", "type": "attachment"},
    ]

    CSV_HEADER = ["author_id", "title", "content", "likes", "collects",
                  "comments", "link", "short_link", "collected_at"]

    # 主页作品卡片：content-desc 以「笔记,」/「视频,」开头（与数据采集脚本同源）
    CARD_LOCATORS = [
        (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "笔记,")]'),
        (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "视频,")]'),
    ]

    # 笔记详情页里不属于正文的常见控件文案
    _CHROME_TEXTS = {
        "关注", "已关注", "点赞", "收藏", "评论", "分享", "说点什么...",
        "发送", "展开", "收起", "回复", "复制链接", "保存图片", "不喜欢",
    }

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSAuthorNotesParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.author_id = self.params.author_id
        self.max_notes = self.params.max_notes
        self.max_scrolls = self.params.max_scrolls
        self.collect_content = bool(self.params.collect_content)
        self.collect_link = bool(self.params.collect_link)
        # AI 深度解析（默认关）：开启后多出摘要/画面文字两列，CSV 同步扩列
        self.deep_parse = bool(self.params.deep_parse)
        self.csv_header = list(self.CSV_HEADER) + (
            ["media_summary", "media_texts"] if self.deep_parse else [])
        # 主页链接模式：直接打开，不需要走搜索（洗不出标准链接时用原串兜底）
        self.author_url = ""
        if self._looks_like_url(self.author_id):
            self.author_url = extract_url(self.author_id, platform=Platform.XHS) or self.author_id

        # 运行状态
        self.seen_cards = set()   # 已采集卡片描述，跨屏去重
        self.notes = []           # 已采集作品（统计用）
        self._key_result_registered = False

        # 产出文件：直接写任务暂存目录，收尾上传的就是最新内容
        self.csv_path = register_document(
            "xhs_author_notes.csv", self.job_id, "小红书作者作品采集")
        self._init_csv()

    # ----------------------------------------------------------------
    #  CSV 产出
    # ----------------------------------------------------------------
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
                    csv.writer(fp).writerow(self.csv_header)
        except Exception as exc:
            logger.warning("初始化 CSV 失败: {}", "Init CSV failed: {}", exc)

    def _append_csv(self, note: dict):
        """追加一行作品数据。"""
        if not self.csv_path:
            return
        try:
            with open(self.csv_path, "a", newline="", encoding="utf-8") as fp:
                row = [
                    note.get("author_id", ""),
                    note.get("title", ""),
                    note.get("content", ""),
                    note.get("likes", 0),
                    note.get("collects", 0),
                    note.get("comments", 0),
                    note.get("link", ""),
                    note.get("short_link", ""),
                    note.get("collected_at", ""),
                ]
                if self.deep_parse:
                    row += [note.get("media_summary", ""), note.get("media_texts", "")]
                csv.writer(fp).writerow(row)
        except Exception as exc:
            logger.warning("写入 CSV 失败: {}", "Append CSV failed: {}", exc)

    # ----------------------------------------------------------------
    #  主页导航
    # ----------------------------------------------------------------
    @staticmethod
    def _looks_like_url(text: str) -> bool:
        """判断 author_id 是不是主页链接。"""
        raw = (text or "").lower()
        return raw.startswith("http") or "xiaohongshu.com" in raw or "xhslink.com" in raw

    def go_home(self) -> bool:
        """回首页（出现「发现」tab），最多回退 3 次。"""
        for _ in range(3):
            tab = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="发现"]')],
                timeout=3,
                intent=("检测首页 tab", "Detect home tab"),
            ).element
            if tab:
                return True
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
        logger.warning("未能确认回到首页", "Could not confirm home page")
        return False

    def _tap_open_in_app(self):
        """浏览器打开链接后，点「打开」跳进小红书 App。"""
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
            return
        go_to_app = self.driver.find_ocr(['去APP看更多', '内打开'],
                                         intent=("点击去APP看更多", "Click 'Go to App'"))
        if go_to_app.point:
            self.driver.tap_by_adb(*go_to_app.point)

    def _open_profile_by_url(self) -> bool:
        """直接打开作者主页链接。"""
        self.driver.browser.open_url(self.author_url)
        self.driver.random_wait(8, 12)
        self._tap_open_in_app()
        self.driver.random_wait(6, 10)
        return self._is_profile_page()

    def _click_user_entry(self) -> bool:
        """点击搜索结果里的「小红书号：xxx」进入作者主页。"""
        entry = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH,
                 f'//android.widget.TextView[@text="小红书号：{self.author_id}"]'),
                (AppiumBy.XPATH,
                 f'//android.widget.TextView[contains(@text, "小红书号：{self.author_id}")]'),
            ],
            timeout=5,
            intent=("定位用户 id 元素", "Locate user id element"),
        ).element
        if not entry:
            return False
        try:
            subject = entry.get_attribute("text") or self.author_id
        except Exception:
            subject = self.author_id
        entry.click()
        self.driver.random_wait(3, 5)
        self.driver.record(("进入作者主页", "open author profile"),
                           subject=subject,
                           result=("已点击小红书号进入主页", "Clicked XHS id to open profile"))
        return True

    def _search_user(self) -> bool:
        """按小红书号搜索并进入作者主页（搜索页 → 「小红书号：xxx」→ 主页）。"""
        with self.driver.step(f"搜索小红书号: {self.author_id}", "Search XHS id"):
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="搜索"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="搜索"]'),
                    (AppiumBy.XPATH,
                     '(//android.view.ViewGroup[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[2]'
                     '/android.widget.TextView[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"]'),
                ],
                timeout=5,
                intent=("点击搜索入口", "Click search entry"),
            ).element
            if not search_btn:
                logger.warning("未找到搜索入口", "Search entry not found")
                return False
            search_btn.click()
            self.driver.random_wait(2, 3)

            search_edit = self.driver.find_element(
                locators=[(AppiumBy.CLASS_NAME, 'android.widget.EditText')],
                timeout=5,
                intent=("输入小红书号", "Input XHS id"),
                critical=True,
            ).element
            try:
                search_edit.clear()
            except Exception:
                pass
            search_edit.send_keys(self.author_id)
            self.driver.random_wait(1, 2)

            confirm = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("搜索")')],
                timeout=5,
                intent=("提交搜索", "Submit search"),
            ).element
            if confirm:
                confirm.click()
            else:
                self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(4, 6)
            logger.info("已搜索小红书号: {}", "Searched XHS id: {}", self.author_id)

            if self._click_user_entry():
                return True

            # 结果页默认停在「笔记」时，切到「用户」tab 再找一次
            user_tab = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("用户")')],
                timeout=5,
                intent=("切换用户 tab", "Switch to user tab"),
            ).element
            if user_tab:
                user_tab.click()
                self.driver.random_wait(3, 5)
                if self._click_user_entry():
                    return True

            logger.error("未定位到「小红书号：{}」", "XHS id entry not found: {}", self.author_id)
            self.driver.record(("搜索小红书号", "search XHS id"),
                               subject=self.author_id,
                               result=("未搜索到该小红书号", "XHS id not found"))
            return False

    def _is_profile_page(self) -> bool:
        """主页判据：有作品卡片网格，或顶部出现「笔记」/「收藏」tab。

        选择器按现有脚本推断，未在真机逐版本校准。
        """
        cards = self.driver.find_element(
            find_all=True,
            locators=self.CARD_LOCATORS,
            timeout=2,
            intent=("检测作品卡片网格", "Detect note grid"),
        ).elements
        if cards:
            return True
        for text in ("笔记", "收藏"):
            tab = self.driver.find_element(
                locators=[(AppiumBy.XPATH, f'//android.widget.TextView[@text="{text}"]')],
                timeout=1,
                intent=("检测主页 tab", "Detect profile tab"),
            ).element
            if tab:
                return True
        return False

    def open_author_profile(self) -> bool:
        """进入作者主页：链接模式直接打开，否则搜索小红书号。"""
        with self.driver.step(f"打开作者主页: {self.author_id}", "Open author profile"):
            if self.author_url:
                if self._open_profile_by_url():
                    logger.info("已通过链接进入作者主页", "Author profile opened by URL")
                    return True
                logger.warning("链接未落到作者主页: {}", "URL did not land on profile: {}",
                               self.author_url)
                return False
            if not self.go_home():
                logger.warning("未回到首页，仍尝试搜索", "Home not confirmed, search anyway")
            return self._search_user()

    # ----------------------------------------------------------------
    #  主页作品扫描
    # ----------------------------------------------------------------
    @staticmethod
    def _title_from_card(desc: str) -> str:
        """卡片 content-desc 形如「笔记, 标题文案, ...」，取第二段当标题。"""
        parts = [part.strip() for part in str(desc or "").split(",") if part.strip()]
        if not parts:
            return ""
        return parts[1] if len(parts) > 1 else parts[0]

    def scan_visible_notes(self) -> list:
        """扫描当前屏作品卡片，返回 ``[(点坐标, 卡片描述, 卡片标题)]``。

        按卡片描述与坐标双重去重：滚动后旧卡片可能仍留在屏内。
        """
        min_y = self.driver.screen_height * 0.12
        cards, point_seen = [], set()
        elements = self.driver.find_element(
            find_all=True,
            locators=self.CARD_LOCATORS,
            timeout=8,
            intent=("获取主页作品列表", "Get profile note list"),
        ).elements
        for element in elements:
            try:
                desc = (element.get_attribute("content-desc") or "").strip()
                if not desc or desc in self.seen_cards:
                    continue
                center_x, center_y = self.driver.element_center(element)
            except Exception:
                continue
            # 卡片被顶部栏压住时中心点不可点，等下一屏再采
            if center_y < min_y:
                continue
            point_key = (center_x // 20, center_y // 20)
            if point_key in point_seen:
                continue
            point_seen.add(point_key)
            cards.append(((center_x, center_y), desc, self._title_from_card(desc)))
        logger.info("当前屏发现 {} 个待采作品", "Found {} pending notes on screen", len(cards))
        return cards

    # ----------------------------------------------------------------
    #  详情采集
    # ----------------------------------------------------------------
    def _is_video_note(self) -> bool:
        """详情页出现「暂停」控件即判定为视频笔记。"""
        try:
            return bool(self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]')],
                timeout=1,
                intent=("识别视频笔记", "Detect video note"),
            ).element)
        except Exception:
            return False

    @staticmethod
    def _parse_count(text) -> int:
        """解析互动数：兼容「1.2万」「10w+」「1.2K」「1,234」等写法。"""
        raw = str(text or "").strip()
        if not raw:
            return 0
        # 「w / W」是小红书常见的「万」缩写，通用解析不覆盖
        matched = re.search(r"(\d+(?:\.\d+)?)\s*[wW]", raw)
        if matched:
            return int(float(matched.group(1)) * 10000)
        return parse_social_number(raw)

    def _read_stat(self, label: str, locators) -> int:
        """读取底部操作栏某个按钮上的计数（content-desc 形如「点赞 1657」）。"""
        element = self.driver.find_element(
            locators=locators,
            timeout=2,
            intent=(f"读取{label}数", f"Read {label} count"),
        ).element
        if not element:
            return 0
        try:
            desc = element.get_attribute("content-desc") or ""
        except Exception:
            return 0
        return self._parse_count(desc.replace(label, "").replace("已", "").strip())

    def read_stats(self) -> dict:
        """读取当前笔记的点赞 / 收藏 / 评论数。"""
        stats = {
            "likes": self._read_stat("点赞", [
                (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"点赞")]'),
                (AppiumBy.XPATH, '//android.widget.LinearLayout[contains(@content-desc, "点赞")]'),
            ]),
            "collects": self._read_stat("收藏", [
                (AppiumBy.XPATH, '//android.widget.LinearLayout[contains(@content-desc, "收藏")]'),
                (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"收藏")]'),
                (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"已收藏")]'),
            ]),
            "comments": self._read_stat("评论", [
                (AppiumBy.XPATH, '//android.widget.LinearLayout[starts-with(@content-desc,"评论")]'),
                (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"评论")]'),
            ]),
        }
        logger.info("互动数 - 点赞:{}, 收藏:{}, 评论:{}",
                    "Stats - likes:{}, collects:{}, comments:{}",
                    stats["likes"], stats["collects"], stats["comments"])
        return stats

    def _read_note_text(self) -> list:
        """读正文：先取 noteContentText 的 content-desc，失败再遍历 TextView 兜底。"""
        texts = []
        node = self.driver.find_element(
            locators=[(AppiumBy.XPATH,
                       '//android.widget.TextView[@resource-id="com.xingin.xhs:id/noteContentText"]')],
            timeout=5,
            intent=("读取笔记正文", "Read note content"),
        ).element
        if node:
            try:
                text = (node.get_attribute("content-desc") or "").strip()
            except Exception:
                text = ""
            if text:
                texts.append(text)
        if texts:
            return texts

        # 兜底：上滑一点点让标题/正文进入可读区域，再按长度筛 TextView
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
        return texts

    def _try_copy_link(self, is_video: bool) -> tuple:
        """尽力取作品链接：分享/更多 → 复制链接 → 剪贴板。

        Returns:
            ``(分享短链, 唯一长链)``；没有则对应位置为空串，不为它打断采集主流程。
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

    def collect_current_note(self, card_title: str = "") -> dict:
        """采集当前已打开的笔记：标题 / 正文 / 互动数 / 首屏截图 / 链接。"""
        with self.driver.step("采集笔记内容", "Collect note content"):
            is_video = self._is_video_note()
            # 首屏截图与互动数都必须在滑动之前取（兜底读正文会上滑）
            screenshot = self.driver.take_screenshot(
                purpose=("采集首屏画面", "capture first screen"))
            insight = self._parse_media(is_video, screenshot)
            stats = self.read_stats()
            texts = self._read_note_text()
            if self.collect_link:
                short_link, link = self._try_copy_link(is_video)
            else:
                short_link, link = "", ""

            title = (texts[0] if texts else card_title).strip() or card_title
            content = "\n".join(text for text in texts[1:] if text).strip()
            logger.info("已读取笔记「{}」：正文 {} 字，视频={}",
                        "Note read: '{}', {} chars, video={}",
                        title[:30], len(content), is_video)
            note = {
                "title": title,
                "content": content,
                "likes": stats["likes"],
                "collects": stats["collects"],
                "comments": stats["comments"],
                "link": link,
                "short_link": short_link,
                "screenshot": screenshot,
                "is_video": is_video,
            }
            if insight is not None and insight.available:
                note.update(insight.key_result_values())
            return note

    def _back_to_profile(self) -> bool:
        """从笔记详情返回作者主页；回不去返回 False，由上层重新进主页。"""
        for _ in range(3):
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
            if self._is_profile_page():
                return True
        logger.warning("连续返回仍未回到作者主页", "Could not return to author profile")
        return False

    # ----------------------------------------------------------------
    #  结果落库
    # ----------------------------------------------------------------
    def _register_key_result(self):
        """注册关键结果业务列（只注册一次）。"""
        if self._key_result_registered:
            return
        key_result = self.driver.key_result
        fields = list(self.KEY_RESULT_FIELDS)
        if self.deep_parse:
            # 深度解析只增加「AI 内容摘要」一列，关键词/画面文字留在 CSV
            fields.append({"key": "media_summary", "label": "AI 内容摘要", "type": "text"})
        key_result.register_fields(fields)
        key_result.configure(account_id=self.account_id)
        self._key_result_registered = True

    def save_note(self, note: dict):
        """落 CSV + 关键结果。"""
        note["author_id"] = self.author_id
        note["collected_at"] = now_str()
        self.notes.append(note)

        self._append_csv(note)

        # 截图暂存一次，关键结果与过程记录共用同一个文件
        staged = ""
        screenshot = note.get("screenshot") or ""
        if screenshot:
            try:
                self._register_key_result()
                staged = self.driver.key_result.stage_image(
                    screenshot,
                    desc=re.sub(r'[\\/:*?"<>|]', "_", note.get("title") or "note")[:24],
                )
            except Exception as exc:
                logger.warning("关键结果截图暂存失败: {}", "Stage screenshot failed: {}", exc)

        try:
            self._register_key_result()
            media_values = {}
            if self.deep_parse and note.get("media_summary"):
                media_values["media_summary"] = note["media_summary"]
            self.driver.key_result.add(
                title=note.get("title"),
                content=note.get("content"),
                screenshot=staged,
                **media_values,
            )
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Write key result failed: {}", exc)

        evidence = None
        if isinstance(staged, dict) and staged.get("file"):
            evidence = ("作品首屏", staged["file"])
        self.driver.record(
            ("采集作品", "collect note"),
            subject=(note.get("title") or "-")[:40],
            result=("点赞 %d / 收藏 %d / 评论 %d" % (note["likes"], note["collects"],
                                                  note["comments"]),
                    "%d likes / %d collects / %d comments" % (note["likes"], note["collects"],
                                                              note["comments"])),
            evidence=evidence,
        )

    # ----------------------------------------------------------------
    #  主页采集循环
    # ----------------------------------------------------------------
    def collect_notes(self) -> int:
        """主页循环采集，返回实际采集篇数。"""
        collected, scrolls, empty_rounds = 0, 0, 0
        while collected < self.max_notes and scrolls <= self.max_scrolls:
            if self.driver.expired:
                break
            cards = self.scan_visible_notes()
            if not cards:
                empty_rounds += 1
                if empty_rounds >= 2:
                    logger.info("连续两屏没有新作品，结束采集",
                                "No new notes on two screens, stop collecting")
                    break
            else:
                empty_rounds = 0

            for point, desc, card_title in cards:
                if collected >= self.max_notes:
                    break
                self.seen_cards.add(desc)

                # 不取正文时只记卡片上可见的信息，不点进详情（快很多）
                if not self.collect_content:
                    self.save_note({
                        "title": card_title, "content": "", "likes": 0, "collects": 0,
                        "comments": 0, "link": "", "screenshot": "",
                    })
                    collected += 1
                    continue

                back_ok = True
                try:
                    self.driver.tap_by_appium(*point)
                    self.driver.random_wait(3, 5)
                    self.save_note(self.collect_current_note(card_title))
                    collected += 1
                    logger.info("已采集 {}/{} 篇", "Collected {}/{} notes",
                                collected, self.max_notes)
                except Exception as exc:
                    # 会话失效 / 关键元素缺失直接上抛，交给 TaskRunner
                    raise_if_blocking(exc)
                    logger.warning("采集作品失败「{}」: {}",
                                   "Collect note failed '{}': {}", card_title[:20], exc)
                    self.driver.record(("采集作品失败", "collect note failed"),
                                       subject=card_title[:40],
                                       result=("已跳过：%s" % str(exc)[:60],
                                               "Skipped: %s" % str(exc)[:60]),
                                       error=str(exc))
                finally:
                    back_ok = self._back_to_profile()

                if not back_ok:
                    # 返回失败：重新搜索进主页，避免后续点击落在错误页面
                    if not self.open_author_profile():
                        logger.error("重新进入作者主页失败，结束采集",
                                     "Re-enter author profile failed, stop collecting")
                        self.driver.record(("返回作者主页失败", "return to profile failed"),
                                           subject=self.author_id,
                                           result=("已结束采集", "Collection stopped"))
                        return collected

            if collected >= self.max_notes:
                break
            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=500)
            self.driver.random_wait(2, 4)
            scrolls += 1

        return collected

    # ----------------------------------------------------------------
    #  主流程
    # ----------------------------------------------------------------
    def run_flow(self):
        """主业务流：登录检查 → 进主页 → 逐篇采集 → 收尾记录。"""
        self.login_checker.ensure_logged_in()

        if not self.author_id:
            logger.error("未配置作者", "No author configured")
            self.driver.record(("采集作者作品", "collect author notes"),
                               result=("未配置作者小红书号或主页链接，任务结束",
                                       "No author id or profile URL, task ends"))
            return

        self.driver.record(("开始采集作者作品", "start collecting author notes"),
                           subject=self.author_id,
                           result=("最多 %d 篇，主页最多下滑 %d 屏"
                                   % (self.max_notes, self.max_scrolls),
                                   "up to %d notes, %d scrolls"
                                   % (self.max_notes, self.max_scrolls)))

        if not self.open_author_profile() or not self._is_profile_page():
            logger.error("未能进入作者主页: {}", "Failed to open author profile: {}", self.author_id)
            self.driver.record(("采集作者作品", "collect author notes"),
                               subject=self.author_id,
                               result=("未能进入作者主页，任务结束",
                                       "Failed to open author profile, task ends"))
            return

        total = self.collect_notes()

        self.driver.record(("完成作者作品采集", "finish author notes collection"),
                           subject=self.author_id,
                           result=("共采集 %d 篇" % total,
                                   "%d notes" % total))
        logger.info("作者作品采集完成：作者={} 作品={} 篇",
                    "Author notes collection done: author={} notes={}",
                    self.author_id, total)


# ==============================================================
#  3. 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XHSAuthorNotesParams)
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
                    task_name=register_task_name("小红书作者作品采集", "XHS Author Notes Collector"))

    collector = XHSAuthorNotesCollector(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(task_func=collector.run_flow)
