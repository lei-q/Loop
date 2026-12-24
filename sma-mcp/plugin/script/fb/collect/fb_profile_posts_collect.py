"""
Facebook Profile Posts Collect - 根据主页链接采集爆款帖子脚本

业务逻辑参考 script/fb/base/fb_ces_nurturing.py 的爆款文档收集部分：
    - 登录检查
    - 逐个主页分享链接（换行分隔）deep link 跳转 FB App 打开主页
    - 切换 Posts 标签，持续下滑浏览帖子流
    - 识别统计条（reactions/comments/shares/views）计算 CES
    - CES 超过阈值：点统计条上方媒体区进帖子 → Share → Copy link 复制链接 → BACK 返回主页流
    - CSV 记录 + 上传
"""
import sys
import os
import csv
import re
import json
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.fb import FacebookLoginChecker

# Facebook 统计条：reactions/comments/shares/views 汇总在一个 ViewGroup 的 content-desc 中，
# 例如 "13K reactions, 331 comments, 230 shares, 3,043,119 views"
#      "4.3K reactions, 54 comments, 64 shares, 281K views"
_FB_STATS_BAR_XPATH = (
    '//android.view.ViewGroup'
    '[contains(@content-desc,"reaction") '
    'or contains(@content-desc,"comment") '
    'or contains(@content-desc,"share")'
    'or contains(@content-desc,"view")]'
)
_FB_STATS_PATTERN = re.compile(
    r'([\d][\d.,]*\s*[KMBkmb]?)\s*reactions?'
    r'.*?([\d][\d.,]*\s*[KMBkmb]?)\s*comments?'
    r'.*?([\d][\d.,]*\s*[KMBkmb]?)\s*shares?'
    r'(?:.*?([\d][\d.,]*\s*[KMBkmb]?)\s*views?)?',
    re.IGNORECASE,
)

# Facebook 常用 CES 权重：反应 1、评论 6、分享 13（评论/分享对传播的贡献远高于点赞）
CES_WEIGHT_REACTION = 1
CES_WEIGHT_COMMENT = 6
CES_WEIGHT_SHARE = 13

# 统计条上方媒体区的最小可点高度（px），小于此值说明上方空间不足，放弃点击
_MIN_MEDIA_BAND_HEIGHT = 100

_FB_PACKAGE = "com.facebook.katana"


@dataclass
class FacebookProfilePostsCollectParams(BaseScriptArgs):
    """Facebook 主页爆款帖子采集脚本业务参数"""
    profile_links: str = field(default="", metadata={"help": "主页分享链接（换行分隔，逐个采集）"})
    score_threshold: int = field(default=1000, metadata={
        "help": "热帖评分阈值"})
    max_scrolls: int = field(default=30, metadata={"help": "最大滚动次数"})


