# -*- coding: utf-8 -*-
"""
XHS Metrics Scraper - 小红书数据面板实时采集（用户 → TDengine 时序库，作品 → MySQL）

非侵入式试点脚本（不改动旧 xhs_user_and_post_scraper.py，也不经 sma_etl）：
- 进入作品「数据分析」面板（数据概览上/下、流量分析）
- 对每个面板整图做「标签锚定 OCR」，按中文字段名定位并读取相邻数值
- 分流落库：用户指标写 TDengine user_metrics（增长曲线）；
  作品指标写 MySQL post_metrics（按 (source_type, url) upsert，只保留最新态，不吃 IDMP 测点）

与旧链路的关键差异：不截图上传 SFTP、不写 user_info.json/post_data.json、
不依赖 clean_title 文件名反查（指标在采集时直接挂到作品链接上）。
全程 fail-open：TDengine 未配置只跳过用户指标，MySQL 异常由熔断兜底，均不阻断采集。
"""
import sys
import os
import json
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import resolve_unique_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.models import UserInfo, parse_social_number, parse_metric_number
from sma_autoui.vision.ocr import TextRecognizer
from sma_autoui.platform.xhs import XHSLoginChecker
from sma_autoui import tsdb
from sma_autoui.store import post_metrics_store


@dataclass
class XHSMetricsTsdbParams(BaseScriptArgs):
    """小红书实时指标采集脚本业务参数"""
    analyze_n_posts: int = field(default=2, metadata={"help": "需要分析的作品数量"})


