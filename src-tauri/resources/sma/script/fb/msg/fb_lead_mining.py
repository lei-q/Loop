# -*- coding: utf-8 -*-
"""Facebook 线索挖掘（Post/Reels 链接 → 评论区）

业务背景：给定一组 Facebook 帖子/视频链接，逐个打开并扫描评论区，用 AI 逐条
判定哪些评论是有价值的潜在客户，命中则生成回复并按概率附一张表情包，进行二级回复。

（注：Facebook 关键词搜索大多命中 Reels 视频，评论区质量差，故改为直接吃 Post 链接，
 逐条扫描链接下的评论。链接打开 + Post/Reels 识别 + 开评论区参考 fb_comment.py /
 fb_commit_user_collect.py。）

本脚本整合三处已有能力：
    - 链接打开（browser.open_url_in_app）+ Post/Reels 识别 / 点赞 / 打开评论区   ← fb_comment.py + fb_commit_user_collect.py
    - 逐屏采集评论（跨屏去重）           ← fb_commit_user_collect.py
    - AI 判定 + 生成回复 + 配图表情包 + 去重/冷却/差异化  ← xhs_smart_nurturing.py

流程（顺序执行）：
    for 链接:
        _open_link()              通过 ADB VIEW intent 打开链接
        _process_link()           读正文 → 识别类型 → 点赞 → 打开评论区 → 挖掘：
          _mine_posts_comments()  逐屏采集评论 → AI 判定 → 命中则二级回复：
            _collect_visible_comments()  采集当前屏评论（跨屏去重）
            _iter_valuable_comments()    AI 逐条分析评论 → 命中则回复
            _generate_comment()          AI 生成回复（PersonaAgent 二级回复模式，传 target_comment）
            _prepare_meme_image()        基于回复生图→下载→adb push 到 /sdcard/<folder>→刷新媒体
            _reply_to_comment()          二级回复：点 Reply→输入文本→选图（_attach_comment_image）→发送
            _scroll_comment_list()       未满每篇上限则下滑，到底则结束
        _close_and_back()         关闭评论区并返回，换下一条链接

复用现有 Agent：
    - PersonaAgent.judge_relevance()   → 价值判定
    - PersonaAgent.generate_comment()  → 评论生成
    - ImageGenAgent.meme_prompt()/generate_to_file() → 评论配图（表情包）

业务设定（命令行可覆盖，为空用内置默认）：
    persona       人设设定         → 影响回复的语言风格
    comment_goal  评论行为目标设定 → 影响有价值评论的判定标准与回复目的
    lead_topic    线索主题         → 作为 AI 相关性判定的关键词，为空回退 comment_goal

配图参数（命令行可覆盖）：
    meme_prob     配图概率（0~100）→ 每条回复随机按概率生图附图，生图失败自动降级为纯文本
    meme_folder   表情包推送到设备的相册目录名（/sdcard/<folder>）

数量上限 max_replies_per_post 不暴露为命令行参数，每次运行在硬编码区间内随机
生成，兼做拟人化风控规避。

说明：Facebook 的二级回复入口与相册选图面板布局随版本变化较大，相关方法采用
「多定位器回退 + best-effort」策略：任一步找不到即安全跳过（降级为纯文本或不附图），
不阻断主流程，可按真机 UI 微调定位器。
"""
import os
import random
import sys
import time
from dataclasses import dataclass, field
from typing import List, Optional, Tuple

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline,
)
from sma_autoui.driver import Driver, Device
from sma_autoui.engine import TaskRunner
from sma_autoui.platform.fb import FacebookLoginChecker
from sma_autoui.ai import PersonaAgent, ImageGenAgent


