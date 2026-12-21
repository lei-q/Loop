"""
TikTok Live Nurturing - 直播养号脚本

Features:
    - 通过搜索词搜索，切换到 LIVE tab
    - 随机浏览直播列表，进入直播间
    - 在直播间内随机上滑切换直播间（随机浏览）
    - 刷到直播间后按在线人数动态决定停留时长（人越多停留越久）
    - 停留期间随机发送 1~2 次表情（次数由停留时长决定）
    - 通过持续观看目标领域直播，给当前账号打上兴趣标签
"""
import sys
import os
import time
import math
import random
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

# Allow importing sma_autoui from parent directory
sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, parse_multiline, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params
from sma_autoui.platform.tiktok import parse_tiktok_view_count, TikTokLoginChecker


@dataclass
class TikTokLiveNurturingParams(BaseScriptArgs):
    """TikTok 直播养号脚本业务参数"""
    search_keywords: str = field(default="", metadata={"help": "搜索关键词（多个用换行分隔）", "required": True})
    run_seconds: int = field(default=3600, metadata={"help": "总运行时长 (秒)，默认 3600"})
    min_stay_seconds: int = field(default=180, metadata={"help": "单个直播间最短停留秒数，默认 180"})
    max_stay_seconds: int = field(default=900, metadata={"help": "单个直播间最长停留秒数，默认 900"})
    rooms_per_search: int = field(default=3, metadata={"help": "同一搜索词下进入的直播间数量（默认3）"})
    max_browse_rooms: int = field(default=3, metadata={"help": "停留前随机浏览的直播间个数上限，默认 3"})