class FacebookProfilePostsCollect:
    """Facebook 主页爆款帖子采集业务类"""

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(FacebookProfilePostsCollectParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.profile_links = parse_multiline(self.params.profile_links)
        self.hot_post_score_threshold = self.params.score_threshold
        self.max_scrolls = self.params.max_scrolls

        # 状态变量
        self.hot_posts = []
        self.seen_stats_signatures = set()  # 已处理过的统计条文案，单主页内跨屏去重

        # CSV 文件路径
        # 直接写任务暂存目录：循环里只追加，收尾上传的就是最新内容
        self.csv_file_path = register_document(
            "主页爆款帖子.csv", self.job_id, "主页爆款帖子")

    # ================================================================
    #  帖子统计与 CES 计算
    # ================================================================
    @staticmethod
    def _parse_fb_count(text: str):
        """解析 Facebook 数字字符串（支持 K/M/B/万 等后缀）"""
        if not text:
            return '-'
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
            return '-'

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
                except Exception:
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

    def _save_to_csv(self, profile_link: str, ces: int, stats: dict, link: str):
        """将热门帖子数据保存到 CSV 文件"""
        try:
            timestamp = now_str()
            file_exists = os.path.exists(self.csv_file_path)
            with open(self.csv_file_path, 'a', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)
                if not file_exists:
                    writer.writerow(
                        ['主页链接', '帖子链接', 'CES分数', '点赞数', '评论数', '分享数', '浏览数', '记录时间']
                    )
                    logger.info("创建新的 CSV 文件: {}", "Created new CSV file: {}", self.csv_file_path)
                writer.writerow([
                    profile_link, link, ces,
                    stats.get('likes', 0), stats.get('comments', 0),
                    stats.get('shares', 0), stats.get('views', 0),
                    timestamp
                ])
        except Exception as e:
            logger.error("保存热门帖子数据到 CSV 失败: {}", "Failed to save hot post to CSV: {}", e)

    # ================================================================
    #  帖子链接采集
    # ================================================================
    def _collect_post_link(self, stats_bar):
        """爆款帖子链接采集：点统计条上方媒体区进帖子 → Share → Copy link → 读剪贴板

        点击位置落在统计条上方的媒体区；若上方空间不足 100px 则跳过该帖子。

        Args:
            stats_bar: 主页帖子流中的统计条 ViewGroup 元素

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
            self.driver.random_wait(8)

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
        """从帖子详情/分享面板返回主页帖子流（以原统计条 content-desc 为判据，最多按 2 次 BACK）"""
        self.driver.back_until(
            target_locators=[
                (AppiumBy.XPATH, f'//android.view.ViewGroup[@content-desc="{content_desc}"]'),
            ],
            max_presses=2,
            interval=1.5,
            description=("返回主页帖子流", "back to profile feed"),
        )

    # ================================================================
    #  主页打开与滚动采集
    # ================================================================
    def _open_profile(self, profile_link: str):
        """deep link 跳转 FB App 打开主页，并切换到 Posts 标签"""
        with self.driver.step(f"打开主页: {profile_link[:60]}", f"Open profile: {profile_link[:60]}"):
            logger.info("跳转主页链接: {}", "Opening profile link: {}", profile_link)
            self.driver.browser.open_url_in_app(profile_link, _FB_PACKAGE, 30)

            posts_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="Posts"]'),
                    (AppiumBy.XPATH, '//*[@text="Posts"]'),
                ],
                timeout=5,
                intent=("点击 Posts 标签", "Click Posts tab"),
                critical=False,
            ).element
            if posts_tab:
                posts_tab.click()
                self.driver.random_wait(2, 4)

    def _collect_profile(self, profile_link: str):
        """滚动主页帖子流，采集爆款帖子（CES 超过阈值）的基础信息与链接"""
        with self.driver.step("滚动采集主页帖子", "Scroll and collect profile posts"):
            self.seen_stats_signatures = set()  # 去重按主页隔离
            empty_scrolls = 0

            for _ in range(self.max_scrolls):
                posts = self._get_post_stats()
                new_posts = [p for p in posts if p['desc'] not in self.seen_stats_signatures]
                for p in new_posts:
                    self.seen_stats_signatures.add(p['desc'])

                if new_posts:
                    empty_scrolls = 0
                else:
                    empty_scrolls += 1

                for post in new_posts:
                    stats = {
                        'likes': post['likes'],
                        'comments': post['comments'],
                        'shares': post['shares'],
                        'views': post['views'],
                    }
                    if not any(stats.values()):
                        continue

                    ces = self._calculate_ces(stats)
                    if ces <= self.hot_post_score_threshold:
                        logger.info("CES={} 未超过阈值 {}，跳过",
                                    "CES={} below threshold {}, skip", ces, self.hot_post_score_threshold)
                        continue

                    logger.info("发现爆款帖子 CES={}，开始采集链接",
                                "Hot post found CES={}, start collecting link", ces)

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
                        # 只有确实进入了帖子详情才返回；被顶部 Tab 栏遮挡跳过时仍在帖子流
                        if entered_post:
                            self._back_to_feed(post['desc'])

                    # 空链接 = 进帖后复制失败，不存储缺链接的记录
                    if not link:
                        logger.warning("爆款帖子链接为空，不存储该记录",
                                       "Hot post link is empty, skip saving this record")
                        continue

                    self._save_to_csv(profile_link, ces, stats, link)
                    self.driver.record(("采集作品", "collecting posts"), subject=link,
                                       result=(f"已记录爆款帖子，CES={ces}",
                                               f"Viral post recorded, CES={ces}"))
                    try:
                        kr = self.driver.key_result
                        if not getattr(self, "_key_result_registered", False):
                            kr.register_fields(self.KEY_RESULT_FIELDS)
                            self._key_result_registered = True
                        kr.configure(account_id=self.account_id, action="collect")
                        kr.add(action="collect", source_url=link, content_type="帖子",
                               metrics_text=json.dumps({"ces": ces, **stats}, ensure_ascii=False),
                               result=f"已记录爆款帖子，CES={ces}")
                    except Exception as e:
                        logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
                    self.hot_posts.append({
                        'profile': profile_link, 'ces': ces, 'stats': stats, 'link': link,
                    })
                    logger.info("爆款帖子已记录，链接: {}",
                                "Hot post recorded, link: {}", link[:80])

                    self.driver.random_wait(2, 5)

                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                self.driver.random_wait(5, 8)

    def run_flow(self):
        """采集主流程"""
        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        if not self.profile_links:
            logger.warning("未配置主页链接，任务结束", "No profile links configured, task ends")
            return

        self.driver.record(("开始采集", "starting the collection"),
                           subject=(f"{len(self.profile_links)} 个主页",
                                    f"{len(self.profile_links)} profiles"),
                           result=("已进入采集流程", "Collection flow started"))

        for profile_link in self.profile_links:
            try:
                self._open_profile(profile_link)
                self._collect_profile(profile_link)
            except Exception as e:
                raise_if_blocking(e)
                logger.error("主页采集异常: {} - {}", "Profile collection error: {} - {}", profile_link, e)
                self.driver.record(("采集主页", "collecting profile"), subject=profile_link,
                                   result=(f"采集失败：{e}", f"Collection failed: {e}"))

        logger.info(
            "任务完成 - 共 {} 个主页，采集 {} 条爆款帖子",
            "Task completed - {} profiles, {} hot posts collected",
            len(self.profile_links), len(self.hot_posts),
        )
        self.driver.record(("保存结果", "saving results"),
                           result=(f"共采集 {len(self.hot_posts)} 条爆款帖子",
                                   f"{len(self.hot_posts)} viral posts collected"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookProfilePostsCollectParams)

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
        task_name=register_task_name("Facebook 主页帖子采集", "Facebook Profile Posts Collect"),
    )

    collector = FacebookProfilePostsCollect(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=collector.run_flow,
    )