# ================================================================
#  业务参数 DataClass（命令行参数自动注册）
# ================================================================
@dataclass
class FBLeadMiningParams(BaseScriptArgs):
    """Facebook 线索挖掘脚本业务参数"""
    target_url_list: str = field(
        default="",
        metadata={"help": "目标 Post/Reels 链接（多个换行分隔）", "required": True},
    )
    persona: str = field(
        default="",
        metadata={
            "help": "人设设定：影响回复的语言风格，如：重度使用 AI 工具的开发者，语气随意具体；为空用内置 AI 老用户人设"},
    )
    comment_goal: str = field(
        default="",
        metadata={"help": "评论行为目标设定：影响有价值评论判定与回复目的，为空用内置转化目标"},
    )
    lead_topic: str = field(
        default="",
        metadata={"help": "线索主题（作为 AI 相关性判定的关键词，如 'Claude API 封号'）；为空回退 comment_goal"},
    )
    meme_prob: int = field(
        default=40,
        metadata={"help": "配图概率（0~100）：每条回复随机按此百分比决定是否生图附图（0=完全不配图、100=每条都配）；生图失败自动降级为纯文本"},
    )
    meme_folder: str = field(
        default="Movies",
        metadata={"help": "表情包推送到设备的相册目录名（/sdcard/<folder>），需与 App 选图面板里的文件夹名一致"},
    )


