"""小红书智能养号脚本 - 按人设与目标浏览、评论并可选配图"""

import os
import random
import sys
import time
from dataclasses import dataclass, field
from typing import List, Optional, Tuple

from sma_autoui.common import  register_task_name
from sma_autoui.platform import Platform

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.common.logger import logger
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params,
)
from sma_autoui.driver import Driver, Device
from sma_autoui.engine import TaskRunner
from sma_autoui.platform.xhs import XHSLoginChecker
from sma_autoui.ai import KeywordAgent, PersonaAgent, ImageGenAgent


# ================================================================
#  业务参数 DataClass（命令行参数自动注册）
# ================================================================
@dataclass
class XHSSmartNurturingParams(BaseScriptArgs):
    """小红书智能养号脚本业务参数"""
    run_seconds: int = field(
        default=600,
        metadata={"help": "运行时长上限（秒）：兜底保险丝，到时跳过剩余关键词（默认 600）"},
    )
    persona: str = field(
        default="",
        metadata={
            "help": "人设设定：影响回复的语言风格，如：重度使用 AI 工具的开发者，语气随意具体；为空用内置 AI 老用户人设"},
    )
    browse_goal: str = field(
        default="",
        metadata={"help": "浏览行为目标设定：影响 AI 搜索词的生成，为空用内置挖线索目标"},
    )
    comment_goal: str = field(
        default="",
        metadata={"help": "评论行为目标设定：影响有价值评论判定与回复目的；为空则不生成评论，本次只浏览笔记"},
    )
    meme_prob: int = field(
        default=40,
        metadata={
            "help": "配图概率（0~100）：每条回复随机按此百分比决定是否生图附图（0=完全不配图、100=每条都配）；生图失败自动降级为纯文本"},
    )
    meme_folder: str = field(
        default="Movies",
        metadata={"help": "表情包推送到设备的相册目录名（/sdcard/<folder>），需与 App 选图面板里的文件夹名一致"},
    )
    max_notes_per_keyword: int = field(
        default=5,
        metadata={"help": "每关键词搜索结果数量上限：对每个搜索关键词，随机生成的笔记数量上限"},
    )
    max_replies_per_note: int = field(
        default=5,
        metadata={"help": "每笔记评论数量上限：对每个笔记，随机生成的评论数量上限"},
    )


