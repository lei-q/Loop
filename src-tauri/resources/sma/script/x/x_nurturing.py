"""X（推特）智能养号脚本 - 按领域与人设浏览内容并生成评论"""

import sys
import os
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.ai import KeywordAgent, PersonaAgent
from sma_autoui.config.script_args import add_dataclass_arguments
from sma_autoui.platform.x import XLoginChecker

from sma_autoui.base import BaseNurturingParams, NurturingBase


@dataclass
class XNurturingParams(BaseNurturingParams):
    """X (Twitter) 养号脚本业务参数"""
    # X 特有
    domain: str = field(default="", metadata={"help": "领域名称（相关性判定用，为空则不限定领域）"})
    persona: str = field(default="", metadata={"help": "人设设定：影响AI回复的语言风格，如：关注科技与创业的投资人，语气专业但随和；为空用内置默认人设"})
    relevance_threshold: int = field(default=70, metadata={"help": "相关性阈值(%)，AI判定文章与领域关键词的相关性分数超过该值才评论"})
    comment_goal: str = field(default="", metadata={"help": "评论行为目标设定：AI回复要达成的目的与方向，为空则仅受人设约束"})
    browse_goal: str = field(default="", metadata={"help": "浏览行为目标设定：要与什么样的内容互动，未配置搜索词时由AI按其生成搜索词，为空则进入时间线浏览模式"})


