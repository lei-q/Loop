"""
TikTok Intent Comment Scraper - Collect interested comments from TikTok videos
"""
import sys
import os
import csv
import re
from dataclasses import dataclass, field
from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey


# 允许直接运行脚本时 import sma_autoui
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name, raise_if_blocking
from sma_autoui.common.report import register_document
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import add_dataclass_arguments, build_params
from sma_autoui.ai import CommentAgent

from sma_autoui.base import BaseNurturingParams


@dataclass
class TikTokIntentCommentScraperParams(BaseNurturingParams):
    """TikTok 意向评论抓取脚本业务参数"""
    # TikTok 特有
    target_url_list: str = field(default="", metadata={"help": "目标链接（换行分隔）", "required": True})
    comment_match_keywords: str = field(default="", metadata={"help": "评论匹配关键词（换行分隔）"})
    enable_commit_filter: int = field(default=0, metadata={"help": "是否启用评论过滤"})
    enable_ai_agent: int = field(default=0, metadata={"help": "是否启用 AI 代理"})


class TikTokIntentCommentScraper:
    """Business class: TikTok intent comment collector"""

    KEY_RESULT_FIELDS = [
        {"key": "nickname", "label": "昵称", "type": "text"},
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokIntentCommentScraperParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id

        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.comment_match_keywords = self.params.comment_match_keywords
        self.enable_commit_filter = self.params.enable_commit_filter != 0
        self.enable_ai_agent = self.params.enable_ai_agent != 0

        # Parse keywords
        self.comment_match_keywords_list = parse_multiline(self.comment_match_keywords) if self.comment_match_keywords else []
        self.comment_match_keywords_list = [kw.lower() for kw in self.comment_match_keywords_list]

        # Collected data
        self.collected_unique_id = set()
        self.collected_commit_text = set()
        self.total_comments = 0

        # CSV 直接写任务暂存目录：循环里只追加，收尾上传的就是最新内容
        self.csv_file_path = register_document(
            "意向评论线索.csv", self.job_id, "意向评论线索")

        with open(self.csv_file_path, 'w', newline='', encoding='utf-8-sig') as f:
            writer = csv.writer(f)
            writer.writerow(['unique_id', 'text_lower', 'reason'])

        # 初始化评论评估 Agent
        self.comment_agent = CommentAgent()

    def _open_link(self, url: str):
        """Open link via ADB direct launch"""
        with self.driver.step(f"直达打开链接: {url[:50]}...", f"Open Link via ADB: {url[:50]}..."):
            self.driver.browser.open_url_in_app(
                url, "com.zhiliaoapp.musically", wait_seconds=12
            )
            self.driver.tap(self.driver.screen_width // 2, self.driver.screen_height // 2)
            self.driver.random_wait(8, 15)



    def _enter_comment_section(self):
        """Enter comment section"""
        with self.driver.step("进入评论区", "Enter Comment Section"):
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/dts'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comments")]')
                ],
                timeout=5,
                intent=("点击评论按钮", "Click comment button"),
                critical=True
            ).element

            # Get total comment count
            content_desc = comment_btn.get_attribute('content-desc')
            self.total_comments = self._parse_comment_count(content_desc)
            logger.info(f"总评论数: {self.total_comments}", f"Total comments: {self.total_comments}")

            comment_btn.click()
            self.driver.random_wait(8, 15)

    def _parse_comment_count(self, content_desc: str) -> int:
        """Parse comment count from content-desc"""
        if not content_desc:
            return 0

        match = re.search(r'(\d[\d,.]*)\s*([KMkm])?', content_desc)
        if match:
            number_str = match.group(1).replace(',', '')
            unit = match.group(2)
            number = float(number_str)

            if unit and unit.upper() == 'K':
                return int(number * 1000)
            elif unit and unit.upper() == 'M':
                return int(number * 1000000)
            else:
                return int(number)
        return 0

    def _collect_comments(self):
        """Collect comments from video"""
        with self.driver.step("采集评论", "Collect Comments"):
            if self.total_comments <= 0:
                logger.warning("无评论或无法获取评论数", "No comments or cannot get count")
                return

            # Calculate scroll count (5 comments per scroll)
            comments_per_scroll = 5
            min_scroll_count = (self.total_comments + comments_per_scroll - 1) // comments_per_scroll
            logger.info(f"最小滚动次数: {min_scroll_count}", f"Min scroll count: {min_scroll_count}")

            scroll_count = 0
            while scroll_count < min_scroll_count:
                scroll_count += 1
                logger.info(f"第{scroll_count}/{min_scroll_count}次滚动",
                            f"Scroll {scroll_count}/{min_scroll_count}")

                # Find comment section
                comment_section = self.driver.find_element(
                    locators=[
                        (AppiumBy.ID, 'com.zhiliaoapp.musically:id/raa'),
                        (AppiumBy.CLASS_NAME, 'androidx.recyclerview.widget.RecyclerView')
                    ],
                    timeout=5,
                    intent=("查找评论区", "Find comment section")
                ).element

                if not comment_section:
                    logger.warning("未找到评论区", "Comment section not found")
                    break

                # Scan comments
                self._scan_comments(comment_section)

                # Swipe up
                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=250)
                self.driver.random_wait(5)

            logger.info(f"评论采集完成，共滚动{scroll_count}次",
                        f"Comment collection completed, {scroll_count} scrolls")

    def _scan_comments(self, view):
        """Scan comments in view"""
        # Find comment text views
        text_views = view.find_elements(
            AppiumBy.XPATH,
            '//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/e7j"]'
        )

        if not text_views:
            text_views = view.find_elements(
                AppiumBy.XPATH,
                '//android.widget.TextView[@resource-id="com.zhiliaoapp.musically:id/eno"]'
            )

        logger.info(f"找到{len(text_views)}个评论", f"Found {len(text_views)} comments")

        for index, tv in enumerate(text_views):
            try:
                text = tv.text
                if not text:
                    continue

                text_lower = text.lower()
                logger.info(f"评论内容: {text}", f"Comment: {text}")

                # Check if interested
                is_interested, reason = self._evaluate_comment(text_lower)

                if is_interested:
                    logger.info(f"感兴趣评论: {text[:50]}... (理由: {reason})",
                                f"Interested comment: {text[:50]}... (reason: {reason})")

                    self.collected_commit_text.add(text_lower)

                    # Collect user info
                    unique_id = self._collect_user_info(tv)

                    if unique_id and unique_id not in self.collected_unique_id:
                        self._save_to_csv(unique_id, text_lower, reason)
                        self.collected_unique_id.add(unique_id)
                        try:
                            kr = self.driver.key_result
                            if not getattr(self, "_key_result_registered", False):
                                kr.register_fields(self.KEY_RESULT_FIELDS)
                                self._key_result_registered = True
                            kr.configure(account_id=self.account_id, action="lead")
                            kr.add(action="lead", nickname=unique_id,
                                   comment_text=text_lower, result="已采集线索")
                        except Exception as e:
                            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
                else:
                    logger.info(f"不感兴趣评论: {text[:50]}... (理由: {reason})",
                                f"Not interested comment: {text[:50]}... (reason: {reason})")

            except Exception as e:
                # 单条评论读取失败跳过；会话级异常仍向上抛
                raise_if_blocking(e)
                logger.debug("读取评论失败: {}", "Failed to read comment: {}", str(e))
                continue

    def _evaluate_comment(self, text_lower: str) -> tuple:
        """Evaluate if comment is interested"""
        if not self.enable_commit_filter:
            return True, "未使用过滤"
        # If comment already collected, consider it interested
        if text_lower in self.collected_commit_text:
            return True, "已采集过的评论"

        # If has keywords, use keyword matching
        if self.enable_ai_agent:
            # Use LLM Flow to evaluate
            return self._evaluate_with_llm(text_lower)
        else:
            if self.comment_match_keywords_list:
                if any(kw in text_lower for kw in self.comment_match_keywords_list):
                    return True, "关键词匹配"
                return False, "不匹配关键词"
            else:
                return False, "无关键词"

    def _evaluate_with_llm(self, comment_text: str) -> tuple:
        """Use CommentAgent to evaluate comment"""
        try:
            evaluation = self.comment_agent.evaluate(
                comment_text=comment_text,
                comment_match_keywords=self.comment_match_keywords_list if self.comment_match_keywords_list else None
            )
            if evaluation is None:
                logger.warning("LLM评估无结果，跳过该评论", "LLM evaluation returned no result, skip comment")
                return False, "模型评估失败"
            return evaluation.interested, evaluation.reason

        except Exception as e:
            logger.error("LLM评估失败: {}", "LLM evaluation failed: {}", str(e))
            return False, f"LLM异常: {str(e)[:50]}"

    def _collect_user_info(self, text_view) -> str:
        """Collect user info from comment"""
        try:
            left, top, right, bottom = self.driver.element_bounds(text_view)
        except Exception:
            return None

            # Upload comment screenshot
            self._upload_comment_screenshot(top - 50, bottom + 60)

            # Click avatar area
            avatar_x = left + 10
            avatar_y = top - 40
            logger.info(f"点击头像位置: x={avatar_x}, y={avatar_y}",
                        f"Click avatar at: x={avatar_x}, y={avatar_y}")

            self.driver.tap(avatar_x, avatar_y)
            self.driver.random_wait(5)

            follower_text = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"Follower")]')
                ],
                timeout=2,
                intent=("检查用户被关注文案", "Check followers text")
            ).element
            if not follower_text:
                logger.info("未成功打开用户消息页", "does not open user message page")
                return None
            # Check if user allows DM
            message_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/eme'),
                    (AppiumBy.XPATH, '//android.widget.TextView[contains(@text,"Message")]')
                ],
                timeout=2,
                intent=("检查私信按钮", "Check DM button")
            ).element

            if not message_btn:
                logger.info("用户不允许私聊", "User does not allow DM")
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(3, 6)
                return None

            # Get unique ID
            unique_id_ele = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.zhiliaoapp.musically:id/qhs'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@text,"@")]')
                ],
                timeout=5,
                intent=("获取用户ID", "Get user ID")
            ).element

            unique_id = unique_id_ele.text if unique_id_ele else None

            if unique_id:
                logger.info(f"采集到用户: {unique_id}", f"Collected user: {unique_id}")

            self.driver.press_keycode(AndroidKey.BACK)
            self.driver.random_wait(2)

            return unique_id

        except Exception as e:
            raise_if_blocking(e)
            logger.error("采集用户信息异常: {}", "Error collecting user info: {}", str(e))
            try:
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2)
            except:
                pass
            return None

    def _upload_comment_screenshot(self, top: int, bottom: int):
        """Upload comment screenshot"""
        with self.driver.step("上传评论截图", "Upload Comment Screenshot"):
            screenshot_base64 = self.driver.take_screenshot()
            import base64
            import io
            from PIL import Image

            screenshot = Image.open(io.BytesIO(base64.b64decode(screenshot_base64)))
            screen_width = screenshot.width

            # Crop comment region
            comment_region = screenshot.crop((0, top, screen_width, bottom))

            buffered = io.BytesIO()
            comment_region.save(buffered, format="PNG")
            comment_region_base64 = base64.b64encode(buffered.getvalue()).decode('utf-8')

            # 截图作为记录佐证，收尾统一上传
            self.driver.record(("采集评论截图", "capturing comment screenshot"),
                               result=("已记录", "Captured"),
                               evidence=("评论截图", comment_region_base64),
                               count=False)

    def _save_to_csv(self, unique_id: str, text_lower: str, reason: str):
        """Save data to CSV"""
        try:
            with open(self.csv_file_path, 'a', newline='', encoding='utf-8-sig') as f:
                writer = csv.writer(f)
                writer.writerow([unique_id, text_lower, reason])

            logger.debug(f"数据已写入 CSV: {unique_id}", f"Data written to CSV: {unique_id}")

        except Exception as e:
            logger.error("保存CSV失败: {}", "Failed to save CSV: {}", str(e))

    def run_flow(self):
        """Main business flow"""
        if not self.target_url_list:
            logger.error("未提供目标URL列表", "No target URL list provided")
            return

        logger.info(f"共{len(self.target_url_list)}个视频需要处理",
                    f"Total {len(self.target_url_list)} videos to process")
        self.driver.record(("采集意向评论", "collecting intent comments"),
                          subject=(f"{len(self.target_url_list)} 个视频",
                                   f"{len(self.target_url_list)} videos"),
                          result=("开始逐个采集评论线索",
                                  "Started collecting comment leads one by one"))

        # Process each URL
        for i, target_url in enumerate(self.target_url_list, 1):
            with self.driver.step(f"处理第{i}/{len(self.target_url_list)}个视频",
                                  f"Processing video {i}/{len(self.target_url_list)}"):
                try:
                    if not target_url:
                        logger.error("未提供目标URL", "No target URL provided")
                        return

                    logger.info(f"开始处理链接: {target_url}", f"Processing URL: {target_url}")

                    # Open link
                    self._open_link(target_url)

                    # Enter comment section
                    self._enter_comment_section()

                    # Collect comments
                    self._collect_comments()

                    self.driver.random_wait(5)

                except Exception as e:
                    raise_if_blocking(e)
                    logger.error("处理视频失败: {}", "Video processing failed: {}", str(e))
                    self.driver.record(("采集意向评论", "collecting intent comments"),
                                  subject=target_url,
                                  result=(f"采集失败已跳过：{str(e)[:40]}",
                                          f"Collection failed and skipped: {str(e)[:40]}"))
                    continue

        self.driver.record(("完成线索采集", "finishing lead collection"),
                           result=(f"共处理 {len(self.target_url_list)} 个视频",
                                   f"Processed {len(self.target_url_list)} videos in total"))


# ==============================================================
# Program entry
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokIntentCommentScraperParams)

    args = parser.parse_args()


    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity)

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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps,
                    app_name=Platform.TIKTOK.app_name, app_version="1.0.0", task_name=register_task_name("TikTok 意向评论线索采集", "TikTok Intent Comment Scraper"))

    scraper = TikTokIntentCommentScraper(
        driver=driver,
        **vars(args)
    )

    TaskRunner(driver=driver).run(
        task_func=scraper.run_flow
    )
