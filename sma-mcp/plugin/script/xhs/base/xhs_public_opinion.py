# -*- coding: utf-8 -*-
"""小红书文章舆情分析

流程：
    1. 打开目标文章：文章链接，或「小红书号 + 文章标题」从主页定位；
    2. 采集正文 / 截图 / 评论：视频读 content-desc，图文滚动取长文本，
       评论区最多扫描 10 屏，遇到「展开」自动展开楼中楼；
    3. 交给 ContentAgent 生成舆情分析；
    4. 关键结果只保留「舆情分析」与「文章截图」两列。
"""
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.platform.xhs import XHSLoginChecker

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name, text_match_score
from sma_autoui.ai import ContentAgent
from sma_autoui.platform import extract_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params


@dataclass
class XHSPublicOpinionParams(BaseScriptArgs):
    """小红书文章舆情分析业务参数"""
    target_url: str = field(default="", metadata={"help": "目标文章链接（单个）"})
    author_user_id: str = field(default="", metadata={"help": "主页进入模式：小红书号"})
    article_title: str = field(default="", metadata={"help": "主页进入模式：目标文章标题"})
    title_match_threshold: int = field(default=30, metadata={"help": "标题相似度阈值（百分比，默认 30）"})
    sentiment_requirement: str = field(default="", metadata={
        "help": "自定义舆情分析要求（如：重点关注负面口碑/价格讨论），为空则用默认分析框架"})
    resume_current: bool = field(default=False, metadata={
        "help": "已在小红书目标笔记页时从当前页面继续，跳过打开链接和搜索"})


