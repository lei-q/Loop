"""
小红书 口碑查验脚本 - 检查目标笔记评论区是否存在指定评论

Features:
    - 两种进入方式：帖子链接，或「作者主页链接 + 文章标题」按相似度匹配
    - 支持一次查验多条评论（按换行分隔），逐条匹配后汇总结果
    - 评论比对走框架公共方法 ``text_match_score``：完全包含直接命中，
      否则按相似度打分（阈值可配，默认 60%），兼容页面多余的昵称/时间缀
    - 自动展开评论区折叠内容，逐屏扫描直到全部命中或到底
    - 返回结果：评论全部存在 / 部分存在 / 评论不存在
"""
import sys
import os
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import (
    logger, register_task_name, parse_multiline, text_match_score, normalize_text,
)
from sma_autoui.platform import extract_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.xhs import XHSLoginChecker


@dataclass
class XHSCommentsCheckParams(BaseScriptArgs):
    """小红书口碑查验脚本业务参数"""
    target_url: str = field(default="", metadata={"help": "帖子链接；与「主页链接+文章标题」二选一"})
    author_url: str = field(default="", metadata={"help": "作者主页链接（配合文章标题使用）"})
    article_title: str = field(default="", metadata={"help": "文章标题（配合主页链接使用）"})
    title_match_threshold: int = field(default=60, metadata={"help": "标题相似度阈值（百分比，默认 60）"})
    comment_text: str = field(default="", metadata={"help": "需要查验的评论内容，多条按换行分隔", "required": True})
    comment_match_threshold: int = field(default=60, metadata={"help": "评论相似度阈值（百分比，默认 60；完全包含时直接命中）"})
    max_scrolls: int = field(default=30, metadata={"help": "评论区最多下滑屏数"})


