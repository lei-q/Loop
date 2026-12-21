# -*- coding: utf-8 -*-
"""
Weibo Metrics Scraper - 微博结构化指标落库（用户 → TDengine 时序库，作品 → MySQL）

独立实现（不继承旧 weibo_user_and_post_scraper.py / 不经 sma_etl）：
- 完整复制旧 scraper 的导航/采集逻辑（我→微博数/关注/粉丝 + 微博列表→详情页→链接+阅读数OCR+互动）
- 采集后不走 save_user_info/save_post_data（不写 JSON、不上传 SFTP），
  而是把统一模型分流落库——用户指标写 TDengine 时序库（增长曲线），
  作品指标写 MySQL（按 (source_type, url) upsert，只保留最新态，不吃 IDMP 测点）
- 微博阅读数（OCR 得）经 mapper 补位到 view_count 列

全程 fail-open：TDengine 未配置只跳过用户指标，MySQL 异常由熔断兜底，均不阻断采集。
"""
import base64
import sys
import os
import re
import json
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, now_str, register_task_name
from sma_autoui.platform import resolve_unique_url, Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.models import UserInfo, PostInfo, parse_social_number
from sma_autoui.platform.weibo import WeiboLoginChecker
from sma_autoui.vision.ocr import TextRecognizer
from sma_autoui import tsdb
from sma_autoui.store import post_metrics_store


@dataclass
class WeiboMetricsTsdbParams(BaseScriptArgs):
    """微博实时指标采集脚本业务参数"""
    analyze_n_posts: int = field(default=2, metadata={"help": "需要分析的作品数量"})