class TikTokLiveNurturing:
    """业务类：TikTok 直播养号（搜索词 → LIVE tab → 随机浏览 → 直播间停留打标签）

    Required args:
        - search_word: 搜索词（支持多个，换行分隔）
        - seconds: 总运行时长秒数（默认 3600）
        - min_stay_seconds: 单个直播间最短停留秒数（默认 180）
        - max_stay_seconds: 单个直播间最长停留秒数（默认 900）
          停留时长按直播间在线人数在 [min, max] 间动态取值，人越多越久
        - 停留期间发送 1~2 次表情（次数由停留时长决定）
    """

    _PKG = "com.zhiliaoapp.musically"
    # 表情面板按钮 & 表情网格
    _EMOJI_BTN_ID = f"{_PKG}:id/fvc"
    _EMOJI_GRID_ID = f"{_PKG}:id/lmz"

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(TikTokLiveNurturingParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = TikTokLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.search_keywords = self.params.search_keywords
        self.search_keywords_list = parse_multiline(self.search_keywords)
        self.run_seconds = self.params.run_seconds or 3600
        # 停留时长按在线人数动态取值的上下界
        self.min_stay_seconds = self.params.min_stay_seconds or 180
        self.max_stay_seconds = self.params.max_stay_seconds or 900
        # 每个搜索词进入直播间的次数（同一搜索词结果下多次浏览）
        self.rooms_per_search = self.params.rooms_per_search or 3
        # 进入直播 feed 后随机上滑浏览的直播间个数上限
        self.max_browse_rooms = self.params.max_browse_rooms or 3

    # ================================================================
    #  搜索并切换到 LIVE tab
    # ================================================================
    def _search_live(self, search_word: str) -> bool:
        """搜索关键词并切换到 LIVE tab，返回是否成功"""
        with self.driver.step(f"搜索: {search_word}", f"Search: {search_word}"):
            # 点击搜索按钮
            search_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, f'{self._PKG}:id/irz'),
                    (AppiumBy.ID, f'{self._PKG}:id/jht'),
                    (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Search"]'),
                ],
                timeout=5,
                intent=("点击搜索按钮", "Click search button"),
            ).element
            if search_btn:
                search_btn.click()
            else:
                logger.info("未找到搜索按钮，将使用图片识别点击搜索按钮",
                            "Search button not found, will use image recognition")
                search_visual = self.driver.find_image(
                    templates=["search_image"],
                    intent=("点击搜索按钮", "Click search button"),
                    critical=True)
                self.driver.tap_by_adb(*search_visual.point)
            self.driver.random_wait(2, 4)

            # 输入搜索词
            edit_text = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, f'//android.widget.EditText[@resource-id="{self._PKG}:id/gis"]'),
                    (AppiumBy.CLASS_NAME, 'android.widget.EditText'),
                ],
                timeout=5,
                intent=("输入搜索词", "Input search keyword"),
                critical=True,
            ).element
            edit_text.send_keys(search_word)
            self.driver.random_wait(2, 4)
            self.driver.press_keycode(AndroidKey.ENTER)
            self.driver.random_wait(3, 6)

        # 切换到 LIVE tab
        with self.driver.step("切换到 LIVE 标签", "Switch to LIVE tab"):
            live_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.widget.TextView[@text="LIVE"]'),
                    (AppiumBy.XPATH, '//*[contains(@content-desc,"LIVE")]'),
                ],
                timeout=5,
                intent=("点击LIVE标签", "Click LIVE tab"),
            ).element
            if not live_tab:
                logger.warning("未找到 LIVE 标签", "LIVE tab not found")
                return False
            live_tab.click()
            self.driver.random_wait(5, 8)
            return True

    # ================================================================
    #  进入直播 feed
    # ================================================================
    def _filter_visible_cards(self, cards):
        """根据 bounds 和 displayed 属性过滤掉不可见/被遮挡/在屏幕外/非卡片的元素

        排除如顶部导航条这类高度很小的扁平条（实际直播卡片是大占位面的矩形）。
        """
        if not cards:
            return []
        visible_cards = []
        screen_w = getattr(self.driver, 'screen_width', 0) or 0
        screen_h = getattr(self.driver, 'screen_height', 0) or 0
        min_size = 200  # 卡片宽/高至少大于 200
        for card in cards:
            try:
                if not card.is_displayed():
                    continue
                rect = card.rect
                x, y, w, h = rect.get('x', 0), rect.get('y', 0), rect.get('width', 0), rect.get('height', 0)
                if w < min_size or h < min_size:
                    continue
                # 排除全屏宽的水平条/导航条
                if screen_w > 0 and w >= int(screen_w * 0.9):
                    continue
                # 中心点必须在屏幕可视区域内
                cx, cy = x + w // 2, y + h // 2
                if screen_w > 0 and screen_h > 0:
                    if not (0 <= cx <= screen_w and 0 <= cy <= screen_h):
                        continue
                    if not (x < screen_w and y < screen_h and x + w > 0 and y + h > 0):
                        continue
                visible_cards.append(card)
            except Exception:
                continue
        logger.info("直播卡片总数: {}，可见合格: {}", "Live cards total: {}, visible qualified: {}",
                    len(cards), len(visible_cards))
        return visible_cards

    def _enter_live_feed(self) -> bool:
        """在 LIVE 搜索结果中随机点击一个直播卡片进入直播 feed"""
        with self.driver.step("随机浏览搜索结果并进入直播间", "Browse results and enter live room"):
            # 随机先滑动几次浏览列表
            for _ in range(random.randint(0, 2)):
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                self.driver.random_wait(3, 6)

            # 查找当前屏直播卡片
            live_cards = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH, '//android.widget.GridView/android.widget.FrameLayout'),
                ],
                timeout=10,
                intent=("查找直播卡片", "Find live cards"),
            ).elements
            live_cards = self._filter_visible_cards(live_cards)
            if not live_cards:
                logger.warning("未找到可见的直播卡片", "No visible live cards found")
                return False

            card = random.choice(live_cards)
            try:
                card.click()
            except Exception:
                rect = card.rect
                self.driver.tap_by_adb(rect['x'] + rect['width'] // 2,
                                       rect['y'] + rect['height'] // 2)
            self.driver.random_wait(8, 12)

            return self._is_in_live_room()

    def _is_in_live_room(self) -> bool:
        """通过在线人数按钮判断是否在直播间"""
        view_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"views")]'),
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"view")]'),
            ],
            timeout=10,
            intent=("检测直播间", "Detect live room"),
        ).element
        return view_btn is not None

    # ================================================================
    #  随机浏览 + 直播间停留
    # ================================================================
    def _random_browse_rooms(self):
        """在直播 feed 内随机上滑浏览几个直播间"""
        browse_count = random.randint(0, self.max_browse_rooms)
        if browse_count == 0:
            return
        with self.driver.step(f"随机浏览{browse_count}个直播间", f"Browse {browse_count} live rooms"):
            for i in range(browse_count):
                if self.driver.expired:
                    break
                self.driver.random_wait(10, 25)
                self.driver.smart_swipe(direction='UP', degree='MIDDLE', duration=300)
                logger.info("已切换到下一个直播间 ({}/{})", "Switched to next live room ({}/{})",
                            i + 1, browse_count)
                self.driver.random_wait(5, 8)

    def _get_viewer_count(self) -> int:
        """读取当前直播间在线人数（解析在线人数按钮 content-desc）"""
        view_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"views")]'),
                (AppiumBy.XPATH, '//android.view.ViewGroup[contains(@content-desc,"view")]'),
            ],
            timeout=8,
            intent=("读取在线人数", "Read viewer count"),
        ).element
        if not view_btn:
            return 0
        content_desc = view_btn.get_attribute('content-desc') or ""
        return parse_tiktok_view_count(content_desc)

    def _calc_stay_seconds(self, viewer_count: int) -> int:
        """按在线人数在 [min_stay_seconds, max_stay_seconds] 间取停留时长

        人数越多停留越久，人数越少越短；采用对数刻度插值以适应人数的量级跨度。
        """
        low, high = 50, 20000  # 人数下/上界（超出则取边界停留时长）
        vc = max(viewer_count, 1)
        if vc <= low:
            ratio = 0.0
        elif vc >= high:
            ratio = 1.0
        else:
            ratio = (math.log(vc) - math.log(low)) / (math.log(high) - math.log(low))
        stay = self.min_stay_seconds + ratio * (self.max_stay_seconds - self.min_stay_seconds)
        return int(stay)

    def _send_emoji(self):
        """打开表情面板并随机发送一个表情"""

        with self.driver.step("直播间点赞", "Like in live room"):
            for i in range(random.randint(2, 4)):
                # 屏幕水平 35%~65%、垂直 14%~15%（视频上方区域，避免误触导航条和底部）
                x = int(self.driver.screen_width * random.uniform(0.45, 0.55))
                y = int(self.driver.screen_height * random.uniform(0.14, 0.15))
                self.driver.tap_by_adb(x, y, n_clicks=2)
                self.driver.random_wait(2, 4)

        with self.driver.step("发送表情", "Send Emoji"):
            emoji_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ID, self._EMOJI_BTN_ID),
                    (AppiumBy.XPATH, f'//android.widget.ImageView[@resource-id="{self._EMOJI_BTN_ID}"]'),
                ],
                timeout=5,
                intent=("点击表情按钮", "Click emoji button"),
            ).element
            if not emoji_btn:
                logger.info("未找到表情按钮，跳过发送表情", "Emoji button not found, skip sending emoji")
                return
            emoji_btn.click()
            self.driver.random_wait(2, 4)

            emojis = self.driver.find_element(
                find_all=True,
                locators=[
                    (AppiumBy.XPATH,
                     f'//android.widget.GridView/android.view.ViewGroup'),
                ],
                timeout=5,
                intent=("查找表情列表", "Find emoji list"),
            ).elements
            if not emojis:
                logger.info("未找到可用表情", "No emoji items found")
                self.driver.press_keycode(AndroidKey.BACK)
                return

            emoji = random.choice(emojis)
            try:
                emoji.click()
            except Exception:
                rect = emoji.rect
                self.driver.tap_by_adb(rect['x'] + rect['width'] // 2, rect['y'] + rect['height'] // 2)
            self.driver.press_keycode(AndroidKey.ENTER)

            logger.info("已发送一个表情", "Emoji sent")
            self.driver.random_wait(2, 4)

            # 收起表情面板，避免遮挡后续检测
            # self.driver.press_keycode(AndroidKey.BACK)
            # self.driver.random_wait(1, 2)

    def _stay_in_live(self):
        """按在线人数动态决定停留时长，期间发送 1~2 次表情"""
        # 读取在线人数 → 计算停留时长与表情次数
        viewer_count = self._get_viewer_count()
        stay_seconds = self._calc_stay_seconds(viewer_count)
        emoji_times = 2 if stay_seconds >= (self.min_stay_seconds + self.max_stay_seconds) / 2 else 1
        # 表情发送时间点（分布在停留时长的 15%~90% 之间，避免刚进/临走才发）
        emoji_points = sorted(random.uniform(0.15, 0.9) * stay_seconds for _ in range(emoji_times))

        with self.driver.step(f"直播间停留{stay_seconds}秒", f"Stay in live room {stay_seconds}s"):
            logger.info("在线人数: {}，本次停留: {}秒（约{}分钟），计划发送表情: {}次",
                        "Viewers: {}, stay: {}s (~{} min), planned emoji: {} times",
                        viewer_count, stay_seconds, stay_seconds // 60, emoji_times)

            stay_start = time.time()
            sent = 0
            while True:
                if self.driver.expired:
                    break
                elapsed = time.time() - stay_start
                if elapsed >= stay_seconds:
                    logger.info("直播间停留完成（{}秒）", "Live room stay completed ({}s)",
                                int(elapsed))
                    break

                # 检查直播间是否还在
                if not self._is_in_live_room():
                    logger.info("直播间可能已下播，提前结束停留",
                                "Live stream may have ended, stopping stay early")
                    break

                # 到达计划时间点则发送表情
                while sent < len(emoji_points) and elapsed >= emoji_points[sent]:
                    self._send_emoji()
                    sent += 1

                remaining = stay_seconds - elapsed
                wait_time = min(random.randint(20, 40), max(int(remaining), 1))
                logger.info("直播间停留中... 已停留{}秒 / 共{}秒", "Staying... {}s / {}s",
                            int(elapsed), stay_seconds)
                self.driver.wait(wait_time)

    # ================================================================
    #  返回首页
    # ================================================================
    def _back_to_home(self):
        """从直播间/搜索页返回首页"""
        with self.driver.step("返回首页", "Back to home"):
            for _ in range(6):
                home_btn = self.driver.find_element(
                    locators=[
                        (AppiumBy.ID, f'{self._PKG}:id/irz'),
                        (AppiumBy.ID, f'{self._PKG}:id/jht'),
                        (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="Search"]'),
                    ],
                    timeout=2,
                    intent=("检查是否回到首页", "Check if back to home"),
                ).element
                if home_btn:
                    logger.info("已返回首页", "Back to home page")
                    return
                self.driver.press_keycode(AndroidKey.BACK)
                self.driver.random_wait(2, 4)

    def _back_to_search_results(self) -> bool:
        """从直播间返回搜索结果列表（按一次 BACK）"""
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(3, 6)
        # 简单检查是否回到了卡片列表（能找到可见卡片即认为成功）
        cards = self.driver.find_element(
            find_all=True,
            locators=[
                (AppiumBy.XPATH, '//android.widget.GridView/android.widget.FrameLayout'),
            ],
            timeout=5,
            intent=("检查是否回到搜索结果", "Check if back to search results"),
        ).elements
        return bool(self._filter_visible_cards(cards))

    def run_flow(self):
        """组合业务流"""
        with self.driver.step("验证参数", "Validate Parameters"):
            if not self.search_keywords_list:
                raise Exception("搜索词为空 / Search word is empty")
            logger.info("搜索词列表: {}, 总时长: {}s, 单直播间停留: {}~{}s, 每词浏览间数: {}",
                        "Search words: {}, total: {}s, stay per room: {}~{}s, rooms per search: {}",
                        self.search_keywords_list, self.run_seconds, self.min_stay_seconds, self.max_stay_seconds,
                        self.rooms_per_search)

        # 检查登录状态并同步到数据库
        self.login_checker.ensure_logged_in()

        self.driver.start_deadline(self.run_seconds)
        room_num = 0
        search_idx = 0
        self.driver.record(("直播养号", "live nurturing"), subject="、".join(self.search_keywords_list),
                          result=(f"开始按搜索词浏览直播，计划运行 {self.run_seconds} 秒",
                                  f"start browsing live rooms by keyword, planned {self.run_seconds}s"))
        while True:
            if self.driver.expired:
                logger.info("已达到设定的运行时长 {} 秒", "Reached set runtime {} seconds", self.run_seconds)
                break

            # 随机选择一个搜索词
            search_word = random.choice(self.search_keywords_list)
            search_idx += 1
            logger.info("--- 当前搜索词: {} ---", "--- Current search word: {} ---", search_word)

            try:
                # 搜索词 → LIVE tab
                if not self._search_live(search_word):
                    self._back_to_home()
                    continue

                # 在同一搜索词结果下连续进入多个直播间
                rooms_this_word = random.randint(1, self.rooms_per_search)
                logger.info("本轮搜索词 '{}' 计划浏览 {} 个直播间",
                            "Search word '{}' will browse {} live rooms this round",
                            search_word, rooms_this_word)

                for i in range(rooms_this_word):
                    if self.driver.expired:
                        break

                    room_num += 1
                    logger.info("进入第 {} 个直播间", "Entering live room #{}", room_num)

                    if not self._enter_live_feed():
                        logger.warning("未能进入直播间，结束本词浏览",
                                       "Failed to enter live room, ending search word browse")
                        break

                    # # 随机浏览几个直播间
                    # self._random_browse_rooms()

                    self._stay_in_live()

                    self.driver.record(("停留直播间", "stay in live room"), subject=search_word,
                                  result=(f"完成第 {room_num} 个直播间停留",
                                          f"finished staying in live room #{room_num}"))

                    # 返回搜索结果列表，准备同一词下下一个直播间
                    if i < rooms_this_word - 1:
                        if not self._back_to_search_results():
                            logger.info("未能返回搜索结果，结束本词浏览",
                                        "Could not return to search results, ending search word browse")
                            break

            except Exception as e:
                logger.error("本轮直播养号异常: {}", "Live nurturing round error: {}", e)
            finally:
                # 返回首页，准备下一个搜索词
                self._back_to_home()
                self.driver.random_wait(5, 10)

        self.driver.record(("完成直播养号", "live nurturing finished"),
                          result=(f"共浏览 {room_num} 个直播间", f"browsed {room_num} live rooms in total"))

        logger.info("=" * 60)
        logger.info("直播养号完成，共{} 个直播间", "Live nurturing completed, {} live rooms", room_num)
        logger.info("=" * 60)


# ==============================================================
# 程序入口
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    add_dataclass_arguments(parser, TikTokLiveNurturingParams)

    args = parser.parse_args()


    package_info = (Platform.TIKTOK.package, Platform.TIKTOK.activity, "com.ss.android.ugc.aweme.live.LivePlayActivity")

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
        # "expectedActivity": package_info[2],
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


    # 2. 创建 Driver
    driver = Driver(device=device, appium_url=args.appium_url, job_id=args.job_id, desired_caps=desired_caps,
                    app_name=Platform.TIKTOK.app_name, app_version='1.0.0',
                    task_name=register_task_name("TikTok 直播养号", "TikTok Live Nurturing"),
                    session_rebuild_minutes=args.session_rebuild_minutes or 15)

    # 3. 实例化业务类
    nurturing = TikTokLiveNurturing(
        driver=driver,
        **vars(args)
    )

    # 4. 交给引擎运行
    TaskRunner(driver=driver, enable_report=False).run(
        task_func=nurturing.run_flow
    )
