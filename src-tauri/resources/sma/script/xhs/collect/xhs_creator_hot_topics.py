# -*- coding: utf-8 -*-
"""小红书创作者中心热点采集 - 我的页 → 菜单 → 创作者中心 → 热点 / 热门话题榜单。

流程：
    1. 登录检查；
    2. 点底部「我」进个人页 → 点「菜单」打开侧边栏 → 点「创作者中心」；
    3. 在「创作灵感」标签栏里依次定位「热点」与「热门话题」：哪个标签存在就采哪个，
       某个标签不存在时跳过并继续采另一个；部分账号标签被横向滚动隐藏，
       找不到时沿标签行左右滑几次再试；
    4. 逐屏读取 ViewGroup 的 content-desc / text，解析「话题 + 热度」并按话题去重，
       下滑继续采集，直到达到数量上限或连续两屏没有新话题。

全程只读：不点赞、不收藏、不评论、不关注、不发布。
结构化数据落 CSV（含榜单来源与热度值），关键结果只上报
「话题 / 热度 / 榜单截图」三列，每屏截图随关键结果一起上传。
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
from sma_autoui.platform import Platform
from sma_autoui.platform.xhs import XHSLoginChecker
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params,
)


# ==============================================================
#  1. 参数
# ==============================================================
@dataclass
class XHSCreatorHotTopicsParams(BaseScriptArgs):
    """小红书创作者中心热点采集参数。"""

    max_topics: int = field(default=50, metadata={
        "help": "每个榜单最多采集话题数（热点、热门话题各算各的）",
        "min": 1,
        "max": 200,
        "step": 1,
        "unit": "个",
    })
    max_scrolls: int = field(default=10, metadata={
        "help": "每个榜单最多下滑屏数",
        "min": 1,
        "max": 50,
        "step": 1,
        "unit": "屏",
    })


# ==============================================================
#  2. 业务
# ==============================================================
class XHSCreatorHotTopicsCollector:
    """业务类：进入创作者中心，采集热点 / 热门话题榜单。"""

    # 依次尝试的榜单标签：存在就采，不存在就跳过采另一个
    TOPIC_TABS = ("热点", "热门话题")

    # 关键结果业务列：控制在 4 列以内，完整字段（榜单/热度值）放 CSV
    KEY_RESULT_FIELDS = [
        {"key": "topic", "label": "话题", "type": "text"},
        {"key": "heat", "label": "热度", "type": "text"},
        {"key": "screenshot", "label": "榜单截图", "type": "attachment"},
    ]

    CSV_HEADER = ["tab", "topic", "heat", "heat_value", "collected_at"]

    # 榜单卡片：XHS 把「热度」文案放在 ViewGroup 的 content-desc 上，
    # 直接按关键字捞卡片，避免全屏遍历节点。
    CARD_LOCATORS = [
        (AppiumBy.XPATH,
         '//android.view.ViewGroup[contains(@content-desc, "人在看")'
         ' or contains(@content-desc, "热度")'
         ' or contains(@content-desc, "人参与")'
         ' or contains(@content-desc, "次播放")]'),
        (AppiumBy.XPATH,
         '//android.widget.TextView[contains(@text, "人在看")'
         ' or contains(@text, "热度")'
         ' or contains(@text, "人参与")]'),
    ]

    # 标签栏锚点：按顺序找第一个可见标签，用来拿横向滚动的那一行 y 坐标
    TAB_ANCHORS = ("推荐", "热点", "热门话题", "活动", "大家在搜", "创作灵感")

    # 热度文案：「热点 · 195.4万人在看」「3.2万人参与」「热度 1234」
    _HEAT_TEXT_RE = re.compile(
        r"(?:热点|热门话题|话题|热度)?\s*[·:：]?\s*"
        r"[\d.]+(?:万|亿|[wW])?\s*(?:人)?\s*(?:在\s*看|参与|播放|热度)"
    )
    # 「热度 3.2万」这类数字在后的写法
    _HEAT_LABEL_RE = re.compile(r"热度\s*[:：]?\s*[\d.]+(?:万|亿|[wW])?")
    _NUMBER_RE = re.compile(r"[\d.]+(?:万|亿|[wW])?")

    # 不是话题名的控件文案
    _CHROME_TEXTS = {
        "去发布", "发布", "热点", "热门话题", "话题", "热度", "创作灵感",
        "课程学习", "推荐", "活动", "大家在搜", "查看更多", "换一换",
        "展开", "收起", "关注", "已关注", "全部", "更多",
    }

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSCreatorHotTopicsParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.max_topics = self.params.max_topics
        self.max_scrolls = self.params.max_scrolls

        # 运行状态
        self.current_tab = ""           # 当前正在采集的榜单标签
        self.seen_topics = set()        # 当前榜单内已采集话题（换榜单时清空）
        self.scrolls_done = 0           # 当前榜单已下滑屏数，用于滑回标签栏
        self._key_result_registered = False

        # 产出文件：直接写任务暂存目录，收尾上传的就是最新内容
        self.csv_path = register_document(
            "xhs_creator_hot_topics.csv", self.job_id, "小红书创作者中心热点")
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
        """追加一行榜单数据。"""
        if not self.csv_path:
            return
        try:
            with open(self.csv_path, "a", newline="", encoding="utf-8") as fp:
                csv.writer(fp).writerow([
                    row.get("tab", ""),
                    row.get("topic", ""),
                    row.get("heat", ""),
                    row.get("heat_value", ""),
                    row.get("collected_at", ""),
                ])
        except Exception as exc:
            logger.warning("写入 CSV 失败: {}", "Append CSV failed: {}", exc)

    # ----------------------------------------------------------------
    #  导航
    # ----------------------------------------------------------------
    def go_profile(self) -> bool:
        """点底部「我」进入个人页。"""
        with self.driver.step("进入我的页面", "Open profile page"):
            tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="我"]'),
                    (AppiumBy.XPATH, '//*[@text="我"]'),
                ],
                timeout=10,
                intent=("点击我的页面", "Click profile tab"),
                critical=True,
            ).element
            tab.click()
            self.driver.random_wait(3, 5)
        logger.info("已进入我的页面", "Profile page opened")
        return True

    def open_creator_center(self) -> bool:
        """我的页 → 菜单 → 创作者中心。"""
        with self.driver.step("打开创作者中心", "Open creator center"):
            menu_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="菜单"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="菜单"]'),
                ],
                timeout=8,
                intent=("点击菜单", "Click menu"),
                critical=True,
            ).element
            menu_btn.click()
            self.driver.random_wait(1, 2)

            entry = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[@text="创作者中心"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="创作者中心"]'),
                ],
                timeout=8,
                intent=("点击创作者中心", "Click creator center"),
                critical=True,
            ).element
            entry.click()
            self.driver.random_wait(5, 8)

            # 创作者中心首页特征：创作灵感 / 近 7 日数据 / 活动中心
            marker = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[@content-desc="创作灵感" or @text="创作灵感"]'),
                    (AppiumBy.XPATH, '//*[contains(@text, "近 7 日数据")]'),
                    (AppiumBy.XPATH, '//*[@content-desc="活动中心" or @text="活动中心"]'),
                ],
                timeout=5,
                intent=("确认创作者中心页面", "Confirm creator center page"),
            ).element
            if not marker:
                logger.error("未进入创作者中心页面", "Creator center page not detected")
                self.driver.record(("打开创作者中心", "open creator center"),
                                   result=("未进入创作者中心页面", "Creator center not opened"))
                return False
        logger.info("已进入创作者中心", "Creator center opened")
        return True

    def _find_tab(self, name: str):
        """按标签名找标签元素（content-desc 优先，其次 text）。"""
        return self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, f'//android.view.ViewGroup[@content-desc="{name}"]'),
                (AppiumBy.XPATH, f'//*[@text="{name}"]'),
                (AppiumBy.XPATH, f'//*[@content-desc="{name}"]'),
            ],
            timeout=2,
            intent=(f"定位榜单标签「{name}」", f"Locate tab '{name}'"),
        ).element

    def _find_tab_anchor(self):
        """找标签栏里任一可见标签，作为横向滚动的行锚点。"""
        for text in self.TAB_ANCHORS:
            anchor = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.view.ViewGroup[@content-desc="{text}"]'),
                    (AppiumBy.XPATH, f'//*[@text="{text}"]'),
                ],
                timeout=1,
                intent=(f"定位标签栏锚点「{text}」", f"Locate tab anchor '{text}'"),
            ).element
            if anchor:
                return anchor
        return None

    def _reveal_tab(self, name: str):
        """标签被横向隐藏时，沿标签行左右滑动把它露出来。"""
        anchor = self._find_tab_anchor()
        if not anchor:
            return None
        _, center_y = self.driver.element_center(anchor)
        width = self.driver.screen_width
        # 先向左翻（热门话题通常排在末尾），再向右翻，覆盖两种初始位置
        moves = [(0.8, 0.2)] * 3 + [(0.2, 0.8)] * 3
        for start_ratio, end_ratio in moves:
            self.driver.swipe_horizontal(
                (int(width * start_ratio), center_y),
                end_x=int(width * end_ratio), duration=400)
            self.driver.random_wait(1)
            tab = self._find_tab(name)
            if tab:
                logger.info("横向滚动后找到标签「{}」", "Tab found after horizontal swipe: {}", name)
                return tab
        return None

    def open_topic_tab(self, name: str) -> bool:
        """在创作灵感标签栏里打开指定榜单标签（标签不存在返回 False）。"""
        with self.driver.step(f"打开榜单标签: {name}", f"Open tab: {name}"):
            # 创作灵感区块可能在首屏下方，先少量上滑再找
            tab = self._find_tab(name)
            for direction in ('UP', 'UP', 'DOWN', 'DOWN', 'DOWN'):
                if tab:
                    break
                self.driver.smart_swipe(direction=direction, degree='SMALL', duration=400)
                self.driver.random_wait(2, 3)
                tab = self._find_tab(name)

            if not tab:
                tab = self._reveal_tab(name)
            if not tab:
                logger.error("未找到榜单标签「{}」", "Tab not found: {}", name)
                self.driver.record(("打开榜单标签", "open tab"),
                                   subject=name,
                                   result=("页面无该标签（该账号可能不支持）",
                                           "Tab missing on this account"))
                return False

            tab.click()
            self.driver.random_wait(4, 6)
        logger.info("已切换到榜单标签: {}", "Tab opened: {}", name)
        return True

    def back_to_tab_bar(self):
        """榜单刷到底后标签栏已滚出屏幕，按已下滑的屏数往回滑，把它滚回视野。"""
        if self.scrolls_done <= 0:
            return
        logger.info("回滑 {} 屏，把标签栏滚回屏幕", "Swipe back {} screens to tab bar",
                    self.scrolls_done)
        for _ in range(self.scrolls_done):
            self.driver.smart_swipe(direction='DOWN', degree='MIDDLE', duration=400)
            self.driver.random_wait(1)
        self.scrolls_done = 0

    # ----------------------------------------------------------------
    #  榜单解析
    # ----------------------------------------------------------------
    @classmethod
    def _extract_heat(cls, raw: str):
        """从一段文案里取热度：返回 (热度原文, 热度数值)。"""
        matched = cls._HEAT_TEXT_RE.search(raw or "") or cls._HEAT_LABEL_RE.search(raw or "")
        if not matched:
            return "", 0
        heat_text = matched.group(0).strip(" ·:：")
        number = cls._NUMBER_RE.search(heat_text)
        return heat_text, parse_social_number(number.group(0)) if number else 0

    @classmethod
    def _is_topic_title(cls, text: str) -> bool:
        """判断一段文案是否像话题名（过滤按钮、标签与热度文案）。"""
        if not text or len(text) < 2 or len(text) > 40:
            return False
        if text in cls._CHROME_TEXTS:
            return False
        if text.startswith("热点") or "人在看" in text or "人参与" in text:
            return False
        return not cls._NUMBER_RE.fullmatch(text)

    @classmethod
    def _title_from_values(cls, values):
        """从 content-desc / text 序列里取话题名（去掉热度尾巴）。"""
        for raw in values:
            for part in re.split(r"[,，\n|]", raw):
                title = cls._HEAT_TEXT_RE.sub("", part).strip(" ·:：-")
                if cls._is_topic_title(title):
                    return title
        return ""

    @staticmethod
    def _element_values(element):
        """读元素自身与其子节点的 content-desc / text（去重，限量防全屏扫描）。"""
        values, seen = [], set()

        def push(value):
            value = (value or "").strip()
            if value and value not in seen:
                seen.add(value)
                values.append(value)

        try:
            push(element.get_attribute("content-desc"))
            push(element.text)
        except Exception:
            pass
        try:
            children = element.find_elements(
                AppiumBy.XPATH, './/*[@content-desc or @text]') or []
        except Exception:
            children = []
        for child in children[:40]:
            try:
                push(child.get_attribute("content-desc"))
                push(child.text)
            except Exception:
                continue
        return values

    def _parse_card(self, card):
        """解析单张卡片：返回 (话题, 热度原文, 热度值)，解析失败话题为空串。"""
        values = self._element_values(card)
        title = self._title_from_values(values)
        heat, heat_value = self._extract_heat("\n".join(values))

        # 标题与热度可能拆在不同节点：向上找 1~3 层卡片容器再取一次
        container = card
        for _ in range(3):
            if title and heat:
                break
            try:
                container = container.parent
            except Exception:
                container = None
            if container is None:
                break
            values = self._element_values(container)
            title = title or self._title_from_values(values)
            if not heat:
                heat, heat_value = self._extract_heat("\n".join(values))
        return title, heat, heat_value

    def scan_visible_topics(self):
        """扫描当前屏榜单卡片，返回 ``[(话题, 热度原文, 热度值)]``（屏内去重）。"""
        cards = self.driver.find_element(
            find_all=True,
            locators=self.CARD_LOCATORS,
            timeout=4,
            intent=("扫描热点榜单卡片", "Scan hot topic cards"),
        ).elements
        topics, seen = [], set()
        for card in cards:
            try:
                title, heat, heat_value = self._parse_card(card)
            except Exception as exc:
                raise_if_blocking(exc)
                logger.debug("解析热点卡片失败，已跳过: {}",
                             "Parse hot card failed, skipped: {}", exc)
                continue
            if not title or title in seen:
                continue
            seen.add(title)
            topics.append((title, heat, heat_value))
        logger.info("当前屏发现 {} 个热点话题", "Found {} hot topics on screen", len(topics))
        return topics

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

    def save_topic(self, topic: str, heat: str, heat_value: int, staged):
        """登记一条榜单：CSV + 关键结果。"""
        row = {
            "tab": self.current_tab,
            "topic": topic,
            "heat": heat,
            "heat_value": heat_value,
            "collected_at": now_str(),
        }
        self._append_csv(row)
        try:
            self._register_key_result()
            self.driver.key_result.add(
                topic=topic,
                heat=heat,
                screenshot=staged,
            )
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Write key result failed: {}", exc)

    # ----------------------------------------------------------------
    #  采集循环
    # ----------------------------------------------------------------
    def collect_topics(self) -> int:
        """逐屏采集榜单，返回实际采集话题数。"""
        collected, scrolls, empty_rounds = 0, 0, 0
        while scrolls <= self.max_scrolls and collected < self.max_topics:
            if self.driver.expired:
                break

            # 每屏一张截图，作为该屏所有话题的取证
            staged = ""
            try:
                shot = self.driver.take_screenshot()
                staged = self.driver.key_result.stage_image(
                    shot, desc=re.sub(r'[\\/:*?"<>|]', "_", self.current_tab))
            except Exception as exc:
                logger.warning("榜单截图暂存失败: {}", "Stage list screenshot failed: {}", exc)

            added = 0
            for topic, heat, heat_value in self.scan_visible_topics():
                if collected >= self.max_topics:
                    break
                if topic in self.seen_topics:
                    continue
                self.seen_topics.add(topic)
                self.save_topic(topic, heat, heat_value, staged)
                collected += 1
                added += 1
                logger.info("已采集 {}/{} 个话题：{}", "Collected {}/{} topics: {}",
                            collected, self.max_topics, topic)

            if added == 0:
                empty_rounds += 1
                if empty_rounds >= 2:
                    logger.info("连续两屏没有新话题，结束采集",
                                "No new topics on two screens, stop collecting")
                    break
            else:
                empty_rounds = 0

            if collected >= self.max_topics:
                break
            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=500)
            self.driver.random_wait(2, 4)
            scrolls += 1

        self.scrolls_done = scrolls
        return collected

    # ----------------------------------------------------------------
    #  主流程
    # ----------------------------------------------------------------
    def run_flow(self):
        """主业务流：登录校验 → 我的页 → 创作者中心 → 依次采集两个榜单。"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始采集创作者中心热点", "start collecting creator hot topics"),
                           subject="/".join(self.TOPIC_TABS),
                           result=("每个榜单最多 %d 个话题，下滑 %d 屏"
                                   % (self.max_topics, self.max_scrolls),
                                   "up to %d topics per list, %d scrolls"
                                   % (self.max_topics, self.max_scrolls)))

        if not self.go_profile() or not self.open_creator_center():
            return

        # 有「热点」采「热点」，有「热门话题」采「热门话题」，缺哪个就跳过采另一个
        totals = {}
        for index, name in enumerate(self.TOPIC_TABS):
            if index:
                self.back_to_tab_bar()
            if not self.open_topic_tab(name):
                logger.warning("榜单标签「{}」不可用，跳过", "Tab unavailable, skipped: {}", name)
                continue
            self.current_tab = name
            self.seen_topics.clear()
            totals[name] = self.collect_topics()

        if not totals:
            logger.error("热点 / 热门话题标签均不可用，采集结束", "Neither tab available")
            self.driver.record(("采集创作者中心热点", "collect creator hot topics"),
                               result=("热点 / 热门话题标签均不可用",
                                       "Neither tab available"))
            return

        summary = "，".join("%s %d 个" % (tab, count) for tab, count in totals.items())
        self.driver.record(("完成创作者中心热点采集", "finish creator hot topics collection"),
                           subject="/".join(totals.keys()),
                           result=("共采集 %s" % summary, summary))
        logger.info("创作者中心热点采集完成：{}", "Creator hot topics collection done: {}", summary)


# ==============================================================
#  3. 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XHSCreatorHotTopicsParams)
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
                    task_name=register_task_name("小红书创作者中心热点采集",
                                                 "XHS Creator Hot Topics Collector"))

    collector = XHSCreatorHotTopicsCollector(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(task_func=collector.run_flow)
