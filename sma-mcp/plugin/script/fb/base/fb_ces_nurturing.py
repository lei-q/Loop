"""
Facebook Nurturing - 基于新框架的 Facebook 养号脚本

业务逻辑参考 script/old/养号_FB.py，适配 sma_autoui 的 Driver/TaskRunner 架构：
    - 登录检查
    - 启动后初始化（关闭弹窗）
    - 进入首页信息流浏览帖子
    - 随机搜索关键词并浏览
    - 概率点赞（方法已实现，当前主流程未调用）
    - CES 计算（Facebook 口径 1/6/13）+ 爆款文档收集（可选，通过 collection_hot_post 开关控制）
    - 爆款判定后：点统计条上方媒体区进帖子（避开顶部 Tab 栏遮挡）→ Share → Copy link 复制链接 → BACK 返回信息流 → CSV 记录
"""
import sys
import os
import csv
import re
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.fb import FacebookLoginChecker

# Facebook 信息流统计条：reactions/comments/shares/views 汇总在一个 ViewGroup 的 content-desc 中，
# 例如 "13K reactions, 331 comments, 230 shares, 3,043,119 views"
_FB_STATS_BAR_XPATH = (
    '//android.view.ViewGroup'
    '[contains(@content-desc,"reaction") '
    'or contains(@content-desc,"comment") '
    'or contains(@content-desc,"share")]'
)
_FB_STATS_PATTERN = re.compile(
    r'([\d][\d.,]*\s*[KMBkmb]?)\s*reactions?'
    r'.*?([\d][\d.,]*\s*[KMBkmb]?)\s*comments?'
    r'.*?([\d][\d.,]*\s*[KMBkmb]?)\s*shares?'
    r'(?:.*?([\d][\d.,]*)\s*views?)?',
    re.IGNORECASE,
)

# Facebook 常用 CES 权重：反应 1、评论 6、分享 13（评论/分享对传播的贡献远高于点赞）
CES_WEIGHT_REACTION = 1
CES_WEIGHT_COMMENT = 6
CES_WEIGHT_SHARE = 13

# 统计条上方媒体区的最小可点高度（px），小于此值说明上方空间不足，放弃点击
_MIN_MEDIA_BAND_HEIGHT = 100


@dataclass
class FacebookNurturingParams(BaseScriptArgs):
    """Facebook 养号脚本业务参数"""
    run_seconds: int = field(default=600, metadata={"help": "运行时长（秒）"})
    like_action_prob: int = field(default=10, metadata={"help": "点赞概率（百分比）"})
    search_keywords: str = field(default="", metadata={"help": "搜索关键词（换行分隔）"})
    search_action_prob: int = field(default=50, metadata={"help": "搜索概率（百分比）"})
    score_threshold: int = field(default=0, metadata={"help": "热帖评分阈值"})
    collect_hot_post: int = field(default=0, metadata={
        "help": "是否收集热帖（0=否，1=是）", "choices": {0: "否", 1: "是"}})