class XNurturing(NurturingBase):
    """业务类：X (Twitter) 养号脚本（领域相关性驱动互动养号）

    核心逻辑：
    1. 有关键词 → 按 search_prob 概率搜索领域关键词找推文；无关键词 → 纯时间线随便浏览
    2. 点开推文后读取正文 → AI（Jev typesafe）判定正文与领域关键词的相关性分数
    3. 相关性分数 >= relevance_threshold 才互动（点赞/关注/AI回复），否则直接返回继续浏览
    4. 在 For You / 搜索结果间切换
    """

    PARAMS_CLASS = XNurturingParams
    LOGIN_CHECKER_CLASS = XLoginChecker

    # 内置人设：参数为空时的默认 AI 回复口吻
    DEFAULT_PERSONA = (
        "一个友善、有主见的普通社交媒体用户，对自己关注的话题乐于表达观点，"
        "语气轻松具体，像真人用户闲聊，绝不机械或推销"
    )

    def _init_business(self):
        """X 流程与 xhs/tiktok 差异较大，覆盖默认 init"""
        # 业务参数
        self.domain = self.params.domain
        self.persona = self.params.persona or self.DEFAULT_PERSONA
        self.relevance_threshold = self.params.relevance_threshold / 100
        self.comment_goal = self.params.comment_goal
        self.browse_goal = self.params.browse_goal
        # 相关性判定依据（搜索词清单 + 领域名）：脚本侧持有，判定时按次传入 Agent
        self.judge_keywords = []

        # 状态
        self.view_count = 0
        self.comment_count = 0
        self.like_count = 0
        self.follow_count = 0
        self.skipped_count = 0
        self.commented_posts = set()

        # AI Agent
        self.keyword_agent = KeywordAgent()

        # AI Agent（领域相关性判定 + 人设回复；不可用时自动回退随机/flow）
        self.persona_agent = None
        if self.params.use_agent:
            agent = PersonaAgent(
                persona=self.persona,
                comment_goal=self.comment_goal,
                # account_id=self.account_id,
                accept_threshold=self.relevance_threshold,
            )
            if agent.comment_available or agent.judge_available:
                self.persona_agent = agent
                logger.info("人设Agent已启用: {}", "Persona agent enabled: {}", agent.describe())
            else:
                logger.warning("相关性Agent不可用，回退随机策略",
                                "Relevance agent unavailable, falling back to random")


    # ================================================================
    #  搜索
    # ================================================================
    def _search_keyword(self, keyword: str):
        """搜索关键词"""
        search_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ACCESSIBILITY_ID, 'Search and Explore'),
                (AppiumBy.XPATH, '//android.view.View[@content-desc="Search and Explore"]'),
                (AppiumBy.XPATH, '//android.view.View[@content-desc="Search"]'),
            ],
            timeout=5,
            intent=("点击搜索", "Click search"),
        ).element
        if not search_btn:
            logger.warning("未找到搜索按钮", "Search button not found")
            return

        search_btn.click()
        self.driver.random_wait(2, 4)

        edit_text = self.driver.find_element(
            locators=[
                (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                (AppiumBy.XPATH, '//android.widget.EditText'),
            ],
            timeout=5,
            intent=("输入搜索词", "Type search keyword"),
            critical=True,
        ).element
        edit_text.clear()
        edit_text.send_keys(keyword)
        self.driver.press_keycode(AndroidKey.ENTER)
        self.driver.random_wait(3, 6)

        # 切换到 Latest
        latest_tab = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.View[@content-desc="Latest"]'),
                (AppiumBy.XPATH, '//android.widget.TextView[@text="Latest"]'),
            ],
            timeout=3,
            intent=("切换到最新", "Switch to Latest"),
        ).element
        if latest_tab:
            latest_tab.click()
            self.driver.random_wait(2, 4)

    # ================================================================
    #  帖子操作
    # ================================================================
    def _find_and_click_tweet(self):
        """在列表中找到并点击一条推文"""
        index = random.randint(1, 4)
        tweet = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, f'(//android.view.ViewGroup[contains(@content-desc,"Tweet")])[{index}]'),
                (AppiumBy.XPATH, f'(//android.view.View[@resource-id="tweet"])[{index}]'),
            ],
            timeout=3,
            intent=(f"点击第{index}条推文", f"Click tweet #{index}"),
        ).element
        if tweet:
            tweet.click()
            self.driver.random_wait(5, 10)
        return tweet

    def _read_tweet_text(self) -> str:
        """读取当前推文文本"""
        tweet_text = ""
        try:
            text_ele = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.View[@resource-id="tweet_text"]'),
                    (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"Tweet")]//android.widget.TextView'),
                ],
                timeout=3,
                intent=("读取推文文本", "Read tweet text"),
            ).element
            if text_ele:
                tweet_text = text_ele.text or text_ele.get_attribute("content-desc") or ""
                logger.info("推文内容: {}", "Tweet content: {}", tweet_text[:80])
        except Exception:
            pass
        return tweet_text

    # ================================================================
    #  互动操作
    # ================================================================
    def _like_tweet(self):
        """点赞推文"""
        if random.random() < self.like_action_prob:
            like_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.View[@content-desc="Like"]'),
                    (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"Like")]'),
                ],
                timeout=2,
                intent=("点赞", "Like"),
            ).element
            if like_btn:
                like_btn.click()
                self.driver.random_wait(1, 3)
                self.like_count += 1

    def _follow_user(self):
        """关注用户"""
        if random.random() < self.follow_action_prob:
            follow_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.View[@content-desc="Follow"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Follow")]'),
                ],
                timeout=2,
                intent=("关注", "Follow"),
            ).element
            if follow_btn:
                follow_btn.click()
                self.driver.random_wait(1, 3)
                self.follow_count += 1

    def _pass_relevance_gate(self, tweet_text: str) -> bool:
        """AI 判定推文正文与领域关键词的相关性，超过阈值才放行互动。

        - Agent 可用：Jev typesafe 概率 → accept_threshold 阈值裁决（相关性分数 >= relevance_threshold）
        - Agent 不可用/判定失败：回退 comment_prob 随机策略，保证脚本仍能正常养号
        """
        if not tweet_text or len(tweet_text.strip()) < 10:
            return False

        decision = self.persona_agent.judge_relevance(tweet_text, keywords=self.judge_keywords)

        # decision.interested 已由 PersonaAgent 内部按 accept_threshold=阈值 裁决；
        # confidence 是判定确信度（|概率-0.5|*2），不代表相关性概率，故不展示阈值比较
        confidence = int(round(decision.confidence * 100))
        if decision.interested:
            logger.info("AI判定与领域相关（置信{}%），进入互动 | {}",
                        "AI judged relevant (confidence {}%), interact | {}",
                        confidence, (decision.reason or "")[:60])
            return True

        self.skipped_count += 1
        logger.info("AI判定与领域无关（置信{}%），跳过互动 | {}",
                    "AI judged irrelevant (confidence {}%), skip | {}",
                    confidence, (decision.reason or "")[:60])
        return False

    def _leave_ai_reply(self, tweet_text: str):
        """用AI按人设生成回复并发布（先点进输入态再生成，避免浪费LLM调用）

        Note:
            不再做随机放行——是否回复已由 ``_pass_relevance_gate`` 的相关性判定决定。
        """
        if not self.enable_ai_agent:
            return
        if tweet_text in self.commented_posts:
            return
        if not tweet_text or len(tweet_text.strip()) < 10:
            return

        # 点击回复按钮进入输入态
        reply_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.View[@content-desc="Reply"]'),
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"Reply")]'),
            ],
            timeout=5,
            intent=("点击回复", "Click reply"),
        ).element
        if not reply_btn:
            return

        reply_btn.click()
        self.driver.random_wait(2, 4)

        edit_box = self.driver.find_element(
            locators=[
                (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                (AppiumBy.XPATH, '//android.widget.EditText'),
            ],
            timeout=5,
            intent=("定位回复输入框", "Find reply input"),
        ).element
        if not edit_box:
            logger.warning("回复输入框未打开，放弃回复", "Composer not opened, skip reply")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(1, 2)
            return

        # AI 按人设生成回复（PersonaAgent 统一处理）
        with self.driver.step("AI生成养号回复", "AI Generate Nurturing Reply"):
            reply = (
                self.persona_agent.generate_comment(tweet_text)
                if self.persona_agent and self.persona_agent.comment_available
                else None
            )

        if not reply:
            logger.warning("AI未生成有效回复", "AI did not generate valid reply")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(1, 2)
            return

        logger.info("养号回复（{}字）: {}...", "Nurturing reply ({} chars): {}...", len(reply), reply[:50])

        # 输入回复
        edit_box.click()
        self.driver.random_wait(1)
        edit_box.send_keys(reply)
        self.driver.random_wait(2, 3)

        # 发送（composer 打开后详情页仍有同 content-desc 的 Reply 按钮，取最后一个匹配）
        send_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '(//android.view.View[@content-desc="Reply"])[last()]'),
                (AppiumBy.XPATH, '(//android.widget.Button[contains(@content-desc,"Reply")])[last()]'),
            ],
            timeout=5,
            intent=("发送回复", "Send reply"),
            critical=True,
        ).element
        send_btn.click()
        self.driver.random_wait(5, 8)

        # 截图作为这条记录的佐证，收尾统一上传
        b64 = self.driver.take_screenshot()

        self.commented_posts.add(tweet_text)
        self.comment_count += 1
        self.driver.record(("提交回复", "submitting reply"), subject=tweet_text.strip()[:40],
                           result=("已发送养号回复", "Nurturing reply sent"),
                           evidence=(f"养号回复_{reply[:15]}", b64))

    # ================================================================
    #  核心浏览循环
    # ================================================================
    def _back_to_home(self):
        """返回 For You 首页（找不到 Home 按钮时逐层 BACK）"""
        for _ in range(5):
            home = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.View[@content-desc="Home"]'),
                    (AppiumBy.ACCESSIBILITY_ID, 'Home'),
                ],
                timeout=2,
                intent=("返回主页", "Go home"),
            ).element
            if home:
                home.click()
                self.driver.random_wait(3, 5)
                return True
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 3)
        logger.warning("未能返回主页", "Failed to go home")
        return False

    def _interact_with_tweet(self, tweet_text: str):
        """对当前详情页推文执行互动三件套：点赞 + 关注 + AI回复"""
        self._like_tweet()
        self._follow_user()
        self._leave_ai_reply(tweet_text)
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(3, 6)

    def _inspect_tweet(self):
        """点开一条推文后：读取正文 → AI相关性判定 → 达标才互动，否则直接返回

        这是替代「随机浏览 + 随机评论」的统一入口：
        是否互动完全由正文与领域关键词的相关性分数决定。
        """
        tweet_text = self._read_tweet_text()
        self.view_count += 1

        if not tweet_text or tweet_text in self.commented_posts \
                or not self._pass_relevance_gate(tweet_text):
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)
            return

        self._interact_with_tweet(tweet_text)

    def _browse_and_interact(self, search_word: str = None):
        """搜索领域关键词后浏览推文，逐条做相关性判定再决定是否互动"""
        if search_word:
            with self.driver.step(f"搜索: {search_word}", f"Search: {search_word}"):
                self._search_keyword(search_word)
                self.driver.random_wait(3, 6)

        swipe_batches = random.randint(2, 5)
        for _ in range(swipe_batches):
            if self.driver.expired:
                break
            for _ in range(random.randint(1, 3)):
                if self.driver.expired:
                    break
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                self.driver.random_wait(5, 12)

            if not self._find_and_click_tweet():
                continue

            self._inspect_tweet()

    def _browse_timeline(self):
        """浏览 For You 时间线（点开推文读正文，只对与领域关键词相关的内容互动）"""
        with self.driver.step("浏览For You时间线", "Browse For You timeline"):
            swipe_batches = random.randint(1, 4)
            for _ in range(swipe_batches):
                if self.driver.expired:
                    break
                for _ in range(random.randint(1, 3)):
                    if self.driver.expired:
                        break
                    self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                    self.driver.random_wait(8, 20)

                if self._find_and_click_tweet():
                    self._inspect_tweet()

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """组合业务流"""
        # 检查登录状态
        self.login_checker.ensure_logged_in()

        with self.driver.step("准备搜索词", "Prepare search words"):
            if self.search_keywords and not self.search_keywords_list:
                self.search_keywords_list = parse_multiline(self.search_keywords)
            elif not self.search_keywords_list and self.browse_goal:
                # 未显式配置搜索词：按浏览行为目标让 AI 生成搜索词
                if self.enable_ai_agent and self.keyword_agent.available:
                    generated = self.keyword_agent.expand_by_topic(
                        topic=self.browse_goal, count=random.randint(3, 7))
                    if generated:
                        self.search_keywords_list = generated
                        logger.info("AI 按浏览目标生成 {} 个搜索词: {}",
                                    "AI generated {} keywords from browse goal: {}",
                                    len(generated), generated)
            # AI 扩词：围绕随机一个关键词扩展同主题变体（KeywordAgent 统一处理）
            if self.enable_ai_agent and self.search_keywords_list:
                topic = random.choice(self.search_keywords_list)
                count = random.randint(3, 7)
                try:
                    expanded = self.keyword_agent.expand_by_topic(topic=topic, count=count)
                    if expanded:
                        merged = self.search_keywords_list + [w.strip() for w in expanded if w and str(w).strip()]
                        self.search_keywords_list = list(dict.fromkeys(merged))
                except Exception as e:
                    logger.warning("AI扩展关键词失败，使用原始搜索词: {}", "Keyword expansion failed, using originals: {}", str(e))
            logger.info("搜索词列表: {}", "Search words: {}", self.search_keywords_list)
            if not self.search_keywords_list:
                logger.info("未配置领域关键词，进入纯时间线浏览模式（按领域判定相关性互动）",
                            "No keywords, timeline browsing mode (relevance-gated interactions)")

        # 相关性判定依据：搜索词清单 + 领域名（脚本侧持有，判定时按次传入）
        self.judge_keywords = list(dict.fromkeys(
            self.search_keywords_list + ([self.domain] if self.domain else [])))
        if self.persona_agent:
            logger.info("相关性判定领域关键词共{}个，阈值{}%",
                        "Relevance keywords: {} in total, threshold {}%",
                        len(self.judge_keywords), int(round(self.relevance_threshold * 100)))

        self.driver.record(("开始养号", "starting nurturing"),
                           result=("搜索词 %d 个" % len(self.search_keywords_list),
                                   "Search terms: %d" % len(self.search_keywords_list)))

        self.driver.start_deadline(self.run_seconds)
        try:
            with self.driver.step("养号互动", "Nurturing interactions"):
                while True:
                    if self.driver.expired:
                        logger.info("已达到运行时长{}秒", "Reached {} seconds", self.run_seconds)
                        break

                    # 搜索模式与时间线模式二选一
                    if self.search_keywords_list and random.random() < self.search_action_prob:
                        search_word = random.choice(self.search_keywords_list)
                        self._browse_and_interact(search_word)
                        self._back_to_home()
                    else:
                        self._browse_timeline()

                    logger.info("养号进度: 浏览{}条, 相关性不达标跳过{}条, 回复{}条, 点赞{}条, 关注{}个",
                                "Progress: {} viewed, {} skipped (low relevance), {} replied, {} liked, {} followed",
                                self.view_count, self.skipped_count, self.comment_count,
                                self.like_count, self.follow_count)

        except Exception as e:
            logger.error("养号流程异常(已浏览{}条, 已回复{}条): {}",
                         "Nurturing error (viewed {}, replied {}): {}",
                         self.view_count, self.comment_count, str(e))
            self.driver.record(("养号互动", "nurturing interaction"),
                               result=("中断：%s" % str(e)[:60],
                                       "Interrupted: %s" % str(e)[:60]))
            raise

        self.driver.record(("完成养号", "finishing nurturing"),
                      result=("浏览 %d 条，回复 %d 条"
                              % (self.view_count, self.comment_count),
                              "Viewed %d, replied %d"
                              % (self.view_count, self.comment_count)))
        logger.info("养号完成 | 浏览:{}, 相关性不达标跳过:{}, 回复:{}, 点赞:{}, 关注:{}",
                     "Done | viewed:{}, skipped:{}, replied:{}, liked:{}, followed:{}",
                     self.view_count, self.skipped_count, self.comment_count,
                     self.like_count, self.follow_count)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XNurturingParams)

    args = parser.parse_args()

    package_info = (Platform.X.package, Platform.X.activity)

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
                    desired_caps=desired_caps, app_name=Platform.X.app_name, app_version="1.0.0",
                    task_name=register_task_name("X 养号", "X Nurturing"),
                    session_rebuild_minutes=args.session_rebuild_minutes or 15)

    nurturing = XNurturing(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(
        task_func=nurturing.run_flow,
    )
