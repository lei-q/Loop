# -*- coding: utf-8 -*-
"""小红书搜索联想词采集。

用途：看某个搜索词在小红书站内被「推荐」出了哪些关联搜索词，用于选题与关键词拓词。

流程：
    1. 登录检查；
    2. 回首页 → 点搜索入口进入搜索页（只停在输入框，不提交搜索）；
    3. 依次写入每个搜索词 → 收起键盘 → 等联想词刷新；
    4. 对搜索框下方的联想词列表区域做 OCR，按屏幕显示顺序去重即为平台推荐的关联搜索词；
    5. 每个搜索词落一行关键结果（搜索词 / 关联搜索词 / 联想词截图），
       逐条明细（序号 + 联想词）另落 CSV。

全程只读：不提交搜索、不点赞、不收藏、不评论、不关注。
关键结果只上报 3 列，完整明细走 CSV。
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
from sma_autoui.platform import Platform
from sma_autoui.platform.xhs import XHSLoginChecker
from sma_autoui.vision.ocr import TextRecognizer
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline,
)


# ==============================================================
#  1. 参数
# ==============================================================
@dataclass
class XHSSearchSuggestParams(BaseScriptArgs):
    """小红书搜索联想词采集参数。"""

    search_keywords: str = field(default="", metadata={
        "help": "搜索词，多个用换行分隔（每个词单独输入一次取联想词）",
        "required": True,
        "example": "gtp\n露营装备\n油皮护肤",
    })
    wait_seconds: int = field(default=3, metadata={
        "help": "输入搜索词后等待联想词刷新的时长",
        "min": 1,
        "max": 15,
        "step": 1,
        "unit": "秒",
    })
    max_suggestions: int = field(default=20, metadata={
        "help": "每个搜索词最多保留联想词条数（按屏幕显示顺序取前面几条）",
        "min": 1,
        "max": 50,
        "step": 1,
        "unit": "条",
    })
    collect_screenshot: int = field(default=1, metadata={
        "help": "是否在关键结果里带联想词截图",
        "choices": {1: "开启", 0: "关闭"},
    })


# ==============================================================
#  2. 业务
# ==============================================================
class XHSSearchSuggestCollector:
    """业务类：逐个搜索词取平台推荐的关联搜索词。"""

    # 关键结果业务列：控制在 4 列以内，逐条明细放 CSV
    KEY_RESULT_FIELDS = [
        {"key": "keyword", "label": "搜索词", "type": "text"},
        {"key": "suggestions", "label": "关联搜索词", "type": "text"},
        {"key": "screenshot", "label": "联想词截图", "type": "attachment"},
    ]

    CSV_HEADER = ["keyword", "suggestion", "rank", "collected_at"]

    # 联想词列表里不属于联想词的控件 / 区块标题文案
    _CHROME_TEXTS = {
        "搜索", "取消", "清空", "删除", "语音", "搜索词", "反馈",
        "猜你想搜", "大家都在搜", "搜索发现", "相关搜索", "大家还在搜",
        "相关推荐", "查看更多", "换一换",
    }

    # 历史搜索区块标题：联想词列表到此结束，下面的内容是历史词不算推荐
    _HISTORY_HEADERS = {"历史搜索", "搜索历史", "最近搜索", "清空历史"}

    # OCR 会把行首的放大镜图标识别成 Q / 〇 之类的符号，行尾偶尔带上跳转箭头
    _LEADING_ICON_RE = re.compile(r"^[^\w\u4e00-\u9fff]+")
    _LEADING_ICON_TOKEN_RE = re.compile(r"^[QqOo〇◎●•·]\s+")
    _TRAILING_NOISE_RE = re.compile(r"[\s↑↓←→↖↗↘↙|｜/\\]+$")
    _WORD_RE = re.compile(r"[0-9A-Za-z\u4e00-\u9fff]")
    # 联想词最终清洗：保留汉字、数字、字母（去掉行首 Q、① 等特殊符号）
    _KEEP_RE = re.compile(r"[0-9A-Za-z\u4e00-\u9fff]")

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSSearchSuggestParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.keywords = parse_multiline(self.params.search_keywords)
        self.wait_seconds = max(1, self.params.wait_seconds)
        self.max_suggestions = max(1, self.params.max_suggestions)
        self.collect_screenshot = bool(self.params.collect_screenshot)

        # OCR 引擎：job_id 用于给识别结果画框并暂存调试图
        self.ocr = TextRecognizer(job_id=self.job_id, text_desc="搜索联想词")

        # 运行状态
        self.results = []  # [(搜索词, [联想词...])]
        self._key_result_registered = False

        # 产出文件：直接写任务暂存目录，收尾上传的就是最新内容
        self.csv_path = register_document(
            "xhs_search_suggest.csv", self.job_id, "小红书搜索联想词")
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
                    csv.writer(fp).writerow(self.CSV_HEADER)
        except Exception as exc:
            logger.warning("初始化 CSV 失败: {}", "Init CSV failed: {}", exc)

    def _append_csv(self, row: dict):
        """追加一行联想词明细。"""
        if not self.csv_path:
            return
        try:
            with open(self.csv_path, "a", newline="", encoding="utf-8") as fp:
                csv.writer(fp).writerow([row.get(key, "") for key in self.CSV_HEADER])
        except Exception as exc:
            logger.warning("写入 CSV 失败: {}", "Append CSV failed: {}", exc)

    def open_search_page(self):
        """进入搜索页：已在搜索页直接复用，否则回首页点搜索入口。"""
        with self.driver.step("进入搜索页", "Open search page"):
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
                # critical=True,
            ).element
            search_btn.click()
            self.driver.random_wait(2, 3)

    def _leave_search_page(self):
        """退出搜索页（键盘已收起时 BACK 一次即回上一页）。"""
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(2, 3)

    @staticmethod
    def _normalize(text: str) -> str:
        """归一化：去空白、转小写，用于去重与内容比对。"""
        return re.sub(r"\s+", "", str(text or "")).lower()

    def input_keyword(self, keyword: str):
        """把搜索词写进输入框（不提交）；清空不干净时退出搜索页重进再试。"""
        edit = self.driver.find_element(
            locators=[(AppiumBy.CLASS_NAME, "android.widget.EditText")],
            timeout=5,
            intent=("定位搜索输入框", "Locate search input"),
            critical=True
        ).element
        # if not edit:
        #     return False
        # try:
        edit.clear()
        # except Exception:
        #     pass
        self.driver.random_wait(1, 2)
        # try:
        edit.send_keys(keyword)
        self.driver.random_wait(1, 2)

    # ----------------------------------------------------------------
    #  联想词 OCR
    # ----------------------------------------------------------------
    def _suggestion_roi(self, edit):
        """联想词识别区域：搜索框下沿到屏幕下部（避开状态栏与底部语音按钮）。"""
        width, height = self.driver.screen_width, self.driver.screen_height
        # if edit is not None:
        #     try:
        #         _, _, _, edit_bottom = self.driver.element_bounds(edit)
        #         top = edit_bottom
        #     except Exception:
        #         pass
        return (0, height * 0.1, width, int(height * 0.92))

    @classmethod
    def _clean_text(cls, raw: str) -> str:
        """清洗单行 OCR 文本：去行首图标符号、行尾箭头，压掉多余空白。

        放大镜图标可能被识别成孤立符号（◎）或字母（Q），两种都按噪声去掉。
        """
        text = re.sub(r"\s+", " ", str(raw or "")).strip()
        text = cls._LEADING_ICON_RE.sub("", text)
        text = cls._LEADING_ICON_TOKEN_RE.sub("", text)
        text = cls._TRAILING_NOISE_RE.sub("", text)
        return text.strip()

    @classmethod
    def _is_valid_suggestion(cls, text: str, keyword: str) -> bool:
        """判断一段 OCR 文本是否像联想词（过滤图标、按钮与搜索词本身）。"""
        if len(text) < 2 or len(text) > 60:
            return False
        if not cls._WORD_RE.search(text):
            return False
        if text in cls._CHROME_TEXTS:
            return False
        return cls._normalize(text) != cls._normalize(keyword)

    @classmethod
    def _parse_suggestions(cls, results, keyword: str) -> list:
        """把 OCR 结果解析成联想词列表：按屏幕行序排序、去重、过滤噪声。

        命中「历史搜索」区块标题即停止，避免把历史词当成平台推荐。
        """
        rows = []
        history_keys = {cls._normalize(header) for header in cls._HISTORY_HEADERS}
        for bbox, text in results or []:
            cleaned = cls._clean_text(text)
            x1, y1 = bbox[0], bbox[1]
            if cls._normalize(cleaned) in history_keys:
                rows.append((y1, x1, None))  # None 标记列表到此结束
                continue
            if not cls._is_valid_suggestion(cleaned, keyword):
                continue
            rows.append((y1, x1, cleaned))
        rows.sort(key=lambda item: (item[0], item[1]))

        suggestions, seen = [], set()
        for _, _, text in rows:
            if text is None:
                break
            key = cls._normalize(text)
            if key in seen:
                continue
            seen.add(key)
            suggestions.append(text)
        return suggestions

    @classmethod
    def _polish_suggestions(cls, suggestions: list, keyword: str = "") -> list:
        """最终清洗每条联想词：保留汉字、数字、字母（去空格、行首 Q、① 等特殊符号），再按显示顺序去重。"""
        keyword_key = cls._normalize(keyword)
        polished, seen = [], set()
        for text in suggestions or []:
            word = "".join(cls._KEEP_RE.findall(str(text or "")))
            # 行首单个 Q/O 是放大镜图标误识别且后面紧跟汉字时剥掉；QQ音乐、Q2 这类真实词保留
            word = re.sub(r"^[QqOo〇◎●•·](?=[\u4e00-\u9fff])", "", word)
            key = cls._normalize(word)
            # ①反馈 这类带噪声的 UI 入口词，清洗后若命中 chrome 文案则丢弃
            if (len(word) < 2 or key == keyword_key
                    or word in cls._CHROME_TEXTS or key in seen):
                continue
            seen.add(key)
            polished.append(word)
        return polished

    def ocr_suggestions(self, edit, keyword: str):
        """截图 + 区域 OCR 取联想词，返回 ``(联想词列表, 截图base64)``。

        联想词是异步刷出来的，第一次没识别到会稍等再截一次。
        """
        roi = self._suggestion_roi(edit)
        screenshot = ""
        for attempt in range(2):
            shot = self.driver.take_screenshot(
                purpose=("采集联想词画面", "capture suggestion screen"))
            screenshot = shot or screenshot
            if not screenshot:
                continue
            try:
                results = self.ocr.recognize_all(screenshot, roi=roi, text_desc="搜索联想词")
            except Exception as exc:
                logger.warning("联想词 OCR 失败: {}", "Suggestion OCR failed: {}", exc)
                results = []
            suggestions = self._parse_suggestions(results, keyword)
            if suggestions:
                return suggestions, screenshot
            if attempt == 0:
                self.driver.random_wait(2, 3)
        return [], screenshot

    # ----------------------------------------------------------------
    #  结果落库
    # ----------------------------------------------------------------
    def _register_key_result(self):
        """注册关键结果业务列（只注册一次）。"""
        if self._key_result_registered:
            return
        key_result = self.driver.key_result
        key_result.register_fields(self.KEY_RESULT_FIELDS)
        key_result.configure(account_id=self.account_id)
        self._key_result_registered = True

    def save_keyword(self, keyword: str, suggestions: list, screenshot: str):
        """登记一个搜索词的结果：CSV 逐条明细 + 关键结果一行。"""
        collected_at = now_str()
        for rank, suggestion in enumerate(suggestions, 1):
            self._append_csv({
                "keyword": keyword,
                "suggestion": suggestion,
                "rank": rank,
                "collected_at": collected_at,
            })

        staged = ""
        if self.collect_screenshot and screenshot:
            try:
                self._register_key_result()
                staged = self.driver.key_result.stage_image(
                    screenshot,
                    desc=re.sub(r'[\\/:*?"<>|]', "_", keyword)[:24] or "keyword")
            except Exception as exc:
                logger.warning("联想词截图暂存失败: {}", "Stage screenshot failed: {}", exc)

        try:
            self._register_key_result()
            self.driver.key_result.add(
                keyword=keyword,
                suggestions="\n".join(suggestions),
                screenshot=staged,
            )
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Write key result failed: {}", exc)

        evidence = None
        if isinstance(staged, dict) and staged.get("file"):
            evidence = ("联想词画面", staged["file"])
        self.driver.record(
            ("采集搜索联想词", "collect search suggestions"),
            subject=keyword,
            result=("关联搜索词 %d 条" % len(suggestions),
                    "%d suggestions" % len(suggestions)),
            evidence=evidence,
        )

    # ----------------------------------------------------------------
    #  单关键词采集
    # ----------------------------------------------------------------
    def collect_keyword(self, keyword: str):
        """输入一个搜索词并采集其联想词，失败返回 None。"""
        with self.driver.step(f"采集联想词: {keyword}", f"Collect suggestions: {keyword}"):
            edit = self.driver.find_element(
                locators=[(AppiumBy.CLASS_NAME, "android.widget.EditText")],
                timeout=5,
                intent=("定位搜索输入框", "Locate search input"),
                critical=True
            ).element
            edit.clear()
            self.driver.random_wait(1, 2)
            edit.send_keys(keyword)
            self.driver.random_wait(4)

            self.driver.hide_keyboard()
            self.driver.random_wait(self.wait_seconds, self.wait_seconds + 1)

            suggestions, screenshot = self.ocr_suggestions(edit, keyword)
            suggestions = suggestions[:self.max_suggestions]
            if not suggestions:
                logger.warning("未识别到搜索词「{}」的联想词",
                               "No suggestions recognized for '{}'", keyword)
            # 这个推荐的词，全部去掉空格 和 一开始的Q 还有特殊字符 还有非汉字
            suggestions = self._polish_suggestions(suggestions, keyword)
            self.save_keyword(keyword, suggestions, screenshot)
            logger.info("搜索词「{}」联想词 {} 条: {}",
                        "Keyword '{}' got {} suggestions: {}",
                        keyword, len(suggestions), " / ".join(suggestions[:5]))
            self.results.append((keyword, suggestions))
            return suggestions

    # ----------------------------------------------------------------
    #  主流程
    # ----------------------------------------------------------------
    def run_flow(self):
        """主业务流：登录校验 → 进搜索页 → 逐词取联想词 → 收尾记录。"""
        self.login_checker.ensure_logged_in()

        if not self.keywords:
            logger.error("未配置搜索词", "No search keywords configured")
            self.driver.record(("采集搜索联想词", "collect search suggestions"),
                               result=("未配置搜索词，任务结束", "No keywords, task ends"))
            return

        self.driver.record(("开始采集搜索联想词", "start collecting search suggestions"),
                           subject="、".join(self.keywords[:5]),
                           result=("共 %d 个搜索词，每个最多 %d 条联想词"
                                   % (len(self.keywords), self.max_suggestions),
                                   "%d keywords, up to %d suggestions each"
                                   % (len(self.keywords), self.max_suggestions)))

        self.open_search_page()

        for keyword in self.keywords:
            self.collect_keyword(keyword)

        self._leave_search_page()

        done = len(self.results)
        total = sum(len(items) for _, items in self.results)
        summary = "搜索词 %d 个，关联搜索词 %d 条" % (done, total)
        self.driver.record(("完成搜索联想词采集", "finish search suggestions collection"),
                           subject="、".join(keyword for keyword, _ in self.results[:5]),
                           result=(summary, summary))
        logger.info("搜索联想词采集完成：{}", "Search suggestions collection done: {}", summary)


# ==============================================================
#  3. 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XHSSearchSuggestParams)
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
                    task_name=register_task_name("小红书搜索联想词采集",
                                                 "XHS Search Suggest Collector"))

    collector = XHSSearchSuggestCollector(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(task_func=collector.run_flow)
