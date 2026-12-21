# -*- coding: utf-8 -*-
"""酷安楼中楼评论脚本 - 按关键词匹配评论后进行二级回复，可点赞收藏"""

import sys
import os
import time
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
from sma_autoui.platform.coolapk import CoolapkLoginChecker


@dataclass
class CoolapkNestedCommentParams(BaseScriptArgs):
    """酷安楼中楼评论脚本业务参数"""
    comment_list: str = field(default="", metadata={"help": "二级评论内容（换行分隔）", "required": True})
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True, })
    comment_match_keywords: str = field(default="", metadata={"help": "评论匹配关键词（换行分隔）", "required": True, })
    comment_max_retries: int = field(default=0, metadata={"help": "评论最大重复次数", })
    max_reply_count: int = field(default=0, metadata={"help": "最大评论次数", })
    enable_like_collect: int = field(default=0, metadata={"help": "是否点赞收藏", })


class CoolapkNestedComment:
    """酷安楼中楼评论脚本：打开链接 → 收藏/点赞 → 扫描评论 → 关键词匹配 → 回复子评论"""

    # 关键结果业务列（评论类：动作/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CoolapkNestedCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = CoolapkLoginChecker(driver, account_id=self.account_id)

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
        self.is_end = False
        self.competition_reply_count = []

    def _open_coolapk_link(self, url):
        """通过 scheme URL 打开酷安链接"""
        feed_id = url.split("/")[-1].split("?")[0]
        scheme_url = f"coolmarket://feed/{feed_id}"
        logger.info("打开酷安链接: {}", "Open coolapk link: {}", scheme_url)
        self.driver.device.adb.execute(
            f"shell am start -a android.intent.action.VIEW -c android.intent.category.DEFAULT -d '{scheme_url}'"
        )
        self.driver.random_wait(8, 12)

    def _scroll_to_comment_area(self):
        """滑动到评论区"""
        for _ in range(10):
            comment_elem = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/count_text_view')],
                timeout=2,
                intent=("查找评论元素", "Find comment element"),
            ).element
            if comment_elem:
                logger.info("已找到评论区域", "Found comment area")
                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=100)
                return True

            self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
            self.driver.random_wait(1, 2)
        return False

    def _try_like_and_collect(self):
        """点赞和收藏"""
        if not self.enable_like_collect:
            return

        # 收藏
        collect_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "收藏")]')],
            timeout=3,
            intent=("点击收藏", "Click collect"),
        ).element
        if collect_btn:
            collect_btn.click()
            self.driver.random_wait(2, 4)
            done_btn = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/action_done')],
                timeout=3,
                intent=("点击完成", "Click done"),
            ).element
            if done_btn:
                done_btn.click()
                self.driver.random_wait(2, 4)

        # 点赞
        like_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "点赞")]')],
            timeout=3,
            intent=("点击点赞", "Click like"),
        ).element
        if like_btn:
            like_btn.click()
            self.driver.random_wait(1, 2)

    def _scan_main_comments(self):
        """扫描主评论"""
        try:
            comments = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.coolapk.market:id/info_view"]'),
                ],
                timeout=3,
                intent=("扫描主评论", "Scan main comments"),
            ).elements
        except Exception:
            pass
            return []
        return comments

    def _scan_sub_comments(self):
        """扫描子评论"""
        sub_comments = []
        containers = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH,
                 '//android.widget.LinearLayout[@resource-id="com.coolapk.market:id/sub_reply_container"]'),
            ],
            timeout=3,
            intent=("扫描子评论容器", "Scan sub comment containers"),
        ).elements
        if containers:
            for container in containers:
                try:
                    text_views = container.find_elements(
                        AppiumBy.XPATH,
                        './/android.widget.TextView[@resource-id="com.coolapk.market:id/text_view"]'
                    )
                    sub_comments.extend(text_views)
                except Exception:
                    pass

        return sub_comments

    def _expand_more_sub_comments(self):
        """展开更多子评论"""

        with self.driver.step("展开更多子评论", "Expand more sub comments"):
            more_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.TextView[@resource-id="com.coolapk.market:id/more_sub_reply_view"]'),
                ],
                timeout=3,
                intent=("展开更多子评论", "Expand more sub comments"),
            ).element
            if more_btn:
                reply_text = more_btn.text or ""
                match = re.search(r'查看更多回复\((\d+)\)', reply_text)
                reply_count = int(match.group(1)) if match else 0

                last_four = self.competition_reply_count[-4:] if len(
                    self.competition_reply_count) >= 4 else self.competition_reply_count[:]
                if reply_count not in last_four:
                    more_btn.click()
                    self.driver.random_wait(3, 5)
                    self.driver.smart_swipe(direction='UP', degree='SMALL', duration=100)
                    self.driver.random_wait(3, 5)

                    # 扫描展开后的子评论
                    with self.driver.step("扫描展开的子评论", "Scan expanded sub comments"):
                        while True:
                            info_views = self._scan_main_comments()
                            for elem in info_views:
                                try:
                                    text = elem.get_attribute('text') or ""
                                    if text and any(kw in text for kw in self.comment_match_keywords if kw):
                                        if text not in self.committed_text:
                                            self._perform_comment(elem)
                                            self.committed_text.append(text)
                                except Exception:
                                    continue
                            if self.is_end:
                                logger.info("评论词已经使用完", "Commit keyword is used")
                                break
                            if self._is_end_of_comments():
                                logger.info("子评论列表已到底", "Sub comments reached end")
                                self.driver.press_keycode(AndroidKey.BACK)
                                self.competition_reply_count.append(reply_count)
                                self.driver.random_wait(3, 5)
                                break
                            else:
                                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
                                self.driver.random_wait(3, 5)

                    return True
            return False

    def _perform_comment(self, element):
        """对评论执行回复"""
        with self.driver.step("对评论执行回复", "Perform comment"):
            element_text = element.get_attribute('text')
            logger.info("回复评论: {}", "Replying to comment: {}", element_text)
            time.sleep(2)
            comment_text = self._get_comment_text()

            if not comment_text:
                logger.info("评论词已经用完", "commit text is used")
                self.is_end = True
                return
            element.click()

            self.driver.random_wait(2, 3)

            with self.driver.step("检查是否存在评论发布按钮", "Check if comment post button exists"):
                if not self.driver.find_element(
                        locators=[(AppiumBy.ID, 'com.coolapk.market:id/post_button')],
                        timeout=1,
                        intent=("检查发布按钮", "Check post button"),
                ).element:
                    if self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH, f'//android.widget.TextView[@text="{element_text}"]'),
                            ],
                            timeout=1,
                            intent=("重新确认需要评论的元素", "Re-verify comment element exists"),
                    ).element:
                        return
                    else:
                        self.driver.press_keycode(AndroidKey.BACK)

            edit_text = self.driver.find_element(
                locators=[
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入回复", "Input reply"),
            ).element
            if edit_text:
                edit_text.send_keys(comment_text)
            self.driver.random_wait(4, 6)

            submit_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.coolapk.market:id/post_button"]'),
                ],
                timeout=5,
                intent=("点击发布", "Click post"),
            ).element
            if submit_btn:
                submit_btn.click()
            logger.info("回复成功: {}", "Reply sent: {}", comment_text)
            b64 = self.driver.take_screenshot()
            self.driver.record(("发送评论", "sending comment"), subject=comment_text,
                               result=("子评论已提交", "Nested comment submitted"),
                               evidence=(f"楼中楼回复_{comment_text[:10]}", b64))
            try:
                kr = self.driver.key_result
                if not getattr(self, "_key_result_registered", False):
                    kr.register_fields(self.KEY_RESULT_FIELDS)
                    self._key_result_registered = True
                kr.configure(account_id=self.account_id, action="comment")
                kr.add(action="comment", comment_text=comment_text, result="已发送评论")
            except Exception as e:
                logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)
            self.driver.random_wait(4, 6)
            # 滑动一下
            self.driver.smart_swipe(direction='UP', degree='SMALL', duration=100)

            self.reply_count += 1

    def _get_comment_text(self):
        """获取评论文本"""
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

    def _is_end_of_comments(self):
        """检查是否到底"""
        end_elem = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "没有更多")]'),
            ],
            timeout=1,
            intent=("检查评论底部", "Check comment bottom"),
        ).element
        if end_elem:
            return True

        return False

    def _process_single_url(self, target_url):
        """处理单个链接"""
        self._open_coolapk_link(target_url)
        self._scroll_to_comment_area()
        self._try_like_and_collect()

        while True:
            if self.max_reply_count > 0 and self.reply_count >= self.max_reply_count:
                logger.info("已达到最大回复次数 {}", "Reached max reply count {}", self.max_reply_count)
                return

            if self.is_end:
                logger.info("评论词已经使用完", "Commit keyword is used")
                break

            # 扫描主评论
            with self.driver.step("扫描主评论", "Scan main comments"):
                main_comments = self._scan_main_comments()
                for elem in main_comments:
                    try:
                        text = elem.get_attribute('text') or ""
                        if text and any(kw in text for kw in self.comment_match_keywords if kw):
                            if text not in self.committed_text:
                                self._perform_comment(elem)
                                self.committed_text.append(text)
                        if self.is_end:
                            logger.info("评论词已经使用完", "Commit keyword is used")
                            break
                    except Exception as e:
                        continue

            # 扫描子评论
            with self.driver.step("扫描已经展开的子评论", "Scan sub comments"):
                sub_comments = self._scan_sub_comments()
                for elem in sub_comments:
                    try:
                        text = elem.get_attribute('text') or ""
                        if text and any(kw in text for kw in self.comment_match_keywords if kw):
                            if text not in self.committed_text:
                                self._perform_comment(elem)
                                self.committed_text.append(text)
                        if self.is_end:
                            logger.info("评论词已经使用完", "Commit keyword is used")
                            break
                    except Exception as e:
                        pass

            # 展开更多子评论
            self._expand_more_sub_comments()

            # 判断是否到底
            if self._is_end_of_comments():
                logger.info("主评论列表已到底", "Main comments reached end")
                break

            self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
            self.driver.random_wait(3, 5)

    def run_flow(self):
        """主业务流程"""
        self.login_checker.ensure_logged_in()


        with self.driver.step("解析目标URL列表", "Parse target URL list"):
            url_lines = self.target_url_list
            target_urls = [line.strip() for line in url_lines if line.strip()]
            if not target_urls:
                logger.error("未找到有效的链接", "No valid URLs found")
                self.driver.record(("解析目标", "resolving target"),
                                   result=("未找到有效链接，任务提前结束",
                                           "No valid links found, task ended early"))
                return
            logger.info("共找到 {} 个有效链接", "Found {} valid URLs", len(target_urls))
            self.driver.record(("开始回复", "starting replying"),
                               subject=(f"{len(target_urls)} 个目标作品",
                                        f"{len(target_urls)} target posts"),
                               result=("已解析目标链接", "Target links resolved"))

        with self.driver.step("处理酷安链接", "Process coolapk URLs"):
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

        logger.info("所有链接处理完成，共回复 {} 次",
                    "All URLs processed, total replies: {}", self.reply_count)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CoolapkNestedCommentParams)

    args = parser.parse_args()


    package_info = (Platform.COOLAPK.package, Platform.COOLAPK.activity)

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
                    app_name=Platform.COOLAPK.app_name, app_version='1.0.0', task_name=register_task_name("酷安楼中楼评论", "Coolapk Nested Comment"))

    biz = CoolapkNestedComment(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