class FacebookNurturing:
    """Facebook 养号业务类"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.run_seconds = self.params.run_seconds
        self.like_action_prob = self.params.like_action_prob / 100
        self.search_action_prob = self.params.search_action_prob / 100
        self.search_keywords = parse_multiline(self.params.search_keywords)

        # 状态变量
        self.view_count = 0
        self.like_count = 0
        self.hot_posts = []
        self.seen_stats_signatures = set()  # 已处理过的统计条文案，跨屏去重

        # 爆款文档收集
        self.hot_post_score_threshold = self.params.score_threshold
        self.collection_hot_post = bool(int(self.params.collect_hot_post or 0))

        # CSV 文件路径
        if self.hot_post_score_threshold > 0 and self.collection_hot_post:
            # 直接写任务暂存目录：循环里只追加，收尾上传的就是最新内容
            self.csv_file_path = register_document(
                "Facebook爆款帖子.csv", self.job_id, "Facebook 爆款帖子")
        else:
            self.csv_file_path = None

    # ================================================================
    #  爆款文档收集（CES 计算）
    # ================================================================
    @staticmethod
    def _parse_fb_count(text: str) -> int:
        """解析 Facebook 数字字符串（支持 K/M/万 等后缀）"""
        if not text:
            return 0
        try:
            text = text.strip().replace(',', '')
            if '万' in text:
                return int(float(text.replace('万', '')) * 10000)
            if text.upper().endswith('K'):
                return int(float(text[:-1]) * 1000)
            if text.upper().endswith('M'):
                return int(float(text[:-1]) * 1000000)
            if text.upper().endswith('B'):
                return int(float(text[:-1]) * 1000000000)
            numbers = re.findall(r'[\d.]+', text)
            return int(float(numbers[0])) if numbers else 0
        except (ValueError, AttributeError, IndexError):
            return 0

    def _get_post_stats(self) -> list:
        """获取当前屏所有帖子的统计数据（从统计条 content-desc 一次提取）

        Facebook Android 端统计条 ViewGroup 的 content-desc 格式：
            "13K reactions, 331 comments, 230 shares, 3,043,119 views"
            "175 reactions, 4 comments, 21 shares"（views 可能缺省）

        Returns:
            [{'element', 'desc', 'likes', 'comments', 'shares', 'views'}, ...]
            element 为统计条元素，供后续点击进帖使用
        """
        results = []
        try:
            bars = self.driver.find_element(
                find_all=True,
                locators=[(AppiumBy.XPATH, _FB_STATS_BAR_XPATH)],
                timeout=3,
                intent=("查找帖子统计条", "Find post stats bars"),
                critical=False,
            ).elements or []

            for bar in bars:
                try:
                    desc = (bar.get_attribute('content-desc') or '').strip()
                except Exception as e:
                    # 单条统计条读不到就跳过；只有会话级异常才向上抛
                    raise_if_blocking(e)
                    continue

                match = _FB_STATS_PATTERN.search(desc)
                if not match:
                    continue

                post_stats = {
                    'element': bar,
                    'desc': desc,
                    'likes': self._parse_fb_count(match.group(1)),
                    'comments': self._parse_fb_count(match.group(2)),
                    'shares': self._parse_fb_count(match.group(3)),
                    'views': self._parse_fb_count(match.group(4)) if match.group(4) else 0,
                }
                results.append(post_stats)
                logger.info(
                    "帖子统计条: 反应:{}, 评论:{}, 分享:{}, 浏览:{}",
                    "Post stats bar: reactions:{}, comments:{}, shares:{}, views:{}",
                    post_stats['likes'], post_stats['comments'],
                    post_stats['shares'], post_stats['views'],
                )
        except Exception as e:
            raise_if_blocking(e)
            logger.warning("获取帖子统计数据失败: {}", "Failed to get post stats: {}", e)
        return results

    def _calculate_ces(self, stats: dict) -> int:
        """计算 Facebook CES (Content Engagement Score)

        Facebook 常用权重口径（评论/分享对传播贡献远高于点赞）：
            CES = reactions×1 + comments×6 + shares×13
        """
        ces = (stats['likes'] * CES_WEIGHT_REACTION
               + stats['comments'] * CES_WEIGHT_COMMENT
               + stats['shares'] * CES_WEIGHT_SHARE)
        logger.info(
            "CES 计算(Facebook): {}×{} + {}×{} + {}×{} = {}",
            "CES calculation(Facebook): {}×{} + {}×{} + {}×{} = {}",
            stats['likes'], CES_WEIGHT_REACTION,
            stats['comments'], CES_WEIGHT_COMMENT,
            stats['shares'], CES_WEIGHT_SHARE, ces,
        )
        return ces

    def _adjust_interaction_probability(self, ces: int):
        """根据 CES 值动态调整互动概率"""
        if ces > self.hot_post_score_threshold:
            self.like_action_prob = 0.9
            logger.info("CES={} 超过阈值 {}，提升点赞概率: {}",
                        "CES={} exceeds threshold {}, increased like prob: {}",
                        ces, self.hot_post_score_threshold, self.like_action_prob)

    def _save_to_csv(self, ces: int, stats: dict, link: str = '', title: str = ''):
        """将热门帖子数据保存到 CSV 文件"""
        if not self.csv_file_path:
            return
        try:
            timestamp = now_str()
            file_exists = os.path.exists(self.csv_file_path)
            with open(self.csv_file_path, 'a', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)
                if not file_exists:
                    writer.writerow(
                        ['链接', '标题', 'CES分数', '点赞数', '评论数', '分享数', '浏览数', '记录时间']
                    )
                    logger.info("创建新的 CSV 文件: {}", "Created new CSV file: {}", self.csv_file_path)
                writer.writerow([
                    link, title, ces,
                    stats.get('likes', 0), stats.get('comments', 0),
                    stats.get('shares', 0), stats.get('views', 0),
                    timestamp
                ])
        except Exception as e:
            logger.error("保存热门帖子数据到 CSV 失败: {}", "Failed to save hot post to CSV: {}", e)

    def _collect_post_link(self, stats_bar):
        """爆款帖子链接采集：点统计条上方媒体区进帖子 → Share → Copy link → 读剪贴板

        点击位置落在统计条上方的媒体区；若上方空间不足 100px 则跳过该帖子。

        Args:
            stats_bar: 信息流中的统计条 ViewGroup 元素

        Returns:
            str:  成功/失败时返回链接（失败为空串），调用方需要 BACK 返回
            None: 上方空间不足，未进入帖子，调用方无需 BACK
        """
        with self.driver.step("采集爆款帖子链接", "Collect hot post link"):
            # 1. 计算统计条上方的可点媒体区
            rect = stats_bar.rect
            stats_bar_top = int(rect['y'])

            if stats_bar_top < _MIN_MEDIA_BAND_HEIGHT:
                logger.warning(
                    "统计条上方空间仅{}px，不足{}px，跳过该帖子",
                    "Space above stats bar only {}px, need {}, skip post",
                    stats_bar_top, _MIN_MEDIA_BAND_HEIGHT,
                )
                return None

            # 点击上方媒体区的垂直中点、统计条水平中点
            tap_x = int(rect['x'] + rect['width'] / 2)
            tap_y = int(stats_bar_top / 2)
            logger.info(
                "点击统计条上方坐标 ({}, {}) 进入帖子（上方空间{}px）",
                "Tap above stats bar at ({}, {}) to open post (space {}px)",
                tap_x, tap_y, stats_bar_top,
            )
            self.driver.tap_by_adb(tap_x, tap_y)
            self.driver.random_wait(3, 5)

            # 2. 点击 Share（content-desc: "Share button. Double tap to share the post."）
            share_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share button")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Share")]'),
                ],
                timeout=8,
                intent=("点击分享按钮", "Click share button"),
                critical=False,
            ).element
            if not share_btn:
                logger.warning("未找到 Share 按钮，放弃采集链接", "Share button not found, skip link collection")
                return ''
            share_btn.click()
            self.driver.random_wait(2, 4)

            # 3. 清空剪贴板后点击 Copy link，用于校验是否真的复制成功
            try:
                self.driver.driver.set_clipboard_text('')
            except Exception:
                pass

            copy_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Copy link"]'),
                    (AppiumBy.XPATH, '//*[@content-desc="Copy link"]'),
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().description("Copy link")'),
                ],
                timeout=8,
                intent=("点击 Copy link", "Click Copy link"),
                critical=False,
            ).element
            if not copy_btn:
                logger.warning("分享面板中未找到 Copy link", "Copy link not found in share sheet")
                return ''
            copy_btn.click()
            self.driver.random_wait(2, 3)

            # 4. 读取剪贴板中的帖子链接
            try:
                link = (self.driver.driver.get_clipboard_text() or '').strip()
            except Exception as e:
                raise_if_blocking(e)
                logger.warning("读取剪贴板失败: {}", "Failed to read clipboard: {}", e)
                link = ''

            if link:
                logger.info("已复制爆款帖子链接: {}", "Copied hot post link: {}", link[:100])
            else:
                logger.warning("剪贴板为空，链接复制可能失败", "Clipboard empty, link copy may have failed")
            return link

    def _back_to_feed(self, content_desc):
        """从帖子详情/分享面板返回信息流（以原统计条 content-desc 为判据，最多按 2 次 BACK）"""
        self.driver.back_until(
            target_locators=[
                (AppiumBy.XPATH, f'//android.view.ViewGroup[@content-desc="{content_desc}"]'),
            ],
            max_presses=2,
            interval=1.5,
            description=("返回信息流", "back to feed"),
        )

    def _browse_feed_collect(self):
        """浏览信息流，获取帖子数据统计并收集爆款文档"""
        with self.driver.step("爆款文档收集", "Hot Post Collection"):

            # 获取当前屏所有帖子的统计条
            posts = self._get_post_stats()

            for post in posts:
                if self.driver.expired:
                    break
                # 跨屏去重，同一条帖子不重复处理
                if post['desc'] in self.seen_stats_signatures:
                    continue
                self.seen_stats_signatures.add(post['desc'])

                stats = {
                    'likes': post['likes'],
                    'comments': post['comments'],
                    'shares': post['shares'],
                    'views': post['views'],
                }
                if not any(stats.values()):
                    continue

                ces = self._calculate_ces(stats)

                # 超过阈值：进帖子复制链接 → 返回信息流 → 记录爆款
                if ces > self.hot_post_score_threshold:
                    logger.info("发现爆款帖子 CES={}，开始采集链接",
                                "Hot post found CES={}, start collecting link", ces)
                    self._adjust_interaction_probability(ces)

                    link = None
                    entered_post = False
                    try:
                        link = self._collect_post_link(post['element'])
                        entered_post = link is not None
                    except Exception as e:
                        # 异常时不确定是否已进入帖子，保守起见执行返回
                        raise_if_blocking(e)
                        entered_post = True
                        logger.error("采集爆款链接异常: {}", "Hot post link collection error: {}", e)
                    finally:
                        # 只有确实进入了帖子详情才返回信息流；被顶部 Tab 栏遮挡跳过时仍在信息流
                        if entered_post:
                            self._back_to_feed(post['desc'])

                    # 空链接 = 进帖后复制失败，不存储缺链接的记录
                    if not link:
                        logger.warning("爆款帖子链接为空，不存储该记录",
                                       "Hot post link is empty, skip saving this record")
                        continue

                    self._save_to_csv(ces, stats, link=link)
                    self.driver.record(("保存结果", "saving results"), subject=link,
                                       result=(f"已记录爆款帖子，CES={ces}",
                                               f"Viral post recorded, CES={ces}"))
                    self.hot_posts.append({'ces': ces, 'stats': stats, 'link': link})
                    logger.info("爆款帖子已记录，链接: {}",
                                "Hot post recorded, link: {}", link[:80] if link else '(empty)')

                self.driver.random_wait(2, 5)

            logger.info("信息流浏览完成，共扫描 {} 条，发现 {} 条爆款",
                        "Feed browsing done, scanned {} posts, found {} hot posts",
                        self.view_count, len(self.hot_posts))

    def _like_video(self):
        """按概率点赞当前视频（双击屏幕中央）"""
        if random.random() > self.like_action_prob:
            return

        with self.driver.step("点赞视频", "Like Video"):
            like_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Like")]'),
                    (AppiumBy.ACCESSIBILITY_ID, 'Like'),
                ],
                timeout=2,
                intent=("查找点赞按钮", "Find like button"),
                critical=False,
            ).element
            if not like_btn:
                return

            # jitter=8 让双击落点在屏幕中心 ±8px 内随机（旧实现只加正向 uniform(2,8) 会造成中心点右下漂移，已修正）
            self.driver.tap_by_adb(self.driver.screen_width // 2, self.driver.screen_height // 2,
                                   n_clicks=2, jitter=8)
            self.like_count += 1
            logger.info("点赞成功，累计点赞 {}", "Like succeeded, total likes {}", self.like_count)
            self.driver.record(("点赞作品", "liking post"),
                               result=("已点赞当前视频", "Liked the current video"))
            self.driver.random_wait(1, 3)

    def _search_and_browse(self):
        """执行一次搜索并浏览搜索结果，返回是否执行了搜索"""

        search_keywords_list = self.search_keywords
        if not search_keywords_list:
            return False
        search_word = random.choice(search_keywords_list)

        with self.driver.step(f"搜索: {search_word}", f"Search: {search_word}"):
            logger.info("执行搜索：{}", "Performing search: {}", search_word)
            # 等待顶部自动隐藏的搜索栏
            self.driver.random_wait(5)

            # 慢速长距离下拉，唤出被收起的顶部搜索栏（过短过快会被当成 fling，顶栏不联动）
            self.driver.scroll_from_to(0.9, 0.3, 0.87, 0.7, duration=200)
            self.driver.random_wait(5)

            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Search"]'),
                    (AppiumBy.ACCESSIBILITY_ID, 'Search'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
                critical=True,
            ).element
            search_btn.click()
            self.driver.random_wait(2, 4)

            edit_view = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                    (AppiumBy.XPATH, '//android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索词", "Input search keyword"),
                critical=True,
            ).element
            edit_view.send_keys(search_word)
            self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(3, 6)
            self.driver.record(("搜索关键词", "searching keywords"), subject=search_word,
                               result=("已进入搜索结果", "Search results opened"))

            # 滑动浏览搜索结果
            swipe_times = random.randint(1, 4)
            for _ in range(swipe_times):
                if self.driver.expired:
                    break
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                self.driver.random_wait(3, 10)

            # 随机点击一个视频
            index = random.randint(2, 4)
            video = self.driver.find_element(
                locators=[
                    (
                        AppiumBy.XPATH,
                        f'//androidx.recyclerview.widget.StaggeredGridLayoutManager/android.view.ViewGroup[{index}]',
                    ),
                    (
                        AppiumBy.XPATH,
                        f'(//androidx.recyclerview.widget.RecyclerView//android.view.ViewGroup)[{index}]',
                    ),
                ],
                timeout=5,
                intent=(f"点击第 {index} 个视频", f"Click video #{index}"),
                critical=False,
            ).element
            if video:
                video.click()
                logger.info("已点击第 {} 个视频", "Clicked video #{}", index)
                self.driver.random_wait(5, 10)
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(1, 3)

    def _back_to_home(self):
        """从搜索结果页返回首页"""
        with self.driver.step("返回首页", "Back to Home"):
            for _ in range(3):
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(1, 4)

    def run_flow(self):
        """养号主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        self.driver.start_deadline(self.run_seconds)
        logger.info("进入视频模式观看", "Entering video watching mode")

        self.driver.record(("开始养号", "starting nurturing"), subject=self.account_id,
                           result=("已进入视频浏览模式", "Video browsing mode started"))

        while True:
            # 检查运行时长
            if self.driver.expired:
                logger.info("已达到设定的运行时长 {} 秒", "Reached set runtime {} seconds", self.seconds)
                break

            # 随机搜索
            if self.search_keywords and random.random() < self.search_action_prob:
                self._search_and_browse()
                self._back_to_home()

            # 继续滑动浏览
            # swipe_times = random.randint(3, 6)
            # for _ in range(swipe_times):
            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
            self.driver.random_wait(10, 15)

            # 爆款文档收集（浏览信息流获取 CES）

            if self.collection_hot_post:
                self._browse_feed_collect()
            # 记录观看数并点赞
            self.view_count += 1

        logger.info(
            "任务完成 - 共浏览 {} 个作品，点赞 {} 个",
            "Task completed - viewed {} posts, liked {}",
            self.view_count, self.like_count,
        )


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookNurturingParams)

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
        task_name=register_task_name("Facebook 养号", "Facebook Nurturing"),
        session_rebuild_minutes=args.session_rebuild_minutes or 15,
    )

    nurturing = FacebookNurturing(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=nurturing.run_flow,
    )
