# -*- coding: utf-8 -*-
"""酷安动态发布脚本 - 从相册选图发布动态，支持九宫格"""

import sys
import os
import re
import time
import random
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
from sma_autoui.platform.common.post_process import cleanup_media_files


@dataclass
class CoolapkPostPublisherParams(BaseScriptArgs):
    """酷安发布动态脚本业务参数"""
    text: str = field(default="", metadata={"help": "正文内容（换行分隔）", "required": True})
    folder_name: str = field(default="Movies", metadata={"help": "相册文件夹名"})
    images_nums: int = field(default=1, metadata={"help": "选择图片数量"})
    # push_to_topic: str = field(default=0, metadata={"help": "发布到（话题）"})
    enable_nine_group: int = field(default=0, metadata={"help": "图片是否使用九宫格发布"})
    file: str = field(default="", metadata={"help": "文件路径"})


class CoolapkPostPublisher:
    """酷安发布动态脚本"""

    # 本脚本产出的业务列：框架只管公共列，这些列在脚本里注册一次
    KEY_RESULT_FIELDS = [
        {"key": "content", "label": "正文", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(CoolapkPostPublisherParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id
        self.account_id = self.params.account_id
        self.login_checker = CoolapkLoginChecker(driver, account_id=self.account_id)

        self.text = self.params.text
        self.folder_name = self.params.folder_name
        self.images_nums = self.params.images_nums
        # self.push_to_topic = self.params.push_to_topic
        self.enable_nine_group = self.params.enable_nine_group
        self.file = self.params.file

    def _open_publish_page(self):
        """打开发布页面"""
        publish_btn = self.driver.find_element(
            locators=[

                (AppiumBy.XPATH, '//android.widget.Button'),
            ],
            timeout=10,
            intent=("点击发布按钮", "Click publish button"),
            critical=True,
        ).element
        publish_btn.click()
        self.driver.random_wait(2, 4)

        # 选择"动态"
        post_type = self.driver.find_element(
            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("动态")')],
            timeout=5,
            intent=("选择动态", "Select post type"),
            critical=True,
        ).element
        post_type.click()
        self.driver.random_wait(2, 3)

    def _choose_images(self):
        """选择图片"""
        # 点击 card_view 进入相册
        card_view = self.driver.find_element(
            locators=[(AppiumBy.ID, 'com.coolapk.market:id/card_view')],
            timeout=5,
            intent=("点击选择图片", "Click to select images"),
            critical=True,
        ).element
        card_view.click()
        self.driver.random_wait(2, 3)

        # 点击"最近项目"
        recent = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="最近项目"]')],
            timeout=5,
            intent=("点击最近项目", "Click recent projects"),
            critical=True,
        ).element
        recent.click()
        self.driver.random_wait(1, 2)

        # 选择文件夹
        logger.info("进入相册: {}", "Enter album: {}", self.folder_name)
        folder = self.driver.find_element(
            locators=[(AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().text("{self.folder_name}")')],
            timeout=5,
            intent=("选择文件夹", "Select folder"),
            critical=True,
        ).element
        folder.click()
        self.driver.random_wait(2, 3)

        # 选择图片
        logger.info("准备选择 {} 张图片", "Select {} images", self.images_nums)
        for i in range(self.images_nums):
            is_live = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     f'//androidx.compose.ui.platform.ComposeView/android.view.View/android.view.View/android.view.View[1]/android.view.View[{i + 1}]/android.view.View[@content-desc="Live Photo"]'),
                ],
                timeout=5,
                intent=("判断是否是实况图", "Select image"),
            ).element

            is_hdr = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     f'//androidx.compose.ui.platform.ComposeView/android.view.View/android.view.View/android.view.View[1]/android.view.View[{i + 1}]/android.view.View[2]/android.view.View[@content-desc="HDR"]'),
                ],
                timeout=5,
                intent=("判断是否是HDR图", "Select image"),
            ).element

            if is_hdr or is_live:
                img = self.driver.find_element(
                    locators=[
                        # 实况图、HDR图
                        (AppiumBy.XPATH,
                         f"//androidx.compose.ui.platform.ComposeView/android.view.View/android.view.View/android.view.View[1]/android.view.View[{i + 1}]/android.view.View[3]")
                        # (AppiumBy.ANDROID_UIAUTOMATOR, f'new UiSelector().className("android.view.View").instance({6 + (i * 4)})'),
                    ],
                    timeout=5,
                    intent=("选择图片", "Select image"),
                    critical=True,
                ).element
            else:
                # 判断是否是实况图、live图、还是普通图

                img = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         f"//androidx.compose.ui.platform.ComposeView/android.view.View/android.view.View/android.view.View[1]/android.view.View[{i + 1}]/android.view.View[2]"),
                    ],
                    timeout=5,
                    intent=("选择图片", "Select image"),
                    critical=True,
                ).element
            img.click()

            self.driver.random_wait(2, 3)
        self.driver.record(("上传素材", "uploading media"), subject=self.text[:20],
                           result=(f"已选择 {self.images_nums} 张图片",
                                   f"Selected {self.images_nums} images"))

    def _confirm_images(self):
        """确认图片选择"""
        # 点击确定
        confirm_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="确定"]')],
            timeout=5,
            intent=("点击确定", "Click confirm"),
            critical=True,
        ).element
        confirm_btn.click()
        self.driver.random_wait(2, 4)

        # 点击下一步
        next_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="下一步"]')],
            timeout=5,
            intent=("点击下一步", "Click next"),
            critical=True,
        ).element
        next_btn.click()
        self.driver.random_wait(2, 4)

        # 尝试点击"继续发布"
        continue_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="继续发布"]')],
            timeout=3,
            intent=("点击继续发布", "Click continue publish"),
        ).element
        if continue_btn:
            continue_btn.click()
            self.driver.random_wait(2, 4)

    def _fill_content(self):
        """填写正文（自动提取#话题并搜索添加已有话题）"""
        logger.info("开始填写正文", "Start filling content")

        # 从正文中提取 # 话题
        clean_text, hashtags = self._extract_hashtags(self.text)
        if hashtags:
            logger.info("提取到 {} 个话题: {}", "Found {} topics: {}", len(hashtags), hashtags)

        edit_text = self.driver.find_element(
            locators=[(AppiumBy.XPATH, '//android.widget.EditText[@resource-id="com.coolapk.market:id/edit_text"]')],
            timeout=5,
            intent=("输入正文", "Input content"),
            critical=True,
        ).element
        edit_text.send_keys(clean_text)
        logger.info("正文已填写（去除话题标签）", "Content filled (hashtags removed)")
        self.driver.record(("填写正文", "filling the body"), subject=self.text[:20],
                           result=("正文已填入", "Body filled"))
        self.driver.random_wait(2, 3)

        # 添加 # 话题（成功添加最多3个，只选已有话题，不创建新话题）
        added_count = 0
        for topic in hashtags:
            if added_count >= 3:
                break
            if self._add_topic(topic):
                added_count += 1

        # # 发布到（话题）
        # if self.push_to_topic:
        #     push_btn = self.driver.find_element(
        #         locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="发布到"]')],
        #         timeout=5,
        #         intent=("点击发布到", "Click publish to"),
        #     ).element
        #     if push_btn:
        #         push_btn.click()
        #         self.driver.random_wait(1, 2)
        #
        #         search_text = self.driver.find_element(
        #             locators=[(AppiumBy.ID, 'com.coolapk.market:id/search_text')],
        #             timeout=5,
        #             intent=("输入话题", "Input topic"),
        #             critical=True,
        #         ).element
        #         search_text.send_keys(self.push_to_topic)
        #         self.driver.random_wait(5, 8)
        #
        #         search_item = self.driver.find_element(
        #             locators=[
        #                 (AppiumBy.XPATH, f'//android.widget.TextView[@resource-id="com.coolapk.market:id/title_view" and @text="{self.push_to_topic}"]'),
        #             ],
        #             timeout=5,
        #             intent=("选择话题", "Select topic"),
        #             critical=True,
        #         ).element
        #         search_item.click()
        #         self.driver.random_wait(2, 4)

        # 九宫格
        if self.enable_nine_group:
            nine_btn = self.driver.find_element(
                locators=[(AppiumBy.XPATH, '//android.widget.TextView[@text="九宫格"]')],
                timeout=5,
                intent=("点击九宫格", "Click grid layout"),
            ).element
            if nine_btn:
                nine_btn.click()
                self.driver.random_wait(2, 4)

    @staticmethod
    def _extract_hashtags(text):
        """从正文中提取 # 话题，返回 (清洁文本, [话题列表])

        Args:
            text: 字符串，或 parse_multiline 返回的列表（自动用换行拼接）

        Example:
            "今天天气真好 #日常分享 #酷安夜话" → ("今天天气真好", ["日常分享", "酷安夜话"])
        """
        if isinstance(text, list):
            text = "\n".join(text)
        hashtags = re.findall(r'#(\S+)', text)
        clean_text = re.sub(r'#\S+', '', text).strip()
        # 清理多余空格
        clean_text = re.sub(r'\s{2,}', ' ', clean_text)
        return clean_text, hashtags

    def _add_topic(self, topic_name):
        """搜索话题并只选择已有话题（不创建新话题，因为新话题需要审核）

        Args:
            topic_name: 要搜索的话题名称（不含#号）
        """
        with self.driver.step(f"添加话题: {topic_name}", f"Add topic: {topic_name}"):
            # 点击底部工具栏的"添加话题"按钮
            topic_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/menu_topic_item'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="添加话题"]'),
                ],
                timeout=5,
                intent=("点击添加话题", "Click add topic"),
            ).element
            if not topic_btn:
                logger.warning("未找到添加话题按钮", "Add topic button not found")
                return False
            topic_btn.click()
            self.driver.random_wait(4)

            # 搜索话题
            search_box = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, 'com.coolapk.market:id/search_text'),
                    (AppiumBy.XPATH,
                     '//android.widget.AutoCompleteTextView[@resource-id="com.coolapk.market:id/search_text"]'),
                ],
                timeout=5,
                intent=("输入搜索话题", "Type search topic"),
                critical=True,
            ).element
            search_box.clear()
            search_box.send_keys(topic_name)
            self.driver.random_wait(3,5)

            # 在搜索结果列表中查找精确匹配的话题
            topic_cards = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH,
                     '//androidx.cardview.widget.CardView[@resource-id="com.coolapk.market:id/coolapk_layout"]'),
                ],
                timeout=5,
                intent=("获取话题搜索结果", "Get topic search results"),
            ).elements

            if not topic_cards:
                logger.info("话题 [{}] 无搜索结果，跳过", "Topic [{}] no results, skip", topic_name)
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(1, 2)
                self.driver.press_keycode(AndroidKey.BACK)
                return False

            # 遍历结果，精确匹配话题名称（跳过"创建新话题"条目）
            selected = False
            for card in topic_cards:
                try:
                    # 检查是否有"创建新话题"描述 → 说明是新话题，跳过
                    try:
                        desc_ele = card.find_element(AppiumBy.ID, 'com.coolapk.market:id/description_view')
                        if desc_ele and desc_ele.text and '创建新话题' in desc_ele.text:
                            logger.info("跳过创建新话题条目", "Skip create new topic entry")
                            continue
                    except Exception:
                        pass  # 没有 description_view 说明是已有话题

                    title_ele = card.find_element(AppiumBy.ID, 'com.coolapk.market:id/title_view')
                    title_text = title_ele.text or ""

                    if title_text.strip().lower() == topic_name.strip().lower():
                        card.click()
                        selected = True
                        logger.info("已添加已有话题: {}", "Added existing topic: {}", topic_name)
                        self.driver.random_wait(2, 3)
                        break
                except Exception:
                    continue

            if not selected:
                logger.info("话题 [{}] 未找到精确匹配的已有话题，跳过（不创建新话题）",
                            "Topic [{}] no exact match found, skip (no new topic)", topic_name)
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(1, 2)
                self.driver.press_keycode(AndroidKey.BACK)
                return False

            return True

    def _submit(self):
        """提交发布"""
        submit_btn = self.driver.find_element(
            locators=[(AppiumBy.ID, 'com.coolapk.market:id/submit_view')],
            timeout=5,
            intent=("点击提交", "Click submit"),
            critical=True,
        ).element
        submit_btn.click()
        logger.info("发布成功", "Published successfully")
        self.driver.record(("发布作品", "publishing post"), subject=self.text[:20],
                           result=("已提交发布", "Submitted for publishing"))

        try:
            kr = self.driver.key_result
            if not getattr(self, "_key_result_registered", False):
                kr.register_fields(self.KEY_RESULT_FIELDS)
                self._key_result_registered = True
            kr.configure(account_id=self.account_id, action="publish")
            kr.add(action="publish", content=self.text,
                   content_type="图文", result="发布成功")
        except Exception as e:
            logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

        self.driver.random_wait(30, 40)

    def run_flow(self):
        """主业务流程"""
        self.driver.random_wait(10)
        # self.login_checker.ensure_logged_in()

        self.driver.record(("开始发布", "starting the publish flow"),
                           subject=(f"动态（{self.images_nums}张图片）",
                                    f"post ({self.images_nums} images)"),
                           result=("已进入发布流程", "Publish flow started"))

        with self.driver.step("等待首页加载", "Wait for home page to load"):
            self.driver.random_wait(8, 12)

        with self.driver.step("打开发布页面", "Open publish page"):
            self._open_publish_page()

        with self.driver.step("选择图片", "Select images"):
            self._choose_images()

        with self.driver.step("确认图片", "Confirm images"):
            self._confirm_images()

        with self.driver.step("填写正文", "Fill content"):
            self._fill_content()

        with self.driver.step("提交发布", "Submit post"):
            self._submit()

        with self.driver.step("记录发布结果", "Capture publish result"):
            self.driver.record(("发布动态", "publish post"),
                               subject=self.text[:20],
                               result=("已提交发布", "Submitted"),
                               evidence=("发布动态完成", self.driver.take_screenshot()))

        # 清理素材文件
        cleanup_media_files(self.driver, folder_name=self.folder_name)

        logger.info("动态发布任务完成", "Post publishing completed")


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, CoolapkPostPublisherParams)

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
                    app_name=Platform.COOLAPK.app_name, app_version='1.0.0',
                    task_name=register_task_name("酷安动态发布", "Coolapk Post Publisher"))

    biz = CoolapkPostPublisher(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=biz.run_flow)
