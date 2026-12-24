"""
Facebook Post/Reels Link Comment Scraper - 基于帖子/视频链接采集评论数据

业务逻辑：
    1. 接收一个或多个 Facebook 链接（支持 Post 和 Reels 两种类型）
    2. 用 Facebook App 打开每个链接
    3. 区分是 Post 还是 Reels:
       - Post: 检测 "From your messages." → 点击文章 view group
       - Reels: 检测 "Reel details" 按钮 → 点击进入评论页面
    4. 点击评论按钮展开评论列表
    5. 采集一级评论 (用户名 + 内容) → 展开二级评论采集 (用户名 + 内容)
    6. 滚动浏览直到滚到底部
    7. 保存为 CSV 文件并上传

参考文档：docs/社媒 APP.docx
"""
import sys
import os
import csv
import json
from dataclasses import dataclass, field
from typing import List, Dict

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


@dataclass
class FacebookLinkCommentCollectParams(BaseScriptArgs):
    """Facebook 链接评论采集脚本业务参数"""
    target_url_list: str = field(default="", metadata={"help": "目标链接（Post 或 Reels，多个链接换行分隔）", "required": True})


class FacebookLinkCommentCollect:
    """Facebook 链接评论数据采集业务类"""

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "nickname", "label": "昵称", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver,  **kwargs):
        self.params = build_params(FacebookLinkCommentCollectParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = FacebookLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.target_url_list = parse_multiline(self.params.target_url_list)

        # 状态变量
        self.results: List[Dict] = []
        self.csv_path = ""
        self.seen_signatures = set()  # 去重集合 {username:comment}
        self.comment_count = 0
        # 已写入关键结果的评论数（CSV 每批全量重写，靠此游标只写新增）
        self._key_result_written = 0

    # ================================================================
    #  数据保存
    # ================================================================
    def _ensure_output_path(self):
        """预置输出 CSV 路径：直接写任务暂存目录，收尾上传最新内容"""
        self.csv_path = register_document(
            "评论数据.csv", self.job_id, "评论数据")

    def _save_results(self):
        """将采集结果写入 CSV 并上传"""
        if not self.results:
            logger.warning("没有采集到任何数据，跳过保存", "No data collected, skip saving")
            return

        self._ensure_output_path()
        headers = [
            "link_type", "link_url", "comment_index",
            "username", "comment", "collected_at",
        ]

        try:
            with open(self.csv_path, 'w', newline='', encoding='utf-8-sig') as f:
                writer = csv.DictWriter(f, fieldnames=headers)
                writer.writeheader()
                for row in self.results:
                    writer.writerow(row)
            logger.info("结果已保存到 CSV 文件：{}", "Results saved to CSV: {}", self.csv_path)
            self.driver.record(("保存结果", "saving results"),
                               result=(f"已保存 {len(self.results)} 条评论",
                                       f"Saved {len(self.results)} comments"))

        except Exception as e:
            logger.error("保存 CSV 失败：{}", "Failed to save CSV: {}", e)

        # 关键结果：只写本次新增的评论（CSV 每批全量重写，避免重复）
        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="collect")
            for row in self.results[self._key_result_written:]:
                kr.add(action="collect", nickname=row.get("username"),
                       source_url=row.get("link_url"),
                       comment_text=row.get("comment"), result="已采集评论")
            self._key_result_written = len(self.results)
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

    # ================================================================
    #  打开链接
    # ================================================================
    def _open_link_in_facebook(self, link: str):
        """通过 ADB 启动 Facebook App 打开链接"""
        with self.driver.step("打开 Facebook 链接", "Open Facebook link"):
            self.driver.browser.open_url_in_app(
                link, "com.facebook.katana", wait_seconds=20
            )


    # ================================================================
    #  Post/Reels 判断与导航
    # ================================================================
    def _is_post_page(self) -> bool:
        """检测是否为 Post 页面
        
        Post 页面的特征：
            - 有 "From your messages." 文本
            - 有文章内容 view group
        """
        article_elem = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@text,"From your")]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("From your messages.")'),
            ],
            timeout=5,
            intent=("检查 Post 页面的 From your messages. 文章", "check article with From your messages."),
            critical=False,
        ).element
        if article_elem:
            return True
        else:
            return False

    def _is_reels_page(self) -> bool:
        """检测是否为 Reels 页面
        
        Reels 页面的特征：
            - 有 "Reel details" 按钮
        """
        details_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Reels tab details"]'),
                (AppiumBy.XPATH, '//android.widget.Button[@content-desc="Reel details"]'),
                (AppiumBy.XPATH, '//android.widget.Button[@content-desc="reels"]'),
            ],
            timeout=5,
            intent=("检查 Reels 页面的 Reel details 按钮", "check Reel details button"),
            critical=False,
        ).element
        if details_btn:
            return True
        else:
            return False

    def _click_article_viewgroup(self):
        """点击 Post 页面的文章 view group"""
        try:
            article_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@text,"From your messages.")]'),
                    (AppiumBy.XPATH, '//*[contains(@text,"From your messages.")]/..'),
                    (AppiumBy.XPATH, '//*[@content-desc[contains(@content-desc,"messages")]]'),
                ],
                timeout=5,
                intent=("点击 From your messages. 文章", "Click article with From your messages."),
                critical=False,
            ).element
            if article_elem:
                return True
        except Exception as e:
            logger.debug("点击文章 view group 失败：{}", "Failed to click article: {}", e)
        return False

    def _click_reel_details_button(self):
        """点击 Reels 页面的 Reel details 按钮"""
        try:
            details_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//*[@content-desc="Reel details"]'),
                ],
                timeout=5,
                intent=("点击 Reel details 按钮", "Click Reel details button"),
                critical=False,
            ).element
            if details_btn:
                return True
        except Exception as e:
            logger.debug("点击 Reel details 失败：{}", "Failed to click Reel details: {}", e)
        return False

    # ================================================================
    #  评论采集核心逻辑
    # ================================================================
    def _process_link(self, link: str):
        """处理单个链接（Post 或 Reels）"""
        self._open_link_in_facebook(link)
        # 判断链接类型
        with self.driver.step("判断是链接类型", "check link type"):
            is_post = self._is_post_page()
            is_reels = self._is_reels_page()

            if is_post:
                logger.info("检测到 Post 页面", "Detected Post page")
                link_type = "Post"
                # 打开评论区
                self._open_post_comments()
            elif is_reels:
                logger.info("检测到 Reels 页面", "Detected Reels page")
                link_type = "Reels"
                # 打开评论区
                self._open_reels_comments()
            else:
                logger.warning("无法识别链接类型，直接尝试查看评论区",
                               "Cannot detect link type, try to access comments directly")
                link_type = "Unknown"

        # 采集评论
        self._scrape_comments(link_type, link)

        # 关闭评论区
        self._close_comments()
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(2, 3)

    def _open_post_comments(self):

        for i in range(2):
            self.driver.scroll_from_to(
                start_x_ratio=0.5,
                start_y_ratio=0.8,
                end_x_ratio=0.5,
                end_y_ratio=0.5,
                duration=400
            )
            self.driver.random_wait(3)
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Comments")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"Comment")]'),
                ],
                timeout=8,
                intent=("点击评论按钮", "Click comment button"),
                critical=True
            ).element
            if comment_btn:
                comment_btn.click()
                self.driver.random_wait(6)
                break

    def _open_reels_comments(self):
        """打开评论区
        
        查找包含 "comments" 的按钮，如 "1.7K comments"、"View all comments"
        """
        with self.driver.step("打开评论区", "Open comments"):
            comment_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comments")]'),
                    (AppiumBy.XPATH, '//android.widget.Button[contains(@content-desc,"comment")]'),
                ],
                timeout=8,
                intent=("点击评论按钮", "Click comment button"),
                critical=True,
            ).element
            comment_btn.click()
            self.driver.random_wait(6)

    def _scrape_comments(self, link_type: str, link_url: str):
        """采集评论数据
        
        策略：滚动 → 批量展开二级评论 → 扫描所有内容 → 不区分级别统一保存
        """
        with self.driver.step("采集评论数据", "scrapy commit data"):

            scroll_no_new_count = 0
            is_bottom_reached = False
            batch_id = 0

            while not is_bottom_reached and scroll_no_new_count < 2:
                batch_id += 1
                logger.info(f"\n{'=' * 60}\n Batch {batch_id} 开始\n{'=' * 60}", f"Batch #{batch_id} started")

                # 步骤 1: 批量展开当前屏所有可见的二级评论按钮（可能需要多轮滚动）
                self._expand_all_child_replies()

                # 步骤 2: 扫描并抓取当前屏所有内容
                scraped_count = self._scrape_current_screen(link_type, link_url)
                logger.info(f"本批采集 {scraped_count} 条评论", f"Scraped {scraped_count} comments in this batch")

                # 步骤 5: 滚动到下一屏
                is_bottom_reached = self._try_scroll_one_screen()

                if not is_bottom_reached:
                    scroll_no_new_count = 0
                else:
                    scroll_no_new_count += 1
                    logger.info(f"连续 {scroll_no_new_count} 屏无新内容，停止",
                                f"No new content for {scroll_no_new_count} screens, stopping")

                self.driver.random_wait(3)

                self._save_results()

            logger.info(f"\n{'=' * 60}\n 最终统计：采集了 {self.comment_count} 条评论\n{'=' * 60}",
                        f"\n{'=' * 60}\n Final stats: {self.comment_count} comments collected\n{'=' * 60}")

    def _expand_all_child_replies(self):
        """批量展开当前屏所有可见的二级评论按钮（可能需要多轮滚动展开）
        
        策略：
        1. 查找当前屏所有"View X replies"或类似文本的按钮
        2. 如果找到，批量点击这些按钮
        3. 返回已展开的按钮列表
        
        Returns:
            成功展开的按钮列表
        """
        # 查找所有"View X replies"或类似文本的按钮
        with self.driver.step("批量展开当前屏所有可见的二级评论按钮", "open more replies"):
            while True:
                reply_button = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.Button[contains(@content-desc,"replies to") and contains(@content-desc,"View")]'),
                        (AppiumBy.XPATH,
                         '//android.widget.Button[contains(@content-desc,"reply to") and contains(@content-desc,"View")]'),
                        (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="View more replies"]'),
                    ],
                    timeout=8,
                    intent=("查找所有二级评论按钮", "Find all child reply buttons"),
                    critical=False,
                ).element

                if not reply_button:
                    logger.debug("当前屏无二级评论按钮", "No child reply buttons on current screen")
                    break

                if reply_button:
                    reply_button.click()
                    self.driver.random_wait(6)

    def _scrape_current_screen(self, link_type: str, link_url: str) -> int:
        """从评论列表的 RecyclerView 中提取用户名 + 评论组合（不区分级别）
        
        策略：
        - 只从最后一个 android.support.v7.widget.RecyclerView 或 
          androidx.recyclerview.widget.RecyclerView 容器内提取数据
        - ViewGroup 包含用户名、时间戳等元信息
        - Button 包含真实评论内容（过滤 Reply/Like/Dislike 按钮）
        
        Args:
            link_type: Post/Reels/Unknown
            link_url: 链接 URL

        Returns:
            实际采集的记录数
        """
        try:
            scraped_count = 0

            # === 步骤 1: 找到评论列表的 RecyclerView（取最后一个）===
            comment_list = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, "//androidx.recyclerview.widget.RecyclerView/android.view.ViewGroup"),
                ],
                timeout=8,
                intent=("查询所有评论组", "Find all commit list"),
                critical=False,

            ).elements

            logger.debug(f"找到 {len(comment_list)} 个 评论组",
                         f"Found {len(comment_list)} commit ViewGroups ")

            # 逐个处理每个 ViewGroup（一个完整的评论单元）
            for i, view_group_elem in enumerate(comment_list):
                try:
                    # === 从当前 ViewGroup 中提取用户信息和评论 ===
                    username = None
                    comment = None

                    # === 策略：递归查找所有嵌套的 ViewGroup，提取第一个 text 不为空的作为用户名 ===
                    # 根据截图，用户名在内层的 ViewGroup 中
                    all_subviews = view_group_elem.find_elements(AppiumBy.CLASS_NAME, "android.view.ViewGroup")
                    for subview in all_subviews:
                        if not subview.text:
                            continue
                        subview_text = subview.text.strip()
                        if subview_text:
                            # logger.debug("找到viewGroup下的文本:{}","found text in viewGroup:{}",subview_text)
                            if self._is_likely_username(subview_text):
                                # logger.debug("已经判断出这个是用户名称:{}", "filter this is username:{}", subview_text)
                                username = subview_text
                                break
                    if not username:
                        continue

                    # 尝试从 Button 中找评论
                    button_views = view_group_elem.find_elements(AppiumBy.CLASS_NAME, "android.widget.Button")
                    for btn in button_views:
                        if not btn.get_attribute("content-desc"):
                            continue
                        # 评论的内容部分，要区分button是可点击的二级评论回复的cc
                        btn_content_desc = btn.get_attribute("content-desc").strip()
                        if btn_content_desc:
                            # logger.debug("找到Button下的文本:{}","found text in Button:{}",btn_content_desc)
                            if self._is_valid_button_comment(btn_content_desc):
                                # logger.debug("已经判断出这个是用户评论:{}", "filter this is user commit:{}", btn_content_desc)
                                comment = btn_content_desc
                                break
                    if not comment:
                        continue

                    # 如果有用户名和评论，保存到结果
                    if username and comment:
                        sig = f"{username}:{comment}"
                        if sig not in self.seen_signatures:
                            self.seen_signatures.add(sig)
                            self.comment_count += 1
                            scraped_count += 1

                            result = {
                                "link_type": link_type,
                                "link_url": link_url[:100],
                                "comment_index": self.comment_count,
                                "username": username,
                                "comment": comment,
                                "collected_at": now_str(),
                            }
                            self.results.append(result)

                            logger.info("#{} @{} - {}", "#{} @{} - {}",
                                        self.comment_count, username, comment[:40])

                except Exception as e:
                    # 单个 ViewGroup 解析失败跳过；会话级异常仍向上抛
                    raise_if_blocking(e)
                    logger.debug("处理第 {} 个 ViewGroup 失败：{}",
                                 "Failed to process ViewGroup #{}: {}",
                                 i + 1, str(e))
                    continue

            return scraped_count

        except Exception as e:
            raise_if_blocking(e)
            logger.error("扫描当前屏失败：{}", "Failed to scan current screen: {}", e)
            return 0

    def _is_likely_username(self, text: str) -> bool:
        """判断一段文本是否可能是用户名
        
        注意：ViewGroup 中的时间戳如"11h", "6w", "2h"等需要过滤掉
        """
        if text.isdigit():
            return False

        if not text or len(text) < 2:
            return False

        # 过滤时间戳模式（这是最关键！）
        time_pattern_keywords = [
            '11h', '12h', '13h', '14h', '15h', '16h', '17h', '18h', '19h', '20h', '21h', '22h', '23h',
            '1w', '2w', '3w', '4w', '5w', '6w', '7w', '8w', '9w',
            '1m', '2m', '3m', '4m', '5m', '6m', '1y', '2y'
        ]

        text_lower = text.lower()
        for keyword in time_pattern_keywords:
            if keyword in text_lower:
                return False

        # 过滤常见 UI 文本
        ignore_keywords = [
            'add a comment', 'most relevant', 'view replies', 'replied',
            'like', 'dislike', 'share', 'posted', 'comments',
            'from your messages', 'facebook', 'replies'
        ]

        for keyword in ignore_keywords:
            if keyword in text_lower:
                return False

        # 太长的文本不太可能是用户名
        if len(text) > 50:
            return False

        return True

    def _is_valid_button_comment(self, text: str) -> bool:
        """判断 Button 元素中的文本是否为真实评论内容
        
        需要过滤：Reaction/互动按钮/纯数字/红线标记部分
        """
        if not text or len(text) < 3:
            return False

        # === 1. 过滤纯数字（红线标记的点赞数）===
        if text.isdigit():
            return False

        text_lower = text.lower()

        # === 必须过滤的无效内容 ===
        invalid_patterns = [
            # === Reaction 相关 ===
            'reaction',  # reaction 按钮描述

            # === 互动按钮相关 ===
            "'s comment",  # "Reply to Sally's comment" 中的's comment
            'reply to ',  # 回复按钮完整描述
            'Downvote',  # 点踩按钮变体
            'tap and hold to show reaction tray',  # 操作说明

            # === UI 控件 ===
            'Write a comment',  # 评论输入框
            'send', 'cancel', 'close',  # 通用控件
            'see more', 'see all', 'read more',  # 展开链接
            'add a comment', 'most relevant',  # Facebook 特有
            'view',  # View 相关
        ]

        for pattern in invalid_patterns:
            if pattern in text_lower:
                return False

        # 评论内容应该有一定的长度（至少 8 个字符）
        if len(text) < 8:
            return False

        return True

    def _try_scroll_one_screen(self) -> bool:
        """尝试滚动一屏
        
        Returns:
            True 表示可能已经到底部，False 表示继续滚动
        """
        # 记录滑动前的截图
        with self.driver.step("滚动向下一屏幕", "scroll to screen"):

            screenshot_before = self.driver.take_screenshot()

            self.driver.scroll_from_to(
                start_x_ratio=0.5,
                start_y_ratio=0.8,
                end_x_ratio=0.5,
                end_y_ratio=0.6,
                duration=300
            )

            self.driver.random_wait(5)

            # 再次截图对比
            screenshot_after = self.driver.take_screenshot()

            # 如果两张截图相同，说明可能已经到底部
            if screenshot_before == screenshot_after:
                logger.info("可能已到达底部（连续无变化）", "May have reached bottom (no change detected)")
                return True

            return False

    def _close_comments(self):
        """关闭评论区"""
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(1, 3)

    # ================================================================
    #  主流程
    # ================================================================
    def run_flow(self):
        """主流程"""
        self.login_checker.ensure_logged_in()

        if not self.target_url_list:
            raise ValueError("link 参数不能为空")

        links = self.target_url_list
        logger.info("共 {} 个链接待处理", "Total {} links to process", len(links))

        self.driver.record(("开始采集", "starting the collection"),
                           subject=(f"{len(links)} 个目标作品", f"{len(links)} target posts"),
                           result=("已进入采集流程", "Collection flow started"))

        for link in links:
            with self.driver.step(f"处理链接：{link[:80]}", f"Process link: {link[:80]}"):
                try:
                    self._process_link(link)
                except Exception as e:
                    logger.error("处理链接时出错：{}", "Error processing link: {}", e)
                    self.driver.record(("处理作品", "processing post"), subject=link,
                                       result=(f"处理失败：{e}", f"Failed: {e}"))
                    raise e

        # 保存结果
        logger.info("链接评论采集完成，共 {} 条记录", "Link comment scraping completed, {} records",
                    len(self.results))
        self.driver.record(("完成采集", "finishing the collection"),
                           result=(f"共采集 {self.comment_count} 条评论",
                                   f"{self.comment_count} comments collected"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, FacebookLinkCommentCollectParams)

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
        task_name=register_task_name("Facebook 链接评论采集", "Facebook Link Comment Scraper"),
    )

    scraper = FacebookLinkCommentCollect(driver=driver, **vars(args))
    TaskRunner(driver=driver).run(
        task_func=scraper.run_flow,
    )
