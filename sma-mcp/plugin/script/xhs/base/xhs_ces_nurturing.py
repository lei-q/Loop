"""
小红书 养号脚本 - 精准养号、浏览互动、获取爆文

Features:
    - 检查登录状态 → 进入关注 tab（可选）
    - 循环浏览：随机搜索 → 浏览列表 → AI 内容识别/关键词匹配
    - 进入帖子（视频/图文）→ 点赞/收藏
    - CES 计算 + 动态概率调整
    - 热门帖子 CSV 保存 + 上传
"""
import sys
import os
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.common import SessionUnavailableError, raise_if_blocking
from sma_autoui.common.report import TaskReport

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import add_dataclass_arguments
from sma_autoui.platform.xhs import XHSLoginChecker

from sma_autoui.common import register_task_name, task_display_name
from sma_autoui.base import BaseNurturingParams, NurturingBase


@dataclass
class XHSNurturingParams(BaseNurturingParams):
    """小红书养号脚本业务参数"""
    only_follow_page: int = field(default=0, metadata={
        "help": "仅关注页模式",
        "choices": {0: "关闭", 1: "开启"},
    })

    # def __post_init__(self):
    #     super().__post_init__()


class XHSNurturing(NurturingBase):
    """业务类：小红书养号脚本（精准养号_浏览互动_获取爆文）"""

    PARAMS_CLASS = XHSNurturingParams
    LOGIN_CHECKER_CLASS = XHSLoginChecker
    CSV_DIR_NAME = "xhs_hot_posts"
    LIVE_BOARD = True

    def _init_business(self):
        """复用 xhs/tiktok 风格默认 init，再追加 follow_only_mode"""
        super()._init_business()
        self.only_follow_page = self.params.only_follow_page != 0
        # 任务过程报告：写给运营看的时间线，收尾时由 report.bind(runner) 自动落 Markdown
        self.report = TaskReport(task_display_name(self.driver.task_name),
                                 job_id=self.job_id, scope=self.account_id)

    def _get_post_stats(self):
        """获取笔记/视频的点赞、收藏、评论数量"""
        stats = {'likes': 0, 'collects': 0, 'comments': 0}

        try:
            # 获取点赞数 (content-desc="点赞 1657")
            like_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"点赞")]'),
                ],
                timeout=2,
                intent=("获取点赞数", "Get like count"),
            ).element
            if like_btn:
                desc = like_btn.get_attribute('content-desc')
                text = desc.replace('点赞', '').strip()
                stats['likes'] = self._parse_count(text)

            # 获取收藏数 (content-desc="收藏 625")
            collect_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.LinearLayout[contains(@content-desc, "收藏")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"收藏")]'),
                ],
                timeout=2,
                intent=("获取收藏数", "Get collect count"),
            ).element
            if collect_btn:
                desc = collect_btn.get_attribute('content-desc')
                text = desc.replace('收藏', '').strip()
                stats['collects'] = self._parse_count(text)

            # 获取评论数 (content-desc="评论 90")
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc,"评论")]'),
                ],
                timeout=2,
                intent=("获取评论数", "Get comment count"),
            ).element
            if comment_btn:
                desc = comment_btn.get_attribute('content-desc')
                text = desc.replace('评论', '').strip()
                stats['comments'] = self._parse_count(text)

            logger.info("内容数据统计 - 点赞:{}, 收藏:{}, 评论:{}",
                        "Content stats - likes:{}, collects:{}, comments:{}",
                        stats['likes'], stats['collects'], stats['comments'])

        except Exception as e:
            # 会话失效不能当「统计数据拿不到」处理，直接交给 TaskRunner 重连
            raise_if_blocking(e)
            logger.warning("获取内容统计数据失败: {}", "Failed to get content stats: {}", e)

        return stats

    def _handle_note_page(self):
        """处理图文笔记页面"""
        is_note = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH,
                 '//android.widget.FrameLayout[contains(@content-desc, "双指左划或右划即可查看更多内容")]'),
            ],
            timeout=5,
            intent=("检测图文笔记", "Detect image-text note"),
        ).element

        if is_note:
            logger.info("进入图文笔记页面", "Entered image-text note page")

            # 双击点赞
            if random.random() < self.like_action_prob:
                rnd = random.randint(1, 5)
                cx = self.driver.screen_width // 2 + rnd
                cy = self.driver.screen_height // 2 + rnd
                self.driver.tap_by_adb(cx, cy, n_clicks=2)
                self.driver.random_wait(1, 5)
                self.driver.record(("点赞", "liking"),
                                   result=("双击屏幕", "Double-tapped screen"))

            # 上滑查看评论
            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
            self.driver.random_wait(3, 8)

            # 收藏
            if random.random() < self.collect_action_prob:
                collect_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc, "收藏")]'),
                    ],
                    timeout=3,
                    intent=("点击收藏", "Click collect"),
                ).element
                if collect_btn:
                    collect_btn.click()
                    self.driver.random_wait(1, 5)
                    self.driver.record(("收藏", "saving"),
                                       result=("已点击收藏", "Saved"))

    def _handle_video_page(self):
        """处理视频页面"""
        logger.info("进入视频页面", "Entered video page")

        swipe_times = random.randint(5, 10) if not self.search_keywords else 1

        for i in range(swipe_times):
            if self.driver.expired:
                break
            # 双击点赞
            if random.random() < self.like_action_prob:
                rnd = random.randint(1, 5)
                cx = self.driver.screen_width // 2 + rnd
                cy = self.driver.screen_height // 2 + rnd
                self.driver.tap_by_adb(cx, cy, n_clicks=2)
                self.driver.random_wait(1, 5)
                self.driver.record(("点赞", "liking"),
                                   result=("双击屏幕", "Double-tapped screen"))

            self.driver.random_wait(3, 8)

            # 收藏
            if random.random() < self.collect_action_prob:
                collect_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[starts-with(@content-desc, "收藏")]'),
                    ],
                    timeout=3,
                    intent=("点击收藏", "Click collect"),
                ).element
                if collect_btn:
                    collect_btn.click()
                    self.driver.random_wait(1, 5)
                    self.driver.record(("收藏", "saving"),
                                       result=("已点击收藏", "Saved"))

            if swipe_times > 1:
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)

    def _enter_and_interact(self, item=None):
        """进入帖子并互动（视频/图文判断 + CES + 互动操作）"""
        # 判断是视频还是图文
        is_video = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]'),
            ],
            timeout=5,
            intent=("检测视频页面", "Detect video page"),
        ).element

        # 进入帖子互动
        if is_video:
            self._handle_video_page()
        else:
            # 获取统计数据
            stats = self._get_post_stats()
            ces = 0
            # target 是定位结果，value 即这篇文章在屏幕上的代表文字
            title = (getattr(item, 'value', '') or getattr(item, 'label_text', '')
                     or 'Unknown') if item else 'Unknown'
            if stats:
                ces = self._calculate_ces(stats)
                self._adjust_interaction_probability(ces)
                self.driver.record(
                    ("评估内容", "evaluating content"), subject=title,
                    result=(self._ces_desc(ces, stats),
                            "CES=%d (likes %d + saves %d + comments %d×4), threshold %d"
                            % (ces, stats.get('likes', 0), stats.get('collects', 0),
                               stats.get('comments', 0), self.score_threshold)))

                if ces > self.score_threshold:
                    self._save_hot_post_to_csv(ces, stats, title)
                    self.driver.record(("记录爆文", "recording viral post"), subject=title,
                                       result=("CES=%d，已写入 CSV" % ces,
                                               "CES=%d, written to CSV" % ces))
            self._handle_note_page()

        # 返回列表
        self.driver.random_wait(2, 4)
        self.driver.press_keycode(AndroidKey.BACK)
        # 判断一下是否真的返回列表了,有可能是直播间，有弹窗什么的，要多按一次返回

        if not self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'androidx.viewpager.widget.ViewPager'),
                ],
                timeout=5,
                intent=("判断是否返回列表", "Check if back to list"),
        ).found:
            logger.warning("多次返回仍未回到列表", "Failed to return to list")
            self.driver.press_keycode(AndroidKey.BACK)

        self.driver.random_wait(3, 5)

    def _recognize_and_interact(self, keyword: str):
        """语义 OCR 定位 → 逐篇点击互动。

        截图 ──> ``find_semantic(mode="ocr")``：模型只指认每篇文章在屏幕上的一段
        代表文字，坐标由本地 OCR「唯一包含」匹配给出；``exclude`` 携带已看清单做
        提示层去重，脚本再做一次硬过滤。第 2 篇起页面可能位移，用该篇文字在当前屏
        做 ``find_ocr(strict=True)`` 重新反查，绝不复用旧坐标。
        """
        with self.driver.step("AI 内容识别", "AI Content Recognition"):
            seen = self.seen_store
            # 同一段要求同时用于 AI 调用和任务记录，避免两条日志描述对不上
            intent = ("找出与 %s 相关、值得互动的内容，注意每篇内容只给一段屏幕上可见的代表文字" % keyword,
                      "Find posts related to %s; one visible on-screen text per post" % keyword)

            screenshot_b64 = self.driver.take_screenshot()
            if not screenshot_b64:
                logger.warning("截图失败，跳过 AI 识别", "Screenshot failed, skip AI recognition")
                self.driver.record(("识别屏幕内容", "Locate on screen"), subject=intent,
                                   result=("截图失败，跳过本轮",
                                           "Screenshot failed, skipped this round"))
                return

            result = self.driver.find_semantic(
                intent,
                mode="ocr",
                find_all=True,
                exclude=seen.brief(),
                screenshot_b64=screenshot_b64,
            )
            if not result.targets:
                logger.info("未识别到可定位的 {} 内容：{}",
                            "No locatable {} content: {}", keyword, result.reason)
                self.driver.record(("识别屏幕内容", "Locate on screen"), subject=intent,
                                   result=("无可定位内容：%s" % (result.reason or "-"),
                                           "Nothing locatable: %s" % (result.reason or "-")))
                return

            # 提示层之外再做一次硬过滤：模型不听话也挡住重复内容
            plans = []
            for target in result.targets:
                text = target.value or target.label_text
                if not text:
                    continue
                if seen.is_seen(text):
                    logger.info("历史去重跳过: {}", "Seen-history skipped: {}", text[:30])
                    self.driver.record(("跳过重复内容", "skipping duplicate content"),
                                       subject=text[:40],
                                       result=("与已看内容重复",
                                               "Duplicate of content already viewed"))
                    continue
                plans.append(target)
            if not plans:
                logger.info("本屏内容与已看过内容重复，跳过本轮",
                            "All posts on this screen were already viewed, skip round")
                self.driver.record(("识别屏幕内容", "Locate on screen"), subject=intent,
                                   result=("本屏内容均已看过",
                                           "All posts on this screen already viewed"))
                return
            logger.info("AI 指认并定位 {} 篇与 {} 相关的内容",
                        "AI located {} posts related to {}", len(plans), keyword)
            self.driver.record(("识别屏幕内容", "Locate on screen"), subject=intent,
                               result=("定位 %d 篇可互动内容" % len(plans),
                                       "%d posts located for interaction" % len(plans)))

        with self.driver.step("点击匹配内容", "Click Match"):
            for idx, target in enumerate(plans, 1):
                if self.driver.expired:
                    break
                text = target.value or target.label_text

                x, y = target.point
                # 第 2 篇起，页面已经「进笔记 -> 返回列表」，布局可能变化。
                # 用该篇代表文字在当前屏严格反查，绝不复用旧坐标。
                if idx > 1:
                    cur = self.driver.find_ocr(
                        texts=[text], strict=True,
                        intent=("当前屏重定位", "Re-locate on current screen"))
                    if cur.found:
                        x, y = cur.point
                        logger.info("当前屏 OCR 重新命中 '{}' → ({}, {})：{}",
                                    "Re-located '{}' -> ({}, {}): {}",
                                    text[:30], x, y, target.reason or "")
                    else:
                        # 列表返回后滚动位置通常恢复，旧坐标大概率仍有效；
                        # 但必须明示这是兜底，不能伪装成「命中」误导排查。
                        logger.warning("当前屏重定位失败({})，沿用识别时坐标 ({}, {})：{}",
                                       "Re-location failed ({}), using original coords ({}, {}): {}",
                                       cur.reason, x, y, target.reason or "")
                else:
                    logger.info("OCR 命中 '{}' → ({}, {})：{}",
                                "OCR hit '{}' -> ({}, {}): {}", text[:30], x, y,
                                target.reason or "")
                self.driver.tap(x, y)
                seen.add(text)
                self.driver.record(("打开内容", "opening content"), subject=text[:40],
                                   result=("命中并进入", "Matched and opened"), x=x, y=y)
                self.driver.random_wait(8, 15)

                self._enter_and_interact(target)

    def _search_and_browse(self, search_word: str):
        """搜索并浏览"""
        with self.driver.step(f"搜索: {search_word}", f"Search: {search_word}"):
            # 点击搜索按钮
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="搜索"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="搜索"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="搜索" or (@text="搜索" and @clickable="true")]'),
                ],
                timeout=5,
                intent=("点击搜索", "Click search"),
            ).element
            if not search_btn:
                raise RuntimeError("xhs search entry missing")
            search_btn.click()
            self.driver.random_wait(2)

            # 输入搜索词
            search_edit = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索词", "Input search keyword"),
            ).element
            if not search_edit:
                raise RuntimeError("xhs search input missing")

            search_edit.send_keys(search_word)
            self.driver.random_wait(2, 3)

            # 点击搜索确认
            confirm_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[not(self::android.widget.EditText) and (@text="搜索" or @content-desc="搜索") and @clickable="true"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[@text="搜索" or @content-desc="搜索"]'),
                ],
                timeout=5,
                intent=("点击搜索确认", "Click search confirm"),
            ).element
            if not confirm_btn:
                raise RuntimeError("xhs search submit missing")
            confirm_btn.click()
            self.driver.random_wait(3, 6)
            logger.info("完成搜索: {}", "Search completed: {}", search_word)
            self.driver.record(("搜索关键词", "searching keywords"),
                               subject=search_word,
                               result=("已提交", "Search submitted"))

            video_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("视频")'),
                ],
                timeout=5,
                intent=("点击视频 tab", "Click video tab"),
            ).element
            if video_tab:
                # 倾向于看视频
                video_tab.click()
                self.driver.random_wait(3, 5)

    def _open_random_feed_item(self):
        """从当前信息流随机点开一条图文笔记，进入内容页做点赞/收藏后返回。

        不依赖关键词：关注页、搜索结果页、推荐流都可以用。
        """
        feed_view = self.driver.find_element(
            locators=[
                (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.RecyclerView'),
            ],
            timeout=5,
            intent=("检测笔记列表", "Detect note list"),
        ).element
        if feed_view:
            # 扫描列表中的笔记描述
            feed_items = feed_view.find_elements(AppiumBy.XPATH, '//android.widget.FrameLayout')
            if not feed_items:
                logger.warning("笔记列表为空，跳过本轮", "Feed list is empty, skip this round")
                return

            valid_items = []
            for item in feed_items:
                has_img = item.find_elements(AppiumBy.XPATH, './/android.widget.ImageView')
                has_txt = item.find_elements(AppiumBy.XPATH, './/android.widget.TextView')
                if not (has_img and has_txt and has_txt[0].text):
                    continue
                rect = item.rect
                # screen_height = self.driver.screen_height
                if rect['y'] < 380:
                    continue
                # if rect['height'] > screen_height * 0.5:
                #     continue
                valid_items.append((item, has_txt[0].text))
                logger.info("有效笔记: {}", "Valid note: {}", has_txt[0].text)
            if not valid_items:
                logger.warning("无有效笔记(需同时含图片和文字)，跳过本轮",
                               "No valid notes (need both image and text), skip this round")
                return

            feed_item, title_text = random.choice(valid_items)
            logger.info(
                "选中笔记: 标题='{}', 有效 {} / 共 {} 条",
                "Selected note: title='{}', {} valid / {} total items",
                title_text, len(valid_items), len(feed_items),
            )
            self.driver.record(("挑选内容", "selecting content"), subject=title_text[:40],
                               result=("%d 篇有效 / 共 %d 条"
                                       % (len(valid_items), len(feed_items)),
                                       "%d valid / %d total"
                                       % (len(valid_items), len(feed_items))))
            feed_item.click()

            self.driver.random_wait(3, 5)
            # 判断内容类型并互动
            is_video = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="暂停"]'),
                ],
                timeout=5,
                intent=("检测视频页面", "Detect video page"),
            ).element

            if is_video:
                self._handle_video_page()
            else:
                stats = self._get_post_stats()
                if stats:
                    ces = self._calculate_ces(stats)
                    self._adjust_interaction_probability(ces)
                    self.driver.record(
                        ("评估内容", "evaluating content"), subject=title_text[:40],
                        result=(self._ces_desc(ces, stats),
                                "CES=%d (likes %d + saves %d + comments %d×4), threshold %d"
                                % (ces, stats.get('likes', 0), stats.get('collects', 0),
                                   stats.get('comments', 0), self.score_threshold)))

                self._handle_note_page()

            # 返回列表
            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2, 4)
            # 判断一下是否真的返回列表了,有可能是直播间，有弹窗什么的，要多按一次返回
            if not self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//androidx.viewpager.widget.ViewPager'),
                    ],
                    timeout=5,
                    intent=("判断是否返回列表", "Check if back to list"),
            ).element:
                self.driver.press_keycode(AndroidKey.BACK)

            self.driver.random_wait(3, 5)

    def run_flow(self):
        """主业务流"""

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        # 如果仅关注模式，进入关注 tab
        if self.only_follow_page:
            with self.driver.step("进入关注页", "Enter Follow Page"):
                follow_tab = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//androidx.appcompat.app.ActionBar.Tab[@content-desc="关注"]'),
                        (AppiumBy.XPATH, '//android.widget.TextView[@text="关注"]'),
                    ],
                    timeout=5,
                    intent=("点击关注 tab", "Click follow tab"),
                    critical=True,
                ).element
                if not follow_tab:
                    raise RuntimeError("xhs follow tab missing")
                follow_tab.click()
                self.driver.random_wait(1, 5)
                logger.info("已进入关注页", "Entered follow page")

        start_time = time.time()
        self.driver.start_deadline(self.run_seconds)
        with self.driver.step("随机浏览和互动", "Random browse and interact"):
            self._browse_rounds(start_time)


    def _browse_rounds(self, start_time: float) -> None:
        """浏览主循环：达到设定时长就返回；会话异常交给 run_flow 恢复后重入。"""
        while True:
            is_search = False

            # 检查运行时长
            with self.driver.step("检查运行时长", "Check runtime"):
                if self.driver.expired:
                    logger.info("已达到设定时长 {} 秒", "Reached set duration {} seconds", self.run_seconds)
                    self.driver.record(
                        ("结束任务", "ending task"),
                        result=("浏览 %d 轮，达到设定时长 %d 秒"
                                % (self.view_count, self.run_seconds),
                                "Browsed %d rounds, reached the %d-second limit"
                                % (self.view_count, self.run_seconds)))
                    break

            # 随机搜索
            with self.driver.step("随机搜索", "Random search"):
                if (self.search_keywords and random.random() < self.search_action_prob
                        and not self.only_follow_page):
                    search_w = random.choice(self.search_keywords_list)
                    if search_w:
                        is_search = True
                        self._search_and_browse(search_w)

            # 浏览列表
            with self.driver.step("浏览列表", "Browse feed"):
                swipe_times = random.randint(10, 20)

                for i in range(swipe_times):
                    if self.driver.expired:
                        break
                    self.view_count += 1
                    logger.info("进行第 {} 次浏览", "Browsing round {}", self.view_count)
                    for i in range(random.randint(1, 4)):
                        if self.driver.expired:
                            break
                        self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
                        self.driver.random_wait(1, 8)

                    # 关注页：不搜索，直接随机点开一条关注内容并互动
                    if self.only_follow_page:
                        self._open_random_feed_item()
                    elif self.search_keywords_list and self.enable_ai_agent and not is_search:
                        # 每轮只挑一个关键词：一篇内容只对应一个关键词，
                        # 不要把整串关键词塞给模型，否则一篇会被判成命中多个词
                        self._recognize_and_interact(
                            keyword=random.choice(self.search_keywords_list))
                    elif self.search_keywords_list:
                        # 关键词匹配模式,搜索不适用AI进行识别内容
                        self._open_random_feed_item()
                    else:
                        # 无搜索词，简单浏览
                        extra_swipes = random.randint(1, 8)
                        for _ in range(extra_swipes):
                            if self.driver.expired:
                                break
                            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
                            self.driver.random_wait(1, 5)

            # 搜索后返回主页
            with self.driver.step("检查是否返回首页", "Check if back to home"):
                if is_search:
                    for _ in range(4):
                        self.driver.press_keycode(AndroidKey.BACK)
                        self.driver.random_wait(3, 5)
                        if self.driver.find_element(
                                locators=[
                                    (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="我"]')
                                ],
                                timeout=5,
                                intent=("检查是否返回首页", "Check if back to home"),
                        ).element:
                            logger.info("已返回首页", "Back to home page")
                            break

            self.driver.random_wait(2, 8)
            elapsed = time.time() - start_time
            logger.info("已过去 {:.0f} 秒", "Elapsed {:.0f} seconds", elapsed)


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSNurturingParams)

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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.XHS.app_name, app_version="1.0.0",
                    task_name=register_task_name("小红书养号", "XHS Nurturing"),
                    session_rebuild_minutes=args.session_rebuild_minutes or 15)

    # 2. 实例化业务类
    nurturing = XHSNurturing(driver=driver, **vars(args))

    # 3. 交给健壮的引擎运行
    runner = TaskRunner(driver=driver)
    nurturing.report.bind(runner)  # 收尾自动生成过程报告（有 job_id 才回传）
    runner.run(
        task_func=nurturing.run_flow
    )
