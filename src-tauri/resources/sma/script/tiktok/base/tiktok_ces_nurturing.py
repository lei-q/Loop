"""TikTok 精准养号脚本 - 按关键词浏览内容并执行点赞、评论等互动"""

import sys
import os
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.models import parse_social_number

# 允许直接运行脚本时 import sma_autoui
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, FMT_FILENAME
from sma_autoui.common.report import TaskReport
from sma_autoui.platform import extract_url, resolve_unique_url, Platform
from sma_autoui.config.script_args import add_dataclass_arguments
from sma_autoui.platform.tiktok import TikTokLoginChecker

from sma_autoui.common import register_task_name, task_display_name
from sma_autoui.base import BaseNurturingParams, NurturingBase


@dataclass
class TikTokNurturingParams(BaseNurturingParams):
    """TikTok 养号脚本业务参数"""
    # 覆盖通用字段默认值以保持原 TikTok 行为
    # search_action_prob: int = field(default=5, metadata={"help": "搜索概率 (%)"})
    # TikTok 特有
    # comment_list: str = field(default="", metadata={"help": "评论内容（换行分隔）"})
    pass

    # def __post_init__(self):
    #     super().__post_init__()
    # self.search_word = (self.search_keywords or "").replace("\\n", "\n")
    # self.comment_list = (self.comment_list or "").replace("\\n", "\n")