class XHSPublicOpinion:
    """业务类：打开指定文章 → 采集正文/截图/评论 → 舆情分析"""

    KEY_RESULT_FIELDS = [
        {"key": "analysis", "label": "舆情分析", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSPublicOpinionParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url = extract_url(self.params.target_url, platform=Platform.XHS)
        self.author_user_id = (self.params.author_user_id or "").strip()
        self.article_title = (self.params.article_title or "").strip()
        self.title_match_threshold = max(1, min(100, self.params.title_match_threshold)) / 100.0
        self.sentiment_requirement = (self.params.sentiment_requirement or "").strip()
        self.resume_current = bool(self.params.resume_current)

        # 舆情分析 Agent（模型不可用时 available=False，分析自动跳过）
        self.content_agent = ContentAgent(requirement=self.sentiment_requirement)

        # 当前文章来源链接，供过程记录
        self.current_url = ""
        # 关键结果业务列是否已注册
        self._key_result_registered = False

    # ----------------------------------------------------------------
    #  打开文章
    # ----------------------------------------------------------------
    def _open_url(self) -> bool:
        """浏览器打开文章链接并跳转小红书 App。"""
        with self.driver.step(f"打开链接: {self.target_url}", f"Open URL: {self.target_url}"):
            self.driver.browser.open_url(self.target_url)
            self.driver.random_wait(8, 12)

            open_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "打开")]'),
                    (AppiumBy.XPATH,
                     '//android.widget.Button[@resource-id="com.android.chrome:id/message_primary_button"]'),
                ],
                timeout=10,
                intent=("点击在小红书打开", "Click open in XHS"),
            ).element
            if open_btn:
                open_btn.click()
                self.driver.random_wait(3)
                logger.info("已点击在小红书打开", "Clicked open in XHS")
            else:
                go_to_app = self.driver.find_ocr(['去APP看更多', '内打开'],
                                                 intent=("点击去APP看更多", "Click 'Go to App'"))
                if go_to_app.point:
                    x, y = go_to_app.point
                    self.driver.tap_by_adb(x, y)

            self.driver.random_wait(8, 12)
        return True

    def _search_user(self, user_id: str) -> None:
        """按小红书号搜索并进入用户主页。"""
        with self.driver.step(f"搜索: {user_id}", f"Search: {user_id}"):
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
            if not search_btn:
                logger.warning("未找到搜索入口", "Search entry not found")
                return
            search_btn.click()
            self.driver.random_wait(2)

            search_edit = self.driver.find_element(
                locators=[(AppiumBy.CLASS_NAME, 'android.widget.EditText')],
                timeout=5,
                intent=("输入搜索词", "Input search keyword"),
                critical=True,
            ).element
            if not search_edit:
                return
            search_edit.send_keys(user_id)
            self.driver.random_wait(2, 3)

            confirm_btn = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("搜索")')],
                timeout=5,
                intent=("点击搜索确认", "Click search confirm"),
            ).element
            if confirm_btn:
                confirm_btn.click()
                self.driver.random_wait(3, 6)
                logger.info("完成搜索: {}", "Search completed: {}", user_id)
                self.driver.record(("搜索小红书号", "searching user id"),
                                   subject=user_id,
                                   result=("已提交", "Search submitted"))

            user_id_text = self.driver.find_element(
                locators=[(AppiumBy.XPATH, f'//android.widget.TextView[@text="小红书号：{user_id}"]')],
                timeout=5,
                intent=("定位用户 id 元素", "Locate user id element"),
            ).element
            if user_id_text:
                user_id_text.click()
                self.driver.random_wait(3, 5)
                self.driver.record(("进入作者主页", "open author profile"),
                                   subject=user_id_text.get_attribute("text"),
                                   result=("已进入主页", "Profile opened"))
                return

            user_tab = self.driver.find_element(
                locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("用户")')],
                timeout=5,
                intent=("点击用户 tab", "Click user tab"),
            ).element
            if user_tab:
                user_tab.click()
                self.driver.random_wait(3, 5)

            user_id_text = self.driver.find_element(
                locators=[(AppiumBy.XPATH, f'//android.widget.TextView[@text="小红书号：{user_id}"]')],
                timeout=5,
                intent=("定位用户 id 元素", "Locate user id element"),
                critical=True,
            ).element
            if user_id_text:
                user_id_text.click()
                self.driver.random_wait(3, 5)
                self.driver.record(("进入作者主页", "open author profile"),
                                   subject=user_id_text.get_attribute("text"),
                                   result=("已进入主页", "Profile opened"))
            else:
                logger.error("未定位到用户 id 元素", "User id element not found")
                self.driver.record(("搜索小红书号", "search user id"),
                                   subject=user_id,
                                   result=("未搜索到当前小红书号", "User id not found"))

    def _click_note_by_title(self, title: str) -> bool:
        """扫描当前主页屏幕，按标题相似度点击最接近的笔记。"""
        with self.driver.step(f"扫描笔记,匹配标题：{title}", f"Scan notes, match title: {title}"):
            best_el, best_text, best_score = None, "", 0.0
            candidates = self.driver.find_element(
                find_all=True,
                locators=[(AppiumBy.CLASS_NAME, "android.widget.FrameLayout")],
                timeout=5,
                intent=("查找所有文本", "Find note titles"),
            ).elements
            for el in candidates:
                try:
                    text = (el.get_attribute("content-desc") or "").strip()
                except Exception:
                    continue
                if len(text) < 4:
                    continue
                score = text_match_score(title, text)
                if score > best_score:
                    best_el, best_text, best_score = el, text, score

            if best_el is None or best_score < self.title_match_threshold:
                return False

            logger.info("标题相似度命中: 「{}」≈「{}」({:.0%})",
                        "Title matched: \"{}\" ≈ \"{}\" ({:.0%})",
                        title, best_text, best_score)
            best_el.click()
            return True

    def _open_by_title(self) -> bool:
        """在作者主页最多下滑 10 屏，找到并打开目标标题的笔记。"""
        for i in range(10):
            if self._click_note_by_title(self.article_title):
                self.driver.random_wait(3, 5)
                logger.info("已从主页打开目标笔记: {}", "Opened target note from profile: {}",
                            self.article_title)
                self.driver.record(("主页进入目标笔记", "open note from profile"),
                                   subject=self.article_title,
                                   result=("已进入笔记详情", "Note opened"))
                return True
            logger.info("主页第 {} 屏未匹配到标题，继续下滑",
                        "Title not matched on profile screen {}, scrolling", i + 1)
            self.driver.smart_swipe(direction='UP', degree='MIDDLE')
            self.driver.random_wait(1, 3)

        self.driver.record(("下滑查找目标笔记", "scroll to find target note"),
                           subject=self.article_title,
                           result=("下滑 10 次未匹配到目标笔记",
                                   "not found after 10 scrolls"),
                           count=False)
        return False

    # ----------------------------------------------------------------
    #  采集
    # ----------------------------------------------------------------
    def _collect_article(self) -> dict:
        """采集当前文章的正文、截图与评论。"""
        is_video = False
        try:
            is_video = bool(self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]')],
                timeout=5,
                intent=("检查是否是视频", "Check if it's a video"),
            ).element)
        except Exception:
            is_video = False

        with self.driver.step("获取文章截图及正文", "get article screenshot and content"):
            title_and_content = []
            screenshots = []
            first_shot = self.driver.take_screenshot()
            if first_shot:
                screenshots.append(first_shot)
            if is_video:
                # 视频按间隔补 2 帧：一次请求送 3 帧，模型能串联画面变化
                for _ in range(2):
                    self.driver.random_wait(1, 2)
                    shot = self.driver.take_screenshot()
                    if shot:
                        screenshots.append(shot)
            if is_video:
                video_note_content = self.driver.find_element(
                    locators=[(AppiumBy.XPATH,
                               '//android.widget.TextView[@resource-id="com.xingin.xhs:id/noteContentText"]')],
                    timeout=5,
                    intent=("读取视频笔记文案", "Read video note content"),
                ).element
                if video_note_content:
                    text = (video_note_content.get_attribute("content-desc") or "").strip()
                    if text:
                        title_and_content.append(text)
            else:
                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=400)
                self.driver.random_wait(2, 4)

                text_views = self.driver.find_element(
                    find_all=True,
                    locators=[(AppiumBy.CLASS_NAME, "android.widget.TextView")],
                    timeout=5,
                    intent=("查找文本视图", "Find text views"),
                ).elements
                for tv in text_views:
                    try:
                        text = tv.text
                    except Exception:
                        continue
                    if text and text != "关注" and len(text.encode('utf-8')) > 18:
                        if text not in title_and_content:
                            title_and_content.append(text)
                        if len(title_and_content) >= 2:
                            break

        with self.driver.step("打开评论区域", "Open comment section"):
            self._open_comment_section()

        comments = self._scan_comments()
        return {
            "title": (title_and_content[0] if title_and_content else "").strip(),
            "content": "\n".join(t for t in title_and_content[1:] if t).strip(),
            "comments": comments,
            "screenshots": screenshots,
            "is_video": is_video,
        }

    def _open_comment_section(self) -> None:
        """点击评论按钮打开评论区（失败不影响正文采集）。"""
        comment_btn = self.driver.find_element(
            # 小红书不同版本给同一个入口返回过 Button、TextView 和普通
            # ViewGroup。只限定 Button 会在笔记详情页误判为入口不存在。
            # 优先使用 content-desc，最后才用可见文本兜底，避免把评论正文
            # 当成入口。
            locators=[
                (AppiumBy.XPATH, '//*[contains(@content-desc,"评论")]'),
                (AppiumBy.XPATH, '//*[contains(@text,"评论")]'),
            ],
            timeout=5,
            intent=("查找评论区域", "Find comment section"),
            critical=False,
        ).element
        if not comment_btn:
            logger.warning("未找到评论入口", "Comment entry not found")
            self.driver.record(("查看评论", "find comment section"),
                               result=("未找到评论入口，跳过评论采集",
                                       "Comment entry not found, skipped comment collection"),
                               count=False)
            return
        try:
            comment_btn.click()
        except Exception as exc:
            # 评论区是可选采集项。入口点击失败时继续保留正文和截图，
            # 让后续 ContentAgent 仍能产出分析结果。
            logger.warning("打开评论区失败: {}", "Failed to open comment section: {}", exc)
            self.driver.record(("查看评论", "find comment section"),
                               result=("评论入口点击失败，跳过评论采集",
                                       "Comment entry click failed, skipped comment collection"),
                               count=False)
            return
        self.driver.random_wait(2, 4)

    def _scan_comments(self) -> list:
        """滚动扫描评论区，最多 10 屏，遇到「展开」自动展开楼中楼。"""
        comments = []
        with self.driver.step("扫描一级评论、二级评论", "Collect comments and reply"):
            for scroll_count in range(10):
                try:
                    recycler = self.driver.find_element(
                        locators=[(AppiumBy.XPATH, '//androidx.recyclerview.widget.RecyclerView')],
                        timeout=5,
                        intent=("查找评论列表", "Find comment list"),
                    ).element
                    if not recycler:
                        logger.warning("评论列表未找到", "Comment list not found")
                        self.driver.record(("查看评论", "find comment list"),
                                           result=("未找到", "not found"), count=False)
                        break

                    with self.driver.step("扫描展开回复", "Scan and expand replies"):
                        for _ in range(3):
                            expand_btn = self.driver.find_element(
                                locators=[(AppiumBy.XPATH,
                                           '//android.widget.TextView[starts-with(@text,"展开")]')],
                                timeout=2,
                                intent=("查找展开按钮", "Find expand button"),
                            ).element
                            if not expand_btn:
                                break
                            x1, y1, _, _ = self.driver.element_bounds(expand_btn)
                            if y1 > self.driver.screen_height * 0.8:
                                break
                            expand_btn.click()
                            self.driver.random_wait(1, 2)

                    with self.driver.step("扫描评论", "Scan comments"):
                        try:
                            text_views = recycler.find_elements(
                                AppiumBy.XPATH,
                                "//androidx.recyclerview.widget.RecyclerView//android.widget.TextView")
                        except Exception:
                            text_views = []
                        for tv in text_views:
                            try:
                                text = tv.text
                                x1, _, _, _ = self.driver.element_bounds(tv)
                                if len(text.encode('utf-8')) <= 12:
                                    continue
                                entry = None
                                if 200 > x1 > 150:
                                    entry = f"一级评论 : {text}"
                                elif 200 < x1 < 300:
                                    entry = f"二级评论 : {text}"
                                if entry and entry not in comments:
                                    comments.append(entry)
                            except Exception:
                                continue

                    self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                    self.driver.random_wait(2, 4)

                    if scroll_count > 3:
                        bottom = self.driver.find_element(
                            locators=[
                                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("到底")'),
                                (AppiumBy.ANDROID_UIAUTOMATOR,
                                 'new UiSelector().textContains("被折叠的评论")'),
                            ],
                            timeout=2,
                            intent=("检查是否到底", "Check if reached bottom"),
                        ).element
                        if bottom:
                            logger.info("已到底", "Reached bottom")
                            break
                except Exception:
                    break

        logger.info("本次采集评论 {} 条", "Collected {} comments", len(comments))
        return comments

    # ----------------------------------------------------------------
    #  舆情分析 / 关键结果
    # ----------------------------------------------------------------
    def _analyze(self, article: dict) -> str:
        """把文章正文、截图与评论交给 ContentAgent 做舆情分析（失败返回空串）。"""
        with self.driver.step("进行舆情倾向分析", "Analyze sentiment"):
            analysis = ""
            if self.content_agent.available:
                try:
                    analysis = self.content_agent.content_analysis(
                        title=article.get("title", ""),
                        content=article.get("content", ""),
                        comments=article.get("comments") or [],
                        image_b64=article.get("screenshots") or [],
                        requirement=self.sentiment_requirement,
                    ) or ""
                except Exception as exc:
                    logger.warning("舆情分析失败: {}", "Sentiment analysis failed: {}", exc)
            else:
                logger.warning("内容模型不可用，跳过舆情分析",
                               "Content model unavailable, skip sentiment analysis")

            if analysis:
                self.driver.record(("舆情分析", "sentiment analysis"),
                                   subject=article.get("title") or "-",
                                   result=(analysis[:60], analysis[:60]))
            else:
                self.driver.record(("舆情分析", "sentiment analysis"),
                                   subject=article.get("title") or "-",
                                   result=("未生成（模型不可用或调用失败）",
                                           "Not generated (model unavailable or failed)"))
            return analysis

    def _write_key_result(self, analysis: str) -> None:
        """关键结果只写舆情分析一条业务列。"""
        try:
            kr = self.driver.key_result
            if not self._key_result_registered:
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="opinion")
            kr.add(analysis=analysis)
        except Exception as exc:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", exc)

    # ----------------------------------------------------------------
    #  主流程
    # ----------------------------------------------------------------
    def _resume_current_page(self) -> bool:
        """核验当前页面后续跑，不替用户重新搜索或打开其他帖子。"""
        package = getattr(self.driver.driver, "current_package", "") or ""
        activity = getattr(self.driver.driver, "current_activity", "") or ""
        if package != Platform.XHS.package:
            raise RuntimeError(f"当前前台不是小红书：{package or '未知'}")
        if "NoteDetail" not in activity and "note" not in activity.lower():
            raise RuntimeError(f"当前页面不是小红书笔记详情页：{activity or '未知'}")
        self.driver.record(("复用当前笔记页面", "resume current note page"),
                           result=("已核验，跳过打开文章", "Verified, skipped opening the article"))
        return True

    def run_flow(self):
        """主业务流：打开指定文章 → 采集 → 舆情分析 → 输出关键结果。"""
        # 当前页续跑是只读采集。详情页通常没有底部「我」入口，不能用
        # XHSLoginChecker 的首页规则判断登录状态，否则会把正常详情页误报为未登录。
        if not self.resume_current:
            self.login_checker.ensure_logged_in()

        if not self.resume_current and not self.target_url and not (self.author_user_id and self.article_title):
            logger.error("未配置目标文章", "No target article configured")
            self.driver.record(("舆情分析", "opinion analysis"),
                               result=("未配置目标文章（需要文章链接，或小红书号 + 标题）",
                                       "No target article (need URL, or user id + title)"))
            return

        self.driver.record(("开始文章舆情分析", "start article opinion analysis"),
                           subject=self.target_url or (f"{self.author_user_id}/{self.article_title}" if self.article_title else "当前笔记"),
                           result=(("准备复用当前笔记页面", "Ready to resume the current note")
                                   if self.resume_current else
                                   ("准备打开文章", "Ready to open article")))

        opened = False
        if self.resume_current:
            try:
                opened = self._resume_current_page()
            except Exception as e:
                logger.error("复用当前页面失败: {}", "Could not resume current page: {}", e)
                self.driver.record(
                    ("复用当前页面失败", "Could not resume current page"),
                    result=(str(e), str(e)),
                )
                raise
        elif self.target_url:
            self.current_url = self.target_url
            for attempt in range(3):
                try:
                    self._open_url()
                    opened = True
                    break
                except Exception as e:
                    if attempt < 2:
                        logger.warning("重试 {}/{}", "Retry {}/{}", attempt + 1, 2)
                        self.driver.random_wait(3)
                    else:
                        logger.error("处理链接最终失败: {}", "Final failure: {}", e)
        else:
            self._search_user(self.author_user_id)
            opened = self._open_by_title()

        if not opened:
            self.driver.record(("文章舆情分析", "article opinion analysis"),
                               result=("文章未打开，任务结束", "Article not opened, task ends"))
            return

        try:
            article = self._collect_article()
        except Exception as exc:
            logger.warning("采集文章失败: {}", "Collect article failed: {}", exc)
            article = None

        if article is None:
            self.driver.record(("文章舆情分析", "article opinion analysis"),
                               result=("采集失败，任务结束", "Collection failed, task ends"))
            return

        analysis = self._analyze(article)
        self._write_key_result(analysis)

        # 退出文章详情，避免下次任务停在详情页
        try:
            self.driver.press_keycode(AndroidKey.BACK)
        except Exception:
            pass

        self.driver.record(("完成文章舆情分析", "finish article opinion analysis"),
                           subject=article.get("title") or "-",
                           result=("评论 %d 条，舆情分析%s"
                                   % (len(article.get("comments") or []),
                                      "已生成" if analysis else "未生成"),
                                   "%d comments, analysis %s"
                                   % (len(article.get("comments") or []),
                                      "generated" if analysis else "not generated")))
        logger.info("文章舆情分析完成: 标题={}，评论={} 条",
                    "Article opinion analysis done: title={}, comments={}",
                    (article.get("title") or "-")[:30], len(article.get("comments") or []))


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, XHSPublicOpinionParams)

    args = parser.parse_args()

    package_info = (Platform.XHS.package, Platform.XHS.activity)

    # 1. 初始化环境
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
                    app_name=Platform.XHS.app_name, app_version="1.0.0",
                    task_name=register_task_name("小红书公关舆情采集", "XHS Public Opinion"))

    # 2. 实例化业务类
    opinion = XHSPublicOpinion(driver=driver, **vars(args))

    # 3. 交给引擎运行（文章分析可能等待评论区加载，保持会话）
    TaskRunner(driver=driver, keep_alive=True).run(task_func=opinion.run_flow)
