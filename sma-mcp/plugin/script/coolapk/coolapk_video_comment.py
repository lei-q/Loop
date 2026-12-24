# -*- coding: utf-8 -*-
"""酷安视频评论脚本 - 打开目标视频链接并发布评论"""

import sys
import os
import time
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.coolapk import CoolapkLoginChecker


@dataclass
class CoolapkVideoCommentParams(BaseScriptArgs):
    """酷安基础互动评论脚本业务参数"""
    comment_list: str = field(default="", metadata={"help": "评论内容（换行分隔）", "required": True})
    target_url_list: str = field(default="", metadata={"help": "目标链接列表（换行分隔）", "required": True,})


class CoolapkVideoComment:
    """酷安基础互动评论脚本：打开链接 → 收藏 → 点赞 → 评论"""

    # 关键结果业务列（评论类：动作/链接/评论内容/执行结果）
    KEY_RESULT_FIELDS = [
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "comment_text", "label": "评论内容", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CoolapkVideoCommentParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = CoolapkLoginChecker(driver, account_id=self.account_id)

        self.comment_list = parse_multiline(self.params.comment_list)
        self.target_url_list = parse_multiline(self.params.target_url_list)

        self.used_comments = []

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
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/count_text_view'),
                ],
                timeout=2,
                intent=("查找评论元素", "Find comment element"),
            ).element
            if comment_elem:
                logger.info("已找到评论区域", "Found comment area")
                # 再往上滑一点
                self.driver.smart_swipe(direction='UP', degree='LIGHT', duration=100)
                return True

            self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=200)
            self.driver.random_wait(1, 2)
        return False

    def _try_collect(self):
        """尝试收藏"""
        collect_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "收藏")]'),
            ],
            timeout=3,
            intent=("点击收藏", "Click collect"),
        ).element
        if collect_btn:
            collect_btn.click()
            self.driver.random_wait(2, 4)
            select_item = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.GridView[@resource-id="com.coolapk.market:id/recycler_view"]/android.widget.LinearLayout[1]/android.widget.CheckBox[@resource-id="com.coolapk.market:id/select_view"]')],
                timeout=3,
                intent=("选择收藏夹", "Select collect folder"),
            ).element
            checkbox = select_item.find_element(AppiumBy.CLASS_NAME,'android.widget.CheckBox')
            checked = checkbox.get_attribute('checked') == 'true'
            if not checked:
                checkbox.click()
                self.driver.random_wait(2, 4)

            done_btn = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.coolapk.market:id/action_done')],
                timeout=3,
                intent=("点击完成", "Click done"),
            ).element
            if done_btn:
                done_btn.click()
                self.driver.random_wait(2, 4)
                logger.info("收藏成功", "Collected")

    def _try_like(self):
        """尝试点赞"""
        like_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.FrameLayout[starts-with(@content-desc, "点赞")]'),
            ],
            timeout=3,
            intent=("点击点赞", "Click like"),
        ).element
        if like_btn:
            like_btn.click()
            logger.info("已点赞", "Liked")
            self.driver.random_wait(1, 2)


    def _leave_comment(self, comment_text):
        """发表评论"""
        # 点击评论框
        comment_box = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[@text="写评论"]'),
            ],
            timeout=5,
            intent=("点击评论框", "Click comment box"),
            critical=True,
        ).element
        comment_box.click()
        self.driver.random_wait(2, 3)

        # 输入评论
        edit_text = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.coolapk.market:id/edit_text"]'),
            ],
            timeout=5,
            intent=("输入评论", "Input comment"),
            critical=True,
        ).element
        edit_text.send_keys(comment_text)
        self.driver.random_wait(2, 3)

        # 提交
        submit_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.TextView[@resource-id="com.coolapk.market:id/post_button"]'),
            ],
            timeout=5,
            intent=("点击发布", "Click post"),
            critical=True,
        ).element
        submit_btn.click()
        logger.info("评论发布成功: {}", "Comment posted: {}", comment_text)
        self.driver.random_wait(8, 12)

    def _get_comment_text(self):
        """获取评论文本"""
        comment_list = self.comment_list
        if not comment_list:
            return ""

        available = [t for t in comment_list if self.used_comments.count(t) < 1]
        if not available:
            return None

        comment = random.choice(available)
        self.used_comments.append(comment)
        return comment

    def _process_single_url(self, target_url):
        """处理单个链接"""
        self._open_coolapk_link(target_url)
        self._scroll_to_comment_area()
        self._try_collect()
        self._try_like()

        comment_text = self._get_comment_text()
        if not comment_text:
            logger.error("没有可用的评论文本", "No comment text available")
            return

        self._leave_comment(comment_text)
        b64 = self.driver.take_screenshot()
        self.driver.record(("发送评论", "sending comment"), subject=comment_text,
                           result=("评论已提交", "Comment submitted"),
                           evidence=(f"评论_{comment_text[:10]}", b64))
        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="comment")
            kr.add(action="comment", source_url=target_url,
                   comment_text=comment_text, result="已发送评论")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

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
            self.driver.record(("开始评论", "starting commenting"),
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

        logger.info("所有链接处理完成", "All URLs processed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CoolapkVideoCommentParams)

    args = parser.parse_args()


    package_info = (Platform.COOLAPK.package, Platform.COOLAPK.activity)

    device = Device(device_name=args.deviceName,adb_port=args.adbPort)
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
                    app_name=Platform.COOLAPK.app_name, app_version='1.0.0', task_name=register_task_name("酷安作品评论", "Coolapk Video Comment"))

    biz = CoolapkVideoComment(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
