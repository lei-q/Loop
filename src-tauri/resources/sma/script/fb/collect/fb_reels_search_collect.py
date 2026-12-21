"""
Facebook Reels Collect - 基于新框架的 Facebook Reels 搜索结果采集脚本

业务流程：
    - 登录检查
    - 搜索关键词（下拉唤出顶部搜索栏 → Search → 输入 → ENTER）
    - 切换 Reels 标签页
    - 可选：打开筛选面板（Filter Videos）按序号设置 Sort By / Date posted
    - 逐屏滚动 Reels 网格，采集每条 Reel 的：用户名称、标题、点赞数、发布距今（相对时间，如 19w）
    - 跨屏去重，逐条追加写 CSV，单个关键词结束后上传文档

Reel 卡片结构（com.facebook.katana）：
    - 点赞数：卡片 content-desc（"Reel by {用户},{时间} ago,{点赞} likes,..."）中正则提取
    - 其余字段：卡片内带 text 的后代节点，按文档顺序依次为 用户名称、发布时间、标题
    - 标题节点缺失视为卡片未渲染完全，本轮跳过，待下次滚动展示后再采集
"""
import sys
import os
import csv
import re
import json
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.fb import FacebookLoginChecker

# 搜索结果页顶部 Reels 标签按钮（accessibility id = "Reels"）
_REELS_TAB_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Reels"]'),
    (AppiumBy.ACCESSIBILITY_ID, 'Reels'),
]

# 搜索结果页列表（仅结果页存在，作为返回结果页继续搜索/滚动的判据）
_RESULTS_LIST_LOCATORS = [
    (AppiumBy.XPATH, '//androidx.recyclerview.widget.StaggeredGridLayoutManager'),
    (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.StaggeredGridLayoutManager'),
]

# Reels 结果页右上角筛选按钮（content-desc = "Filter Videos"）
_FILTER_BTN_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Filter Videos"]'),
    (AppiumBy.ACCESSIBILITY_ID, 'Filter Videos'),
]

# Reels 网格中的卡片：content-desc 以 "Reel by " 开头
_REEL_CARD_XPATH = '//android.view.ViewGroup[starts-with(@content-desc,"Reel by")]'

def _is_time_text(text: str) -> bool:
    """判断子节点文本是否为发布时间标签，如 "19w"、"3d"、"1y" """
    return 1 < len(text) <= 4 and text[-1] in 'smhdwy' and text[:-1].isdigit()


# 从卡片 content-desc 中提取点赞数，如 "...,580 likes,..." / "... 1.2K likes ..."
_LIKES_PATTERN = re.compile(r'(?P<likes>\d(?:[\d,.]*\d)?[KMB]?)\s*likes?', re.IGNORECASE)

# 筛选子面板的单选项（android.widget.RadioButton，content-desc 即选项文案），顺序与界面一致
# "Relevance" 是 Facebook 默认值，无需点击，故 0 即代表保持默认
_SORT_BY_OPTIONS = ["Most recent"]
# "Any Date" 是 Facebook 默认值，无需点击，故 0 即代表保持默认
_DATE_POSTED_OPTIONS = ["Today", "This week", "This month"]

# 连续多少轮滚动无新增卡片即认为已到底
_MAX_EMPTY_ROUNDS = 3


@dataclass
class FacebookReelsSearchCollectParams(BaseScriptArgs):
    """Facebook Reels 采集脚本业务参数"""
    search_keywords: str = field(default="", metadata={"help": "搜索关键词（换行分隔，逐个采集）"})
    max_scrolls: int = field(default=30, metadata={"help": "单个关键词最大滚动次数"})
    sort_by: int = field(default=0, metadata={
        "help": "排序",
        "choices": {0: "默认 Relevance", 1: "Most recent"},
    })
    date_posted: int = field(default=0, metadata={
        "help": "时间范围",
        "choices": {0: "默认 Any Date", 1: "Today", 2: "This week", 3: "This month"},
    })


