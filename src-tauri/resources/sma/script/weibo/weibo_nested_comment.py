# -*- coding: utf-8 -*-
"""微博楼中楼评论脚本 - 按关键词匹配评论后进行二级回复，可点赞收藏"""

import sys
import os
import hashlib
import random
import re
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params, parse_multiline
from sma_autoui.platform.weibo import WeiboLoginChecker


@dataclass
class WeiboVideoNestedCommentParams(BaseScriptArgs):
    """微博视频楼中楼评论脚本业务参数"""
    comment_list: str = field(default="", metadata={"help": "二级评论内容（换行分隔）", "required": True})
    target_url_list: str = field(default="", metadata={"help": "目标链接列表，多个链接换行分隔"})
    comment_match_keywords: str = field(default="", metadata={"help": "评论匹配关键词，多个关键词换行分隔"})
    comment_max_retries: int = field(default=10, metadata={"help": "最大重复次数", })
    max_reply_count: int = field(default=0, metadata={"help": "最大评论次数", })
    enable_like_collect: int = field(default=0, metadata={"help": "是否点赞收藏", })


class WeiboVideoNestedComment:
    """微博视频楼中楼评论脚本：打开链接 → 扫描评论 → 关键词匹配 → 回复子评论
    适用于视频微博帖子；bounds 区间判断（0.45~0.8 屏幕高度）已停用，
    当前仅解析 bounds，不做区域过滤。
    """

    # 关键结果业务列（评论类：动作/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(WeiboVideoNestedCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = WeiboLoginChecker(driver, account_id=self.account_id)

        self.comment_list = parse_multiline(self.params.comment_list)
        self.target_url_list = parse_multiline(self.params.target_url_list)
        self.comment_match_keywords = parse_multiline(self.params.comment_match_keywords)
        self.comment_max_retries = self.params.comment_max_retries
        self.max_reply_count = int(self.params.max_reply_count)
        self.enable_like_collect = self.params.enable_like_collect

        # 状态变量
        self.used_comments = []
        self.committed_text = []
        self.reply_count = 0
        self.competition_reply_count = []
        self.scroll_times = random.randint(15, 20)
        self._previous_page_md5 = None
        self._md5_same_count = 0
        self.is_end = False

    # ────────────────── 链接打开 ──────────────────

    def _open_weibo_link(self, url):
        """通过 scheme URL 打开微博链接"""
        mblogid = url.split("/")[-1].split("?")[0]
        scheme_url = f"sinaweibo://detail?mblogid={mblogid}"
        logger.info("打开微博链接: {}", "Open weibo link: {}", scheme_url)
        self.driver.device.adb.execute(
            f"shell am start -a android.intent.action.VIEW -c android.intent.category.DEFAULT -d '{scheme_url}'"
        )
        self.driver.random_wait(8, 12)

    # ────────────────── 滑动到评论区 ──────────────────

    def _scroll_to_comment_area(self):
        """滑动直到出现评论元素"""
        for _ in range(10):
            try:
                elem = self.driver.find_element(
                    locators=[(AppiumBy.ID, 'com.sina.weibo:id/tv_comment_count')],
                    timeout=2,
                    intent=("查找评论区", "Find comment area"),
                ).element
                if elem:
                    logger.info("已找到评论区", "Found comment area")
                    self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
                    return True
            except Exception:
                pass
            self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
            self.driver.random_wait(1, 2)
        logger.error("超过最大滑动次数仍未找到评论元素", "Max swipes reached, comment area not found")
        return False

    # ────────────────── 点赞 ──────────────────

    def _try_like(self):
        """尝试点赞"""
        if not self.enable_like_collect:
            return
        like_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH,
                 '//android.widget.FrameLayout[@resource-id="com.sina.weibo:id/footerLayout"]/android.widget.LinearLayout/android.view.ViewGroup/android.view.ViewGroup/android.view.ViewGroup[2]/android.widget.LinearLayout[3]'),
                (AppiumBy.XPATH,
                 '//android.widget.LinearLayout[@resource-id="com.sina.weibo:id/detail_operation_bottom_bar"]/android.widget.FrameLayout/android.view.ViewGroup/android.view.ViewGroup/android.widget.LinearLayout[3]'),
            ],
            timeout=3,
            intent=("点赞", "Like"),
        ).element
        if like_btn:
            like_btn.click()
            logger.info("点赞成功", "Liked")
            self.driver.random_wait(3)
            close_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.Image[@text="close"]'),
                ],
                timeout=3,
                intent=("关闭点赞任务弹窗", "Close like dialog"),
            ).element
            if close_btn:
                close_btn.click()
                logger.info("关闭点赞任务弹窗成功", "Close like dialog")

    # ────────────────── bounds 工具 ──────────────────

    @staticmethod
    def _parse_bounds(bounds_str):
        """解析 bounds 字符串 '[x1,y1][x2,y2]' 返回 (x1, y1, x2, y2)"""
        match = re.search(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', bounds_str)
        if match:
            return int(match.group(1)), int(match.group(2)), int(match.group(3)), int(match.group(4))
        return None

    def _tap_left_of_element(self, element):
        """点击元素左侧 30px 位置（用于展开子评论）"""
        try:
            x1, y1, _, y2 = self.driver.element_bounds(element)
        except Exception:
            return
        click_x = max(x1 - 30, 30)
        click_y = (y1 + y2) // 2
        self.driver.tap(click_x, click_y)

    # def _is_sub_comment_position(self, bounds_str):
    #     """视频帖子：检查 0.45 < y1 < 0.8 屏幕高度（避免视频播放区域干扰）"""
    #     parsed = self._parse_bounds(bounds_str)
    #     if not parsed:
    #         return False
    #     _, y1, _, _ = parsed
    #     h = self.driver.screen_height
    #
    #     return h * 0.45 < y1 < h * 0.8

    # ────────────────── 评论操作 ──────────────────

    def _perform_comment(self, comment_text):
        """执行评论操作（点击回复 → 输入 → 发送）"""
        self.driver.random_wait(5)

        # 点击回复按钮
        reply_btn = self.driver.find_element(
            locators=[
                (
                    AppiumBy.XPATH,
                    '//android.widget.TextView[@resource-id="com.sina.weibo:id/tv_menu" and @text="回复"]'),
            ],
            timeout=5,
            intent=("点击回复", "Click reply"),
        ).element

        if reply_btn:
            reply_btn.click()
            logger.info("点击回复按钮成功", "Reply button clicked")

        # 输入评论
        edit_view = self.driver.find_element(
            locators=[(AppiumBy.ID, 'com.sina.weibo:id/edit_view')],
            timeout=5,
            intent=("输入评论内容", "Input comment"),
            critical=True,
        ).element
        edit_view.send_keys(comment_text)
        self.driver.random_wait(2, 3)

        # 发送
        send_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ID, 'com.sina.weibo:id/tv_send'),
                (AppiumBy.ID, 'com.sina.weibo:id/btnSend'),
            ],
            timeout=5,
            intent=("点击发送", "Click send"),
            critical=True,
        ).element
        send_btn.click()
        logger.info("评论发送成功: {}", "Comment sent: {}", comment_text)
        b64 = self.driver.take_screenshot()
        self.driver.record(("发送评论", "sending comment"), subject=comment_text,
                           result=("子评论已提交", "Nested comment submitted"),
                           evidence=(f"视频楼中楼回复_{comment_text[:10]}", b64))
        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="comment")
            kr.add(action="comment", comment_text=comment_text, result="已发送评论")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
        self.driver.random_wait(2, 3)
        self.reply_count += 1

    def _get_comment_text(self):
        """获取评论文本（轮转）"""
        comment_list = self.comment_list
        if not comment_list:
            return ""
        if self.comment_max_retries > 0:
            available = [t for t in comment_list if self.used_comments.count(t) < self.comment_max_retries]
        else:
            available = comment_list
        if not available:
            return None
        comment = random.choice(available)
        if self.comment_max_retries > 0:
            self.used_comments.append(comment)
        return comment

    # ────────────────── 底部检测 ──────────────────

    def _is_end_of_comments(self):
        """检查是否到达评论区底部（文本标识）"""
        end_texts = ["过滤部分评论", "部分内容暂不展示"]
        for text in end_texts:
            elem = self.driver.find_element(
                locators=[(AppiumBy.XPATH, f'//android.widget.TextView[contains(@text, "{text}")]')],
                timeout=1,
                intent=("检查底部标识", "Check end marker"),
            ).element
            if elem:
                logger.info("检测到结束标志: {}", "Found end marker: {}", text)
                return True
        return False

    def _is_md5_end_of_comments(self, required_matches: int = 3) -> bool:
        """通过页面结构 MD5 连续比对判断是否到底

        Args:
            required_matches: 连续多少次 MD5 相同才判定到底。
                - 主评论列表默认 1（与历史行为一致）
                - 子评论区建议 3（页面更稳定，降低误判）
        """
        try:
            current_md5 = hashlib.md5(self.driver.driver.page_source.encode('utf-8')).hexdigest()
            if current_md5 == self._previous_page_md5:
                self._md5_same_count += 1
            else:
                self._md5_same_count = 1
                self._previous_page_md5 = current_md5

            if self._md5_same_count >= required_matches:
                logger.info("MD5 连续 {} 次相同，已到底部",
                            "MD5 same {} times, reached bottom", required_matches)
                return True
            return False
        except Exception:
            return False

    # ────────────────── 子评论扫描 ──────────────────

    def _scan_sub_comments(self):
        """扫描子评论区（进入子评论页后调用）"""
        logger.info("扫描子评论区", "Scanning sub comments")

        # 重置 MD5 窗口，避免从上次扫描继承状态
        self._previous_page_md5 = None
        self._md5_same_count = 0

        while True:
            self.driver.random_wait(1, 2)
            tv_item_cmt_content_list = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.TextView[@resource-id="com.sina.weibo:id/tvItemCmtContent"]'),
                ],
                timeout=3,
                intent=("扫描子评论列表", "Scan sub comment list"),
            ).elements
            if not tv_item_cmt_content_list:
                break

            if self.max_reply_count > 0 and self.reply_count >= self.max_reply_count:
                logger.info("已达到最大回复次数 {}", "Max reply count reached: {}", self.max_reply_count)
                return

            for text_view in tv_item_cmt_content_list:
                if not text_view:
                    continue
                text = text_view.text or ""
                # 关键词匹配 → 点击左侧 → 回复
                if any(kw in text for kw in self.comment_match_keywords if kw):
                    if text not in self.committed_text:
                        self.driver.random_wait(1, 2)

                        comment_text = self._get_comment_text()
                        if not comment_text:
                            logger.info("评论词已经用完", "commit text is used")
                            self.is_end = True
                            break
                        logger.info("准备评论内容: {}", "Comment text: {}", comment_text)
                        self._tap_left_of_element(text_view)
                        self._perform_comment(comment_text)
                        self.committed_text.append(text)

            # 滑动 → 等待渲染 → 用 3 次 MD5 连续相同判定到底
            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
            self.driver.random_wait(3, 5)

            if self._is_md5_end_of_comments():
                break

        logger.info("返回评论列表主页", "Returning to main comment list")
        self.driver.press_keycode(AndroidKey.BACK)

    # ────────────────── 主评论循环 ──────────────────

    def _leave_comment_loop(self):
        """扫描主评论列表并回复（视频帖专用，bounds 需避开视频播放区）"""

        close_video_button = self.driver.find_element(
            locators=[(AppiumBy.XPATH,
                       '//android.widget.RelativeLayout[@resource-id="com.sina.weibo:id/rootLayout"]/android.view.ViewGroup/android.widget.ImageView')],
            timeout=3,
            intent=(
                "检查是否存在关闭视频的按钮", "Check if close video button exists"),
        ).element

        if close_video_button:
            close_video_button.click()

        self.driver.random_wait(4)

        iv_close_button = self.driver.find_element(
            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().resourceId("com.sina.weibo:id/ivClose")')],
            timeout=5,
            intent=("检查是否存在关注的关闭按钮", "Check if close button exists"),
        ).element
        if iv_close_button:
            iv_close_button.click()

        while self.scroll_times > 0:
            self.scroll_times -= 1
            self.driver.random_wait(2, 3)

            # linear_layout = []
            # # 优先尝试 pd_blog_list → tweet_list
            # pd_blog_list = self.driver.smart_find(
            #     locators=[(AppiumBy.ID, 'com.sina.weibo:id/pd_blog_list')],
            #     timeout=3,
            #     intent=("查找微博列表", "Find blog list"),
            # )
            # if pd_blog_list:
            #     tweet_list = pd_blog_list.find_element(
            #         AppiumBy.XPATH, '//android.widget.ListView[@resource-id="com.sina.weibo:id/tweet_list"]'
            #     )
            #     linear_layout = tweet_list.find_elements(
            #         AppiumBy.XPATH,
            #         '//android.widget.ListView[@resource-id="com.sina.weibo:id/tweet_list"]/android.widget.LinearLayout'
            #     )
            # else:
            #     # 回退到 view_recycler（视频帖需过滤空 LinearLayout）
            #     flow_stream_pull_down = self.driver.smart_find_all(
            #         locators=[(AppiumBy.XPATH,
            #                    '//android.widget.FrameLayout[@resource-id="com.sina.weibo:id/flow_stream_pull_down"]')],
            #         timeout=3,
            #         intent=("查找 flow_stream_pull_down", "Find flow_stream_pull_down"),
            #     )
            #     if flow_stream_pull_down:
            #         flow_stream_pull_down = flow_stream_pull_down[-1]
            #     else:
            #         self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
            #         continue
            #
            #     view_groups = flow_stream_pull_down.find_elements(AppiumBy.XPATH, '//android.view.ViewGroup')
            #
            #     if len(view_groups):
            #         logger.info("view_group 数量: {}", "ViewGroup count: {}", len(view_groups))
            #
            #         for item in view_groups:
            #             layouts = item.find_elements(AppiumBy.XPATH, '//android.widget.LinearLayout')
            #             # 视频帖：过滤掉没有子 LinearLayout 的 ViewGroup
            #             if len(layouts) == 0:
            #                 continue
            #             for ll in layouts:
            #                 rid = ll.get_attribute("resource-id")
            #                 if not rid:
            #                     linear_layout.append(ll)
            #         logger.info("需要扫描的 LinearLayout 数量: {}", "LinearLayout to scan: {}", len(linear_layout))
            #     else:
            #         self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
            #         continue
            #
            # self.driver.random_wait(1, 2)
            #
            # if len(linear_layout) == 0:
            #     logger.info("没有找到评论列表，继续滑动", "No comments found, scrolling")
            #     self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
            #     continue
            #
            # logger.info("找到评论区列表", "Found comment list")
            flow_stream_pull_down = self.driver.find_element(
                locators=[(AppiumBy.XPATH,
                           '//android.widget.FrameLayout[@resource-id="com.sina.weibo:id/flow_stream_pull_down"]')],
                timeout=3,
                intent=("查找 flow_stream_pull_down", "Find flow_stream_pull_down"),
            ).element
            # for element in linear_layout:
            self.driver.random_wait(1, 2)

            if self.max_reply_count > 0 and self.reply_count >= self.max_reply_count:
                logger.info("已达到最大回复次数 {}", "Max reply count: {}", self.max_reply_count)
                return

            # 扫描评论文本
            tv_item_cmt_content_list = []
            try:
                tv_item_cmt_content_list = flow_stream_pull_down.find_elements(
                    AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.sina.weibo:id/tvItemCmtContent"]'
                )
            except Exception:
                pass

            if tv_item_cmt_content_list:
                for text_view in tv_item_cmt_content_list:

                    if text_view:
                        text = text_view.text or ""
                        if text and any(kw in text for kw in self.comment_match_keywords if kw):
                            if text not in self.committed_text:
                                logger.info("待评论文本:{}", "commit text:{}", text)
                                try:
                                    try:
                                        x1, y1, x2, y2 = self.driver.element_bounds(text_view)
                                    except Exception:
                                        continue
                                    if y1 < 2000:
                                            # 不要点击到底部上面
                                            if x1 > 200:
                                                # 子评论 → 点击左侧展开
                                                # logger.info("检测到子评论", "Sub comment detected")
                                                self._tap_left_of_element(text_view)
                                                self._scan_sub_comments()
                                            else:
                                                # 主评论 → 点击回复
                                                logger.info("检测到主评论", "Main comment found")
                                                self.driver.random_wait(3, 5)

                                                try:
                                                    comment_text = self._get_comment_text()
                                                    if not comment_text:
                                                        logger.info("评论词已经用完", "commit text is used")
                                                        self.is_end = True
                                                        break
                                                    logger.info("准备评论内容: {}", "Comment text: {}", comment_text)
                                                    self._tap_left_of_element(text_view)
                                                    self._perform_comment(comment_text)
                                                except Exception as e:
                                                    logger.error("评论失败: {}", "Comment failed: {}", e)
                                                self.committed_text.append(text)
                                except Exception:
                                    pass

                # 检查是否需要展开（共N条回复）
                reply_count_elem_list = []
                try:
                    reply_count_elem_list = flow_stream_pull_down.find_elements(
                        AppiumBy.XPATH,
                        '//android.widget.TextView[@resource-id="com.sina.weibo:id/tv_all_comment_count"]'
                    )
                except Exception:
                    pass

                if reply_count_elem_list:
                    for reply_count_elem in reply_count_elem_list:
                        try:
                            self.driver.element_bounds(reply_count_elem)
                        except Exception:
                            continue
                        reply_text = reply_count_elem.text or ""
                        match = re.search(r'共(\d+)条回复', reply_text)
                        count = int(match.group(1)) if match else 0

                        if count > 4:
                            last_four = self.competition_reply_count[-4:] if len(
                                self.competition_reply_count) >= 4 else self.competition_reply_count[:]
                            if count not in last_four:
                                self._tap_left_of_element(reply_count_elem)
                                logger.info("展开子评论区（{}条）", "Expanding sub comments ({} replies)", count)
                                self._scan_sub_comments()
                                self.competition_reply_count.append(count)

                # 到底检测
                if self._is_end_of_comments():
                    logger.info("主评论列表已到底（底部标识）", "Main comments reached end (marker)")
                    break
                if self._is_md5_end_of_comments():
                    logger.info("主评论列表已到底（MD5 比对）", "Main comments reached end (MD5)")
                    break

            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
            self.driver.random_wait(2, 3)

    # ────────────────── 主流程 ──────────────────

    def _process_single_url(self, target_url):
        """处理单个微博链接"""
        self._open_weibo_link(target_url)
        self._scroll_to_comment_area()
        self._try_like()
        self._leave_comment_loop()

    def run_flow(self):
        """主业务流程"""
        # 检查登录状态
        self.login_checker.ensure_logged_in()


        with self.driver.step("解析目标URL列表", "Parse target URL list"):
            url_lines = self.target_url_list
            target_urls = [line.strip() for line in url_lines if line.strip()]
            if not target_urls:
                logger.error("未找到有效的链接", "No valid URLs found")
                return
            logger.info("共找到 {} 个有效链接", "Found {} valid URLs", len(target_urls))
            self.driver.record(("开始回复", "starting replying"),
                          subject=(f"{len(target_urls)} 个目标作品",
                                   f"{len(target_urls)} target posts"),
                          result=("已解析目标链接", "Target links resolved"))

        with self.driver.step("处理微博链接", "Process weibo URLs"):
            for i, target_url in enumerate(target_urls):
                logger.info("处理第 {}/{} 个链接: {}",
                            "Processing {}/{}: {}", i + 1, len(target_urls), target_url)
                try:
                    self._process_single_url(target_url)
                except Exception as e:
                    logger.error("链接 {} 处理失败: {}", "URL {} failed: {}", target_url, e)
                    self.driver.record(("处理作品", "processing post"),
                                  subject=(f"第 {i + 1} 个目标作品",
                                           f"target post #{i + 1}"),
                                  result=(f"处理失败：{e}", f"Failed: {e}"))
                    self.driver.random_wait(3, 5)
                    raise e

        logger.info("所有链接处理完成，共回复 {} 次",
                    "All URLs processed, total replies: {}", self.reply_count)
        self.driver.record(("完成回复", "finishing reply"),
                           result=(f"共回复 {self.reply_count} 次",
                                   f"{self.reply_count} replies in total"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, WeiboVideoNestedCommentParams)

    args = parser.parse_args()


    package_info = (Platform.WEIBO.package, Platform.WEIBO.activity)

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
                    app_name=Platform.WEIBO.app_name, app_version='1.0.0', task_name=register_task_name("微博视频楼中楼评论", "Weibo Video Nested Comment"))

    biz = WeiboVideoNestedComment(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