class XHSMetricsTsdbScraper:
    """小红书数据面板实时采集：控件取链接 + 标签锚定 OCR 取指标 → 写 TDengine。"""
    PLATFORM = "xhs"
    # source_type：平台 appid（写 TDengine 标签用，与 sma_etl/远程库契约一致）
    SOURCE_TYPE = Platform.XHS.source_type

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    # ---------- xhs 平台 UI 知识：TDengine 列名 → 屏幕中文锚点（可多候选） ----------
    # 框架层（tsdb/contracts）只认列名；各平台锚点措辞不同，在平台脚本内归一后写入。
    # 匹配为「包含」：锚点写成面板 OCR 文字的任意子串即可命中（如 "退出率" 命中 "2秒退出率"）；
    # 一列配多个候选是防 OCR 断词/措辞差异，按顺序尝试、命中任一即取该列的值。
    # 取值方向按列钉死（面板实测）：概览各指标数值都在标签正下方→"below"；
    # source_homepage（流量分析面板）数值在标签右侧→"right"。同框合并值仍优先，方向只约束邻接取数；
    # 单方向钉死（非优先级列表）：该方向取不到即返回 None（下屏再补），避免兜底方向抓错邻格造成脏数据。
    COLUMN_TO_ANCHORS = {
        "exposure": {"anchors": ["曝光数", "曝光"], "direction": "below"},
        "view_count": {"anchors": ["观看数"], "direction": "below"},
        "click_rate": {"anchors": ["封面点击率", "点击率"], "direction": "below"},
        "exit_2s": {"anchors": ["2秒退出率", "退出率", "退出"], "direction": "below"},
        "avg_watch_duration": {"anchors": ["平均观看时长", "观看时长"], "direction": "below"},
        "completion_rate": {"anchors": ["完播率", "完播"], "direction": "below"},
        "followers_gained": {"anchors": ["涨粉数", "涨粉"], "direction": "below"},
        "interaction_rate": {"anchors": ["互动率", "互动"], "direction": "below"},
        "like_count": {"anchors": ["点赞数", "点赞"], "direction": "below"},
        "comment_count": {"anchors": ["评论数", "评论"], "direction": "below"},
        "favorite_count": {"anchors": ["收藏数", "收藏"], "direction": "below"},
        "share_count": {"anchors": ["分享数", "分享"], "direction": "below"},
        "bullet": {"anchors": ["弹幕数", "弹幕"], "direction": "below"},
        "source_homepage": {"anchors": ["观看来源-首页推荐", "首页推荐"], "direction": "right"},
    }
    # 数据概览面板列（图文/视频并集，除流量分析专有列）：逐屏滚动累积；
    # 视频专有列（2秒退出率/完播率/弹幕数）在图文面板匹配不到、自然跳过。
    OVERVIEW_COLUMNS = [c for c in COLUMN_TO_ANCHORS if c != "source_homepage"]
    # 流量分析面板列
    TRAFFIC_COLUMNS = ["source_homepage"]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSMetricsTsdbParams, kwargs)
        self.account_id = self.params.account_id
        self.driver = driver
        self.device_ip = driver.device.device_name if driver.device else ""
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)
        self.ocr = TextRecognizer(job_id=self.params.job_id)

        # 状态变量
        self.processed_posts = []
        self.current_post_title = ""

    # ==================== 用户信息 ====================

    def _collect_user_info(self) -> UserInfo:
        """进入个人主页并采集用户基础信息（昵称/关注/粉丝/获赞与收藏/主页链接）"""
        with self.driver.step("进入个人主页", "Enter Profile Page"):
            self.driver.random_wait(5)
            profile_btn = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="我"]')],
                timeout=10, intent=("点击我", "Click profile tab"), critical=True).element
            profile_btn.click()

        with self.driver.step("采集用户信息", "Collect User Info"):
            nickname = "Unknown"
            following_count = "0"
            fans = "0"
            likes_collect_count = "0"

            nickname_ele = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.View[starts-with(@content-desc, "头像,")]'),
                    (AppiumBy.XPATH, '//android.view.ImageView[starts-with(@content-desc, "头像,")]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[starts-with(@content-desc, "头像,")]')
                ],
                timeout=5, intent=("获取昵称", "Get nickname")).element
            if nickname_ele:
                content_desc = nickname_ele.get_attribute("content-desc")
                nickname = content_desc.split(",")[-1] if "," in content_desc else content_desc

            following_ele = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc, "关注")]')],
                timeout=5, intent=("获取关注数", "Get following count")).element
            if following_ele:
                following_count = following_ele.get_attribute("content-desc").replace("关注", "")

            fans_ele = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc, "粉丝")]')],
                timeout=5, intent=("获取粉丝数", "Get fans count")).element
            if fans_ele:
                fans = fans_ele.get_attribute("content-desc").replace("粉丝", "")

            likes_ele = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc, "获赞与收藏")]')],
                timeout=5, intent=("获取获赞与收藏数", "Get likes and collects count")).element
            if likes_ele:
                likes_collect_count = likes_ele.get_attribute("content-desc").replace("获赞与收藏", "")

            user_profile_url = self._get_profile_url()

            return UserInfo(
                platform=self.PLATFORM,
                nickname=nickname,
                following_count=parse_social_number(following_count),
                follower_count=parse_social_number(fans),
                profile_link=user_profile_url,
                like_count=parse_social_number(likes_collect_count),
            )

    def _get_profile_url(self) -> str:
        """通过分享→复制链接→剪贴板获取个人主页链接"""
        try:
            share_btn = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="分享"]')],
                timeout=5, intent=("点击分享按钮", "Click share button")).element
            if share_btn:
                share_btn.click()
                self.driver.random_wait(3)
                copy_btn = self.driver.find_element(
                    locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("复制链接")')],
                    timeout=5, intent=("点击复制链接", "Click copy link")).element
                if copy_btn:
                    copy_btn.click()
                    self.driver.random_wait(3)
                    clipboard = self.driver.get_clipboard_by_scrcpy()
                    url = resolve_unique_url(clipboard, platform=Platform.XHS)
                    logger.info("个人主页链接: {}", "Profile URL: {}", url)
                    return url
        except Exception as e:
            logger.warning("获取个人主页链接失败: {}", "Failed to get profile URL: {}", str(e))
        return ""

    # ==================== 作品链接 ====================

    def _get_post_link(self, is_video: bool) -> str:
        """分享→复制链接→剪贴板，短链转长链，返回作品链接"""
        with self.driver.step("获取作品链接", "Get Post Link"):
            if is_video:
                share_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="分享"]'),
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("分享")'),
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("更多")')
                    ],
                    timeout=5, intent=("点击分享/更多", "Click share/more")).element
            else:
                share_btn = self.driver.find_element(
                    locators=[(AppiumBy.ANDROID_UIAUTOMATOR,
                               'new UiSelector().resourceId("com.xingin.xhs:id/moreOperateIV")')],
                    timeout=5, intent=("点击更多操作", "Click more operations")).element
            if share_btn:
                share_btn.click()
                self.driver.random_wait(3)
            else:
                return ""

            copy_link = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("复制链接")')],
                timeout=5, intent=("点击复制链接", "Click copy link")).element
            if not copy_link:
                self._swipe_left_in_menu()
                copy_link = self.driver.find_element(
                    locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("复制链接")')],
                    timeout=5, intent=("再次查找复制链接", "Find copy link again")).element
            if not copy_link:
                logger.warning("未找到复制链接按钮", "Copy-link button not found")
                return ""

            copy_link.click()
            self.driver.random_wait(3)
            clipboard = self.driver.get_clipboard_by_scrcpy()
            url = resolve_unique_url(clipboard, platform=Platform.XHS)
            if url:
                logger.info("作品长链: {}", "Post long link: {}", url)
            self.driver.random_wait(2)
            return url

    def _swipe_left_in_menu(self):
        """菜单内左滑以露出更多按钮"""
        edit_btn = self.driver.find_element(
            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("保存图片")'),
                      (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("保存")')],
            timeout=3, intent=("查找保存图片按钮", "Find save button")).element
        if edit_btn:
            _, cy = self.driver.element_center(edit_btn)
            # 沿菜单行从右缘左滑两次，露出更多按钮
            for _ in range(2):
                self.driver.swipe_horizontal(
                    (self.driver.screen_width - 100, cy), end_x=100, duration=400)
            self.driver.random_wait(1)

    # ==================== 面板导航与 OCR 抽取 ====================

    def _open_post_menu(self):
        """打开作品菜单（分享/更多）"""
        menu_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="分享"]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("分享")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("更多")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.xingin.xhs:id/moreOperateIV")'),
            ],
            timeout=5, intent=("打开帖子菜单", "Open post menu")).element
        if menu_btn:
            menu_btn.click()
            self.driver.random_wait(5)
        else:
            raise Exception("打开菜单失败")

    # def _open_data_analysis(self) -> bool:
    #     """点击菜单内「数据分析」按钮"""
    #     analysis_btn = self.driver.smart_find(
    #         locators=[(AppiumBy.XPATH, '//android.widget.Button[@content-desc="数据分析"]')],
    #         timeout=5, intent=("查找数据分析按钮", "Find data analysis button"))
    #     if not analysis_btn:
    #         self._swipe_left_in_menu()
    #         self.driver.random_wait(2)
    #         analysis_btn = self.driver.smart_find(
    #             locators=[(AppiumBy.XPATH, '//android.widget.Button[@content-desc="数据分析"]')],
    #             timeout=5, intent=("再次查找数据分析按钮", "Find data analysis again")
    #         )
    #     if analysis_btn:
    #         analysis_btn.click()
    #         self.driver.random_wait(10)
    #         return True
    #     logger.warning("未找到数据分析按钮", "Data analysis button not found")
    #     return False

    # def _dismiss_popup(self):
    #     """关闭可能的功能介绍弹窗"""
    #     know = self.driver.smart_find(
    #         locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("知道了")')],
    #         timeout=3, intent=("关闭新功能介绍弹窗", "Close popup"))
    #     if know:
    #         know.click()
    #         self.driver.random_wait(2)

    def _ocr_panel(self, column_anchors, text_desc, direction="auto"):
        """对当前面板整图做标签锚定 OCR；column_anchors 为 {列名: 锚点或 {anchors,direction}}，返回 {列名: 取值}（丢弃 None）"""
        if not column_anchors:
            return {}
        b64 = self.driver.take_screenshot()
        if not b64:
            return {}
        result = self.ocr.ocr_metrics_by_labels(b64, column_anchors, direction=direction, text_desc=text_desc)
        captured = {k: v for k, v in (result or {}).items() if v}
        # 锚定明细日志：命中了哪些列→取值、哪些列没取到（排查锚点措辞不匹配）
        missed = [col for col in column_anchors if col not in captured]
        logger.info("[OCR锚定] {} 命中 {}/{}: {}", "[OCR anchor] {} captured {}/{}: {}",
                    text_desc, len(captured), len(column_anchors), captured)
        if missed:
            logger.info("[OCR锚定] {} 未取到: {}", "[OCR anchor] {} missed: {}",
                        text_desc, missed)
        return captured

    def _swipe_left_and_find_analysis(self):
        """左滑编辑按钮区域，找到权限设置选项"""
        # 定位"编辑"按钮作为滑动参考点
        edit_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("保存")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("引用发笔记")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("稍后再看")'),
            ],
            timeout=5,
            intent=("定位编辑按钮", "Locate edit button"),
            critical=True
        ).element
        if not edit_btn:
            logger.error("找不到编辑按钮", "Edit button not found")
            return False

        # 获取滑动坐标
        x1, y1, x2, y2 = self.driver.element_bounds(edit_btn)
        center_x, center_y = (x1 + x2) // 2, (y1 + y2) // 2
        end_x = max(0, center_x - (x2 - x1) * 4)

        # 多次重试查找
        for i in range(3):
            self.driver.swipe_horizontal(
                (center_x, center_y), end_x=end_x, duration=300)
            self.driver.random_wait(3)

            analysis_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="数据分析"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("数据分析")'),
                ],
                timeout=2,
                intent=("查找数据分析", "Find data analysis"),
            ).element
            if analysis_btn:
                analysis_btn.click()
                self.driver.random_wait(10)
                return True
            self.driver.random_wait(1)

        logger.error("多次滑动后仍未找到数据分析", "Data analysis not found after swipes")
        return False

    @staticmethod
    def _merge_metrics(target: dict, screen: dict, columns) -> int:
        """把单屏 OCR 结果并入累积字典；已有列不覆盖（首见时通常最完整）。

        Args:
            columns: 目标列名集合，用于统计本屏新增了多少「尚未取齐」的列。
        Returns:
            本屏新增的、且目标列内尚未取齐的列数（用于判定是否已滚到底）
        """
        new_captured = 0
        for k, v in (screen or {}).items():
            if k not in target:
                target[k] = v
                if k in columns:
                    new_captured += 1
        return new_captured

    def _ocr_panel_until_bottom(self, column_anchors, text_desc, direction="auto",
                                max_screens: int = 6, stable_rounds: int = 2) -> dict:
        """每滚一屏即整图锚定 OCR 一次并累积，直到各列取齐 / 连续多屏无新增 / 达到屏数上限。

        Args:
            column_anchors: {列名: 锚点或 {anchors,direction}} 规格字典（非标签列表），每屏原样交给 OCR 层。
            text_desc:      日志/调试截图命名前缀，内部按屏拼成 f"{text_desc}_s{屏号}"。
            direction:      取值方向（auto/单方向/优先级列表）；面板级默认，个别列可在规格里覆盖。
            max_screens:    最多滚动屏数（硬上限，防长面板/异常时死循环）。
            stable_rounds:  连续这么多屏无新增列即提前收工。

        解决面板滚动一半时内容被遮挡、单屏 OCR 取不全的问题：同一列首见即收录，
        后续屏只补未取到的；重复截屏由 ocr 层按内容 hash 去重，不重复上传。
        注：每屏都尝试整个列集，避免“面板顶部首屏已完整”时因不再滚动而漏取下半区。
        """
        columns = set(column_anchors)  # 对 dict 取 key，得到「目标列名集合」
        merged: dict = {}
        screens = 0
        stale = 0
        while screens < max_screens:
            screens += 1
            gained = self._merge_metrics(merged, self._ocr_panel(column_anchors, f"{text_desc}_s{screens}", direction),
                                         columns)
            if columns.issubset(merged.keys()):
                break
            if gained == 0:
                stale += 1
                if stale >= stable_rounds:
                    break
            else:
                stale = 0
            self.driver.scroll_from_to(0.5, 0.8, 0.5, 0.2)
            self.driver.random_wait(1)
        return merged

    def _collect_data_overview(self, is_video: bool = False) -> dict:
        """采集「数据概览」面板：逐屏滚动 OCR 累积，直到取齐或到底"""
        metrics = {}
        with self.driver.step("采集数据概览", "Collect Data Overview"):
            # self._dismiss_popup()
            overview_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@text, "数据概览")]'),
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "数据概览")]')
                ],
                timeout=5,
                intent=("点击数据概览", "Click data overview"),
                critical=True
            ).element
            if not overview_btn:
                logger.warning("未找到数据概览按钮", "Data overview button not found")
                return metrics
            overview_btn.click()
            self.driver.random_wait(5)

            # 概览面板：各指标值方位不一，交给 auto 逐值遍历 右→下→左→上 取最近邻
            metrics.update(self._ocr_panel_until_bottom(
                {c: self.COLUMN_TO_ANCHORS[c] for c in self.OVERVIEW_COLUMNS}, "xhs_overview"))

            # 滑回顶部，保证下一面板从稳定状态进入
            self.driver.scroll_from_to(0.5, 0.2, 0.5, 0.8)
            self.driver.random_wait(2)
        return metrics

    def _collect_traffic_analysis(self, is_video: bool = False) -> dict:
        """采集「流量分析」面板的指标（观看来源等，逐屏累积防遮挡）"""
        metrics = {}
        with self.driver.step("采集流量分析", "Collect Traffic Analysis"):
            # self._dismiss_popup()
            traffic_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[contains(@text, "流量分析")]'),
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "流量分析")]')
                ],
                timeout=5, intent=("点击流量分析", "Click traffic analysis")).element
            if not traffic_btn:
                logger.warning("未找到流量分析按钮", "Traffic analysis button not found")
                return metrics
            traffic_btn.click()
            self.driver.random_wait(5)
            # 流量分析面板：同理交给 auto 逐值遍历（若实测某列误取再单独钉该列方向）
            metrics.update(self._ocr_panel_until_bottom(
                {c: self.COLUMN_TO_ANCHORS[c] for c in self.TRAFFIC_COLUMNS}, "xhs_traffic"))
        return metrics

    def _exit_post(self):
        """退出作品详情页"""
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(3)
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(2)

    # ==================== 主流程 ====================

    def run_flow(self):
        """主业务流程：登录检查 → 用户信息入库 → 遍历作品面板实时 OCR 入库"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始采集指标", "starting metrics collection"),
                           result=("计划采集 %d 个作品" % self.params.analyze_n_posts,
                                   "Planning to collect %d posts" % self.params.analyze_n_posts))

        if not tsdb.is_enabled():
            logger.warning("TDengine 未配置（TDENGINE_HOST/USER/PASSWORD），用户指标跳过（作品仍写 MySQL）",
                           "TDengine not configured; skip user metrics (posts still go to MySQL)")

        user_data = self._collect_user_info()
        # 用户信息已是统一模型 UserInfo，直接走 mapper 模型路径（与 weibo/tiktok/ins 一致）
        tsdb.write_user_info(
            source_type=self.SOURCE_TYPE, user=user_data,
            account_id=self.account_id or "", device_ip=self.device_ip,
        )
        self.driver.record(("采集账号信息", "collecting account info"),
                           subject=user_data.nickname,
                           result=("已写入用户指标", "User metrics written"))

        swipe_number = 0
        with self.driver.step("采集作品指标", "Collect Post Metrics"):
            while len(self.processed_posts) < self.params.analyze_n_posts and swipe_number <= 5:
                posts = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "笔记,")]'),
                        (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "视频,")]')
                    ],
                    timeout=10, intent=("获取作品列表", "Get post list")).elements
                if not posts:
                    logger.warning("没有找到作品", "No posts found")
                    break

                logger.info("当前页有 {} 个作品", "Current page has {} posts", len(posts))

                for post in posts:
                    if len(self.processed_posts) >= self.params.analyze_n_posts or swipe_number > 5:
                        break
                    try:
                        content_desc = post.get_attribute("content-desc")
                        if content_desc in self.processed_posts:
                            continue
                        self.current_post_title = content_desc
                        self.processed_posts.append(self.current_post_title)
                        is_video = "视频" in content_desc
                        post.click()
                        self.driver.random_wait(8)

                        note_link = self._get_post_link(is_video)

                        self._open_post_menu()
                        if not self._swipe_left_and_find_analysis():
                            logger.warning("没有数据分析功能, 跳过", "No data analysis, skip")
                            self._exit_post()
                            continue

                        # 查找简介弹窗
                        guide = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH, '//*[contains(@text, "知道了")]'),
                                (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "知道了")]')
                            ],
                            timeout=5, intent=("关闭新功能介绍弹窗", "Click known")
                        ).element
                        if guide:
                            guide.click()
                            self.driver.random_wait(2)

                        metrics = self._collect_data_overview(is_video)
                        metrics.update(self._collect_traffic_analysis(is_video))

                        # metrics 已按列名归一（COLUMN_TO_ANCHORS 的键即列名，锚点→列名在框架+平台层完成）；
                        # 此处只做 OCR 文本→数值（万展开、%留数值、秒/分等单位剥离），解析不出数字的列丢弃。
                        column_metrics = {}
                        for col, v in metrics.items():
                            num = parse_metric_number(v)
                            if num is not None:
                                column_metrics[col] = num

                        content_type = "视频" if is_video else "图文"
                        written = post_metrics_store.write_post_metrics(
                            source_type=self.SOURCE_TYPE,
                            url=note_link,
                            metrics=column_metrics,
                            account_id=self.account_id or "",
                            device_ip=self.device_ip,
                            content_type=content_type,
                            title=self.current_post_title,
                        )
                        self.driver.record(("保存作品指标", "saving post metrics"),
                                           subject=self.current_post_title,
                                           result=("已写入 %d 项指标" % len(column_metrics),
                                                   "%d metrics written" % len(column_metrics)))
                        try:
                            kr = self.driver.key_result
                            if not getattr(self, "_key_result_registered", False):
                                kr.register_fields(self.KEY_RESULT_FIELDS)
                                self._key_result_registered = True
                            kr.configure(account_id=self.account_id, action="collect")
                            kr.add(action="collect", title=self.current_post_title,
                                   source_url=note_link, content_type=content_type,
                                   metrics_text=json.dumps(column_metrics, ensure_ascii=False),
                                   result="已写入 %d 项指标" % len(column_metrics))
                        except Exception as e:
                            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
                        logger.info("作品指标写 MySQL: 链接={} 指标({}项)={} 结果={}",
                                    "Post metrics to MySQL: url={} items({})={} written={}",
                                    note_link, len(column_metrics), column_metrics, written)

                        self._exit_post()

                        logger.info("已完成 {} 个作品", "Completed {} posts", len(self.processed_posts))
                    except Exception as e:
                        logger.warning("处理作品失败: {}", "Failed to process post: {}", str(e))
                        self.driver.record(("采集作品指标", "collecting post metrics"),
                                           subject=self.current_post_title,
                                           result=("失败：%s" % str(e)[:60],
                                                   "Failed: %s" % str(e)[:60]))
                        continue

                if len(self.processed_posts) >= self.params.analyze_n_posts:
                    break
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=500)
                swipe_number += 1
                self.driver.random_wait(5)

        logger.info("实时采集任务完成，共处理 {} 个作品",
                    "Realtime collection done, {} posts processed", len(self.processed_posts))


# ==============================================================
# Program entry
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XHSMetricsTsdbParams)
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
                    desired_caps=desired_caps,
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书数据采集", "XHS Metrics TSDB Scraper"))

    scraper = XHSMetricsTsdbScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(
        task_func=scraper.run_flow
    )