class XHSCommentsCheck:
    """业务类：小红书口碑查验"""

    # 关键结果：只保留最终匹配上的完整评论内容
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSCommentsCheckParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url = extract_url(self.params.target_url, platform=Platform.XHS)
        self.author_url = extract_url(self.params.author_url, platform=Platform.XHS)
        self.article_title = self.params.article_title.strip()
        self.title_match_threshold = max(1, min(100, self.params.title_match_threshold)) / 100.0
        self.comment_texts = parse_multiline(self.params.comment_text)
        self.comment_match_threshold = max(1, min(100, self.params.comment_match_threshold)) / 100.0
        self.max_scrolls = self.params.max_scrolls

        # 查验结果
        self.result = ""
        # 命中评论时的现场截图 {评论: base64截图}，评论还在屏上时立即截取
        self.hit_screenshots = {}
        # 关键结果业务列是否已注册（只注册一次）
        self._key_result_registered = False

    # ================================================================
    #  入口：打开目标笔记
    # ================================================================
    def _open_link(self, url, zh_step="打开笔记链接", en_step="Open note link"):
        """通过链接直接打开页面（笔记或作者主页）"""
        with self.driver.step(zh_step, en_step):
            self.driver.browser.open_url(url)
            self.driver.random_wait(12)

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

    def _click_note_by_title(self, title):
        """扫描当前主页屏幕，按标题相似度点击最接近的笔记"""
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
            try:
                best_el.click()
                return True
            except Exception as e:
                logger.warning("点击匹配笔记失败: {}", "Click matched note failed: {}", e)
                return False

    def _open_note_from_profile(self, author_url, article_title):
        """主页进入模式：打开作者主页链接 → 按标题相似度定位并打开笔记"""
        with self.driver.step(f"主页进入: {article_title}", f"Open via profile: {article_title}"):
            self._open_link(author_url, "打开作者主页", "Open author profile")

            self.driver.random_wait(9)
            for i in range(10):
                if self._click_note_by_title(article_title):
                    self.driver.random_wait(3, 5)
                    logger.info("已从主页打开目标笔记: {}", "Opened target note from profile: {}",
                                article_title)
                    return True
                logger.info("主页第 {} 屏未匹配到标题，继续下滑",
                            "Title not matched on profile screen {}, scrolling", i + 1)
                self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                self.driver.random_wait(1, 3)

        raise RuntimeError("主页 10 屏内未找到标题匹配的笔记 / note title not found: %s" % article_title)

    def _open_target(self):
        """按参数选择进入方式：链接优先，其次主页链接+标题"""
        if self.target_url:
            self._open_link(self.target_url)
        elif self.author_url and self.article_title:
            self._open_note_from_profile(self.author_url, self.article_title)
        else:
            raise ValueError("必须提供帖子链接，或提供主页链接+文章标题 / "
                             "target_url or author_url+article_title required")

    # ================================================================
    #  评论区：展开折叠 + 查找评论
    # ================================================================
    def _open_comment_section(self) -> None:
        """点击评论按钮打开评论区（失败不影响正文采集）。"""
        comment_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"评论")]')],
            timeout=5,
            intent=("查找评论区域", "Find comment section"),
            critical=True,
        ).element
        if not comment_btn:
            logger.warning("未找到评论入口", "Comment entry not found")
            return
        comment_btn.click()
        self.driver.random_wait(2, 4)

    def _enter_comment_area(self):
        """判断视频/图文并进入评论区，返回是否为视频"""
        is_video = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]'),
            ],
            timeout=2,
            intent=("检测视频页面", "Detect video page"),
        ).element
        if is_video:
            logger.info("检测为视频页面", "Detected as video page")
            with self.driver.step("打开视频评论区", "Open video comments"):
                comment_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"评论")]'),
                    ],
                    timeout=5,
                    intent=("点击评论按钮", "Click comment button"),
                    critical=True,
                ).element
                comment_btn.click()
                self.driver.random_wait(2)
            return True

        logger.info("检测为图文页面", "Detected as article page")
        self._open_comment_section()
        return False

    def _expand_folds(self):
        """展开当前屏里的折叠评论 / 折叠回复"""
        expanded = 0
        folds = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "展开")]'),
                (AppiumBy.XPATH, '//android.widget.Button[contains(@text, "展开")]'),
            ],
            timeout=2,
            intent=("查找折叠评论", "Find folded comments"),
        ).elements
        for fold in folds or []:
            try:
                fold.click()
                expanded += 1
                self.driver.random_wait(1, 2)
            except Exception:
                continue
        if expanded:
            logger.info("已展开 {} 处折叠评论", "Expanded {} folded comments", expanded)
        return expanded

    def _find_comments(self, pending):
        """扫描当前屏评论，返回 {目标评论: (命中的页面原文, 相似度)}

        匹配交给框架公共方法 ``text_match_score`` + ``comment_match_threshold``：
        页面上的评论往往带着昵称、时间、点赞数等缀文，光靠字面包含会漏判。
        """
        targets = [t for t in pending if t and t.strip()]
        hits = {}
        if not targets:
            return hits
        text_views = self.driver.find_element(
            find_all=True,
            locators=[(AppiumBy.CLASS_NAME, "android.widget.TextView")],
            timeout=5,
            intent=("查找所有文本", "Find all text views"),
        ).elements
        for tv in text_views:
            try:
                text = tv.text
            except Exception:
                continue
            if not text:
                continue
            for t in targets:
                if t in hits:
                    continue
                score = text_match_score(t, text)
                if score >= self.comment_match_threshold:
                    hits[t] = (text, score)
            if len(hits) == len(targets):
                break
        return hits

    def _reached_bottom(self):
        """检查评论区是否到底"""
        bottom = self.driver.find_element(
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("到底")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().textContains("被折叠的评论")'),
            ],
            timeout=2,
            intent=("检查是否到底", "Check if reached bottom"),
        ).element
        return bottom is not None

    def _verify_comments(self, is_video):
        """逐屏展开并查找全部评论，返回 {评论: 命中原文或 ''}（'' 表示未命中）"""
        results = {}
        pending = list(self.comment_texts)
        # 已命中的页面评论原文（归一化后）：同一条评论只算一次，后续扫描到也不再计数
        matched_texts = set()
        for scroll in range(self.max_scrolls + 1):
            if scroll:
                logger.info("查验第 {} 屏评论", "Checking comment screen {}", scroll + 1)
            self._expand_folds()

            hits = self._find_comments(pending)
            for t, (matched, score) in hits.items():
                if t not in pending:
                    continue
                key = normalize_text(matched)
                if key in matched_texts:
                    logger.info("评论内容已命中过，跳过: {}", "Comment already matched, skip: {}",
                                matched[:60])
                    continue
                matched_texts.add(key)
                logger.info("评论存在，相似度 {:.0%}，命中内容: {} -> {}",
                            "Comment found (similarity {:.0%}): {} -> {}",
                            score, t[:40], matched[:80])
                # 发现匹配的评论，立即截图并上报，保证报告时间线 / 大屏实时可见
                shot = ""
                try:
                    shot = self.driver.take_screenshot()
                except Exception as e:
                    logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                if shot:
                    self.hit_screenshots[t] = shot
                results[t] = matched
                pending.remove(t)
                self.driver.record(
                    ("评论命中", "comment matched"),
                    subject=t[:40],
                    result=(f"相似度 {score:.0%}：{matched[:60]}",
                            f"similarity {score:.0%}: {matched[:60]}"),
                    evidence=(f"评论存在截图：{t[:20]}", shot) if shot else None,
                )
            if not pending:
                return results

            if scroll > 2 and self._reached_bottom():
                logger.info("评论已到底，仍有 {} 条未发现", "Reached comment bottom, {} still not found",
                            len(pending))
                break

            if is_video:
                self.driver.scroll_from_to(start_x_ratio=0.5, start_y_ratio=0.8,
                                           end_x_ratio=0.5, end_y_ratio=0.6)
            else:
                self.driver.smart_swipe(direction='UP', degree='SMALL')
            self.driver.random_wait(1, 3)

        for t in pending:
            results[t] = ""
        return results

    # ================================================================
    #  关键结果
    # ================================================================
    def _write_key_result(self, hit_results):
        """把最终匹配上的完整评论写入关键结果（未命中的不写）。"""
        try:
            kr = self.driver.key_result
            if not self._key_result_registered:
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="check")
            for matched in hit_results.values():
                if matched:
                    kr.add(comment_text=matched)
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """组合业务流"""
        self.login_checker.ensure_logged_in()

        total = len(self.comment_texts)
        subject = self.article_title or self.target_url or self.comment_texts[0][:40]
        self.driver.record(("开始口碑查验", "starting reputation check"),
                           subject=subject,
                           result=("查验 %d 条评论：%s" % (total, self.comment_texts[0][:40]),
                                   "Checking %d comments: %s" % (total, self.comment_texts[0][:40])))

        self._open_target()

        is_video = self._enter_comment_area()
        hit_results = self._verify_comments(is_video)
        found_count = sum(1 for v in hit_results.values() if v)
        missing = [t for t, v in hit_results.items() if not v]

        if found_count == total:
            self.result = "评论全部存在"
        elif found_count:
            self.result = f"部分存在({found_count}/{total})"
        else:
            self.result = "评论不存在"

        detail = "\n".join(
            f"{'√' if v else '×'} {t[:40]}" for t, v in hit_results.items())
        logger.info("查验明细:\n{}", "Check detail:\n{}", detail)

        # 关键结果：写入最终匹配上的完整评论
        self._write_key_result(hit_results)

        # 命中评论已在命中时逐条 record（含截图）；全部未命中才补拍一张「评论不存在」截图
        evidence = []
        if not found_count:
            try:
                screenshot = self.driver.take_screenshot()
            except Exception as e:
                logger.warning("截图失败: {}", "Screenshot failed: {}", e)
                screenshot = ""
            if screenshot:
                evidence.append(("评论不存在截图", screenshot))

        self.driver.record(("口碑查验完成", "reputation check finished"),
                           subject=subject,
                           result=("%s：存在 %d/%d，未找到：%s" % (
                               self.result, found_count, total,
                               "、".join(t[:40] for t in missing) or "无"),
                                   "%s: found %d/%d, missing: %s" % (
                                       self.result, found_count, total,
                                       ", ".join(t[:40] for t in missing) or "none")),
                           evidence=evidence or None)

        logger.info("口碑查验结果: {} | 评论共 {} 条", "Reputation check result: {} | total comments: {}",
                    self.result, total)


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSCommentsCheckParams)

    args = parser.parse_args()

    package_info = (Platform.XHS.package, Platform.XHS.activity)

    device = Device(device_name=args.deviceName, adb_port=args.adbPort)

    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps={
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
                    },
                    app_name=Platform.XHS.app_name, app_version="1.0.0",
                    task_name=register_task_name("小红书口碑查验", "XHS Reputation Check"))

    TaskRunner(driver=driver).run(
        task_func=XHSCommentsCheck(driver=driver, **vars(args)).run_flow
    )
