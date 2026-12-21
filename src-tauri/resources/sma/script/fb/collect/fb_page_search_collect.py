"""
Facebook Page Search Collect - 关键词搜索 Pages 标签主页采集脚本

业务流程：
    - 登录检查
    - 逐个关键词搜索（下拉唤出顶部搜索栏 → Search → 输入 → ENTER；已在结果页则复用顶部搜索框续搜）
    - 搜索结果页切换 Pages 标签
    - 滚动 Pages 结果列表，解析结果行 content-desc（格式 "名称,类别 · 32K followers"）取用户名与粉丝数
    - 点击结果行进主页 → 点 "See options" 进菜单页 → 读菜单中的主页链接文本（https://...）；
      读不到则点 Copy link 走剪贴板兜底
    - BACK 返回搜索结果页继续滚动；结果行按 content-desc 去重
    - CSV 记录 + 上传

UI 结构（com.facebook.katana，Inspector 实测）：
    - Pages 标签：android.widget.Button，content-desc="Pages"
    - Pages 结果列表：androidx.recyclerview.widget.StaggeredGridLayoutManager（结果页判据）
    - 结果行：android.widget.Button，content-desc="Sigma Zoo Ai,Comedy club · 32K followers"
      （用户名 = 第一个逗号前文本；粉丝数正则提取）
    - 主页菜单入口：android.widget.Button，content-desc="See options" / "See more profile settings"
    - 菜单页主页链接：android.widget.TextView，text="https://www.facebook.com/xxx"
    - 复制链接按钮：content-desc="Copy link"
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
from sma_autoui.common import logger, now_str, parse_multiline, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.fb import FacebookLoginChecker

# 搜索结果页顶部 Pages 标签按钮（accessibility id = "Pages"）
_PAGES_TAB_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Pages"]'),
]

# 搜索结果页顶部 All 标签按钮（与 Pages 同一标签栏，用于取 Y 坐标定位标签栏高度）
_ALL_TAB_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="All"]'),
    (AppiumBy.ACCESSIBILITY_ID, 'All'),
]

# Pages 结果行：Button 的 content-desc 带 followers 后缀（优先限定在结果列表内查找）
_PAGE_ROW_LOCATORS = [
    # 优先限定在结果列表容器内查找
    (AppiumBy.XPATH, '//androidx.recyclerview.widget.StaggeredGridLayoutManager'
                     '//android.widget.Button'
                     '[contains(@content-desc,"followers")]'),
    # 兜底：全页面范围内查找带 followers 的结果行
    (AppiumBy.XPATH, '//android.widget.Button'
                     '[contains(@content-desc,"followers")]'),
]

# 搜索结果页列表（仅结果页存在，作为返回结果页继续搜索/滚动的判据）
_RESULTS_LIST_LOCATORS = [
    (AppiumBy.XPATH, '//androidx.recyclerview.widget.StaggeredGridLayoutManager'),
    (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.StaggeredGridLayoutManager'),
]

# 主页菜单入口（Message 按钮右侧 "..." 展开的菜单按钮）
_MENU_ENTRY_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="More profile settings"]'),
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="See options"]'),
    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"See more profile settings")]'),
]

# 菜单页中的主页链接文本（"Sigma Zoo Ai's Page link" 区块下的 https 文本）
_PAGE_LINK_TEXT_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.TextView[starts-with(@text,"https://")]'),
    (AppiumBy.XPATH, '//*[starts-with(@text,"https://www.facebook.com/")]'),
]

# Copy link 按钮（菜单页灰色长按钮 / 分享面板圆标，content-desc 均为 "Copy link"）
_COPY_LINK_LOCATORS = [
    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Copy link"]'),
    (AppiumBy.XPATH, '//*[@content-desc="Copy link"]'),
    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("Copy link")'),
]

# 结果行 content-desc 中的粉丝数，如 "32K followers" / "222K followers"
_FOLLOWERS_RE = re.compile(r'([\d][\d.,]*\s*[KMBkmb]?)\s*[Ff]ollowers')


@dataclass
class FacebookPageSearchCollectParams(BaseScriptArgs):
    """Facebook 关键词搜索 Pages 主页采集脚本业务参数"""
    search_keywords: str = field(default="", metadata={"help": "搜索关键词列表（换行分隔，逐个搜索并采集 Pages）",})
    max_scrolls: int = field(default=20, metadata={"help": "单个关键词最大滚动次数"})
    max_empty_scrolls: int = field(default=3, metadata={"help": "连续无新结果行的滚动次数（达到则结束该关键词滚动）"})
    max_pages: int = field(default=0, metadata={"help": "单个关键词最大采集主页数（0=不限制）"})


class FacebookPageSearchCollect:
    """Facebook 关键词搜索 Pages 主页采集业务类"""

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "nickname", "label": "昵称", "type": "text"},
        {"key": "profile_url", "label": "主页链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookPageSearchCollectParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.search_keywords = parse_multiline(self.params.search_keywords)
        self.max_scrolls = self.params.max_scrolls
        self.max_empty_scrolls = self.params.max_empty_scrolls
        self.max_pages = self.params.max_pages

        # 结果记录
        self.pages = []
        # 已写入关键结果的主页数（self.pages 跨关键词累积，靠此游标只写新增）
        self._key_result_written = 0

        # CSV 文件路径
        # 直接写任务暂存目录：循环里只追加，收尾上传的就是最新内容
        self.csv_file_path = register_document(
            "主页搜索结果.csv", self.job_id, "主页搜索结果")

    # ================================================================
    #  结果行解析
    # ================================================================
    @staticmethod
    def _parse_fb_count(text: str) -> int:
        """解析 Facebook 数字字符串（支持 K/M/B/万 等后缀）"""
        if not text:
            return 0
        try:
            text = text.strip().replace(',', '')
            if '万' in text:
                return int(float(text.replace('万', '')) * 10000)
            if text.upper().endswith('K'):
                return int(float(text[:-1]) * 1000)
            if text.upper().endswith('M'):
                return int(float(text[:-1]) * 1000000)
            if text.upper().endswith('B'):
                return int(float(text[:-1]) * 1000000000)
            numbers = re.findall(r'[\d.]+', text)
            return int(float(numbers[0])) if numbers else 0
        except (ValueError, AttributeError, IndexError):
            return 0

    @staticmethod
    def _parse_row_desc(desc: str):
        """解析结果行 content-desc，返回 (用户名, 粉丝数原文)

        格式示例：
            "Sigma Zoo Ai,Comedy club · 32K followers"
            "AI MoviesDrama,Movie Theater · Block 604 Road 426 Bldg 2279, Sitra, Bahrain · Always open · 44K followers"
        用户名取第一个逗号前文本；无逗号时退化为第一个 "·" 前文本。
        """
        if ',' in desc:
            name = desc.split(',', 1)[0].strip()
        else:
            name = desc.split('·', 1)[0].strip()
        match = _FOLLOWERS_RE.search(desc)
        followers_raw = match.group(1).strip() if match else ''
        return name, followers_raw

    # ================================================================
    #  搜索与标签切换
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

    def _switch_to_pages_tab(self) -> bool:
        """搜索结果页切换到 Pages 标签

        Pages 标签可能在标签栏右侧不可见区域。先直接查找；找不到则定位 All 标签
        （与 Pages 同一标签栏）取其 Y 坐标，从屏幕最右侧长按慢速向左滑动露出 Pages 后重试。
        """
        with self.driver.step("切换 Pages 标签", "Switch to Pages tab"):
            tab = self.driver.find_element(
                locators=_PAGES_TAB_LOCATORS,
                timeout=8,
                intent=("点击 Pages 标签", "Click Pages tab"),
            ).element
            if tab:
                tab.click()
                self.driver.random_wait(3, 5, description=("等待 Pages 结果加载", "Wait for Pages results"))
                return True

            # Pages 标签不在可视区域，定位 All 标签取 Y 坐标（同一标签栏高度）
            logger.info("未直接找到 Pages 标签，滑动标签栏露出",
                        "Pages tab not visible, swipe tab bar to reveal it")
            all_tab = self.driver.find_element(
                locators=_ALL_TAB_LOCATORS,
                timeout=4,
                intent=("定位 All 标签取标签栏高度", "Locate All tab for tab bar Y"),
            ).element
            if all_tab:
                rect = all_tab.rect
                tab_y = rect.get('y', 0) + rect.get('height', 0) / 2
                screen_h = self.driver.screen_height or 1
                tab_y_ratio = max(0.05, min(tab_y / screen_h, 0.95))
            else:
                logger.warning("未找到 All 标签，用默认高度滑动标签栏",
                               "All tab not found, use default Y for tab bar")
                tab_y_ratio = 0.12  # 标签栏通常在搜索结果页顶部附近

            # 从屏幕最右侧长按慢速向左滑动（duration 长 = 慢速拖拽，等价长按后拖动）
            self.driver.scroll_from_to(
                0.95, tab_y_ratio, 0.05, tab_y_ratio, duration=1500
            )
            self.driver.random_wait(1, 2, description=("等待标签栏滑动", "Wait for tab bar scroll"))

            # 再次查找 Pages 标签
            tab = self.driver.find_element(
                locators=_PAGES_TAB_LOCATORS,
                timeout=8,
                intent=("再次点击 Pages 标签", "Click Pages tab again"),
                critical=True,
            ).element
            if not tab:
                logger.warning("滑动后仍未找到 Pages 标签", "Pages tab still not found after swipe")
                return False
            tab.click()
            self.driver.random_wait(3, 5, description=("等待 Pages 结果加载", "Wait for Pages results"))
            return True

    # ================================================================
    #  主页链接采集
    # ================================================================
    def _collect_page_link(self, row, name: str) -> str:
        """点击结果行进主页，经菜单页获取主页链接，结束后 BACK 回搜索结果页

        优先直接读菜单页中的链接文本（https://...）；读不到则点 Copy link 走剪贴板兜底。
        """
        with self.driver.step(f"采集主页链接: {name}", f"Collect page link: {name}"):
            try:
                row.click()
            except Exception as e:
                raise_if_blocking(e)
                logger.warning("结果行点击失败: {}", "Failed to click page row: {}", e)
                return ''
            self.driver.random_wait(4, 7, description=("等待主页加载", "Wait for page profile"))

            menu_btn = self.driver.find_element(
                locators=_MENU_ENTRY_LOCATORS,
                timeout=8,
                intent=("点击 See options 进菜单", "Click See options to open menu"),
                critical=False,
            ).element
            if not menu_btn:
                logger.warning("主页未找到菜单入口(See options)", "Menu entry (See options) not found")
                self._back_to_results(2)
                return ''
            menu_btn.click()
            self.driver.random_wait(2, 4, description=("等待菜单页加载", "Wait for menu page"))

            link_ele = self.driver.find_element(
                locators=_PAGE_LINK_TEXT_LOCATORS,
                timeout=5,
                intent=("读取菜单页主页链接文本", "Read page link text on menu page"),
                critical=False,
            ).element
            if link_ele:
                link = (link_ele.text or '').strip()
            else:
                link_ele = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Share profile"]')
                    ],
                    timeout=5,
                    intent=("读取菜单页主页链接文本", "Read page link text on menu page"),
                    critical=False,
                ).element
                if link_ele:
                    link_ele.click()

                    copy_link = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="Copy link"]')
                        ],
                        timeout=5,
                        intent=("点击复制链接", "Click copy link"),
                        critical=False,
                    ).element
                    copy_link.click()
                    self.driver.random_wait(2, 4, description=("等待链接复制", "Wait for link copy"))

                    link = self.driver.get_clipboard_by_scrcpy()

            if link:
                logger.info("已获取主页链接: {}", "Page link collected: {}", link[:100])
            else:
                logger.warning("主页链接为空: {}", "Page link empty: {}", name)

            # 菜单页 → 主页 → 结果页，最多 2 次 BACK
            self._back_to_results(2)
            return link

    def _back_to_results(self, depth: int):
        """按已进入的页面层数返回搜索结果页（结果页=0，主页=1，菜单=2），以结果列表为判据防过冲"""
        if depth <= 0:
            return
        with self.driver.step("返回搜索结果页", "Back to search results"):
            self.driver.back_until(
                target_locators=_RESULTS_LIST_LOCATORS,
                max_presses=depth,
                interval=1.5,
                description=("返回搜索结果页", "back to search results"),
            )
            self.driver.random_wait(2, 4)

    # ================================================================
    #  记录与保存
    # ================================================================
    def _save_row(self, keyword: str, name: str, followers_raw: str, link: str):
        """将一条主页数据保存到 CSV 文件并上传"""
        followers_num = self._parse_fb_count(followers_raw)
        self.pages.append({
            'keyword': keyword,
            'name': name,
            'followers_raw': followers_raw,
            'followers': followers_num,
            'link': link,
        })
        try:
            timestamp = now_str()
            file_exists = os.path.exists(self.csv_file_path)
            with open(self.csv_file_path, 'a', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)
                if not file_exists:
                    writer.writerow(['搜索关键字', '用户名', '粉丝数', '粉丝数数值', '主页链接', '记录时间'])
                    logger.info("创建新的 CSV 文件: {}", "Created new CSV file: {}", self.csv_file_path)
                writer.writerow([keyword, name, followers_raw, followers_num, link, timestamp])
        except Exception as e:
            logger.error("保存主页数据到 CSV 失败: {}", "Failed to save page to CSV: {}", e)

    # ================================================================
    #  单个关键词扫描
    # ================================================================
    def _scan_keyword(self, keyword: str):
        """滚动 Pages 结果列表，逐行采集用户名/粉丝数/主页链接"""
        with self.driver.step(f"扫描 Pages 结果: {keyword}", f"Scan Pages results: {keyword}"):
            seen_descs = set()
            empty_scrolls = 0
            collected = 0

            for _ in range(self.max_scrolls):
                rows = self.driver.find_element(
                    find_all=True,
                    locators=_PAGE_ROW_LOCATORS,
                    timeout=10,
                    intent=("查找 Pages 结果行", "Find page result rows"),
                    critical=True,
                ).elements

                new_rows = []
                for row in rows:
                    try:
                        desc = (row.get_attribute('content-desc') or '').strip()
                    except Exception as e:
                        # 单行解析失败跳过；会话级异常仍向上抛
                        raise_if_blocking(e)
                        continue
                    if desc and desc not in seen_descs:
                        seen_descs.add(desc)
                        new_rows.append((row, desc))

                if new_rows:
                    empty_scrolls = 0
                else:
                    empty_scrolls += 1

                for row, desc in new_rows:
                    if self.max_pages and collected >= self.max_pages:
                        break
                    name, followers_raw = self._parse_row_desc(desc)
                    logger.info("发现 Pages 结果行: {} / 粉丝:{}", "Page row found: {} / followers:{}",
                                name, followers_raw or '?')
                    link = self._collect_page_link(row, name)
                    self._save_row(keyword, name, followers_raw, link)
                    collected += 1
                    self.driver.random_wait(2, 5)

                if self.max_pages and collected >= self.max_pages:
                    logger.info("已达单关键词采集上限 {}，停止扫描",
                                "Reached per-keyword cap {}, stop scanning", self.max_pages)
                    break

                if empty_scrolls >= self.max_empty_scrolls:
                    logger.info("连续 {} 次滚动无新结果行，结束该关键词滚动",
                                "No new rows in {} consecutive scrolls, stop scrolling",
                                empty_scrolls)
                    break

                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                self.driver.random_wait(5, 8)

            logger.info("关键词 [{}] 采集完成，共 {} 个主页",
                        "Keyword [{}] scan done, {} pages collected", keyword, collected)
            self.driver.record(("采集数据", "collecting data"), subject=keyword,
                               result=(f"共采集 {collected} 个主页",
                                       f"{collected} profiles collected"))
            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="collect")
                for page in self.pages[self._key_result_written:]:
                    kr.add(action="collect", nickname=page.get("name"),
                           profile_url=page.get("link"), keyword=page.get("keyword"),
                           metrics_text=json.dumps({"followers": page.get("followers"),
                                                    "followers_raw": page.get("followers_raw")},
                                                   ensure_ascii=False),
                           result="已采集主页")
                self._key_result_written = len(self.pages)
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """采集主流程"""
        self.login_checker.ensure_logged_in()

        if not self.search_keywords:
            logger.warning("未配置搜索关键词，任务结束", "No search keywords configured, task ends")
            return

        self.driver.record(("开始采集", "starting the collection"),
                           subject=(f"{len(self.search_keywords)} 个关键词",
                                    f"{len(self.search_keywords)} keywords"),
                           result=("已进入采集流程", "Collection flow started"))

        for keyword in self.search_keywords:
            try:
                self._open_search(keyword)
                if not self._switch_to_pages_tab():
                    logger.warning("关键词 [{}] 未找到 Pages 标签，跳过",
                                   "Pages tab not found for keyword [{}], skip", keyword)
                    continue
                self._scan_keyword(keyword)
            except Exception as e:
                raise_if_blocking(e)
                logger.error("关键词采集异常: {} - {}", "Keyword scan error: {} - {}", keyword, e)
                self.driver.record(("采集关键词", "collecting keywords"), subject=keyword,
                                   result=(f"采集失败：{e}", f"Collection failed: {e}"))

        logger.info(
            "任务完成 - 共 {} 个关键词，采集 {} 个主页",
            "Task completed - {} keywords, {} pages collected",
            len(self.search_keywords), len(self.pages),
        )
        self.driver.record(("保存结果", "saving results"),
                           result=(f"共采集 {len(self.pages)} 个主页",
                                   f"{len(self.pages)} profiles collected"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookPageSearchCollectParams)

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
        task_name=register_task_name("Facebook 主页搜索采集", "Facebook Page Search Collect"),
    )

    collector = FacebookPageSearchCollect(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=collector.run_flow,
    )
