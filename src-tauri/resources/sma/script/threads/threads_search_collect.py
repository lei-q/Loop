# -*- coding: utf-8 -*-
"""Threads 搜索采集脚本 - 按关键词搜索帖子并采集（只读，不点赞不评论）

业务流程：
    登录检查 → 打开搜索入口 → 逐关键词输入并提交 → 扫描结果列表
    → 下滑加载更多（按正文哈希去重）→ 换下一个关键词
    → 写 CSV（收尾统一上传）+ 关键结果

采集字段：关键词、作者、正文、点赞数、回复数、链接（有则填）、采集时间。
点赞 / 回复数统一走 ``parse_social_number``，兼容 1.2K / 3万 / 1,234 等写法。
"""
import csv
import hashlib
import os
import re
import sys
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.models import parse_social_number
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params,
)
from sma_autoui.platform.threads import ThreadsLoginChecker


# 搜索入口：底部导航的 Search 标签
_SEARCH_ENTRY_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Search"]'),
    (AppiumBy.ACCESSIBILITY_ID, 'Search'),
    (AppiumBy.XPATH, '//*[@content-desc="Search"]'),
    (AppiumBy.XPATH, '//*[@content-desc="搜索"]'),
    (AppiumBy.XPATH, '//*[@text="Search"]'),
]

# 搜索输入框
_SEARCH_INPUT_LOCATORS = [
    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
    (AppiumBy.XPATH, '//android.widget.EditText'),
    (AppiumBy.XPATH, '//android.widget.AutoCompleteTextView'),
]

# 帖子正文节点：Threads 列表 / 详情页共用 resource-id=post_text
_POST_NODE_LOCATORS = [
    (AppiumBy.XPATH, '//android.view.View[@resource-id="post_text"]'),
    (AppiumBy.XPATH, '//*[@resource-id="post_text"]'),
    (AppiumBy.XPATH, '//*[contains(@resource-id,"post_text")]'),
]

# 兜底：版本差异导致 resource-id 缺失时，退化为可见文本节点再过滤
_FALLBACK_TEXT_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.TextView[@text!=""]'),
]

# 界面控件文案，扫描时需要过滤掉（否则会被当成帖子正文）
_CHROME_TEXTS = {
    "Search", "Home", "Create", "Activity", "Profile", "Follow", "Following",
    "Like", "Unlike", "Comment", "Reply", "Share", "Repost", "Quote", "More",
    "Translate", "See more", "See translation", "For you", "Threads", "Send",
    "Post", "Cancel", "Done", "Back",
    "搜索", "首页", "创建", "动态", "个人主页", "关注", "已关注", "点赞",
    "评论", "回复", "分享", "转发", "更多", "翻译", "展开", "收起",
    "发送", "发布", "取消", "完成", "返回", "说点什么...",
}

# 点赞 / 回复数：形如 "12 likes"、"1.2K likes"、"3 赞"、"5 replies"、"2 条回复"
_LIKE_PATTERN = re.compile(r"(\d[\d,.\s]*[KMB万]?)\s*(?:likes?|赞)", re.IGNORECASE)
_REPLY_PATTERN = re.compile(r"(\d[\d,.\s]*[KMB万]?)\s*(?:repl(?:y|ies)|条?回复)", re.IGNORECASE)
# 计数类文案，用于从候选文本里排除作者名
_COUNT_PATTERN = re.compile(r"\d[\d,.]*\s*(?:likes?|repl|赞|回复)", re.IGNORECASE)
# 相对时间：19w / 3d / 2h / 5分钟 / 1天
_TIME_PATTERN = re.compile(r"^\d+\s*(?:s|m|h|d|w|y|分钟|小时|天|周|年)$", re.IGNORECASE)
# 卡片 content-desc 里的作者前缀；只取到下一个逗号，避免把时间/计数一起当成作者
_BY_PATTERN = re.compile(r"(?:Post|Thread)\s+by\s+([^,]+)", re.IGNORECASE)
# 帖子链接
_URL_PATTERN = re.compile(r"https?://\S+")

# 连续多少轮滚动无新增即认为已到底
_MAX_EMPTY_ROUNDS = 3


def _format_locators(locators) -> str:
    """把选择器列表拼成可读字符串，用于失败时的中文报错。"""
    return "、".join("%s=%s" % (by, value) for by, value in locators)


@dataclass
class ThreadsSearchCollectParams(BaseScriptArgs):
    """Threads 搜索采集脚本业务参数"""
    keywords: str = field(default="", metadata={
        "help": "搜索关键词，换行或逗号分隔，逐个采集",
        "required": True,
    })
    max_posts: int = field(default=30, metadata={
        "help": "每个关键词最多采集条数",
        "min": 1,
        "max": 200,
        "step": 1,
        "unit": "条",
    })
    max_scrolls: int = field(default=15, metadata={
        "help": "每个关键词最多下滑屏数",
        "min": 1,
        "max": 100,
        "step": 1,
        "unit": "屏",
    })