class FBLeadMining:
    """Facebook 线索挖掘业务类（Post 链接 → 评论区逐条挖掘）。"""

    PARAMS_CLASS = FBLeadMiningParams
    LOGIN_CHECKER_CLASS = FacebookLoginChecker

    FACEBOOK_PACKAGE = "com.facebook.katana"

    # 单条评论区滚动扫描的最大屏数（防无限滚动）
    MAX_SCROLL_SCREENS = 8

    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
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

        # 业务设定：命令行优先，为空用内置默认
        self.persona = self.params.persona
        self.comment_goal = self.params.comment_goal
        # 相关性判定关键词：lead_topic 优先，回退 comment_goal
        self.lead_topic = (self.params.lead_topic or self.comment_goal or "").strip()

        # 目标链接列表（Post / Reels，换行分隔）
        self.target_urls = parse_multiline(self.params.target_url_list)

        # 每篇最多回复条数不暴露为命令行参数：每次运行随机，拟人化风控规避
        self.max_replies_per_post = random.randint(2, 5)

        # comment_goal 作为评论行为目标：同时影响有价值评论的判定标准与回复生成身份
        self.persona_agent = PersonaAgent(
            persona=self.persona, comment_goal=self.comment_goal,
        )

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

        # ---- 评论去重 + 差异化历史 ----
        # 我们自己生成并发送过的回复文本：采集评论时过滤掉，避免再次被 AI 判定 & 回复
        self.generated_replies: set = set()
        # 已回复历史 (目标评论, 我们的回复)：给 _generate_comment 提供参考，让新回复差异化；
        # 仅在当前浏览帖子内有效，换帖子时由 _mine_posts_comments 清零重记
        self.reply_history: List[Tuple[str, str]] = []
        self.reply_history_max = 10  # 历史只保留最近 10 条，避免 prompt 过长
        # 回复冷却间隔（条）：成功回复后随机跳过 min~max 条评论再回复，避免逐条连回更像人工
        self.reply_gap_min = 2
        self.reply_gap_max = 3

    # ----------------------------------------------------------------
    #  主流程
    # ----------------------------------------------------------------
    def run_flow(self):
        """主业务流：遍历链接列表，逐个打开并挖掘评论区。"""
        if self.login_checker:
            self.login_checker.ensure_logged_in()

        urls = [u.strip() for u in self.target_urls if u and u.strip()]
        if not urls:
            logger.error("无有效链接，结束", "No valid URLs, exit")
            return

        logger.info("Facebook 线索挖掘启动: job_id={}, 链接数={}, 回复上限={}/篇, 主题={}",
                    "FB lead mining: job_id={}, {} urls, {} replies/post, topic={}",
                    self.job_id, len(urls), self.max_replies_per_post or "∞",
                    self.lead_topic or "(默认)")

        self.driver.record(("开始挖掘", "starting mining"),
                           subject=(f"{len(urls)} 个目标作品", f"{len(urls)} target posts"),
                           result=("已进入线索挖掘流程", "Lead mining flow started"))

        logger.info("人设: {}", "Persona: {}", self.persona)
        logger.info("评论目标: {}", "Comment goal: {}", self.comment_goal)

        start_time = time.time()

        for idx, url in enumerate(urls):
            logger.info("[链接{}/{}] 处理: {}", "[URL {}/{}] Process: {}",
                        idx + 1, len(urls), url[:80])
            self.total_scanned += 1
            try:
                if not self._process_link(url):
                    self.total_skipped += 1
            except Exception as e:
                logger.error("处理链接出错: {}", "Error processing link: {}", e)
                self.driver.record(("处理作品", "processing post"), subject=url,
                                   result=(f"处理失败：{e}", f"Failed: {e}"))
                self.total_skipped += 1
            finally:
                self._close_and_back()

        elapsed = int(time.time() - start_time)
        logger.info("线索挖掘完成: 链接={}, 评论判定={}, 评论命中={}, 回复发送={}, 跳过={}, 耗时={}s",
                    "Lead mining done: url={}, comment judge={}, hit={}, reply={}, skip={}, {}s",
                    len(urls), self.total_judged,
                    self.total_valuable, self.total_commented,
                    self.total_skipped, elapsed)
        self.driver.record(("完成挖掘", "finishing mining"),
                           result=(f"判定 {self.total_judged} 条评论，回复 {self.total_commented} 条",
                                   f"Judged {self.total_judged} comments, "
                                   f"replied to {self.total_commented}"))

    def _open_link(self, url: str):
        """通过 ADB VIEW intent 打开链接（直接指定 Facebook App，避免选择弹窗）。"""
        with self.driver.step("打开链接", "Open link"):
            logger.info("打开链接: {}", "Opening link: {}", url)
            self.driver.browser.open_url_in_app(url, self.FACEBOOK_PACKAGE, 20)

    def _process_link(self, url: str) -> bool:
        """处理单个链接：读正文 → 识别类型 → 点赞 → 打开评论区 → 挖掘回复。

        返回是否至少成功发送了一条回复。
        """
        self._open_link(url)

        # 读正文（仅作参考上下文，读不到降级为空串）
        post_text = self._read_post()

        # 识别类型 → 点赞 → 按类型打开评论区（参考 fb_comment.py）
        page_type = self._detect_page_type()
        if page_type == "Post":
            self.driver.smart_swipe(direction='UP', degree='SMALL', duration=300)
            self.driver.random_wait(2, 3)
        self._like_post()
        if page_type == "Post":
            self._open_post_comments()
        elif page_type == "Reels":
            self._open_reels_comments()

        # 挖掘并回复
        return self._mine_posts_comments(post_text)

    def _close_and_back(self):
        """关闭评论区并退出帖子（BACK×2），准备下一条链接。"""
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(1, 3)
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(2, 3)

    # ----------------------------------------------------------------
    #  读取正文（best-effort，仅作生成回复的参考上下文）
    # ----------------------------------------------------------------
    def _read_post(self) -> str:
        """读取帖子可读文本（作为生成回复的参考上下文），读不到返回空串。

        Facebook 帖子布局多变（纯图/视频/转发），正文仅作参考上下文，
        定位失败或文本过短时应降级为空串而非中断流程。
        """
        with self.driver.step("读取帖子内容", "Read post content"):
            text_views = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.TextView'),
                ],
                timeout=5,
                intent=("查找文本区域", "Find text views"),
                critical=False,
            ).elements

            parts = []
            for tv in text_views:
                if len(parts) > 5:
                    break
                try:
                    text = (tv.text or "").strip()
                except Exception:
                    continue
                if text and len(text) >= 10:
                    parts.append(text)

            post_text = "\n".join(parts)

        if len(post_text.strip()) < 10:
            logger.warning("帖子文本过短，仅用评论作为上下文",
                           "Post text too short, use comments as context only")
            return ""

        logger.info("帖子文本前 100 字: {}", "Post content preview: {}", post_text[:100])
        return post_text

    # ----------------------------------------------------------------
    #  类型识别 / 点赞 / 打开评论区（参考 fb_comment.py + fb_commit_user_collect.py）
    # ----------------------------------------------------------------
    def _is_post_page(self) -> bool:
        elem = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@text,"From your")]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("From your messages.")'),
            ],
            timeout=5, intent=("检测 Post 页面", "Detect Post page"), critical=False,
        ).element
        return elem is not None

    def _is_reels_page(self) -> bool:
        btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Reels tab details"]'),
                (AppiumBy.XPATH, '//*[@content-desc="Reel details"]'),
            ],
            timeout=5, intent=("检测 Reels 页面", "Detect Reels page"), critical=False,
        ).element
        return btn is not None

    def _detect_page_type(self) -> str:
        with self.driver.step("识别链接类型", "Detect link type"):
            if self._is_post_page():
                logger.info("检测到 Post 页面", "Detected Post page")
                return "Post"
            if self._is_reels_page():
                logger.info("检测到 Reels 页面", "Detected Reels page")
                return "Reels"
            logger.warning("无法识别链接类型，直接尝试评论区",
                           "Unknown link type, try comments directly")
            return "Unknown"

    def _like_post(self):
        like_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc, "Like")]'),
            ],
            timeout=5, intent=("点赞", "Like"), critical=False,
        ).element
        if like_btn:
            like_btn.click()
            logger.info("已点赞", "Liked")
            self.driver.random_wait(1, 2)

    def _open_post_comments(self):
        with self.driver.step("打开 Post 评论区", "Open Post comments"):
            for _ in range(2):
                self.driver.scroll_from_to(0.5, 0.8, 0.5, 0.5, duration=400)
                self.driver.random_wait(3)
                comment_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Comments")]'),
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Comment")]'),
                    ],
                    timeout=8, intent=("点击评论按钮", "Click comment button"), critical=False,
                ).element
                if comment_btn:
                    comment_btn.click()
                    self.driver.random_wait(6)
                    return
            logger.warning("未找到 Post 评论按钮", "Post comment button not found")

    def _open_reels_comments(self):
        with self.driver.step("打开 Reels 评论区", "Open Reels comments"):
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comments")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comment")]'),
                ],
                timeout=8, intent=("点击评论按钮", "Click comment button"), critical=False,
            ).element
            if comment_btn:
                comment_btn.click()
                self.driver.random_wait(6)

    # ----------------------------------------------------------------
    #  评论区：采集 → 分析 → 二级回复
    # ----------------------------------------------------------------
    def _mine_posts_comments(self, post_text: str) -> bool:
        """逐屏滚动扫描评论区，对有价值评论二级回复。

        - 单屏采集 → AI 逐条判定 → 命中则生成并回复
        - 每篇最多回复 max_replies_per_post 条，达上限或到底则结束
        - 本屏未满足则向下滚动，滚动若干次后检测是否到底
        返回是否至少成功发送了一条回复。
        """
        with self.driver.step("扫描评论区并挖掘线索", "Scan comments and mine leads"):
            # 差异化历史仅在当前浏览帖子内有效：换帖子后清零重新记录
            self.reply_history = []

            limit = self.max_replies_per_post
            replied = 0
            # 冷却计数：>0 时先跳过该评论，回复成功后置为随机间隔
            cooldown = 0
            seen: set = set()
            scroll_count = 0
            while True:
                comments = self._collect_visible_comments(seen)
                if not comments:
                    logger.info("本帖没有可见评论", "No visible comments on this post")
                    break

                # AI Agent 的判断
                for target_element, target_text in self._iter_valuable_comments(comments):
                    if limit > 0 and replied >= limit:
                        break
                    self.total_valuable += 1
                    # 回复后冷却：跳过接下来随机 2~3 条评论，再进行下一次回复
                    if cooldown > 0:
                        cooldown -= 1
                        continue
                    comment = self._generate_comment(target_text, post_text)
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
                    logger.info("已达到每篇最大回复数 {}", "Reached max replies per post {}", limit)
                    break

                scroll_count += 1
                if scroll_count >= self.MAX_SCROLL_SCREENS:
                    logger.info("达到最大滚动屏数 {}", "Reached max scroll screens {}", self.MAX_SCROLL_SCREENS)
                    break
                if self._check_reached_bottom():
                    logger.info("评论已到底", "Reached comment bottom")
                    break

        return replied > 0

    def _collect_visible_comments(self, seen: set) -> List[Tuple[object, str]]:
        """采集当前屏可见评论，返回 (评论元素, 文本) 列表（跨屏按文本去重）。

        评论文本取自评论 Button 的 content-desc（参考 fb_commit_user_collect.py）。
        """
        comment_groups = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, "//androidx.recyclerview.widget.RecyclerView/android.view.ViewGroup"),
            ],
            timeout=8, intent=("查询评论组", "Find comment groups"), critical=False,
        ).elements
        comments: List[Tuple[object, str]] = []
        for group in comment_groups:
            try:
                buttons = group.find_elements(AppiumBy.CLASS_NAME, "android.widget.Button")
                for btn in buttons:
                    content = (btn.get_attribute("content-desc") or "").strip()
                    if content and self._is_valid_comment(content) and content not in seen \
                            and content not in self.generated_replies:
                        seen.add(content)
                        comments.append((btn, content))
                        break
            except Exception:
                continue

        logger.info("本屏采集到 {} 条新评论", "Collected {} new comments on this screen", len(comments))
        return comments

    def _scroll_comment_list(self):
        """在评论区内向下滚动一屏。"""
        with self.driver.step("滚动评论区", "Scroll comment list"):
            self.driver.scroll_from_to(0.5, 0.8, 0.5, 0.6, duration=300)
            self.driver.random_wait(5)

    def _check_reached_bottom(self) -> bool:
        """滚动一屏并判断是否到底（前后截图相同视为到底）。"""
        before = self.driver.take_screenshot()
        self._scroll_comment_list()
        after = self.driver.take_screenshot()
        return bool(before) and before == after

    @staticmethod
    def _is_valid_comment(text: str) -> bool:
        """过滤 UI 噪声、纯数字、时间戳、互动按钮等无效评论文本。"""
        if not text or len(text) < 8 or text.isdigit():
            return False
        lower = text.lower()
        noise = [
            'like', 'reply', 'share', 'send', 'cancel', 'close', 'see more', 'see all',
            'read more', 'add a comment', 'most relevant', 'view', 'reaction',
            'write a comment', "'s comment", 'downvote', 'tap and hold',
        ]
        if any(k in lower for k in noise):
            return False
        return True

    def _iter_valuable_comments(self, comments: List[Tuple[object, str]]):
        """逐条分析当前屏评论，惰性产出判定为有价值的 (元素, 文本)。

        采用生成器：命中一条即可回复，达到每篇上限时外层会停止迭代，
        避免对整屏评论做多余的 AI 判定。
        """
        if not comments:
            return

        with self.driver.step("AI 分析已有评论", "AI analyze existing comments"):
            for element, text in comments:
                keywords = [self.lead_topic] if self.lead_topic else None
                decision = self.persona_agent.judge_relevance(
                    tweet_text=text,
                    keywords=keywords,
                )
                self.total_judged += 1

                if decision and decision.interested:
                    logger.info("评论命中,但有可能会跳过: {} | 理由: {}",
                                "Comment hit: {} | reason: {}", text[:50], decision.reason)
                    yield element, text
                else:
                    logger.debug("跳过评论（{}）: {}", "Skipped comment ({}): {}",
                                 decision.reason if decision else "无判定", text[:50])

    def _generate_comment(self, target_text: str, post_text: str) -> Optional[str]:
        """针对目标评论生成二级回复，帖子文本 + 本篇内历史回复作为参考上下文。

        走 PersonaAgent.generate_comment 的二级回复模式（target_comment）：
        帖子正文降为背景参考，读不到（如纯图/视频帖）也照常生成。

        历史回复（仅当前浏览帖子内记录，换帖子清零）的作用：让 LLM 看到自己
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
                        "\n\n### 你最近已发送过的回复（新回复不要重复这些内容，要有差异）\n"
                        + "\n".join(lines)
                )

            extra = ""
            if self.lead_topic:
                extra = f"当前主题: {self.lead_topic}"
            comment = self.persona_agent.generate_comment(
                post_content_text=post_text[:200],
                target_comment=target_text,
                extra_context=extra + history_block,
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

    def _open_reply_box(self, target_element) -> bool:
        """尝试进入目标评论的回复输入态：优先点评论行内的 Reply 按钮，回退点评论本身。"""
        # ① 在评论元素所在行（祖先 ViewGroup）内查找 Reply 触发按钮
        try:
            row = target_element.find_element(
                AppiumBy.XPATH, './ancestor::android.view.ViewGroup[1]')
            reply_btn = row.find_elements(
                AppiumBy.XPATH,
                './/*[contains(@content-desc,"Reply") or @text="Reply"]')
            if reply_btn:
                reply_btn[0].click()
                self.driver.random_wait(2)
                return True
        except Exception:
            pass

        # ② 回退：直接点击评论元素唤出回复/详情页
        try:
            self.driver.tap_element(target_element, position=(0.5, 0.5))
            self.driver.random_wait(2)
            return True
        except Exception:
            return False

    def _attach_comment_image(self) -> bool:
        """在回复面板附一张相册图片（刚推送的表情包）。

        Facebook 相册入口与系统选图器布局多变，全程 best-effort，任一步找不到即跳过附图。
        """
        with self.driver.step("选择配图", "Attach comment image"):
            photo_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Photo")]'),
                    (AppiumBy.XPATH, '//*[@content-desc="Photos from camera roll"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="Photo"]'),
                    (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"photo")]'),
                ],
                timeout=3, intent=("点击相册按钮", "Click photo button"), critical=False,
            ).element
            if not photo_btn:
                logger.info("未找到相册入口，跳过附图", "Photo button not found, skip attach")
                return False
            photo_btn.click()
            self.driver.random_wait(3)

            # 选图器：点第一张缩略图（最新推送的表情包通常在最前）
            first = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '(//android.widget.Image)[1]'),
                    (AppiumBy.XPATH, '(//android.widget.ImageView)[1]'),
                    (AppiumBy.XPATH, '(//android.widget.CheckableFrameLayout)[1]'),
                ],
                timeout=3, intent=("选择第一张图片", "Select first image"), critical=False,
            ).element
            if first:
                first.click()
                self.driver.random_wait(2)

            # 确认/下一步（存在则点，不存在视为已附）
            done = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Done"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Done")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Next")]'),
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Done"]'),
                ],
                timeout=3, intent=("确认选图", "Confirm selection"), critical=False,
            ).element
            if done:
                done.click()
                self.driver.random_wait(2)
        return True

    def _reply_to_comment(self, target_element, target_text: str, comment: str,
                          attach_image: bool = False) -> bool:
        """点击目标评论的 Reply 进入回复框，输入并（可选）附图后发送。

        Facebook 二级回复入口随版本变化，采用 best-effort：
        先在目标评论所在评论行内找 Reply 按钮，找不到则回退点击评论元素唤出回复框。
        """
        with self.driver.step(f"二级回复: {comment[:30]}...", f"Reply: {comment[:30]}..."):
            if not self._open_reply_box(target_element):
                logger.warning("未能进入回复框", "Failed to open reply box")
                return False

            input_box = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                    (AppiumBy.XPATH, '//android.widget.EditText'),
                ],
                timeout=5, intent=("定位回复输入框", "Find reply input"), critical=False,
            ).element
            if not input_box:
                logger.warning("未找到回复输入框", "Reply input not found")
                self.driver.press_keycode(AndroidKey.BACK)
                return False

            input_box.send_keys(comment)
            self.driver.random_wait(1)

            # 配图：从相册选一张刚推送的表情包附加到回复（best-effort，失败仅发文本）
            if attach_image:
                self._attach_comment_image()

            send_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Send"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Send")]'),
                ],
                timeout=5, intent=("点击发送", "Click send"), critical=False,
            ).element
            if send_btn:
                send_btn.click()
            else:
                self.driver.press_keycode(AndroidKey.ENTER)

            logger.info("二级评论已发送", "Nested reply sent")
            self.driver.random_wait(5)

            logger.info("命中目标评论{}", "Hit target comment {}", target_text[:50])

            try:
                screenshot_b64 = self.driver.take_screenshot()
            except Exception as e:
                logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                screenshot_b64 = ""
            self.driver.record(("提交二级评论", "submitting nested comment"),
                               subject=comment[:40],
                               result=("已发送回复", "Reply sent"),
                               evidence=(f"评论_{comment[:20]}", screenshot_b64))
            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="lead")
                kr.add(action="lead", comment_text=target_text,
                       keyword=self.lead_topic, result="已采集线索")
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        return True


# ================================================================
#  程序入口
# ================================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FBLeadMiningParams)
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
        task_name=register_task_name("Facebook 评论线索挖掘", "Facebook Lead Mining"),
    )

    mining = FBLeadMining(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(task_func=mining.run_flow)