class XHSSmartNurturing:
    """小红书智能养号业务类。"""

    PARAMS_CLASS = XHSSmartNurturingParams
    LOGIN_CHECKER_CLASS = XHSLoginChecker

    # 搜索结果标题元素的最小纵向位置（px）：y 小于此值说明条目贴近顶部
    # 搜索/筛选栏，点击会误触顶部导航，故跳过
    MIN_NOTE_TITLE_Y = 750

    # 评论区底部被固定交互栏（"说点什么"输入框 + 点赞/收藏/评论栏 + 系统导航栏）
    # 遮挡的比例：中心点落在底部 5% 的评论，文本会被裁切、点击也会误触底栏，采集时跳过
    BOTTOM_OCCLUDED_RATIO = 0.05

    # KeywordAgent 不可用或扩词为空时的内置通用词表，避免主循环空跑
    FALLBACK_KEYWORDS = [
        "好物分享", "日常", "穿搭", "美食",
        "旅行", "护肤", "数码", "家居",
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(self.PARAMS_CLASS, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id or ""
        self.account_id = self.params.account_id or ""

        if self.LOGIN_CHECKER_CLASS:
            self.login_checker = self.LOGIN_CHECKER_CLASS(
                driver, account_id=self.account_id,
            )

        # 三类业务设定：命令行优先，为空用内置默认
        self.persona = self.params.persona
        self.browse_goal = self.params.browse_goal
        self.comment_goal = self.params.comment_goal

        # 运行时长兜底：主结束条件仍是数量（关键词×笔记×回复），超时只跳过剩余关键词
        self.run_seconds = max(60, int(self.params.run_seconds))

        # 数量上限：可在区间内调整，拟人化随机仍由内部浏览/挑选逻辑保证；
        # 关键词数量不单独限制，由 AI 生成时随机 1~5 个 + run_seconds 兜底控制
        self.max_notes_per_keyword = self.params.max_notes_per_keyword
        self.max_replies_per_note = self.params.max_replies_per_note

        # 搜索词：显式指定优先；否则按浏览行为目标 AI 生成，失败回退内置词库
        # keywords_raw = parse_multiline(self.params.search_keywords)
        self.keywords = self._build_keywords_from_goal()

        # comment_goal 作为评论行为目标：同时影响有价值评论的判定标准与回复生成身份
        self.persona_agent = PersonaAgent(
            persona=self.persona, comment_goal=self.comment_goal,
        )

        # 评论行为目标为空时不生成评论，只浏览笔记
        self.comment_enabled = bool(str(self.comment_goal or "").strip())
        if not self.comment_enabled:
            logger.warning("未配置评论行为目标（comment_goal），本次只浏览笔记不生成评论",
                           "No comment_goal configured, browsing notes only without comments")

        # 评论配图：仅由 meme_prob 控制（0=不生图）；按概率随机给部分回复附图（更像真人、省生图成本）
        self.meme_prob = max(0, min(100, int(self.params.meme_prob)))
        self.enable_meme = self.meme_prob > 0
        self.meme_folder = self.params.meme_folder or "Movies"
        self.image_agent = ImageGenAgent() if self.enable_meme else None
        if self.enable_meme and not (self.image_agent and self.image_agent.available):
            logger.warning("生图能力不可用，回复降级为纯文本",
                           "Image gen unavailable, replies fall back to text only")
            self.enable_meme = False

        # 统计口径
        self.total_scanned = 0
        self.total_judged = 0
        self.total_valuable = 0
        self.total_commented = 0
        self.total_skipped = 0

        # 已处理过的笔记标题，避免返回列表后重复点开同一篇
        self.handled_titles: set = set()

        # ---- 评论去重 + 差异化历史 ----
        # 我们自己生成并发送过的回复文本：采集评论时过滤掉，避免再次被 AI 判定 & 回复
        self.generated_replies: set = set()
        # 已回复历史 (目标评论, 我们的回复)：给 _generate_comment 提供参考，让新回复差异化；
        # 仅在当前浏览笔记内有效，换笔记时由 _mine_note_comments 清零重记
        self.reply_history: List[Tuple[str, str]] = []
        self.reply_history_max = 10  # 历史只保留最近 10 条，避免 prompt 过长
        # 回复冷却间隔（条）：成功回复后随机跳过 min~max 条评论再回复，避免逐条连回更像人工
        self.reply_gap_min = 2
        self.reply_gap_max = 3

    # ----------------------------------------------------------------
    #  主流程
    # ----------------------------------------------------------------
    def run_flow(self):
        """主业务流：外层遍历关键词，内层遍历笔记。"""
        if self.login_checker:
            self.login_checker.ensure_logged_in()

        keywords = self.keywords
        self.driver.record(("开始智能养号", "starting smart nurturing"),
                           result=("共 %d 个关键词待搜索" % len(keywords),
                                   "%d keywords to search" % len(keywords)))
        logger.info("小红书智能养号启动: job_id={}, 关键词={}, 上限={}/kw, 回复={}/篇",
                    "XHS smart nurturing: job_id={}, {} keywords, {} notes/kw, {} replies/note",
                    self.job_id, len(keywords), self.max_notes_per_keyword,
                    self.max_replies_per_note or "∞")

        logger.info("人设: {}", "Persona: {}", self.persona)
        logger.info("浏览目标: {} | 评论目标: {}",
                    "Browse goal: {} | Comment goal: {}",
                    self.browse_goal, self.comment_goal)

        start_time = time.time()
        self.driver.start_deadline(self.run_seconds)

        for idx, keyword in enumerate(keywords):
            if self.driver.expired:
                logger.info("达到运行时长上限 {}s，跳过剩余关键词",
                            "Reached run limit {}s, skipping remaining keywords",
                            self.run_seconds)
                break
            logger.info("[关键词{}/{}] 搜索: {}",
                        "[Keyword {}/{}] Searching: {}",
                        idx + 1, len(keywords), keyword)

            if not self._search_keyword(keyword):
                continue
            self.driver.record(("搜索关键词", "searching keywords"), subject=keyword,
                               result=("已进入搜索结果", "Search results opened"))

            processed_notes = 0
            empty_screens = 0
            notes_on_screen = 0
            notes_per_screen = random.randint(1, 2)

            while processed_notes < self.max_notes_per_keyword:
                if self.driver.expired:
                    break
                candidates = self._scan_feed()
                if candidates and notes_on_screen < notes_per_screen:
                    empty_screens = 0
                    if not self._pick_note(candidates):
                        logger.debug("随机挑选失败，跳过本轮候选", "Random pick failed, skip this round")
                        continue

                    notes_on_screen += 1
                    processed_notes += 1
                    self.total_scanned += 1
                    note_text = self._read_note()
                    if not self._mine_note_comments(keyword, note_text):
                        self.total_skipped += 1

                    self._back_to_list()
                    continue

                notes_on_screen = 0
                notes_per_screen = random.randint(1, 2)
                empty_screens += 1
                if empty_screens >= 3:
                    logger.info("「{}」连续 {} 屏没有新笔记，结束该关键词",
                                "No new notes for '{}' across {} screens, moving on",
                                keyword, empty_screens)
                    break

                with self.driver.step("滚动搜索结果继续找笔记", "Scroll search results for more notes"):
                    self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                    self.driver.random_wait(2)
            # 返回搜索编辑页
            for _ in range(4):
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2)

                edit_text = self.driver.find_element(
                    locators=[
                        (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                    ],
                    timeout=3,
                    intent=("检查是否搜索框", "Check if back to search EditText"),
                ).element
                if edit_text:
                    edit_text.click()
                    break

        elapsed = int(time.time() - start_time)
        self.driver.record(("完成智能养号", "finishing smart nurturing"),
                           result=("扫描 %d 篇，回复 %d 条"
                                   % (self.total_scanned, self.total_commented),
                                   "Scanned %d posts, replied to %d"
                                   % (self.total_scanned, self.total_commented)))
        logger.info("智能养号完成: 扫描={}, 评论判定={}, 评论命中={}, 回复发送={}, 跳过={}, 耗时={}s",
                    "Smart nurturing done: scan={}, comment judge={}, hit={}, reply={}, skip={}, {}s",
                    self.total_scanned, self.total_judged,
                    self.total_valuable, self.total_commented,
                    self.total_skipped, elapsed)

    # ----------------------------------------------------------------
    #  搜索词生成
    # ----------------------------------------------------------------
    def _build_keywords_from_goal(self) -> List[str]:
        """按浏览行为目标让 KeywordAgent 扩展搜索词，失败/为空回退内置通用词表。

        KeywordAgent 不可用或扩词为空时，直接返回一份内置通用词表，
        避免 self.keywords 为空导致主循环空跑；
        正常情况下数量为随机 1~5 个，不再单独设上限参数。
        """
        generated: List[str] = []
        keyword_agent = KeywordAgent()
        if keyword_agent.available:
            generated = keyword_agent.expand_by_topic(self.browse_goal, count=random.randint(1, 5))

        if generated:
            logger.info("AI 按浏览目标生成 {} 个搜索词: {}",
                        "AI generated {} keywords from browse goal: {}",
                        len(generated), generated)
            return generated

        logger.warning("关键词扩展失败，使用内置通用词表",
                       "Keyword expansion failed, using built-in generic keywords")
        return list(self.FALLBACK_KEYWORDS)

    def _find_search_box_in_tab_bar(self):
        """新版首页兜底：扫描 HorizontalScrollView 下的 TextView，取非「关注/发现/同城」页签的搜索框"""
        el = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH,
                 '(//android.view.ViewGroup[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[2]/android.widget.TextView[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"]'),
            ],
            timeout=5,
            intent=("扫描页签栏搜索框", "Scan tab bar for search box"),
        ).element
        return el

    # ----------------------------------------------------------------
    #  单个动作
    # ----------------------------------------------------------------
    def _search_keyword(self, keyword: str) -> bool:
        """在小红书搜索框输入关键词，进入搜索结果页。

        定位器参考: xhs_article_search.py _search_and_browse()
        """
        with self.driver.step(f"搜索: {keyword}", f"Search: {keyword}"):
            # ① 点击搜索按钮
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="搜索"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="搜索"]'),
                    (AppiumBy.XPATH,
                     '(//android.view.ViewGroup[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[2]/android.widget.TextView[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"]'),

                ],
                timeout=5,
                intent=("点击搜索", "Click search"),
            ).element
            search_btn.click()
            self.driver.random_wait(2)

            # ② 输入关键词
            search_input = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索词", "Type search keyword"),
                critical=True,
            ).element

            search_input.clear()
            search_input.send_keys(keyword)
            self.driver.random_wait(2)

            # ③ 点击搜索确认
            confirm_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("搜索")'),
                ],
                timeout=5,
                intent=("确认搜索", "Confirm search"),
            ).element
            if confirm_btn:
                confirm_btn.click()
            self.driver.random_wait(3)

            all_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//androidx.appcompat.app.ActionBar.Tab[1]'),
                ],
                timeout=5,
                intent=("点击顶部全部", "Click top tab All"),
            ).element
            all_btn.click()
            self.driver.random_wait(1)
            one_week = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("一周内")'),
                ],
                timeout=5,
                intent=("点击顶部一周内", "Click top tab Within One Week"),
            ).element
            one_week.click()
            self.driver.random_wait(2)
            Unseen = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("未看过")'),
                ],
                timeout=5,
                intent=("点击顶部未看过", "Click top tab Unseen"),
            ).element
            Unseen.click()
            self.driver.random_wait(2)

            collapse = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("收起")'),
                ],
                timeout=5,
                intent=("点击收起", "Click collapse"),
            ).element
            collapse.click()
            self.driver.random_wait(1)

        return True


    def _scan_feed(self) -> List[Tuple[object, str]]:
        """扫描搜索结果页，返回 (条目元素, 标题) 列表。

        定位器参考: xhs_ces_nurturing.py _open_random_feed_item()
        """
        with self.driver.step("扫描搜索结果页", "Scanning search results"):
            feed_view = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.RecyclerView'),
                ],
                timeout=5,
                intent=("检测笔记列表", "Detect note list"),
            ).element
            if not feed_view:
                return []

            feed_items = feed_view.find_elements(
                AppiumBy.XPATH, '//android.widget.RelativeLayout'
            )

            candidates = []
            for item in feed_items:
                try:
                    has_img = item.find_elements(AppiumBy.XPATH, './/android.widget.ImageView')
                    has_txt = item.find_elements(AppiumBy.XPATH, './/android.widget.TextView')
                    if not (has_img and has_txt and has_txt[0].text):
                        continue
                    title_elem = has_txt[0]
                    title = title_elem.text
                    if title in self.handled_titles:
                        continue
                    # 标题元素纵向位置过高（贴近顶部搜索/筛选栏）时点击会误触顶部，跳过
                    if title_elem.location.get('y', 0) < self.MIN_NOTE_TITLE_Y:
                        continue
                    candidates.append((title_elem, title))
                except Exception:
                    continue

            logger.info("列表共 {} 条，可选 {} 条",
                        "Feed has {} items, {} selectable", len(feed_items), len(candidates))
            self.driver.random_wait(2)

        return candidates


    def _pick_note(self, candidates: List[Tuple[object, str]]) -> bool:
        """随机点开一篇候选笔记。"""
        with self.driver.step("选择并点击笔记", "Pick and tap note"):
            title_elem, title = random.choice(candidates)
            logger.info("选中笔记: '{}'", "Selected note: '{}'", title)
            try:
                # 用 ADB input tap 注入点击（绕过不稳定的 W3C Actions），
                # 点击标题元素中心，jitter=5 做拟人化抖动避免固定坐标被风控
                self.driver.tap_element(title_elem, jitter=5)
            except Exception as e:
                logger.warning("点击笔记失败: {}", "Click note failed: {}", e)
                return False
            self.handled_titles.add(title)
            self.driver.random_wait(3)

        return True


    def _read_note(self) -> str:
        """读取笔记正文（作为生成回复的参考上下文），读不到返回空串。

        正文仅作参考上下文，不作为关键元素（critical=False）：
        视频笔记没有图文详情正文布局，定位失败时应降级为空串而非抛异常中断流程。
        """
        with self.driver.step("读取笔记内容", "Read note content"):
            nick_name_ele = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.xingin.xhs:id/nickNameTV"]'),
                ],
                timeout=5,
                intent=("查找昵称", "Find nick name"),
            ).element
            if nick_name_ele:
                nick_name = nick_name_ele.text
                logger.info("昵称: {}", "Nick name: {}", nick_name)

            content_view = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.FrameLayout[@resource-id="android:id/content"]/android.widget.FrameLayout[1]/android.widget.RelativeLayout/android.view.ViewGroup/android.widget.LinearLayout'),
                ],
                timeout=5,
                intent=("查找正文区域", "Find content view"),
            ).element

            if not content_view:
                logger.info("未找到图文正文区域（可能为视频笔记），跳过正文读取",
                            "Article content view not found (maybe video note), skip reading")
                return ""

            text_views = content_view.find_elements(
                AppiumBy.CLASS_NAME, "android.widget.TextView"
            )
            parts = []
            for tv in text_views:
                logger.info("文本: {}", "Text: {}", tv.text)
                if len(parts) > 5:
                    break
                try:
                    text = tv.text
                    if text and text not in ('关注', '猜你想搜', '赞', '评论', '收藏', '分享', '更多', '喜欢'):
                        parts.append(text)
                except Exception:
                    continue

            note_text = "\n".join(parts)

        if len(note_text.strip()) < 10:
            logger.warning("笔记正文过短，仅用评论作为上下文",
                           "Note text too short, use comments as context only")
            return ""

        logger.info("笔记正文前 100 字: {}", "Note content preview: {}", note_text[:100])
        return note_text


    # ----------------------------------------------------------------
    #  评论区：采集 → 分析 → 楼中楼回复
    # ----------------------------------------------------------------
    def _scroll_to_comment_section(self):
        """图文笔记滚动到评论区。

        参考: xhs_nested_comment.py _scroll_to_comment_section()
        """
        with self.driver.step("滚动到评论区域", "Scroll to comment section"):
            keywords = ["评论", "说出你的想法"]
            keyword_conditions = " or ".join(
                [f"contains(@text, '{kw}')" for kw in keywords]
            )

            for _ in range(10):
                if self.driver.expired:
                    break
                elem = self.driver.find_element(
                    locators=[(AppiumBy.XPATH,
                               f'//android.widget.TextView[({keyword_conditions})]')],
                    timeout=3,
                    intent=("查找评论区域", "Find comment section"),
                ).element
                if elem:
                    self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                    return
                self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                self.driver.random_wait(1)


    def _try_expand_replies(self, comment_view):
        """尝试展开楼中楼回复。

        参考: xhs_nested_comment.py _try_expand_replies()
        """
        with self.driver.step("尝试展开回复", "Try expand replies"):
            for locator in [
                '//android.widget.TextView[contains(@text,"展开")]',
                '//android.widget.Button[contains(@text,"展开")]',
            ]:
                try:
                    expand = comment_view.find_element(AppiumBy.XPATH, locator)
                    expand.click()
                    logger.info("已展开回复", "Expanded replies")
                    self.driver.random_wait(2)
                    return
                except Exception:
                    continue


    def _enter_comment_section(self) -> Optional[bool]:
        """进入评论区，返回是否为视频笔记；无法进入时返回 None。

        视频：点击评论按钮唤起评论面板；图文：滚动到评论区域。
        参考: xhs_nested_comment.py _leave_comment / _process_video_comments。
        """
        is_video = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]'),
            ],
            timeout=2,
            intent=("检测视频页面", "Detect video page"),
        ).element

        if is_video:
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"评论")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().className("android.widget.Button").descriptionContains("评论")'),
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
            ).element
            if not comment_btn:
                logger.warning("视频页找不到评论按钮", "Comment button not found on video page")
                return None
            comment_btn.click()
            self.driver.random_wait(2)
            return True

        self._scroll_to_comment_section()
        return False


    def _find_comment_list(self):
        """定位评论列表 RecyclerView（取最后一个，评论区在最上层）。"""
        views = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '(//androidx.recyclerview.widget.RecyclerView)[1]'),
            ],
            timeout=5,
            intent=("查找评论列表", "Find comment list"),
        ).elements
        return views[-1] if views else None


    def _collect_visible_comments(self, seen: set) -> List[Tuple[object, str]]:
        """采集当前屏可见评论，返回 (文本元素, 文本) 列表。

        - 先尝试展开楼中楼，展开后重新定位避免 stale element
        - 通过 seen 跨屏去重，避免重复分析同一条评论
        """
        comment_view = self._find_comment_list()
        if not comment_view:
            logger.warning("找不到评论列表", "Comment list not found")
            return []

        self._try_expand_replies(comment_view)

        # 展开后重新获取，避免 stale element
        comment_view = self._find_comment_list()
        if not comment_view:
            return []

        comments: List[Tuple[object, str]] = []
        screen_h = self.driver.screen_height or 1
        occluded_y = screen_h * (1 - self.BOTTOM_OCCLUDED_RATIO)
        for item in comment_view.find_elements(AppiumBy.XPATH, "./*"):
            if self.driver.expired:
                break
            try:
                for tv in item.find_elements(AppiumBy.CLASS_NAME, "android.widget.TextView"):
                    text = (tv.text or "").strip()
                    if (not self._is_valid_comment(text)
                            or text in seen
                            or text in self.generated_replies):
                        continue
                    # 跳过落在底部交互栏遮挡区的评论：文本被裁切、点击会误触底栏。
                    # 不加入 seen，下滑后该评论完整可见时仍可被重新采集。
                    loc = tv.location
                    size = tv.size or {}
                    center_y = loc.get('y', 0) + size.get('height', 0) / 2
                    if center_y > occluded_y:
                        continue
                    seen.add(text)
                    comments.append((tv, text))
            except Exception:
                continue

        logger.info("本屏采集到 {} 条新评论", "Collected {} new comments on this screen", len(comments))
        return comments


    def _scroll_comment_list(self, is_video: bool):
        """在评论列表内向下滚动一屏。

        视频评论区用小幅 scroll_from_to，图文评论区用 smart_swipe。
        参考: xhs_nested_comment.py _process_video_comments / _process_article_comments。
        """
        if is_video:
            self.driver.scroll_from_to(
                start_x_ratio=0.5, start_y_ratio=0.8, end_x_ratio=0.5, end_y_ratio=0.6,
            )
        else:
            self.driver.smart_swipe(direction='UP', degree='SMALL')
        self.driver.random_wait(1)


    def _check_reached_bottom(self) -> bool:
        """检查评论区是否已到底。

        参考: xhs_nested_comment.py _check_reached_bottom()。
        """
        bottom = self.driver.find_element(
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("到底")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("被折叠的评论")'),
            ],
            timeout=2,
            intent=("检查是否到底", "Check if reached bottom"),
        ).element
        return bottom is not None


    def _mine_note_comments(self, keyword: str, note_text: str) -> bool:
        """进入评论区并逐屏滚动扫描，对有价值评论楼中楼回复。

        - 单屏采集 → AI 逐条判定 → 命中则生成并回复
        - 每篇最多回复 max_replies_per_note 条（0=不限制），达上限或到底则结束
        - 本屏未满足则向下滚动，滚动若干次后检测是否到底
        返回是否至少成功发送了一条二级回复。

        参考: xhs_nested_comment.py _process_video_comments / _process_article_comments。
        """
        # 未配置评论行为目标：不进入评论区，仅停留在笔记浏览
        if not self.comment_enabled:
            logger.debug("未配置 comment_goal，跳过评论区", "No comment_goal, skip comment section")
            return False

        with self.driver.step("扫描评论区并挖掘线索", "Scan comments and mine leads"):
            is_video = self._enter_comment_section()
            if is_video is None:
                return False

            # 差异化历史仅在当前浏览笔记内有效：换笔记后清零重新记录
            self.reply_history = []

            limit = self.max_replies_per_note
            replied = 0
            # 冷却计数：>0 时先跳过该评论，回复成功后置为随机间隔
            cooldown = 0
            seen: set = set()
            scroll_count = 0
            while True:
                if self.driver.expired:
                    break
                comments = self._collect_visible_comments(seen)
                if not comments:
                    logger.info("本文章没有可见评论", "No visible comments on this note page")
                    break

                # AI Agent 的判断

                for target_element, target_text in self._iter_valuable_comments(comments, keyword):
                    if limit > 0 and replied >= limit:
                        break
                    self.total_valuable += 1
                    # 回复后冷却：跳过接下来随机 2~3 条评论，再进行下一次回复
                    if cooldown > 0:
                        cooldown -= 1
                        continue
                    comment = self._generate_comment(target_text, note_text, keyword)
                    # 配图：基于回复内容生成表情包并推送到设备相册（失败则仅发文本）
                    attach_image = bool(comment) and self._prepare_meme_image(comment)
                    if comment and self._reply_to_comment(target_element, target_text, comment, attach_image):
                        self.total_commented += 1
                        replied += 1
                        # 我们自己发过的回复标记下来：采集评论时过滤，避免再次判定 & 回复
                        self.generated_replies.add(comment)
                        # 记录历史 (目标评论, 我们的回复)：给 _generate_comment 提供差异化参考
                        self.reply_history.append((target_text, comment))
                        if len(self.reply_history) > self.reply_history_max:
                            self.reply_history = self.reply_history[-self.reply_history_max:]
                        # 设定下一次回复前的冷却条数
                        cooldown = random.randint(self.reply_gap_min, self.reply_gap_max)

                if limit > 0 and replied >= limit:
                    logger.info("已达到每篇最大回复数 {}", "Reached max replies per note {}", limit)
                    break

                self._scroll_comment_list(is_video)
                scroll_count += 1

                if scroll_count > 3 and self._check_reached_bottom():
                    logger.info("评论已到底", "Reached comment bottom")
                    break

        return replied > 0


    @staticmethod
    def _is_valid_comment(text: str) -> bool:
        """过滤昵称、点赞数、时间、操作按钮等噪声文本。"""
        if len(text) < 8 or text.isdigit():
            return False
        noise = ('展开', '回复', '作者', '分钟前', '群聊', '猜你想搜', '猜你喜欢', '小时前', '天前', '昨天', '刚刚')
        return not any(word in text for word in noise)


    @staticmethod
    def _escape_xpath_string(text: str) -> str:
        """XPath @text 字符串转义：双引号 → &quot;，单引号 → &apos;。"""
        return text.replace('"', '&quot;').replace("'", "&apos;")


    def _iter_valuable_comments(self, comments: List[Tuple[object, str]], keyword: str):
        """逐条分析当前屏评论，惰性产出判定为有价值的 (元素, 文本)。

        采用生成器：命中一条即可回复，达到每篇上限时外层会停止迭代，
        避免对整屏评论做多余的 AI 判定。
        """
        if not comments:
            return

        with self.driver.step("AI 分析已有评论", "AI analyze existing comments"):
            for element, text in comments:
                if self.driver.expired:
                    break
                decision = self.persona_agent.judge_relevance(
                    tweet_text=text,
                    keywords=[keyword],
                )
                self.total_judged += 1

                if decision and decision.interested:
                    logger.info("评论命中,但有可能会跳过: {} | 理由: {}",
                                "Comment hit: {} | reason: {}", text[:50], decision.reason)
                    yield element, text
                else:
                    logger.debug("跳过评论（{}）: {}", "Skipped comment ({}): {}",
                                 decision.reason if decision else "无判定", text[:50])


    def _generate_comment(self, target_text: str, note_text: str, keyword: str) -> Optional[str]:
        """针对目标评论生成二级回复，笔记正文 + 本篇内历史回复作为参考上下文。

        走 PersonaAgent.generate_comment 的二级回复模式（target_comment）：
        帖子正文降为背景参考，读不到（如视频笔记）也照常生成；
        若需对笔记本身发一级评论，同一接口只传 post_content_text 即可。

        历史回复（仅当前浏览笔记内记录，换笔记清零）的作用：让 LLM 看到自己
        之前发过什么，新回复要差异化——不是连续对话，只是为了避免每次回复
        都差不多、内容重复。回复目的由 PersonaAgent 的 comment_goal 身份注入，
        此处不再重复附带。
        """
        with self.driver.step("AI 生成评论", "AI generate comment"):
            history_block = ""
            if self.reply_history:
                lines = []
                for idx, (target, ours) in enumerate(self.reply_history, 1):
                    lines.append(f"[{idx}] 对方评论: {target[:100]}\n    我的回复: {ours}")
                history_block = (
                        "\n\n你在当前笔记里已经发过的回复如下。它们只用来提醒你别重复，"
                        "新回复不要引用、提及或模仿这些旧回复：\n"
                        + "\n".join(lines)
                )

            comment = self.persona_agent.generate_comment(
                post_content_text=note_text[:200],
                target_comment=target_text,
                extra_context=(
                        "这条评论来自关键词「%s」下的笔记。" % keyword + history_block
                ),
            )

        if not comment:
            logger.warning("评论生成失败，跳过", "Comment generation failed, skipping")
            return None

        logger.info("生成回复: {}", "Generated reply: {}", comment)
        return comment


    def _prepare_meme_image(self, comment: str) -> bool:
        """基于回复内容生成表情包，推送到设备相册并刷新媒体库。

        返回是否成功备好配图（失败则本次仅发文本，不阻断回复）。
        """
        if not (self.enable_meme and self.image_agent and self.image_agent.available):
            return False
        # 随机概率闸门：即便开启配图，也只对部分回复附图，更像真人、省成本
        if random.randint(1, 100) > self.meme_prob:
            logger.debug("本次按概率跳过配图（{}%）", "Skip meme by probability ({}%)", self.meme_prob)
            return False
        with self.driver.step("生成配图表情包", "Generate meme image"):
            prompt = self.image_agent.meme_prompt(comment) or (
                "a friendly cartoon reaction mascot, sticker, clean background, no text, no words"
            )
            local_path = self.image_agent.generate_to_file(prompt)
            if not local_path:
                logger.info("表情包生成失败，本次仅发文本", "Meme generation failed, send text only")
                return False
            try:
                remote = self.driver.device.push_media(local_path, f"/sdcard/{self.meme_folder}")
            finally:
                try:
                    os.remove(local_path)
                except OSError:
                    pass
            if not remote:
                logger.info("表情包推送到设备失败，本次仅发文本", "Meme push failed, send text only")
                return False
            logger.info("配图已就绪: {}", "Meme ready: {}", remote)
        return True


    def _attach_comment_image(self) -> bool:
        """在评论输入面板选择相册里最新一张图（刚推送的表情包）。

        定位器参考: xhs_note_and_video_comment.py 图片评论逻辑；
        楼中楼与图文/视频面板布局可能不同，全程 best-effort，找不到即跳过附图。
        """
        with self.driver.step("选择配图", "Attach comment image"):
            image_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '(//android.widget.ImageView)[2]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="图片"]'),
                ],
                timeout=3,
                intent=("点击图片按钮", "Click image button"),
                critical=False,
            ).element
            if not image_btn:
                logger.info("未找到配图入口，跳过附图", "Image button not found, skip attach")
                return False
            image_btn.click()
            self.driver.random_wait(2)

            all_btn = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("全部")')],
                timeout=3, intent=("选择全部", "Select all"), critical=False,
            ).element
            if all_btn:
                all_btn.click()
                self.driver.random_wait(2)

            folder_btn = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.meme_folder}")')],
                timeout=3, intent=("选择相册文件夹", "Select folder"), critical=False,
            ).element
            if folder_btn:
                folder_btn.click()
                self.driver.random_wait(2)

            first_image = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '(//android.widget.FrameLayout[@resource-id="com.xingin.xhs:id/0_resource_name_obfuscated"])[4]'),
                ],
                timeout=3, intent=("选择第一张图片", "Select first image"), critical=False,
            ).element
            if first_image:
                first_image.click()
                self.driver.random_wait(2)

            completion_btn = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"完成")]')],
                timeout=3, intent=("点击完成", "Click done"), critical=False,
            ).element
            if completion_btn:
                completion_btn.click()
                self.driver.random_wait(2)
        return True


    def _reply_to_comment(self, target_element, target_text: str, comment: str,
                          attach_image: bool = False) -> bool:
        """点击目标评论进入楼中楼，输入并发送二级回复（可选附图）。

        参考: xhs_nested_comment.py _scan_and_reply()
        """
        with self.driver.step(f"楼中楼回复: {comment[:30]}...", f"Reply in thread: {comment[:30]}..."):
            tapped = True
            try:
                # target_element.click()
                self.driver.tap_element(target_element, position=(1, 0))
            except Exception:
                tapped = False

            # AI 判定耗时较长，元素可能已失效，按文本重新定位
            if not tapped:
                escaped_text = self._escape_xpath_string(target_text)
                tv = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, f'//android.widget.TextView[@text="{escaped_text}"]'),
                    ],
                    timeout=3,
                    intent=("重新定位目标评论", "Re-locate target comment"),
                ).element
                if not tv:
                    logger.warning("目标评论已不可见", "Target comment is no longer visible")
                    return False
                self.driver.tap_element(tv, position=(1, 0))

            self.driver.random_wait(2)

            input_box = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText'),
                ],
                timeout=5,
                intent=("查找回复输入框", "Find reply input"),
            ).element
            if not input_box:
                # if self.driver.smart_find(
                #         locators=[
                #             (AppiumBy.XPATH, "//android.widget.ImageView[@content-desc='个人页头图']"),
                #         ],
                #         timeout=5,
                #         intent=("查找个人页头图", "Find profile header"),
                # ):
                self.driver.press_keycode(AndroidKey.BACK)
                logger.warning("未找到回复输入框", "Reply input not found")
                return False

            input_box.send_keys(comment)
            self.driver.random_wait(1)

            # 配图：从相册选一张刚推送的表情包附加到回复（best-effort，失败仅发文本）
            if attach_image:
                self._attach_comment_image()

            send_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="发送"]'),
                ],
                timeout=5,
                intent=("点击发送", "Click send"),
            ).element
            if not send_btn:
                logger.warning("找不到发送按钮", "Send button not found")
                return False

            send_btn.click()
            logger.info("二级评论已发送", "Nested reply sent")
            self.driver.random_wait(5)

            logger.info("命中目标评论{}", "Hit target comment {}", target_text[:50])
            try:
                screenshot_b64 = self.driver.take_screenshot()
            except Exception as e:
                logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                screenshot_b64 = ""
            self.driver.record(("提交评论", "submitting comment"),
                               subject=target_text[:40].strip(),
                               result=("已发送楼中楼回复", "Nested reply sent"),
                               evidence=(f"评论_{comment}", screenshot_b64))

        return True


    def _back_to_list(self):
        """返回搜索结果列表。

        参考: xhs_ces_nurturing.py 返回列表逻辑。
        注意：笔记页的评论区同样是 RecyclerView，不能用 RecyclerView 判断是否已返回，
        只有搜索结果页才有 ViewPager 容器；一次 BACK 可能只是收起键盘或关闭弹窗。
        """
        with self.driver.step("返回搜索列表", "Back to search list"):
            for _ in range(3):
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2)

                if self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//androidx.viewpager.widget.ViewPager'),
                        ],
                        timeout=3,
                        intent=("检查是否返回搜索结果页", "Check if back to search results"),
                ).element:
                    return

            logger.warning("多次返回仍未回到搜索列表", "Failed to return to search list")


# ================================================================
#  程序入口
# ================================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XHSSmartNurturingParams)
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

    driver = Driver(
        device=device,
        appium_url=args.appium_url,
        job_id=args.job_id,
        desired_caps=desired_caps,
        app_name=Platform.XHS.app_name,
        app_version="1.0.0",
        task_name=register_task_name("小红书智能养号", "XHS Smart Nurturing"),
    )

    nurturing = XHSSmartNurturing(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(task_func=nurturing.run_flow)