class ThreadsSearchCollector:
    """Threads 搜索采集业务类"""

    # 关键结果业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "keyword", "label": "关键词", "type": "text"},
        {"key": "author", "label": "作者", "type": "text"},
        {"key": "content", "label": "正文", "type": "text"},
        {"key": "likes", "label": "点赞数", "type": "number"},
        {"key": "replies", "label": "回复数", "type": "number"},
        {"key": "link", "label": "帖子链接", "type": "url"},
    ]

    CSV_HEADER = ["keyword", "author", "content", "likes", "replies", "link", "collected_at"]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(ThreadsSearchCollectParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = ThreadsLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.keywords = self._parse_keywords(self.params.keywords)
        self.max_posts = max(1, int(self.params.max_posts or 1))
        self.max_scrolls = max(1, int(self.params.max_scrolls or 1))

        # 状态
        self.seen_signatures = set()   # 单个关键词内的正文哈希，跨屏去重
        self.collected_count = 0       # 全局已采集条数
        self._keyword_count = 0        # 当前关键词已采集条数
        self._header_written = False
        self._key_result_registered = False

        # 直接写任务暂存目录：循环里只追加，收尾上传的就是最新内容
        self.csv_file_path = register_document(
            "threads_posts.csv", self.job_id, "Threads 搜索采集结果")

    @staticmethod
    def _parse_keywords(raw) -> list:
        """关键词解析：兼容换行、英文逗号、中文逗号与字面量 \\n，去重保序。"""
        if not raw:
            return []
        text = str(raw).replace("\\n", "\n").replace("，", ",")
        keywords = []
        for chunk in text.replace(",", "\n").splitlines():
            word = chunk.strip()
            if word and word not in keywords:
                keywords.append(word)
        return keywords

    # ================================================================
    #  搜索
    # ================================================================
    def _open_search(self, keyword: str):
        """打开搜索并提交关键词；已在结果页时复用顶部搜索框续搜。"""
        with self.driver.step(f"搜索关键词: {keyword}", f"Search keyword: {keyword}"):
            input_box = self.driver.find_element(
                locators=_SEARCH_INPUT_LOCATORS,
                timeout=3,
                intent=("搜索输入框", "search input box"),
            )
            if not input_box.found:
                entry = self.driver.find_element(
                    locators=_SEARCH_ENTRY_LOCATORS,
                    timeout=8,
                    intent=("搜索入口", "search entry"),
                )
                if entry.found:
                    entry.element.click()
                    logger.info("已点击搜索入口（元素定位）", "Search entry clicked (element)")
                else:
                    ocr = self.driver.find_ocr(
                        ["Search", "搜索"],
                        intent=("搜索入口", "search entry"),
                    )
                    if not ocr.found:
                        raise RuntimeError(
                            "未找到搜索入口，已尝试选择器：%s；OCR 文案：Search/搜索"
                            % _format_locators(_SEARCH_ENTRY_LOCATORS))
                    self.driver.tap_by_adb(*ocr.point)
                    logger.info("已点击搜索入口（OCR 兜底）", "Search entry clicked (OCR fallback)")

                self.driver.random_wait(3, 5, description=("等待搜索页加载", "Wait for search page"))
                input_box = self.driver.find_element(
                    locators=_SEARCH_INPUT_LOCATORS,
                    timeout=8,
                    intent=("搜索输入框", "search input box"),
                )
                if not input_box.found:
                    raise RuntimeError(
                        "未找到搜索输入框，已尝试选择器：%s"
                        % _format_locators(_SEARCH_INPUT_LOCATORS))

            editor = input_box.element
            editor.click()
            self.driver.random_wait(1, 2)
            # 点击后可能跳转到输入页，重新取一次输入框，避免元素失效
            refreshed = self.driver.find_element(
                locators=_SEARCH_INPUT_LOCATORS,
                timeout=5,
                intent=("清空并输入搜索词", "Clear and input keyword"),
            )
            if refreshed.found:
                editor = refreshed.element
            try:
                editor.clear()
            except Exception as exc:
                raise_if_blocking(exc)
                logger.warning("清空搜索框失败，直接覆盖输入: {}",
                               "Failed to clear search box, overwrite input: {}", exc)
            editor.send_keys(keyword)
            self.driver.random_wait(1, 2)
            self.driver.press_keycode(AndroidKey.ENTER)
            # 搜索结果首屏加载较慢，给足等待
            self.driver.random_wait(5, 8, description=("等待搜索结果加载", "Wait for search results"))
            logger.info("已搜索关键词: {}", "Searched keyword: {}", keyword)

    # ================================================================
    #  解析与采集
    # ================================================================
    @staticmethod
    def _element_text(element) -> str:
        """读取节点文本：text 优先，退化为 content-desc。"""
        try:
            text = (element.text or "").strip()
            if text:
                return text
            return (element.get_attribute("content-desc") or "").strip()
        except Exception as exc:
            raise_if_blocking(exc)
            return ""

    @staticmethod
    def _extract_count(text: str, pattern) -> int:
        """从一段文本里提取计数，统一走 parse_social_number。"""
        matched = pattern.search(text or "")
        return parse_social_number(matched.group(1)) if matched else 0

    @staticmethod
    def _extract_link(values) -> str:
        """取出第一个 http(s) 链接。"""
        for value in values:
            matched = _URL_PATTERN.search(value or "")
            if matched:
                return matched.group(0)
        return ""

    @staticmethod
    def _extract_author(descs, texts, content: str) -> str:
        """作者启发式：优先 content-desc 的 "Post by xxx"，其次 content 之前的首个文本节点。"""
        for desc in descs:
            matched = _BY_PATTERN.search(desc)
            if matched:
                return matched.group(1).strip()
            # 形如 "user, 2h, 12 likes, 3 replies"
            segments = [s.strip() for s in desc.split(",") if s.strip()]
            if len(segments) >= 3 and not _COUNT_PATTERN.search(segments[0]) \
                    and not _TIME_PATTERN.match(segments[0]):
                return segments[0]
        for text in texts:
            if text == content or text in _CHROME_TEXTS:
                continue
            if _TIME_PATTERN.match(text) or _COUNT_PATTERN.search(text):
                continue
            if 0 < len(text) <= 40:
                return text
        return ""

    def _parse_post(self, node, keyword: str):
        """解析单个帖子节点；正文为空或属于控件文案时返回 None。"""
        content = self._element_text(node)
        if len(content) < 2 or content in _CHROME_TEXTS:
            return None

        # 同级节点里通常包含作者、时间、点赞/回复数，取父节点再遍历
        texts, descs = [], []
        try:
            container = node.find_element(AppiumBy.XPATH, "./..")
            siblings = container.find_elements(
                AppiumBy.XPATH, './/android.widget.TextView | .//android.view.View') or []
        except Exception as exc:
            raise_if_blocking(exc)
            siblings = []

        for sibling in siblings[:40]:
            text = self._element_text(sibling)
            if not text or text == content:
                continue
            if text not in texts:
                texts.append(text)
            try:
                desc = (sibling.get_attribute("content-desc") or "").strip()
            except Exception as exc:
                raise_if_blocking(exc)
                desc = ""
            if desc and desc != content and desc not in descs:
                descs.append(desc)

        joined = " | ".join(descs + texts)
        record = {
            "keyword": keyword,
            "author": self._extract_author(descs, texts, content),
            "content": content,
            "likes": self._extract_count(joined, _LIKE_PATTERN),
            "replies": self._extract_count(joined, _REPLY_PATTERN),
            "link": self._extract_link(descs + texts),
        }
        # 正文哈希去重：同一条帖子在滚动过程中会被重复渲染
        record["sig"] = hashlib.md5(content.encode("utf-8")).hexdigest()
        post_time = next((t for t in descs + texts if _TIME_PATTERN.match(t)), "")
        if post_time:
            logger.debug("帖子发布时间: {}", "Post time: {}", post_time)
        return record

    def _scan_round(self, keyword: str) -> int:
        """扫描当前屏所有帖子，新帖子写 CSV，返回本轮新增条数。"""
        nodes = self.driver.find_element(
            find_all=True,
            locators=_POST_NODE_LOCATORS,
            timeout=5,
            intent=("扫描当前屏帖子", "Scan visible posts"),
        ).elements or []
        if not nodes:
            # 版本差异导致 post_text 缺失时，退化为可见文本节点再过滤
            nodes = self.driver.find_element(
                find_all=True,
                locators=_FALLBACK_TEXT_LOCATORS,
                timeout=5,
                intent=("扫描可见文本节点", "Scan visible text nodes"),
            ).elements or []

        new_count = 0
        for node in nodes:
            if self._keyword_count >= self.max_posts:
                break
            record = self._parse_post(node, keyword)
            if not record or record["sig"] in self.seen_signatures:
                continue
            self.seen_signatures.add(record["sig"])
            self._keyword_count += 1
            new_count += 1
            self._save_record(record)
            logger.info("采集帖子: 关键词={} 作者={} 点赞={} 回复={} 正文={}",
                        "Collected post: keyword={} author={} likes={} replies={} content={}",
                        record["keyword"], record["author"], record["likes"],
                        record["replies"], record["content"][:40])
        return new_count

    def _register_key_result(self):
        if self._key_result_registered:
            return
        kr = self.driver.key_result
        kr.register_fields(self.KEY_RESULT_FIELDS)
        kr.configure(account_id=self.account_id, action="collect")
        self._key_result_registered = True

    def _save_record(self, record: dict):
        """单条帖子落 CSV + 关键结果。"""
        row = [
            record["keyword"], record["author"], record["content"],
            record["likes"], record["replies"], record["link"], now_str(),
        ]
        try:
            if self._header_written:
                # 追加模式用 utf-8：utf-8-sig 会在每轮打开时重复写 BOM
                with open(self.csv_file_path, "a", newline="", encoding="utf-8") as f:
                    csv.writer(f).writerow(row)
            else:
                with open(self.csv_file_path, "w", newline="", encoding="utf-8-sig") as f:
                    writer = csv.writer(f)
                    writer.writerow(self.CSV_HEADER)
                    writer.writerow(row)
                self._header_written = True
                logger.info("创建新的 CSV 文件: {}", "Created new CSV file: {}", self.csv_file_path)
            self.collected_count += 1
        except Exception as exc:
            logger.error("保存帖子到 CSV 失败: {}", "Failed to save post to CSV: {}", exc)
            return

        try:
            self._register_key_result()
            self.driver.key_result.add(
                keyword=record["keyword"],
                author=record["author"],
                content=record["content"],
                likes=record["likes"],
                replies=record["replies"],
                link=record["link"],
            )
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", exc)

    def _collect_keyword(self, keyword: str) -> int:
        """单个关键词的滚动采集循环，返回新增条数。"""
        # 去重按关键词独立：同一条帖子在另一个关键词下仍应计入该关键词
        self.seen_signatures.clear()
        self._keyword_count = 0

        with self.driver.step(f"滚动采集帖子: {keyword}", f"Scroll collect posts: {keyword}"):
            empty_rounds = 0
            scrolls = 0
            total_new = self._scan_round(keyword)

            while (self._keyword_count < self.max_posts
                   and scrolls < self.max_scrolls
                   and empty_rounds < _MAX_EMPTY_ROUNDS):
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=400)
                # 列表懒加载，等待下一屏渲染
                self.driver.random_wait(3, 5, description=("等待下一屏结果", "Wait for next results"))
                scrolls += 1

                new_count = self._scan_round(keyword)
                total_new += new_count
                empty_rounds = 0 if new_count else empty_rounds + 1

            logger.info(
                "关键词 {} 采集完成：滚动 {} 次，新增 {} 条，累计 {} 条",
                "Keyword {} done: {} scrolls, {} new, {} total",
                keyword, scrolls, total_new, self.collected_count,
            )
            return total_new

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """搜索采集主流程。"""
        self.login_checker.ensure_logged_in()

        if not self.keywords:
            logger.error("未配置搜索关键词，任务结束", "No search keyword configured, task ends")
            self.driver.record(("开始采集", "start collecting"),
                               result=("未配置关键词，任务结束", "No keywords, task ends"),
                               count=False)
            return

        self.driver.record(
            ("开始采集", "start the collection"),
            subject=(f"{len(self.keywords)} 个关键词", f"{len(self.keywords)} keywords"),
            result=(f"每个关键词最多 {self.max_posts} 条、{self.max_scrolls} 屏",
                    f"up to {self.max_posts} posts and {self.max_scrolls} scrolls per keyword"),
        )

        per_keyword = {}
        for keyword in self.keywords:
            try:
                self._open_search(keyword)
                per_keyword[keyword] = self._collect_keyword(keyword)
                self.driver.record(("采集关键词", "collect keyword"), subject=keyword,
                                   result=(f"新增 {per_keyword[keyword]} 条",
                                           f"{per_keyword[keyword]} new posts"))
            except Exception as exc:
                raise_if_blocking(exc)
                logger.error("关键词「{}」采集失败: {}", "Keyword '{}' failed: {}", keyword, exc)
                self.driver.record(("关键词采集失败", "keyword collection failed"), subject=keyword,
                                   result=(str(exc)[:120], str(exc)[:120]),
                                   error=str(exc))

        detail = "；".join(f"{word}: {count}" for word, count in per_keyword.items()) or "无"
        logger.info("采集完成，共 {} 条（{}）", "Collection done, {} posts ({})",
                    self.collected_count, detail)
        self.driver.record(
            ("保存结果", "save results"),
            result=(f"共采集 {self.collected_count} 条（{detail}），CSV 收尾统一上传",
                    f"{self.collected_count} posts collected ({detail}), "
                    f"CSV uploaded at task end"),
            count=False,
        )


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, ThreadsSearchCollectParams)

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
        task_name=register_task_name("Threads 搜索采集", "Threads Search Collect"),
    )

    collector = ThreadsSearchCollector(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(
        task_func=collector.run_flow,
    )
