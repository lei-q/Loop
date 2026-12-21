"""Reddit 智能养号脚本 - 按人设与目标浏览帖子并生成评论或回复"""

import os
import random
import sys
import time
from dataclasses import dataclass, field
from typing import List, Tuple

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.ai import PersonaAgent
from sma_autoui.common import logger, register_task_name
from sma_autoui.config.script_args import (
    BaseScriptArgs, add_dataclass_arguments, build_params,
)
from sma_autoui.driver import Driver, Device
from sma_autoui.engine import TaskRunner
from sma_autoui.platform import Platform
from sma_autoui.platform.reddit import RedditLoginChecker


# ================================================================
#  业务参数 DataClass（命令行参数自动注册）
# ================================================================
@dataclass
class RedditSmartNurturingParams(BaseScriptArgs):
    """Reddit 智能养号脚本业务参数"""
    run_seconds: int = field(
        default=600,
        metadata={"help": "运行时长（秒），到点后停止（默认 600）"},
    )
    persona: str = field(
        default="",
        metadata={"help": "人设设定：影响回复的语言风格，如：喜欢科技和日常讨论的普通用户，语气自然；为空用内置英文人设"},
    )
    comment_goal: str = field(
        default="",
        metadata={"help": "评论行为目标设定：评论要达成什么目的与方向，为空则仅受人设约束"},
    )
    search_action_prob: int = field(
        default=50,
        metadata={"help": "搜索行为概率（百分比）：命中时进入板块搜索，否则留在 Home 随机浏览"},
    )
    comment_action_prob: int = field(
        default=100,
        metadata={"help": "评论行为概率（百分比）：命中时尝试评论"},
    )
    reply_action_prob: int = field(
        default=10,
        metadata={"help": "回复行为概率（百分比）：命中时尝试回复评论"},
    )
    subreddits: str = field(
        default="",
        metadata={"help": "要浏览的 Reddit 板块（换行或逗号分隔，如 AskReddit,technology）；"
                          "为空时只在 Home 页随机浏览，不进搜索"},
    )
    max_posts_per_subreddit: int = field(
        default=5,
        metadata={"help": "每个板块最多查看并尝试回复的帖子数（默认 5）"},
    )