class WeiboMetricsTsdbScraper:
    """微博指标实时落库：自实现采集 → 用户写时序库 / 作品写 MySQL。"""

    PLATFORM = "weibo"
    CONTENT_TYPE = "微博"
    # source_type：平台 appid（写 TDengine 标签用，与 sma_etl/远程库契约一致）
    SOURCE_TYPE = Platform.WEIBO.source_type

    # 关键结果业务列（框架只管公共列，这里注册一次）
    KEY_RESULT_FIELDS = [
        {"key": "title", "label": "标题", "type": "text"},
        {"key": "source_url", "label": "链接", "type": "url"},
        {"key": "metrics_text", "label": "指标", "type": "text"},
    ]

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(WeiboMetricsTsdbParams, kwargs)
        self.account_id = self.params.account_id
        self.driver = driver
        self.device_ip = driver.device.device_name if driver.device else ""
        self.job_id = self.params.job_id
        self.login_checker = WeiboLoginChecker(driver, account_id=self.account_id)
        self.analyze_n_posts = self.params.analyze_n_posts
        self.processed_weibo: set[str] = set()
        self.ocr = TextRecognizer(job_id=self.job_id)

    # ==================== 用户信息 ====================

    def _collect_user_info(self) -> UserInfo:
        """采集用户信息（昵称、微博数、关注数、粉丝数、主页链接）"""
        with self.driver.step("采集用户基本信息", "Collect user basic info"):
            mine_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="我"]'),
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[contains(@content-desc, "我")]'),
                ],
                timeout=10,
                intent=("点击'我'标签", "Click 'Me' tab"),
                critical=True,
            ).element
            mine_tab.click()
            self.driver.random_wait(5, 8)

        with self.driver.step("获取用户昵称", "Get user nickname"):
            nickname_elem = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.sina.weibo:id/mine_nickname')],
                timeout=5, intent=("获取昵称", "Get nickname"),
            ).element
            nickname = nickname_elem.text if nickname_elem else "Unknown"
            logger.info("昵称: {}", "Nickname: {}", nickname)

        with self.driver.step("获取用户数据", "Get user data"):
            following_count = 0
            follower_count = 0
            weibo_count = 0
            recycler = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.sina.weibo:id/group_recycler_container')],
                timeout=5, intent=("获取数据区域", "Get data area"),
            ).element
            if recycler:
                text_views = recycler.find_elements(AppiumBy.XPATH, './/android.widget.TextView')
                nums = []
                for tv in text_views:
                    try:
                        val = tv.text.strip()
                        if val and (val.isdigit() or '万' in val):
                            nums.append(val)
                    except Exception:
                        pass
                if len(nums) > 3:
                    weibo_count = parse_social_number(nums[0])
                    following_count = parse_social_number(nums[2])
                    follower_count = parse_social_number(nums[3])
                    logger.info("微博数:{}, 关注:{}, 粉丝:{}",
                                "Weibo:{}, Following:{}, Fans:{}",
                                nums[0], nums[2], nums[3])
                elif len(nums) == 3:
                    weibo_count = parse_social_number(nums[0])
                    following_count = parse_social_number(nums[1])
                    follower_count = parse_social_number(nums[2])
                    logger.info("微博数:{}, 关注:{}, 粉丝:{}",
                                "Weibo:{}, Following:{}, Fans:{}",
                                nums[0], nums[1], nums[2])

        profile_link = ""
        with self.driver.step("获取用户主页链接", "Get user profile link"):
            avatar = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.sina.weibo:id/mine_header_avatar')],
                timeout=5, intent=("点击头像进入个人主页", "Click avatar"),
            ).element
            if avatar:
                avatar.click()
                self.driver.random_wait(3, 5)

                settings_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.XPATH,
                         '(//android.widget.ImageView[@resource-id="com.sina.weibo:id/menu_left_img"])[2]'),
                        (AppiumBy.XPATH,
                         '(//android.widget.RelativeLayout[@resource-id="com.sina.weibo:id/menu_bg"])[2]'),
                    ],
                    timeout=5, intent=("点击设置", "Click settings"),
                ).element
                if settings_btn:
                    settings_btn.click()
                    self.driver.random_wait(2, 3)

                    share_btn = self.driver.find_element(
                        locators=[
                            (AppiumBy.XPATH,
                             '//android.widget.TextView[@resource-id="com.sina.weibo:id/manage_content" and @text="分享"]'),
                        ],
                        timeout=5, intent=("点击分享", "Click share"),
                    ).element
                    if share_btn:
                        share_btn.click()
                        self.driver.random_wait(2, 3)

                        copy_btn = self.driver.find_element(
                            locators=[
                                (AppiumBy.XPATH, '//android.widget.TextView[contains(@text, "复制链接")]'),
                            ],
                            timeout=5, intent=("点击复制链接", "Click copy link"),
                        ).element
                        if copy_btn:
                            copy_btn.click()
                            self.driver.random_wait(2, 3)
                            logger.info("主页链接已复制", "Profile link copied")

                        raw = self.driver.get_clipboard_by_scrcpy()
                        profile_link = resolve_unique_url(raw, platform=Platform.WEIBO)
                        logger.info("用户主页链接: {}", "User profile link: {}", profile_link)

        user_info = UserInfo(
            platform=self.PLATFORM,
            nickname=nickname,
            following_count=following_count,
            follower_count=follower_count,
            profile_link=profile_link,
            timestamp=now_str(),
        )
        user_info.extra['weibo_count'] = weibo_count
        self.driver.record(("采集账号数据", "collecting account data"), subject=nickname,
                          result=(f"关注 {following_count}，粉丝 {follower_count}",
                                  f"Following {following_count}, followers {follower_count}"))
        return user_info

    # ==================== 微博数据 ====================

    def _swipe_left_in_menu(self):
        """菜单内左滑以露出更多按钮"""
        edit_btn = self.driver.find_element(
            locators=[(AppiumBy.XPATH,
                       '//android.widget.TextView[@resource-id="com.sina.weibo:id/tv_dialog_item" and @text="编辑微博"]')],
            timeout=3, intent=("查找编辑微博按钮", "Find edit button"),
        ).element
        if edit_btn:
            _, cy = self.driver.element_center(edit_btn)
            # 沿菜单行从右缘左滑两次，露出更多按钮
            for _ in range(2):
                self.driver.swipe_horizontal(
                    (self.driver.screen_width - 100, cy), end_x=100, duration=400)
            self.driver.random_wait(1)

    def _collect_blog_link(self, data: PostInfo):
        """在详情页获取博客链接（点击头部按钮 → 左滑 → 点击复制链接）"""
        with self.driver.step("采集博客链接", "Collect blog link"):
            header_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.TextView[@resource-id="com.sina.weibo:id/detail_activity_header_right_button_text"]'),
                    (AppiumBy.XPATH,
                     '//android.widget.RelativeLayout[@resource-id="com.sina.weibo:id/rootLayout"]/android.widget.FrameLayout[1]/android.view.ViewGroup/android.widget.ImageView[3]'),
                ],
                timeout=5, intent=("点击头部右侧按钮", "Click header right button"),
            ).element
            if not header_btn:
                return
            header_btn.click()
            self.driver.random_wait(2, 3)
            self._swipe_left_in_menu()
            self.driver.random_wait(1, 2)

            copy_link_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.widget.TextView[@resource-id="com.sina.weibo:id/tv_dialog_item" and @text="复制链接"]'),
                ],
                timeout=5, intent=("点击复制链接", "Click copy link"),
            ).element
            if copy_link_btn:
                copy_link_btn.click()
                logger.info("已复制微博文章链接", "Blog link copied")
                self.driver.random_wait(2, 3)

            data.post_link = resolve_unique_url(
                self.driver.get_clipboard_by_scrcpy(), platform=Platform.WEIBO)
            logger.info("博客链接: {}", "Blog link: {}", data.post_link)

    def _collect_read_count(self, data: PostInfo):
        """通过 OCR 识别阅读数（截图 + 二值化 + ddddocr）"""
        with self.driver.step("采集阅读数", "Collect read count"):
            read_elem = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH,
                     '//android.view.View[@resource-id="com.sina.weibo:id/read_count_num"]'),
                ],
                timeout=5, intent=("定位阅读数元素", "Locate read count element"),
            ).element
            if not read_elem:
                return
            crop_box = self.driver.element_bounds(read_elem)
            region_b64 = self.driver.take_screenshot(crop_box=crop_box)
            image_bytes = base64.b64decode(region_b64)
            ocr_result = self.ocr.recognize_with_filter(image_bytes, only_digits=True)
            data.extra['read_count'] = ocr_result if ocr_result else "0"
            logger.info("阅读数: {}", "Read count: {}", data.extra['read_count'])

    def _collect_footer_data(self, data: PostInfo):
        """获取底部操作栏数据（转发/评论/点赞）"""
        with self.driver.step("采集转发、评论、点赞数据", "Collect footer data"):
            footer = self.driver.find_element(
                locators=[(AppiumBy.ID, 'com.sina.weibo:id/footerLayout')],
                timeout=5, intent=("定位底部操作栏", "Locate footer layout"),
            ).element
            if not footer:
                return
            text_views = footer.find_elements(AppiumBy.XPATH, './/android.widget.TextView')
            for j, view in enumerate(text_views):
                try:
                    text = view.text.strip()
                    if text.isdigit():
                        if j == 0:
                            data.share_count = int(text)
                        elif j == 1:
                            data.comment_count = int(text)
                        elif j == 2:
                            data.like_count = int(text)
                except Exception:
                    pass
            logger.info("互动数据: 转发={}, 评论={}, 点赞={}",
                        "Footer: forward={}, comment={}, like={}",
                        data.share_count, data.comment_count, data.like_count)

    def _collect_weibo_data(self) -> list[PostInfo]:
        """采集微博数据"""
        weibo_data_list: list[PostInfo] = []
        with self.driver.step("采集微博数据", "Collect weibo data"):
            weibo_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="微博"]'),
                    (AppiumBy.XPATH, '//android.widget.FrameLayout[contains(@content-desc, "微博")]'),
                ],
                timeout=10,
                intent=("点击'微博'标签", "Click 'Weibo' tab"),
                critical=True,
            ).element
            weibo_tab.click()
            self.driver.random_wait(5, 8)

            max_swipe = 15
            weibo_index = 0
            for swipe_idx in range(max_swipe):
                if weibo_index >= self.analyze_n_posts:
                    break
                weibo_items = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH,
                         '//androidx.recyclerview.widget.RecyclerView[@resource-id="com.sina.weibo:id/view_recycler"]/android.widget.LinearLayout'),
                    ],
                    timeout=3,
                    intent=("获取微博列表项", "Get weibo list items"),
                ).elements
                if not weibo_items:
                    continue
                for item in weibo_items:
                    self.driver.random_wait(3)
                    try:
                        content_elem = item.find_element(AppiumBy.ID, 'com.sina.weibo:id/contentTextView')
                        content_text = content_elem.get_attribute("content-desc") or ""
                    except Exception:
                        content_text = ""

                    if not content_text:
                        continue
                    if content_text in self.processed_weibo:
                        continue

                    try:
                        x1, y1, x2, y2 = self.driver.element_bounds(item)
                    except Exception:
                        continue
                    center_y = y1 + (y2 - y1) / 2
                    if center_y >= self.driver.screen_height * 0.8:
                        continue

                    right_edge_x = x2 - 10
                    logger.info("点击微博右边缘,避免点击图片: ({}, {})", "Click weibo right edge: ({}, {})",
                                int(right_edge_x), int(center_y))
                    self.driver.tap(int(right_edge_x), int(center_y))
                    self.driver.random_wait(3, 5)

                    data = PostInfo(platform=self.PLATFORM, content=content_text)

                    with self.driver.step("采集详情页数据", "Collect detail page data"):
                        self._collect_blog_link(data)
                        self._collect_read_count(data)
                        self._collect_footer_data(data)

                    weibo_index += 1
                    data.index = weibo_index
                    data.timestamp = now_str()

                    weibo_data_list.append(data)
                    self.processed_weibo.add(content_text)
                    logger.info("采集到微博 #{}: {}...", "Collected weibo #{}: {}...",
                                weibo_index, content_text[:30])
                    self.driver.record(("采集作品数据", "collecting post data"),
                                      subject=content_text[:20],
                                      result=("已记录链接、阅读数与互动数据",
                                              "Link, reads and engagement recorded"))

                    try:
                        kr = self.driver.key_result
                        if not getattr(self, "_key_result_registered", False):
                            kr.register_fields(self.KEY_RESULT_FIELDS)
                            self._key_result_registered = True
                        kr.configure(account_id=self.account_id, action="collect")
                        kr.add(action="collect", title=content_text,
                               source_url=data.post_link, content_type=self.CONTENT_TYPE,
                               metrics_text=json.dumps(tsdb.post_info_to_metrics(data), ensure_ascii=False),
                               result="已记录作品指标")
                    except Exception as e:
                        logger.warning("写入关键结果失败: {}", "Failed to write key result: {}", e)

                    self.driver.press_keycode(AndroidKey.BACK)
                    self.driver.random_wait(1, 2)

                self.driver.smart_swipe(direction='UP', degree='SMALL', duration=200)
                self.driver.random_wait(3, 5)

        return weibo_data_list

    # ==================== 主流程 ====================

    def run_flow(self):
        """主流程：登录检查 → 用户写时序库 / 作品写 MySQL（不落 JSON/SFTP）。"""
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始采集", "starting the collection"), subject=self.account_id,
                           result=("已进入采集流程", "Collection flow started"))

        with self.driver.step("等待首页加载", "Wait for home page to load"):
            self.driver.random_wait(8, 12)

        user_data = self._collect_user_info()
        post_data_list = self._collect_weibo_data()

        # 用户增长曲线留时序库；未配置则跳过（不影响作品落 MySQL）
        if tsdb.is_enabled():
            tsdb.write_user_info(
                source_type=self.SOURCE_TYPE, user=user_data,
                account_id=self.account_id, device_ip=self.device_ip,
            )
        else:
            logger.warning("TDengine 未配置，用户指标跳过（作品仍写 MySQL）",
                           "TDengine not configured, skip user metrics (posts still go to MySQL)")

        # 作品数据入 MySQL，按 (source_type, url) upsert 覆盖为最新态
        posts_written = sum(
            post_metrics_store.write_post_info(
                source_type=self.SOURCE_TYPE, post=post,
                account_id=self.account_id, device_ip=self.device_ip,
                content_type=self.CONTENT_TYPE,
            )
            for post in post_data_list
        )
        logger.info("微博：作品(MySQL) {} 条（共采集 {} 条）",
                    "Weibo: {} posts (MySQL) (collected {})",
                    posts_written, len(post_data_list))

        logger.info("数据抓取完成，共采集 {} 条微博数据",
                    "Data scraping done, collected {} weibo items",
                    len(post_data_list))
        self.driver.record(("保存结果", "saving results"),
                      result=(f"采集 {len(post_data_list)} 条作品，写入 {posts_written} 条",
                              f"{len(post_data_list)} posts collected, {posts_written} written"))


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, WeiboMetricsTsdbParams)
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
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id,
                    desired_caps=desired_caps, app_name=Platform.WEIBO.app_name, app_version="1.0.0",
                    task_name=register_task_name("微博指标采集", "Weibo Metrics TSDB Scraper"))

    scraper = WeiboMetricsTsdbScraper(driver=driver, **vars(args))

    TaskRunner(driver=driver).run(task_func=scraper.run_flow)