class TikTokNurturing(NurturingBase):
    """业务类：TikTok 养号脚本（精准养号_评论引流_获取爆文）"""

    PARAMS_CLASS = TikTokNurturingParams
    LOGIN_CHECKER_CLASS = TikTokLoginChecker
    CSV_DIR_NAME = "tiktok_hot_posts"

    def _init_business(self):
        """复用 xhs/tiktok 风格默认 init，再追加 comment_list"""
        super()._init_business()
        # self.comment_list = self.params.comment_list
        # 任务过程报告：写给运营看的时间线，收尾时由 report.bind(runner) 自动落 Markdown
        self.report = TaskReport(task_display_name(self.driver.task_name),
                                 job_id=self.job_id, scope=self.account_id)

    def _get_ces_stats(self):
        """获取视频的点赞、收藏、评论数量"""
        stats = {'likes': 0, 'collects': 0, 'comments': 0}

        # Get post stats
        # view_count = self.driver.smart_find(
        #     locators=[(AppiumBy.XPATH,
        #                '//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/view_entrance_text"]')],
        #     timeout=10,
        #     intent=("获取观看数", "get view count")
        # )
        # if view_count:
        #     view_count = parse_social_number(view_count.text.replace("view", "").replace("s", ""))

        comment_ele = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.zhiliaoapp.musically:id/e9b'),
                (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Read or add comments.")]')],
            timeout=4,
            intent=("获取评论数", "get comment count")
        ).element
        if comment_ele:
            comment_count_ele = comment_ele.find_element(AppiumBy.CLASS_NAME, "android.widget.Button")

            stats['comments'] = parse_social_number(comment_count_ele.text)

        like_ele = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.zhiliaoapp.musically:id/fnr'),
                (AppiumBy.XPATH,
                 '//android.widget.Button[contains(@content-desc,"Like video.")]')],
            timeout=4,
            intent=("获取评论数", "get comment count")
        ).element
        if like_ele:
            like_count_ele = like_ele.find_element(AppiumBy.CLASS_NAME, "android.widget.Button")

            stats['likes'] = parse_social_number(like_count_ele.text)

        collection_ele = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.zhiliaoapp.musically:id/hhk'),
                (AppiumBy.XPATH,
                 '//android.widget.Button[@content-desc="Add or remove this video from Favorites."]')
            ],
            timeout=4,
            intent=("获取收藏数", "get collection count")
        ).element

        if collection_ele:
            collection_count_ele = collection_ele.find_element(AppiumBy.CLASS_NAME,
                                                               'android.widget.TextView')
            stats['collects'] = parse_social_number(collection_count_ele.text)

        logger.info("视频数据统计 - 点赞:{}, 收藏:{}, 评论:{}",
                    "Video stats - likes:{}, collects:{}, comments:{}",
                    stats['likes'], stats['collects'], stats['comments'])

        return stats

    def _save_to_csv(self, post_link: str, short_post_link: str, ces: int, stats: dict):
        """将热门帖子数据保存到 CSV 文件"""
        try:
            import csv
            import os
            timestamp = now_str()
            # 检查文件是否存在，不存在则创建并写入表头
            file_exists = os.path.exists(self.csv_file_path)

            with open(self.csv_file_path, 'a', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)

                # 如果文件不存在，先写入表头
                if not file_exists:
                    writer.writerow([
                        '短链接',
                        '长链接',
                        'CES分数',
                        '点赞数',
                        '收藏数',
                        '评论数',
                        '记录时间'
                    ])
                    logger.info("创建新的 CSV 文件并写入表头: {}", "Created new CSV file with header: {}",
                                self.csv_file_path)
                # 写入数据行
                writer.writerow([
                    post_link,
                    short_post_link,
                    ces,
                    stats.get('likes', 0),
                    stats.get('collects', 0),
                    stats.get('comments', 0),
                    timestamp
                ])

        except Exception as e:
            logger.error("保存热门帖子数据到 CSV 失败: {}", "Failed to save hot post to CSV: {}", e)

    def _save_hot_post(self, ces: int, stats: dict = None):
        """保存热门帖子记录"""
        with self.driver.step("获取热门帖子详细信息并进行保存", "Get Hot Post Details and Save"):
            # 点击分享按钮
            share_btn = self.driver.find_element(
                locators=[
                    (
                        AppiumBy.XPATH,
                        '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/tda"]'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/ta3"]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share")]')
                ],
                timeout=5,
                intent=("点击分享按钮", "Click share button"),
            ).element

            if share_btn:
                share_btn.click()
                self.driver.random_wait(8, 10)
            else:
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(8, 10)
                return

            # 点击复制链接
            copy_link = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Copy link"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR,
                     'new UiSelector().resourceId("com.zhiliaoapp.musically:id/t_d").instance(0)')
                ],
                timeout=5,
                intent=("点击复制链接", "Click copy link"),
            ).element

            if copy_link:
                copy_link.click()
            else:
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(8, 10)
                return

            self.driver.random_wait(3)

            raw_link = self.driver.get_clipboard_by_scrcpy()
            logger.info("帖子短链接(原始): {}", "Post short link (original): {}", raw_link)

            # 提取有效的 TikTok 链接（平台专属正则，替代裸 re）
            post_link = extract_url(raw_link, platform=Platform.TIKTOK)
            if not post_link:
                logger.warning("未能从文本中提取有效链接: {}", "Failed to extract valid link: {}", raw_link)
                return
            logger.info("帖子短链接(提取后): {}", "Post short link (extracted): {}", post_link)

            # 短链转长链 → 唯一链
            short_post_link = resolve_unique_url(post_link, platform=Platform.TIKTOK)
            logger.info("帖子长链接: {}", "Post long link: {}", short_post_link)

            self._save_to_csv(post_link, short_post_link, ces, stats)
            self.driver.record(("记录爆文", "recording viral post"), subject=short_post_link,
                               result=("CES=%d，已写入 CSV" % ces,
                                       "CES=%d, written to CSV" % ces))

    def _recognize_and_interact(self, keyword: str):
        """语义 OCR 定位 → 逐篇点击互动。

        截图 ──> ``find_semantic(mode="ocr")``：模型只指认每篇文章在屏幕上的一段
        代表文字，坐标由本地 OCR「唯一包含」匹配给出；``exclude`` 携带已看清单做
        提示层去重，脚本再做一次硬过滤。第 2 篇起页面可能位移，用该篇文字在当前屏
        做 ``find_ocr(strict=True)`` 重新反查，绝不复用旧坐标。

        Args:
            keyword: 搜索关键词
        """
        with self.driver.step("AI 进行内容识别", "Recognize Content "):
            seen = self.seen_store
            # 同一段要求同时用于 AI 调用和任务记录，避免两条日志描述对不上
            intent = ("找出与 %s 相关、值得互动的内容，注意每篇只提供一段屏幕上可见的代表文字" % keyword,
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
                                           "No locatable content: %s" % (result.reason or "-")))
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
                                       "Located %d interactive posts" % len(plans)))

        with self.driver.step("点击匹配内容", "Click Match"):
            for idx, target in enumerate(plans, 1):
                if self.driver.expired:
                    break
                text = target.value or target.label_text

                x, y = target.point
                # 第 2 篇起，页面已「进视频 -> 返回流」，用同一段代表文字在
                # 当前屏严格反查，绝不复用旧坐标。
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

                # CES 计算
                with self.driver.step("计算CES", "Calculate CES"):
                    if self.score_threshold > 0:
                        stats = self._get_ces_stats()
                        if stats:
                            ces = self._calculate_ces(stats)
                            self._adjust_interaction_probability(ces)
                            self.driver.record(("评估内容", "evaluating content"),
                                                    subject=text[:40],
                                               result=self._ces_desc(ces, stats))

                            if ces > self.score_threshold and stats['comments'] > 0:
                                if self.collect_hot_post:
                                    self._save_hot_post(ces, stats)
                with self.driver.step("互动操作", "Interaction"):
                    # 互动操作
                    self._follow_video()
                    self._like_video()
                    self._collect_video()

                    # 评论
                    video_title = text
                    # if self.comment_list and video_title not in self.committed_video_list:
                    #     selected_comment = random.choice(self.comment_list.split("\n"))
                    #     self._leave_comment(selected_comment)
                    #     self.committed_video_list.add(video_title)

                    # 返回
                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(3, 5)

    def _follow_video(self):
        """关注视频作者"""
        if random.random() < self.follow_action_prob:
            with self.driver.step("关注视频作者", "Follow Video Author"):
                follow_buttons = self.driver.find_element(
                    locators=[
                        (AppiumBy.ID, 'com.zhiliaoapp.musically:id/hib'),
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Follow")]')
                    ],
                    timeout=2,
                    intent=("点击关注", "Click follow"),
                ).element

                if follow_buttons:
                    follow_buttons.click()
                    self.driver.random_wait(1, 5)
                    self.driver.record(("关注", "follow"),
                                            result=("已点击关注", "Follow clicked"))

    def _collect_video(self):
        """收藏视频"""
        if random.random() < self.collect_action_prob:
            with self.driver.step("收藏视频", "Collect Video"):
                collect_button = self.driver.find_element(
                    locators=[
                        (
                            AppiumBy.XPATH,
                            '//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/guh"]'),
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Favorites")]'),
                        (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.zhiliaoapp.musically:id/gto"]'),
                    ],
                    timeout=2,
                    intent=("点击收藏", "Click collect"),
                    critical=True
                ).element

                if collect_button:
                    collect_button.click()
                    self.driver.random_wait(1, 5)
                    self.driver.record(("收藏", "saving"),
                                            result=("已点击收藏", "Saved"))

    def _like_video(self):
        """点赞视频（双击屏幕中央）"""
        if random.random() < self.like_action_prob:
            with self.driver.step("点赞视频", "Like Video"):
                # jitter=8 让连击落点在屏幕中心 ±8px 内随机（旧实现只加正向 uniform(3,8) 会造成中心点右下漂移，已修正）
                self.driver.tap_by_adb(self.driver.screen_width // 2, self.driver.screen_height // 2,
                                       n_clicks=4, jitter=8)
                self.driver.random_wait(1, 5)
                self.driver.record(("点赞", "liking"),
                                        result=("双击屏幕", "Double-tapped screen"))

    # def _leave_comment(self, selected_comment):
    #     """发表评论"""
    #     with self.driver.step("发表评论", "Leave Comment"):
    #         # 找到评论按钮并点击
    #         comment_button = self.driver.smart_find(
    #             locators=[
    #                 (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/dts")'),
    #                 (AppiumBy.ID, 'com.zhiliaoapp.musically:id/px6'),
    #                 (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comments")]'),
    #                 (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Comments"]')
    #             ],
    #             timeout=5,
    #             intent=("点击评论按钮", "Click comment button"),
    #             critical=True
    #         )
    #
    #         comment_button.click()
    #         logger.info("成功点击评论按钮", "Successfully clicked comment button")
    #         self.driver.random_wait(2)
    #
    #         # 找到评论输入框
    #         comment_edit = self.driver.smart_find(
    #             locators=[
    #                 (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/dpj"]'),
    #                 (AppiumBy.CLASS_NAME, 'android.widget.EditText')
    #             ],
    #             timeout=5,
    #             intent=("点击评论输入框", "Click comment edit box"),
    #             critical=True
    #         )
    #
    #         comment_edit.click()
    #         self.driver.random_wait(2)
    #
    #         comment_edit = self.driver.smart_find(
    #             locators=[
    #                 (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/dpj"]'),
    #                 (AppiumBy.CLASS_NAME, 'android.widget.EditText')
    #             ],
    #             timeout=5,
    #             intent=("输入评论内容", "Input comment text"),
    #             critical=True
    #         )
    #
    #         comment_edit.send_keys(selected_comment)
    #         self.driver.random_wait(2)
    #
    #         # 找到发送按钮
    #         submit_button = self.driver.smart_find(
    #             locators=[
    #                 (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/ccq")'),
    #                 (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.zhiliaoapp.musically:id/cnp")')
    #             ],
    #             timeout=5,
    #             intent=("点击发送按钮", "Click submit button"),
    #             critical=True
    #         )
    #
    #         submit_button.click()
    #         self.driver.random_wait(10)
    #         with self.driver.step("上传评论成的截图", "Upload commit screenshot"):
    #             b64_screenshot = self.driver.take_screenshot()
    #             self.driver.record(("提交评论", "submitting comment"),
    #                                subject=selected_comment[:10],
    #                                evidence=(f"评论_{selected_comment[:10]}", b64_screenshot))
    #             self.driver.press_keycode(AndroidKey.BACK)
    #             self.driver.random_wait(5)

    def _search_and_interact(self, search_word: str):
        """搜索并互动"""
        with self.driver.step(f"搜索: {search_word}", f"Search: {search_word}"):
            self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                                    result=("开始搜索", "Search started"))
            # 点击搜索按钮

            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/irz'),
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/jht'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Search"]'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
            ).element
            if search_btn:
                search_btn.click()
            else:
                logger.info("未找到搜索按钮，将使用图片识别点击搜索按钮",
                            "Search button not found, will use image recognition to click search button")
                search_visual = self.driver.find_image(
                    templates=["search_image"],
                    intent=("点击搜索按钮", "Click search button"),
                    critical=True,
                )
                self.driver.tap_by_adb(*search_visual.point)
                self.driver.random_wait(2, 4)

            # 输入搜索词
            edit_text = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.zhiliaoapp.musically:id/gis"]'),
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText')
                ],
                timeout=5,
                intent=("输入搜索词", "Input search keyword"),
                critical=True
            ).element

            edit_text.send_keys(search_word)
            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(3, 6)

            # 点击 Videos 标签
            video_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Videos"]')
                ],
                timeout=5,
                intent=("点击Videos标签", "Click Videos tab"),
                critical=True
            ).element

            video_tab.click()
            self.driver.random_wait(6, 12)

            with self.driver.step("筛选视频", "Filter videos"):
                # 点击更多筛选
                more_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ID, 'com.zhiliaoapp.musically:id/sqb'),
                        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="More"]')
                    ],
                    timeout=5,
                    intent=("点击筛选按钮", "Click filter button"),
                    critical=True
                ).element

                more_btn.click()
                self.driver.random_wait(2, 4)

                # 点击 Filters
                filter_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Filters")]')
                    ],
                    timeout=5,
                    intent=("点击Filters", "Click Filters"),
                    critical=True
                ).element

                filter_btn.click()
                self.driver.random_wait(2, 4)

                # 点击 Like count
                self.driver.find_element(
                    locators=[
                        (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Like count")')
                    ],
                    timeout=5,
                    intent=("点击Like count", "Click Like count"),
                    critical=True
                ).element.click()

                # 点击 Past 24 hours
                # past_24_hours = self.driver.smart_find(
                #     locators=[
                #         (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("Past 24 hours")')
                #     ],
                #     timeout=5,
                #     intent=("点击Past 24 hours", "Click Past 24 hours"),
                #     critical=True
                # )
                #
                # past_24_hours.click()

                # 点击 Apply
                apply_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Apply"]')
                    ],
                    timeout=5,
                    intent=("点击Apply", "Click Apply"),
                    critical=True
                ).element

                apply_btn.click()
                self.driver.random_wait(8, 15)
                self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                                   result=("已按点赞数筛选", "Filtered by likes"))

            # 滑动浏览搜索结果并互动
            with self.driver.step("滑动浏览搜索结果并互动", "Swipe and interact with search results"):
                no_results_found = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.TextView[@text="Try another search"]'),
                    ],
                    timeout=2,
                    intent=(f"检查是否无结果", f"check no results found"),
                ).element
                if not no_results_found:
                    swipe_times = random.randint(1, 4)
                    for i in range(swipe_times):
                        if self.driver.expired:
                            break
                        # for i in range(random.randint(1, 4)):
                        #     self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                        #     self.driver.random_wait(5, 10)

                        # 点击视频
                        for index in range(0, 6):
                            if self.driver.expired:
                                break
                            video = self.driver.find_element(
                                locators=[
                                    (AppiumBy.XPATH,
                                     f'(//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/sql"])[{index}]'),
                                    (AppiumBy.XPATH,
                                     f'(//android.widget.FrameLayout[@resource-id="com.zhiliaoapp.musically:id/u0q"])[{index}]')
                                ],
                                timeout=2,
                                intent=(f"点击第{index}个视频", f"Click video #{index}"),
                            ).element

                            video_title = ""
                            if video and random.random() < 0.7:
                                try:
                                    video_title_ele = video.find_element(AppiumBy.ID,
                                                                         'com.zhiliaoapp.musically:id/desc')
                                    logger.info("点击视频标题：{}", "Click video title: {}", video_title_ele.text)
                                    video_title = video_title_ele.text
                                except Exception:
                                    logger.debug("未获取视频标题", "Failed to get video title")

                                video.click()
                                self.driver.random_wait(8, 15)
                            else:
                                continue

                            # CES 计算
                            if self.score_threshold > 0:
                                with self.driver.step("计算当前内容CES", "Calculate CES"):
                                    stats = self._get_ces_stats()
                                    if stats:
                                        ces = self._calculate_ces(stats)
                                        self._adjust_interaction_probability(ces)
                                        self.driver.record(
                                            ("评估内容", "evaluating content"),
                                            subject=("搜索结果第 %d 个" % (index + 1),
                                                     "search result #%d" % (index + 1)),
                                            result=self._ces_desc(ces, stats))

                                        if ces > self.score_threshold and stats['comments'] > 0:
                                            if self.collect_hot_post:
                                                self._save_hot_post(ces, stats)

                            # 互动操作
                            self._follow_video()
                            self._like_video()
                            self._collect_video()

                            # 评论
                            # if self.comment_list and video_title not in self.committed_video_list:
                            #     selected_comment = random.choice(self.comment_list.split("\n"))
                            #     self._leave_comment(selected_comment)
                            #     self.committed_video_list.add(video_title)

                            self.driver.press_keycode(AndroidKey.BACK)
                            self.driver.random_wait(2)

                        self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                        self.driver.random_wait(5, 10)

                        no_more_result = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH,
                                 '//android.widget.Button[@text="No more results"]'),
                            ],
                            timeout=2,
                            intent=(f"检查是否无结果", f"check no results found"),
                        ).element
                        if no_more_result:
                            break

                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2)
                self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                                   result=("浏览结束", "Browsing finished"))

    def run_flow(self):
        """组合业务流"""

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        start_time = time.time()
        self.driver.start_deadline(self.run_seconds)
        is_for_you_page = True
        try:
            with self.driver.step("随机浏览和互动", "Random browse and interact"):
                while True:
                    is_search = False

                    # 检查是否达到运行时长
                    with self.driver.step("检查是否达到运行时长", "Check if runtime duration reached"):
                        if self.driver.expired:
                            logger.info("已达到设定的运行时长 {} 秒", "Reached set runtime {} seconds",
                                        self.run_seconds)
                            self.driver.record(("结束任务", "ending task"),
                                               result=("达到设定时长 %d 秒" % self.run_seconds,
                                                       "Reached the set duration of %d seconds"
                                                       % self.run_seconds))
                            break

                    # 随机搜索
                    with self.driver.step("随机搜索", "Random search"):
                        if self.search_keywords and random.random() < self.search_action_prob:
                            search_word = random.choice(self.search_keywords_list)
                            if search_word:
                                is_search = True
                                self._search_and_interact(search_word)

                    # 如果是搜索进来的，返回
                    with self.driver.step("检查是否返回首页",
                                          "Check if back to home"):

                        if is_search:
                            for _ in range(5):
                                explore_btn = self.driver.find_element(
                                    locators=[
                                        (AppiumBy.XPATH, '//android.widget.TextView[@text="Explore"]'),
                                        (AppiumBy.XPATH, '//android.widget.TextView[@text="Discussion"]'),
                                        (AppiumBy.XPATH, '//android.widget.TextView[@text="Community"]'),
                                        (AppiumBy.XPATH,
                                         '//android.widget.TextView[@resource-id="android:id/text1" and @text="Community"]'),
                                        (AppiumBy.XPATH,
                                         '//android.widget.TextView[@resource-id="android:id/text1" and @text="Explore"]'),
                                        (AppiumBy.XPATH,
                                         '//android.widget.TextView[@resource-id="android:id/text1" and @text="Discussion"]')
                                    ],
                                    timeout=2,
                                    intent=("点击Explore/Discussion", "Click Explore/Discussion"),
                                ).element
                                if explore_btn:
                                    break
                                self.driver.press_keycode(AndroidKey.BACK)
                                self.driver.random_wait(3, 5)
                            self.driver.random_wait(5, 10)

                    # 随机浏览讨论页
                    with self.driver.step("随机浏览讨论页", "Random browse discussion page"):
                        if random.random() < 0.6 and is_for_you_page:
                            explore_btn = self.driver.find_element(
                                locators=[
                                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Explore"]'),
                                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Discussion"]'),
                                    (AppiumBy.XPATH,
                                     '//android.widget.TextView[@resource-id="android:id/text1" and @text="Explore"]'),
                                    (AppiumBy.XPATH,
                                     '//android.widget.TextView[@resource-id="android:id/text1" and @text="Discussion"]'),
                                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Community"]'),
                                    (AppiumBy.XPATH,
                                     '//android.widget.TextView[@resource-id="android:id/text1" and @text="Community"]'),
                                ],
                                timeout=2,
                                intent=("点击Explore/Discussion", "Click Explore/Discussion"),
                                ai_recovery=True,
                                recovery_attempts=2
                                # critical=True,
                            ).element

                            if explore_btn:
                                explore_btn.click()
                                logger.info("点击了 Explore 页面", "Clicked Explore page")
                                is_for_you_page = False
                                self.driver.random_wait(5, 10)

                                swipe_times = random.randint(1, 10)
                                for i in range(swipe_times):
                                    if self.driver.expired:
                                        break
                                    for i in range(random.randint(1, 4)):
                                        if self.driver.expired:
                                            break
                                        self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                                        self.driver.random_wait(5, 10)
                                    if self.search_keywords_list and self.enable_ai_agent:
                                        # 与 xhs 一致：组合词交给 AI 判断方向，
                                        # 而不是原始多行关键词串
                                        combined_word = ('、'.join(self.search_keywords_list)
                                                         + ' 其中一个')
                                        self._recognize_and_interact(keyword=combined_word)

                            # with self.driver.step("返回 For You 页面", "Return to For You page"):
                            #     self.driver.press_keycode(AndroidKey.BACK)
                            #     self.driver.random_wait(2, 4)
                            #     self.driver.press_keycode(AndroidKey.BACK)
                            #     self.driver.random_wait(2, 3)

                        elif not is_for_you_page:
                            with self.driver.step("浏览 For You页面", "浏览For You页面"):
                                for_you = self.driver.find_element(
                                    locators=[
                                        (AppiumBy.XPATH, '//android.widget.LinearLayout[@content-desc="For You"]'),
                                        (AppiumBy.XPATH, '//android.widget.TextView[@text="For You"]')
                                    ],
                                    timeout=2,
                                    intent=("查找顶部For You页签", "Find top For You tab"),
                                    critical=True,
                                    ai_recovery=True,
                                    recovery_attempts=2
                                ).element

                                if for_you:
                                    for_you.click()
                                    is_for_you_page = True
                                    self.driver.random_wait(4, 8)

                    # 滑动浏览视频
                    with self.driver.step("滑动浏览视频", "Swipe browse videos"):
                        swipe_times = random.randint(1, 6)
                        for i in range(swipe_times):
                            if self.driver.expired:
                                break
                            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                            self.driver.random_wait(8, 20)

                    elapsed_time = time.time() - start_time
                    logger.info("已过去的时间:{:.2f}秒", "Elapsed time: {:.2f} seconds", elapsed_time)
        except Exception as e:
            logger.error("随机浏览和互动出错: {}", "Random browse and interact error: {}", e)
            raise
        finally:
            with self.driver.step("保存热门帖子记录", "Save hot post records"):
                # 保存热门帖子记录到 CSV（文件已在初始化时登记，收尾统一上传）
                if self.score_threshold > 0 and self.collect_hot_post:
                    # CSV 上传由 register_document 统一处理，这里只记录本轮结果
                    self.driver.record(("保存爆文", "saving viral posts"),
                                            result=(f"本轮已记录 {len(self.hot_posts)} 条",
                                                    f"{len(self.hot_posts)} posts recorded"))


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokNurturingParams)

    args = parser.parse_args()

    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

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
        "noReset": True,  # 不重置 App 数据
        "fullReset": False,  # 完全重置（卸载重装）
        "forceAppLaunch": True,  # 重新启动，确保从指定 Activity 启动
        "systemPort": args.systemPort,
        "adbPort": args.adbPort,
        "newCommandTimeout": 2400,
        "skipDeviceInitialization": True,
        "skipUnlock": True,  # 跳过解锁，节省时间
        "autoGrantPermissions": True,  # 自动授权
        # "ignoreUnimportantViews": True,  # 提升性能:忽略不可见元素，没有文本、没有id和描述的空元素、纯装饰性元素、没有交互功能的元素
        "disableWindowAnimation": True,  # 禁用动画，加速操作
        "uiautomator2ServerLaunchTimeout": 300000,  # 增加超时时间
    }
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.TIKTOK.app_name, app_version='1.0.0',
                    task_name=register_task_name("TikTok 养号", "TikTok Nurturing"),
                    session_rebuild_minutes=args.session_rebuild_minutes or 15)

    # 2. 实例化业务类
    nurturing = TikTokNurturing(
        driver=driver,
        **vars(args)
    )

    # 3. 交给健壮的引擎运行
    runner = TaskRunner(driver=driver)
    nurturing.report.bind(runner)  # 收尾自动生成过程报告（有 job_id 才回传）
    runner.run(
        task_func=nurturing.run_flow
    )