class FacebookReelsSearchCollector:
    """Facebook Reels 搜索结果采集业务类"""

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "nickname", "label": "昵称", "type": "text"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookReelsSearchCollectParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.search_keywords = parse_multiline(self.params.search_keywords)
        self.max_scrolls = self.params.max_scrolls
        self.sort_by = self.params.sort_by
        self.date_posted = self.params.date_posted

        # 状态变量
        self.seen_signatures = set()  # 已采集卡片签名，跨屏/跨关键词去重
        self.collected_count = 0

        # CSV 文件路径
        # 直接写任务暂存目录：循环里只追加，收尾上传的就是最新内容
        self.csv_file_path = register_document(
            "Reels采集结果.csv", self.job_id, "Reels 采集结果")

    # ================================================================
    #  搜索与进入 Reels 标签
    # ================================================================
    def _open_search(self, word: str):
        """打开搜索框并执行搜索，停留在搜索结果页"""
        with self.driver.step(f"搜索: {word}", f"Search: {word}"):
            # 已在搜索结果页（非首个关键词）：清空顶部搜索框直接续搜，无需回首页重走入口
            if self.driver.find_element(
                    locators=_RESULTS_LIST_LOCATORS,
                    timeout=3,
                    intent=("判断是否已在搜索结果页", "Check if on search results page"),
                    critical=False,
            ).element:
                logger.info("已在搜索结果页，复用顶部搜索框续搜", "On results page, reuse top search box")
                edit_view = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                        (AppiumBy.XPATH, '//android.widget.EditText'),
                    ],
                    timeout=5,
                    intent=("点击顶部搜索框", "Click top search box"),
                    critical=True,
                ).element
                edit_view.click()
                self.driver.random_wait(1, 2)
                # 点击后可能原地编辑或跳输入页，重新取输入框防元素失效
                edit_view = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                        (AppiumBy.XPATH, '//android.widget.EditText'),
                    ],
                    timeout=5,
                    intent=("清空并输入搜索词", "Clear and input search word"),
                    critical=True,
                ).element
                edit_view.clear()
                edit_view.send_keys(word)
                self.driver.press_keycode(AndroidKey.ENTER)
                self.driver.random_wait(6, 9, description=("等待搜索结果加载", "Wait for search results"))
                return

            self.driver.random_wait(3, 5, description=("等待信息流稳定", "Wait for feed to settle"))

            # 慢速长距离下拉，唤出被收起的顶部搜索栏（过短过快会被当成 fling，顶栏不联动）
            self.driver.scroll_from_to(0.9, 0.55, 0.87, 0.85, duration=200)
            self.driver.random_wait(3, 5)

            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Search"]'),
                    (AppiumBy.ACCESSIBILITY_ID, 'Search'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=True,
            ).element
            search_btn.click()
            self.driver.random_wait(2, 4)

            edit_view = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                    (AppiumBy.XPATH, '//android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索词", "Input search word"),
                critical=True,
            ).element
            edit_view.send_keys(word)
            self.driver.press_keycode(AndroidKey.ENTER)
            # 搜索结果页加载较慢，给足等待
            self.driver.random_wait(6, 9, description=("等待搜索结果加载", "Wait for search results"))

    def _enter_reels_tab(self):
        """搜索结果页切换到 Reels 标签"""
        with self.driver.step("切换 Reels 标签", "Switch to Reels tab"):
            tab = self.driver.find_element(
                locators=_REELS_TAB_LOCATORS,
                timeout=8,
                intent=("点击 Reels 标签", "Click Reels tab"),
                critical=True,
            ).element
            tab.click()
            # Reels 网格首屏加载较慢
            self.driver.random_wait(5, 8, description=("等待 Reels 结果网格加载", "Wait for Reels grid"))

    # ================================================================
    #  筛选面板
    # ================================================================
    def _apply_filters(self):
        """按参数打开筛选面板并应用 Sort By / Date posted 选项"""
        if not (self.sort_by or self.date_posted):
            return

        with self.driver.step("应用 Reels 筛选", "Apply Reels filters"):
            filter_btn = self.driver.find_element(
                locators=_FILTER_BTN_LOCATORS,
                timeout=5,
                intent=("打开筛选面板", "Open filter panel"),
                critical=False,
            ).element
            if not filter_btn:
                logger.warning("未找到筛选按钮，跳过筛选", "Filter button not found, skip filtering")
                return
            filter_btn.click()
            self.driver.random_wait(2, 4, description=("等待筛选面板展开", "Wait for filter sheet"))

            if self.sort_by:
                self._select_sub_option("Sort By", self.sort_by, _SORT_BY_OPTIONS)
            if self.date_posted:
                self._select_sub_option("Date posted", self.date_posted, _DATE_POSTED_OPTIONS)

            show_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Show results"]'),
                    (AppiumBy.XPATH, '//*[@text="Show results"]'),
                ],
                timeout=3,
                intent=("点击 Show results 应用筛选", "Click Show results"),
                critical=True
            ).element
            if show_btn:
                show_btn.click()
                # 筛选后结果重新加载，给足等待
                self.driver.random_wait(4, 7, description=("等待筛选后结果刷新", "Wait for filtered results"))

    def _select_sub_option(self, row_prefix: str, option_index: int, options: list):
        """点击筛选主面板中的某一行（Sort By / Date posted），并在子面板中按序号选中单选项

        Args:
            row_prefix:   主面板行 content-desc 前缀（"Sort By" / "Date posted"）
            option_index: 选项序号，从 1 开始，0 或越界则跳过
            options:      该子面板的选项文案列表，顺序与界面一致
        """
        if option_index < 1 or option_index > len(options):
            logger.warning("{} 选项序号 {} 越界（1~{}），跳过",
                           "{} option index {} out of range (1~{}), skip",
                           row_prefix, option_index, len(options))
            return

        option_text = options[option_index - 1]
        row = self.driver.find_element(
            locators=[(AppiumBy.XPATH, f'//android.widget.Button[starts-with(@content-desc,"{row_prefix}")]')],
            timeout=3,
            intent=(f"展开{row_prefix}选项", f"Expand {row_prefix} options"),
            critical=False,
        ).element
        if not row:
            logger.warning("筛选面板中未找到 {} 行", "Row {} not found in filter sheet", row_prefix)
            return
        row.click()
        self.driver.random_wait(2, 3, description=("等待子面板展开", "Wait for sub sheet"))

        option = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, f'//android.widget.RadioButton[@content-desc="{option_text}"]'),
                (AppiumBy.XPATH, f'//*[@content-desc="{option_text}"]'),
            ],
            timeout=3,
            intent=(f"选择{option_text}", f"Select {option_text}"),
            critical=False,
        ).element
        if not option:
            logger.warning("子面板中未找到选项 {}", "Option {} not found in sub sheet", option_text)
        else:
            option.click()
            self.driver.random_wait(1, 2)

        # 回到筛选主面板：子面板左上角返回箭头优先，找不到再退化为 BACK 键
        still_main = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.Button[@content-desc="Show results"]')],
            timeout=2,
            intent=("检查是否回到筛选主面板", "Check back on main filter sheet"),
            critical=False,
        ).element
        if not still_main:
            back_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Back"]'),
                    (AppiumBy.ACCESSIBILITY_ID, 'Back'),
                ],
                timeout=2,
                intent=("返回筛选主面板", "Back to main filter sheet"),
                critical=False,
            ).element
            if back_btn:
                back_btn.click()
            else:
                self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(1, 2)

    # ================================================================
    #  卡片解析与采集
    # ================================================================
    def _parse_reel_card(self, card, word: str):
        """解析单张 Reel 卡片，返回记录 dict；解析失败或卡片未渲染完全返回 None

        - 点赞数：content-desc 正则提取
        - 用户名称 / 发布时间 / 标题：卡片内带 text 的后代节点，按文档顺序
          用户名称 → 发布时间 → 标题，以发布时间节点为锚切分
        - 标题为空说明卡片还没显示全，本轮不记录，等下次滚动渲染出来后再采集
        """
        try:
            desc = card.get_attribute('content-desc') or ''
        except Exception as e:
            # 单张卡片读不到就当作未渲染；会话级异常仍向上抛
            raise_if_blocking(e)
            desc = ''
        match = _LIKES_PATTERN.search(desc)
        likes = match.group('likes') if match else ''

        try:
            nodes = card.find_elements(AppiumBy.XPATH, './/*[@text!=""]')
            texts = [(n.text or '').strip() for n in nodes if (n.text or '').strip()]
        except Exception as e:
            raise_if_blocking(e)
            return None

        logger.debug("Reel 卡片子节点文本: {}", "Reel card child texts: {}", texts)

        time_idx = next((i for i, t in enumerate(texts) if _is_time_text(t)), None)
        if time_idx is None:
            return None

        before = texts[:time_idx]
        after = texts[time_idx + 1:]
        user = before[-1] if before else ''
        title = after[-1] if after else ''
        if not user or not title:
            return None
        post_time = texts[time_idx]

        return {
            'word': word,
            'user': user,
            'title': title,
            'likes': likes,
            'post_time': post_time,
            'sig': f"{user}|{post_time}|{likes}|{title}",
        }

    def _collect_round(self, word: str) -> int:
        """扫描当前屏所有 Reel 卡片，新卡片写 CSV，返回本轮新增条数"""
        cards = self.driver.find_element(
            find_all=True,
            locators=[(AppiumBy.XPATH, _REEL_CARD_XPATH)],
            timeout=5,
            intent=("扫描当前屏 Reels 卡片", "Scan visible Reels cards"),
            critical=False,
        ).elements or []

        new_count = 0
        for card in cards:
            record = self._parse_reel_card(card, word)
            if not record or record['sig'] in self.seen_signatures:
                continue
            self.seen_signatures.add(record['sig'])
            new_count += 1
            self._save_record(record)
            logger.info(
                "采集 Reel: 用户={} 时间={} 点赞={} 标题={}",
                "Collected Reel: user={} time={} likes={} title={}",
                record['user'], record['post_time'], record['likes'], record['title'][:40],
            )
        return new_count

    def _save_record(self, record: dict):
        """将单条 Reel 记录追加写 CSV"""
        try:
            file_exists = os.path.exists(self.csv_file_path)
            with open(self.csv_file_path, 'a', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)
                if not file_exists:
                    writer.writerow(['关键词', '用户名称', '标题', '点赞数', '发布距今', '采集时间'])
                    logger.info("创建新的 CSV 文件: {}", "Created new CSV file: {}", self.csv_file_path)
                writer.writerow([
                    record['word'], record['user'], record['title'],
                    record['likes'], record['post_time'], now_str(),
                ])
            self.collected_count += 1
        except Exception as e:
            logger.error("保存 Reel 记录到 CSV 失败: {}", "Failed to save Reel record to CSV: {}", e)
            return
        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="collect")
            kr.add(action="collect", title=record.get("title"), nickname=record.get("user"),
                   keyword=record.get("word"), content_type="Reel",
                   metrics_text=json.dumps({"likes": record.get("likes"),
                                            "post_time": record.get("post_time")},
                                           ensure_ascii=False),
                   result="已采集 Reel")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    def _collect_keyword(self, word: str) -> int:
        """单个关键词的滚动采集循环，返回新增条数"""
        with self.driver.step(f"滚动采集 Reels: {word}", f"Scroll collect Reels: {word}"):
            empty_rounds = 0
            scrolls = 0
            total_new = self._collect_round(word)  # 首屏

            while scrolls < self.max_scrolls and empty_rounds < _MAX_EMPTY_ROUNDS:
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=400)
                # 网格懒加载，等待下一屏卡片渲染
                self.driver.random_wait(3, 6, description=("等待下一屏 Reels 加载", "Wait for next Reels page"))
                scrolls += 1

                new_count = self._collect_round(word)
                total_new += new_count
                empty_rounds = 0 if new_count else empty_rounds + 1

            logger.info(
                "关键词 {} 采集完成：滚动 {} 次，新增 {} 条，累计 {} 条",
                "Keyword {} done: {} scrolls, {} new, {} total",
                word, scrolls, total_new, self.collected_count,
            )
            self.driver.record(("采集数据", "collecting data"), subject=word,
                               result=(f"新增 {total_new} 条 Reels", f"{total_new} new reels"))
            return total_new

    def _back_to_home(self):
        """从 Reels 结果页返回首页信息流"""
        self.driver.back_until(
            max_presses=3,
            interval=1.5,
            description=("返回首页信息流", "Back to home feed"),
        )

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """Reels 采集主流程"""
        self.login_checker.ensure_logged_in()

        if not self.search_keywords:
            logger.error("未配置搜索关键词，任务结束", "No search word configured, task ends")
            return

        self.driver.record(("开始采集", "starting the collection"),
                           subject=(f"{len(self.search_keywords)} 个关键词",
                                    f"{len(self.search_keywords)} keywords"),
                           result=("已进入采集流程", "Collection flow started"))

        total_new = 0
        for word in self.search_keywords:
            self._open_search(word)
            self._enter_reels_tab()
            self._apply_filters()
            total_new += self._collect_keyword(word)

        # CSV 在初始化时已登记，收尾统一上传最终内容

        logger.info(
            "任务完成 - 本次新增 {} 条，共采集 {} 条 Reels 记录",
            "Task completed - {} new records, {} reels collected in total",
            total_new, self.collected_count,
        )
        self.driver.record(("保存结果", "saving results"),
                           result=(f"共采集 {self.collected_count} 条 Reels（新增 {total_new}），"
                                   f"CSV 将在任务收尾统一上传",
                                   f"{self.collected_count} reels collected ({total_new} new), "
                                   f"CSV uploaded at task end"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookReelsSearchCollectParams)

    args = parser.parse_args()

    package_info = (Platform.FB.package, Platform.FB.activity)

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
        app_name=Platform.FB.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Facebook Reels 采集", "Facebook Reels Collect"),
    )

    collector = FacebookReelsSearchCollector(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=collector.run_flow,
    )