class RedditSmartNurturing:
    """Reddit 智能养号业务类：板块浏览 + AI 人设评论互动。"""

    PARAMS_CLASS = RedditSmartNurturingParams
    LOGIN_CHECKER_CLASS = RedditLoginChecker

    # 内置英文人设：Reddit 以英文内容为主，评论语言随帖子走
    DEFAULT_PERSONA = (
        "A friendly, curious Reddit user who enjoys technology, everyday life, "
        "movies and interesting discussions; casual and genuine, never salesy."
    )

    def __init__(self, driver: Driver, **kwargs):

        self.params = build_params(self.PARAMS_CLASS, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id or ""
        self.account_id = self.params.account_id or ""

        if self.LOGIN_CHECKER_CLASS:
            self.login_checker = self.LOGIN_CHECKER_CLASS(
                driver, account_id=self.account_id,
            )
        else:
            self.login_checker = None

        self._init_business()

    def _init_business(self):
        """业务参数提取与状态变量初始化。"""
        self.persona = self.params.persona or self.DEFAULT_PERSONA
        self.comment_goal = self.params.comment_goal
        self.run_seconds = self.params.run_seconds
        self.max_posts_per_subreddit = self.params.max_posts_per_subreddit
        # 搜索概率沿用通用参数（百分比）
        self.search_action_prob = self.params.search_action_prob / 100
        self.comment_action_prob = self.params.comment_action_prob / 100
        self.reply_action_prob = self.params.reply_action_prob / 100
        # 外部指定的板块；为空时只逛 Home
        raw = str(self.params.subreddits or "").replace(",", "\n").replace("，", "\n")
        queries = [q.strip() for q in raw.splitlines() if q.strip()]
        self.queries = [q[2:] if q.lower().startswith("r/") else q for q in queries]

        # 人设 Agent：生成回复（模型不可用时自动降级）
        self.persona_agent = PersonaAgent(
            persona=self.persona, comment_goal=self.comment_goal,
        )

        # 统计与去重
        self.view_count = 0
        self.comment_count = 0
        self.skip_count = 0
        self.subreddit_count = 0
        self.search_round = 0
        self.handled_posts: set = set()  # 已点开过的帖子（跨屏 / 跨板块去重）
        self.commented_posts: set = set()  # 已评论过的帖子
        self.generated_comments: set = set()  # 本局发过的评论文本，避免重复
        self.deadline = 0.0

    # ----------------------------------------------------------------
    #  主流程
    # ----------------------------------------------------------------
    def run_flow(self):
        """主业务流：按概率进指定板块搜索，否则 Home 随机浏览；帖子为主、偶尔回复评论。"""
        if self.login_checker:
            self.login_checker.ensure_logged_in()

        self.deadline = time.time() + self.run_seconds
        scope_text = "、".join(self.queries) or "仅 Home"
        self.driver.record(
            ("开始智能养号", "starting smart nurturing"),
            result=("板块：%s；搜索概率 %d%%" % (scope_text, int(self.search_action_prob * 100)),
                    "Subreddits: %s; search %d%%"
                    % (scope_text, int(self.search_action_prob * 100))),
        )
        logger.info("Reddit 智能养号启动: job_id={}, 板块={}, 搜索概率={}, 每次帖子上限={}, 运行上限={}s",
                    "Reddit smart nurturing: job_id={}, subreddits={}, search prob={}, posts/round={}, {}s",
                    self.job_id, self.queries or ["home"], self.search_action_prob,
                    self.max_posts_per_subreddit, self.run_seconds)

        start_time = time.time()
        while not self._expired():
            if bool(self.queries) and random.random() < self.search_action_prob:
                query = random.choice(self.queries)
                self.search_round += 1
                logger.info("[板块搜索第 {} 次] {}",
                            "[Subreddit search #{}] {}",
                            self.search_round, query)
                with self.driver.step("点击搜索入口", "Tap search entry"):
                    main_top_app_bar_search = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//android.view.View[@resource-id="main_top_app_bar_search"]'),
                        ],
                        timeout=6,
                        intent=("点击搜索入口", "Tap search entry"),
                        critical=True,
                    ).element

                    self.driver.tap_element(main_top_app_bar_search, jitter=5)

                    self.driver.random_wait(2, 4)
                    search_field = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="search_field"]'),
                        ],
                        timeout=1,
                        intent=("点击搜索输入框", "Tap search input box"),
                        critical=True,
                    ).element
                    search_field.clear()
                    search_field.send_keys(r'r/%s' % query)
                    self.driver.random_wait(5)
                    self.driver.driver.execute_script("mobile: performEditorAction", {"action": "done"})
                    self.driver.random_wait(8)

                    tab = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH,
                             '//android.widget.TextView[@resource-id="tab_name" and @text="Communities"]'),
                        ],
                        timeout=5,
                        intent=("切换到 Communities", "Switch to Communities"),
                        critical=True,
                    ).element
                    self.driver.tap_element(tab, jitter=5)
                    self.driver.random_wait(8)

                with self.driver.step("找到并进入板块", "Open subreddit"):
                    community = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH, '(//android.view.View[@resource-id="search_community_metadata"])[1]'),
                        ],
                        timeout=6,
                        intent=("扫描板块结果", "Scan subreddit results"),
                        critical=True,
                    ).element
                    search_community_metadata = community.get_attribute("content-desc")
                    self.driver.tap_element(community, jitter=5)
                    self.subreddit_count += 1
                    self.driver.record(
                        ("搜索板块", "searching subreddits"),
                        subject=query,
                        result=("已进入 %s" % search_community_metadata, "Opened %s" % search_community_metadata),
                    )
                    self.driver.random_wait(6)

                self._browse_feed("r/%s" % query)
                # 返回到首页
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(3, 5)
                # 返回到首页
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(3, 5)
            else:
                # 从搜索页回来才需要回 Home；已经在列表里就继续往下逛，避免重置到顶部
                self._ensure_home()
                self._browse_feed("Home")

        elapsed = int(time.time() - start_time)
        self.driver.record(
            ("完成智能养号", "finishing smart nurturing"),
            result=("浏览 %d 篇，回复 %d 条，跳过 %d 条"
                    % (self.view_count, self.comment_count, self.skip_count),
                    "Viewed %d, commented %d, skipped %d"
                    % (self.view_count, self.comment_count, self.skip_count)),
        )
        logger.info("Reddit 智能养号完成: 板块={}, 浏览={}, 评论={}, 跳过={}, 耗时={}s",
                    "Reddit smart nurturing done: subreddits={}, viewed={}, commented={}, skipped={}, {}s",
                    self.subreddit_count, self.view_count, self.comment_count,
                    self.skip_count, elapsed)

    def _expired(self) -> bool:
        return time.time() >= self.deadline

    def _should_search(self) -> bool:
        """配置了板块且命中搜索概率时才进搜索；频率由概率与 run_seconds 共同控制。"""
        return bool(self.queries) and random.random() < self.search_action_prob

    def _ensure_home(self):
        """确保停在 Home 列表：优先点 Home 页签，找不到就按返回。"""
        home = self._find_home_tab(timeout=2)
        if home is not None:
            try:
                self.driver.tap_element(home, jitter=3)
            except Exception:
                pass
            self.driver.random_wait(1, 3)
            return
        for _ in range(3):
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(1, 2)
            if self._find_home_tab(timeout=1) is not None:
                return
        logger.debug("未确认回到 Home，继续在当前页浏览", "Home not confirmed, browse current page")

    def _find_home_tab(self, timeout: int = 2):
        return self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//*[contains(@resource-id,"bottom_nav_tab_Home")]'),
                (AppiumBy.ID, "com.reddit.frontpage:id/fl_v2_bottom_nav_tab_Home"),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Home")'),
                (AppiumBy.XPATH, '//*[@text="Home"]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().descriptionContains("Home")'),
                (AppiumBy.XPATH, '//*[contains(@content-desc,"Home")]'),
            ],
            timeout=timeout,
            intent=("定位 Home 页签", "Find Home tab"),
            critical=False,
        ).element

    # ----------------------------------------------------------------
    #  浏览板块帖子
    # ----------------------------------------------------------------
    def _browse_feed(self, scope: str):
        """在当前列表（Home 或板块）循环浏览帖子并回复。

        ``scope`` 只用于阶段名和回复上下文（``Home`` / ``r/xxx``）。
        """
        plan_to_view = random.randint(1, self.max_posts_per_subreddit)
        with self.driver.step(f"浏览列表: {scope} ,计划浏览 {plan_to_view} 篇",
                              f"Browse feed: {scope} Plan to view {plan_to_view} posts"):
            viewed = 0
            empty_scans = 0
            while viewed < plan_to_view and not self._expired():
                candidates = self._scan_posts()
                if not candidates:
                    empty_scans += 1
                    if empty_scans >= 3:
                        logger.info("列表「{}」连续 {} 屏没有新帖子，结束",
                                    "No new posts in '{}' across {} screens, stop",
                                    scope, empty_scans)
                        break
                    with self.driver.step("下滑列表", "Scroll feed"):
                        self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                        self.driver.random_wait(2, 4)
                    continue

                if self._open_post(candidates):
                    self.view_count += 1
                    viewed += 1

                    if random.random() < self.comment_action_prob:
                        post_detail = self._read_post()
                        for i in range(random.randint(1, 3)):
                            self.driver.smart_swipe("UP")
                        logger.info("帖子内容: {}", "Post: {}", post_detail[:120].replace("\n", " "))
                        if not self._comment_on_post(post_detail, scope):
                            self.skip_count += 1
                    else:
                        for i in range(random.randint(1, 3)):
                            self.driver.smart_swipe("UP")

                self._back_to_feed()
                self.driver.random_wait(3, 6)
                self.driver.smart_swipe(direction='UP', degree='MIDDLE')

            logger.info("列表「{}」本轮浏览 {} 篇，累计回复 {} 条",
                        "Feed '{}' viewed {}, total comments {}",
                        scope, viewed, self.comment_count)

    def _scan_posts(self) -> List[Tuple[object, str]]:
        """扫描当前屏帖子，返回 (元素, 文本) 候选列表。

        Reddit Android 使用 Compose，标题常挂在 content-desc 上，
        因此同时扫描 content-desc 与 TextView 文本。
        """

        found = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '//*[contains(@resource-id,"post_unit")]')
            ],
            timeout=4,
            intent=("扫描板块帖子", "Scan subreddit posts"),
            critical=False,
        ).elements or []

        candidates = self._visible_elements(found)

        logger.info("板块帖子候选 {} 条", "Subreddit post candidates: {}", len(candidates))
        return candidates

    def _open_post(self, candidates: List[Tuple[object, str]]) -> str:
        """随机尝试打开一条帖子，成功返回用于阅读的种子文本，失败返回空串。"""
        pool = candidates
        random.shuffle(candidates)
        for element in pool:
            if self._expired():
                return False
            with self.driver.step("打开帖子", "Open post"):
                _, center_y = self.driver.element_center(element)
                # 点击左侧，避免进入全屏页、不加50 则进入个人主页去了
                # self.driver.tap_element(element, position=(1, 1))
                self.driver.tap_by_adb(self.driver.screen_width * 0.02, center_y + 50)
                # self.driver.tap_element(element, jitter=5)
                self.driver.random_wait(3, 6)
                if self._is_webview():
                    logger.info("帖子跳转到网页，返回列表", "Post opened in webview, go back")
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(2, 3)
                    continue
                if self._is_post_detail():
                    # 同一条帖子的容器与标题节点文本不同，按纵向位置一并标记，
                    # 返回列表后不会因为另一个节点再次点开同一篇

                    return True
            logger.debug("未进入帖子详情，尝试下一条", "Not in post detail, try next")
        return False

    def _is_post_detail(self) -> bool:
        """通过评论入口判断是否已进入帖子详情页。"""
        marker = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[@text="See the conversation"]'),
                (AppiumBy.ANDROID_UIAUTOMATOR,
                 'new UiSelector().textContains("Add a comment")'),
                (AppiumBy.ANDROID_UIAUTOMATOR,
                 'new UiSelector().textContains("Add a comment")'),
                (AppiumBy.XPATH, '//*[contains(@text,"Add a comment")]'),
                (AppiumBy.ANDROID_UIAUTOMATOR,
                 'new UiSelector().textContains("Join the conversation")'),
                (AppiumBy.XPATH, '//*[contains(@text,"Join the conversation")]'),
                (AppiumBy.ANDROID_UIAUTOMATOR,
                 'new UiSelector().descriptionContains("Add a comment")'),
                (AppiumBy.XPATH, '//*[contains(@content-desc,"Add a comment")]'),
            ],
            timeout=4,
            intent=("确认帖子详情页", "Confirm post detail"),
            critical=False,
        ).element
        return marker is not None

    def _is_webview(self) -> bool:
        return self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.webkit.WebView')],
            timeout=2,
            intent=("检测网页视图", "Detect webview"),
            critical=False,
        ).element is not None

    def _read_post(self) -> str:
        """读取帖子标题与正文，作为生成评论的上下文。"""
        with (self.driver.step("读取帖子内容", "Read post content")):
            post_title = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="post_title"]'),
                ],
                timeout=3,
                intent=("读取帖子标题", "Read post title"),
                critical=False,
            ).element

            post_self_content = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.view.View[@resource-id="post_self_content"]/android.widget.TextView'),
                ],
                timeout=3,
                intent=("读取帖子详情", "Read post detail"),
                critical=False,
            ).elements

            if post_title:
                post_detail = post_title.text
                if post_self_content:
                    post_content = "\n".join([str(detail.text or "") for detail in post_self_content])
                    post_detail += "\n" + post_content
            elif post_self_content:
                post_content = "\n".join([str(detail.text or "") for detail in post_self_content])
                post_detail = post_content
            else:
                post_detail = ""
            self.driver.record(("帖子内容", "Post content"), result=post_detail)
        return post_detail

    def _scan_comment_rows(self, ) -> List[Tuple[object, str]]:
        """扫描当前屏可回复的评论行，返回 ``(行元素, 评论正文)``。

        Reply 按钮没有独立控件，所以必须保留行元素，后续在行区域内做模板匹配。
        """
        rows = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '//android.view.View[@resource-id="comment_layout"]//android.widget.TextView'),
            ],
            timeout=3,
            intent=("扫描评论行", "Scan comment rows"),
            critical=False,
        ).elements or []

        result: List[Tuple[object, str]] = []
        for row in self._visible_elements(rows):
            text = row.text
            if not text and len(text) > 12:
                continue
            result.append((row, text))
        logger.info("可回复评论 {} 条", "Replyable comments: {}", len(result))
        return result

    # ----------------------------------------------------------------
    #  评论 / 回复
    # ----------------------------------------------------------------
    def _comment_on_post(self, post_text: str, scope: str) -> bool:
        """一级评论与二级回复分开处理。

        - 二级回复：挑一条已有评论，结合帖子正文与这条评论生成楼中楼回复；
        - 一级评论：直接针对帖子正文生成评论。
        """
        context = ("Subreddit: %s" % scope) if scope.startswith(
            "r/") else "Home feed"
        context += "注意：回复的语言优先使用英文，如果帖子内容是中文则使用中文"

        for i in range(random.randint(1, 3)):
            self.driver.smart_swipe("UP")

        if random.random() > self.reply_action_prob:
            with self.driver.step("扫描评论行，尝试二级回复", "Scan comment rows, try reply"):
                rows = self._scan_comment_rows()

            if rows:
                with self.driver.step("AI 生成二级评论", "AI generate comment reply"):
                    row, target = random.choice(rows[:8])
                    logger.info("二级回复目标评论: {}", "Reply target comment: {}", target[:60])
                    reply = self._generate(
                        post_text, target_comment=target, extra_context=context,
                    )
                    if reply and self._send_comment_reply(row, reply):
                        self._record_comment(post_text, reply, target=target)
                        return True
                    logger.debug("二级回复未发送成功，改为一级评论",
                                 "Comment reply not sent, fallback to top-level comment")

        with self.driver.step("AI 生成一级评论", "AI generate comment"):
            comment = self._generate(
                post_text, extra_context=context,
            )
            if not comment or not self._submit_comment(comment):
                return False
            self._record_comment(post_text, comment)
        return True

    def _generate(self, post_text: str, *, target_comment: str = "",
                  extra_context: str = "") -> str:
        """调人设 Agent 生成文本；空结果或重复内容返回空串。"""
        text = self.persona_agent.generate_comment(
            post_text[:1000], extra_context=extra_context,
            target_comment=target_comment,
        )
        if not text:
            logger.warning("生成失败，跳过", "Generation failed, skip")
            return ""
        text = str(text).strip().strip('"').strip("'").strip()
        if not text:
            return ""
        if text in self.generated_comments:
            logger.info("内容重复，跳过", "Duplicate content, skip")
            return ""
        logger.info("生成内容: {}", "Generated content: {}", text)
        return text

    def _send_comment_reply(self, row, reply: str) -> bool:
        """在指定评论行内点 Reply 图标 → 输入 → 发送。"""
        point = self._find_reply_icon(row)
        if point is None:
            return False
        try:
            self.driver.tap_by_adb(*point)
        except Exception as e:
            logger.debug("点击 Reply 失败: {}", "Tap reply failed: {}", e)
            return False
        self.driver.random_wait(2, 4)
        return self._fill_and_send(reply)

    def _record_comment(self, post_text: str, text: str, *,
                        target: str = "") -> None:
        """记统计 + 任务报告（带截图佐证）。"""
        self.comment_count += 1
        self.generated_comments.add(text)

        try:
            screenshot = self.driver.take_screenshot()
        except Exception as e:
            logger.warning("截图失败: {}", "Screenshot failed: {}", e)
            screenshot = ""
        if target:
            action = ("提交二级回复", "submitting comment reply")
            result = ("已回复 %s" % target[:20], "Replied to %s" % target[:20])
        else:
            action = ("提交评论", "submitting comment")
            result = ("已发送评论", "Comment sent")
        self.driver.record(
            action,
            subject=post_text[:40].replace("\n", " "),
            result=result,
            evidence=(f"回复_{text[:15]}", screenshot),
        )

    def _visible_elements(self, elements) -> List[object]:
        """过滤出屏幕内可点的评论行，按纵向位置去重（父子行会重叠）。"""
        screen_h = self.driver.screen_height
        result: List[object] = []
        used_y: List[int] = []
        for el in elements:
            try:
                loc = el.location
                size = el.size
                y = int(loc.get("y", 0))
                height = int(size.get("height", 0))
                if height <= 0 or y < screen_h * 0.08 or y + height > screen_h * 0.95:
                    # 超出屏幕范围
                    continue
                if any(abs(y - prev) < 80 for prev in used_y):
                    # 父子行会重叠
                    continue
                used_y.append(y)
                result.append(el)
            except Exception:
                continue
        return result

    def _find_reply_icon(self, row):
        """在评论行区域内模板匹配 Reply 图标，返回中心坐标；未命中返回 None。"""
        try:
            region = self.driver.element_bounds(row)
        except Exception:
            return None
        result = self.driver.find_image(
            "reply", region=region,
            intent=("定位评论 Reply 图标", "Locate comment reply icon"),
        )
        return result.point if result.found else None

    def _submit_comment(self, comment: str) -> bool:
        """点击一级评论入口 → 输入 → 点击发送。"""
        with self.driver.step("发送评论", "Post comment"):
            entry = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[@resource-id="add_comment_button"]'),
                    (AppiumBy.XPATH, '//*[contains(@resource-id,"add_comment_button")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().textContains("Add a comment")'),
                    (AppiumBy.XPATH, '//*[contains(@text,"Add a comment")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().textContains("Join the conversation")'),
                    (AppiumBy.XPATH, '//*[contains(@text,"Join the conversation")]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().descriptionContains("Add a comment")'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"Add a comment")]'),
                    (AppiumBy.CLASS_NAME, "android.widget.EditText"),
                ],
                timeout=6,
                intent=("点击评论入口", "Tap comment entry"),
                critical=False,
            ).element
            if entry is None:
                logger.warning("未找到评论入口", "Comment entry not found")
                return False

            edit = entry if self._is_edit_text(entry) else None
            if edit is None:
                self.driver.tap_element(entry, jitter=4)
                self.driver.random_wait(2, 4)
            return self._fill_and_send(comment, edit)

    def _fill_and_send(self, comment: str, edit=None) -> bool:
        """在当前输入框（或重新定位）输入内容并点发送。"""
        if edit is None:
            edit = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.EditText[@resource-id="composer_reply_text_tag"]')],
                timeout=6,
                intent=("定位评论输入框", "Find comment input"),
                critical=False,
            ).element
        if edit is None:
            logger.warning("未找到评论输入框", "Comment input not found")
            self._press_back()
            return False

        try:
            edit.click()
        except Exception:
            pass
        self.driver.random_wait(1, 2)
        edit.send_keys(comment)
        self.driver.random_wait(1, 2)

        send_btn = self._find_send_button()
        if send_btn is None:
            logger.warning("未找到发送按钮", "Send button not found")
            self._press_back()
            return False

        self.driver.tap_element(send_btn, jitter=2)
        self.driver.random_wait(3, 6)
        return True

    @staticmethod
    def _is_edit_text(element) -> bool:
        try:
            return "EditText" in str(element.tag_name)
        except Exception:
            return False

    def _find_send_button(self):
        """定位评论发送按钮：优先 clickable 的 Post/Send，最后才用 Reply。"""
        screen_h = self.driver.screen_height or 1
        send_elements = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '//*[@content-desc="Send"]'),
                (AppiumBy.XPATH, '//*[@content-desc="Post"]'),
                (AppiumBy.XPATH,
                 '//*[starts-with(@content-desc,"Send") or starts-with(@content-desc,"Post")]'),
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Send")]'),
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Post")]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Post")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Send")'),
                (AppiumBy.XPATH, '//*[@text="Post"]'),
                (AppiumBy.XPATH, '//*[@text="Send"]'),
            ],
            timeout=5,
            intent=("定位发送按钮", "Find send button"),
            critical=False,
        ).elements or []
        for element in send_elements:
            try:
                if element.location.get("y", screen_h) <= screen_h * 0.55:
                    return element
            except Exception:
                continue

        # 兜底：部分版本发送按钮文案是 Reply，只接受屏幕上半部分（输入面板按钮）
        reply_elements = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Reply")'),
                (AppiumBy.XPATH, '//*[@text="Reply"]'),
                (AppiumBy.XPATH, '//*[@clickable="true" and contains(@content-desc,"Reply")]'),
            ],
            timeout=3,
            intent=("定位 Reply 按钮", "Find Reply button"),
            critical=False,
        ).elements or []
        for element in reply_elements:
            try:
                if element.location.get("y", screen_h) <= screen_h * 0.35:
                    return element
            except Exception:
                continue
        return None

    # ----------------------------------------------------------------
    #  返回
    # ----------------------------------------------------------------
    def _back_to_feed(self):
        """从帖子详情返回列表（Home 或板块）。"""
        with self.driver.step("返回列表", "Back to feed"):
            for _ in range(3):
                if not self._is_post_detail() and not self._is_webview():
                    return
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 3)
            logger.warning("多次返回仍未离开帖子详情", "Still on post detail after several backs")

    def _press_back(self):
        try:
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(1, 2)
        except Exception:
            pass


# ================================================================
#  程序入口
# ================================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Reddit 智能养号")
    add_dataclass_arguments(parser, RedditSmartNurturingParams)
    args = parser.parse_args()

    package_info = (Platform.REDDIT.package, Platform.REDDIT.activity)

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
        app_name=Platform.REDDIT.app_name,
        app_version="1.0.0",
        task_name=register_task_name("Reddit 智能养号", "Reddit Smart Nurturing"),
        session_rebuild_minutes=args.session_rebuild_minutes or 15,
    )

    nurturing = RedditSmartNurturing(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(task_func=nurturing.run_flow)
