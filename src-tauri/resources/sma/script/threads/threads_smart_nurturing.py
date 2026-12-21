"""Threads 养号脚本 - 按人设与目标浏览帖子并生成评论"""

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
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.ai import KeywordAgent, PersonaAgent
from sma_autoui.config.script_args import add_dataclass_arguments
from sma_autoui.platform.threads import ThreadsLoginChecker

from sma_autoui.base import BaseNurturingParams, NurturingBase


@dataclass
class ThreadsSmartNurturingParams(BaseNurturingParams):
    """Threads 养号脚本业务参数"""
    persona: str = field(default="",
                         metadata={"help": "人设设定：影响评论的语言风格，如：喜欢摄影和咖啡的自由职业者，语气轻松幽默；为空用内置默认人设"})
    comment_goal: str = field(default="",
                              metadata={"help": "评论行为目标设定：评论要达成什么目的与方向，为空则仅受人设约束"})
    browse_goal: str = field(default="",
                             metadata={"help": "浏览行为目标设定：要与什么样的内容互动，AI 按其生成关键词并判定帖子是否值得评论，为空则随机互动"})


class ThreadsSmartNurturing(NurturingBase):
    """业务类：Threads 养号脚本（文本模型驱动）

    核心逻辑：
    1. 滚动信息流 → 读取帖子文本 → 随机点击帖子
    2. 配置 browse_goal 时先按目标关键词判定帖子是否值得互动，不相关跳过
    3. 文本模型生成评论（同步）
    4. 点击输入框 → 输入 → 发送
    5. 返回信息流继续
    """

    PARAMS_CLASS = ThreadsSmartNurturingParams
    LOGIN_CHECKER_CLASS = ThreadsLoginChecker

    # 内置人设：参数为空时的默认 AI 评论口吻
    DEFAULT_PERSONA = (
        "一个友善、好奇心强的普通社交媒体用户，喜欢生活分享、影视、旅行与美食话题，"
        "评论语气轻松随意，像真人朋友闲聊，绝不机械或推销"
    )

    def _init_business(self):
        """Threads 流程与 xhs/tiktok 差异较大，覆盖默认 init"""
        # 业务参数
        self.persona = self.params.persona or self.DEFAULT_PERSONA
        self.comment_goal = self.params.comment_goal
        self.browse_goal = self.params.browse_goal
        self.seconds = self.params.run_seconds

        # 状态
        self.view_count = 0
        self.comment_count = 0
        # 本局已评论的帖子文本集合，防止对同一帖子重复回复
        self.commented_texts = set()

        # 人设 Agent（独立实例，不持久化历史）
        self._persona_agent = PersonaAgent(
            persona=self.persona, comment_goal=self.comment_goal,
        )

        # 浏览行为目标：AI 扩展为互动判定关键词；为空则随机点帖评论
        self.browse_keywords = []
        if self.browse_goal:
            keyword_agent = KeywordAgent()
            if keyword_agent.available:
                self.browse_keywords = keyword_agent.expand_by_topic(self.browse_goal, count=5)
            if self.browse_keywords:
                logger.info("AI 按浏览目标生成 {} 个互动判定关键词: {}",
                            "AI generated {} judge keywords from browse goal: {}",
                            len(self.browse_keywords), self.browse_keywords)

    # ================================================================
    #  人设评论生成（走 PersonaAgent）
    # ================================================================
    def _generate_comment(self, post_text: str):
        """调用 PersonaAgent 生成评论；评论能力不可用时返回 None。"""
        if not self._persona_agent.comment_available:
            return None
        return self._persona_agent.generate_comment(post_text)

    # ================================================================
    #  帖子操作
    # ================================================================
    def _find_and_click_post(self):
        """在信息流中随机点击一条帖子，返回 (element, post_text)"""
        posts = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '//android.view.View[@resource-id="feed_post_text"]')
            ],
            timeout=10,
            intent=("获取帖子", "get posts"),
        ).elements

        if posts:
            post = random.choice(posts)
            post.click()
            self.driver.random_wait(5, 10)
            return True
        return False

    def _post_comment(self, comment: str):

        # 定位输入框
        edit_text = self.driver.find_element(
            locators=[
                (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                (AppiumBy.ID, 'permalink_inline_composer'),
            ],
            timeout=5,
            intent=("定位评论输入框", "Find comment input"),
        ).element
        if not edit_text:
            logger.warning("评论输入框未打开", "Composer not opened")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(1, 2)
            return False

        # 输入并发送
        edit_text.click()
        self.driver.random_wait(1, 2)
        edit_text.send_keys(comment)
        self.driver.random_wait(2, 3)

        submit_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'permalink_inline_composer_post_button'),
                (AppiumBy.XPATH, '//android.view.View[@content-desc="Post"]'),
                (AppiumBy.XPATH,
                 '//android.view.View[@resource-id="permalink_inline_composer_post_button"]/android.view.View/android.widget.Button')
            ],
            timeout=5,
            intent=("发送评论", "Post comment"),
            critical=True,
        ).element
        submit_btn.click()
        # view = self.driver.smart_find(
        #     locators=[
        #         (AppiumBy.XPATH, '//android.widget.Button[@resource-id="ig_text"]'),
        #     ],
        #     timeout=10,
        #     intent=("点击查看自己发送的评论", "View my own comment"),
        # )
        # if view:
        #     view.click()
        self.driver.random_wait(3, 8)

        return True

    # ================================================================
    #  核心浏览循环
    # ================================================================
    def _browse_and_comment(self):
        """单轮：滚动 → 点帖子读文本 → 文本模型生成评论 → 发评论"""
        # 滚动信息流
        for _ in range(random.randint(1, 3)):
            if self.driver.expired:
                break
            self.driver.random_wait(5, 10)
            self.driver.scroll_from_to(0.9, 0.7, 0.87, 0.3, duration=200)

        # 随机点击帖子并读取文本
        click_post = self._find_and_click_post()
        if not click_post:
            return

        is_web_ui = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.webkit.WebView')
            ],
            timeout=10,
            intent=("检查是否存在网页", "check web ui"),
        ).element
        if is_web_ui:
            logger.warning("存在网页UI，跳过", "Web UI detected, skip")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.BACK)

            return

        post = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.View[@resource-id="feed_post_text"]')
            ],
            timeout=10,
            intent=("获取帖子", "get post"),
        ).element

        post_text = post.find_element(AppiumBy.CLASS_NAME, 'android.widget.TextView').text

        self.view_count += 1

        if not post_text or len(post_text.strip()) < 5:
            logger.warning("帖子文本为空，跳过", "Empty post text, skip")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)
            return

        # 浏览行为目标门：仅与符合目标的内容互动（未配置或判定不可用时随机互动）
        if self.browse_keywords and self._persona_agent.judge_available:
            decision = self._persona_agent.judge_relevance(
                post_text, keywords=self.browse_keywords)
            if decision is not None and not decision.interested:
                logger.info("帖子与浏览目标无关，跳过互动 | {}",
                            "Post irrelevant to browse goal, skip | {}",
                            (decision.reason or "")[:60])
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 4)
                return

        # 去重：同一帖子本局已评论过则跳过，避免重复回复
        post_key = post_text.strip()
        if post_key in self.commented_texts:
            logger.info("该帖本局已评论过，跳过", "Already commented this post in this run, skip")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)
            return

        logger.info("帖子内容: {}", "Post: {}", post_text[:80])

        # 文本模型生成评论
        with self.driver.step("文本模型生成评论", "LLM generating comment"):
            comment = self._generate_comment(post_text)

        if not comment or not comment.strip():
            logger.warning("未生成有效评论", "No valid comment generated")
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)
            return

        comment = comment.strip().strip('"').strip("'")
        logger.info("评论（{}字）: {}...", "Comment ({} chars): {}...", len(comment), comment[:50])

        # 发送评论
        if self._post_comment(comment):
            self.comment_count += 1
            self.commented_texts.add(post_key)
            b64 = self.driver.take_screenshot()
            self.driver.record(("提交评论", "submitting comment"), subject=post_key[:40],
                               result=("已发送评论", "Comment sent"),
                               evidence=(f"评论_{comment[:15]}", b64))

        # 返回信息流
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(3, 6)

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """组合业务流"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始养号", "starting nurturing"),
                           result=("进入信息流浏览", "Started browsing feed"))

        self.driver.start_deadline(self.seconds)
        try:
            with self.driver.step("文本养号", "Text-based nurturing"):
                while True:
                    if self.driver.expired:
                        logger.info("已达到运行时长{}秒", "Reached {} seconds", self.seconds)
                        break

                    self._browse_and_comment()

                    logger.info("养号进度: 浏览{}条, 评论{}条",
                                "Progress: {} viewed, {} commented",
                                self.view_count, self.comment_count)

        except Exception as e:
            logger.error("养号流程异常(已浏览{}条, 已评论{}条): {}",
                         "Nurturing error (viewed {}, commented {}): {}",
                         self.view_count, self.comment_count, str(e))
            self.driver.record(("养号互动", "nurturing interaction"),
                               result=("中断：%s" % str(e)[:60],
                                       "Interrupted: %s" % str(e)[:60]))
            raise

        self.driver.record(("完成养号", "finishing nurturing"),
                      result=("浏览 %d 条，评论 %d 条"
                              % (self.view_count, self.comment_count),
                              "Viewed %d, commented %d"
                              % (self.view_count, self.comment_count)))
        logger.info("养号完成 | 浏览:{}, 评论:{}",
                    "Done | viewed:{}, commented:{}",
                    self.view_count, self.comment_count)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, ThreadsSmartNurturingParams)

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

    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps, app_name=Platform.THREADS.app_name, app_version="1.0.0",
                    task_name=register_task_name("Threads 养号", "Threads Nurturing"),
                    session_rebuild_minutes=args.session_rebuild_minutes or 15)

    nurturing = ThreadsSmartNurturing(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(
        task_func=nurturing.run_flow,
    )
