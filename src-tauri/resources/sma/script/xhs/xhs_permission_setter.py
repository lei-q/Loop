"""
小红书 权限设置脚本 - 批量将作品设为仅自己可见

Features:
    - 进入个人主页遍历作品
    - 打开菜单 → 左滑找权限设置 → 设为仅自己可见
    - 支持指定隐藏最近 N 条作品
"""
import sys
import os
from dataclasses import dataclass, field

from appium.webdriver.common.appiumby import AppiumBy
from appium.webdriver.extensions.android.nativekey import AndroidKey

from sma_autoui.platform.xhs import XHSLoginChecker

sys.path.append(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

from sma_autoui.engine import TaskRunner
from sma_autoui.driver import Driver, Device
from sma_autoui.common import logger, register_task_name
from sma_autoui.platform import Platform
from sma_autoui.config.script_args import BaseScriptArgs, add_dataclass_arguments, build_params


@dataclass
class XHSPermissionSetterParams(BaseScriptArgs):
    """小红书权限设置脚本业务参数"""
    hide_recent_n_posts: int = field(default=5, metadata={"help": "需要隐藏最近 N 条作品（0 表示全部）", })


class XHSPermissionSetter:
    """业务类：小红书作品权限设置（批量设为仅自己可见）"""

    def __init__(self, driver: Driver, **kwargs):
        self.params = build_params(XHSPermissionSetterParams, kwargs)
        self.driver = driver
        self.job_id = self.params.job_id  # 关联外部任务调度系统，用于日志追踪与数据上报
        self.account_id = self.params.account_id
        self.login_checker = XHSLoginChecker(driver, account_id=self.account_id)

        # 业务参数
        self.hide_recent_n_posts = self.params.hide_recent_n_posts

    def _go_to_profile(self):
        """进入个人主页"""
        with self.driver.step("进入个人主页", "Go to Profile"):
            self.driver.random_wait(3)
            profile_tab = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, '//android.view.ViewGroup[@content-desc="我"]'),
                ],
                timeout=10,
                intent=("点击我的页面", "Click profile tab"),
                critical=True,
            ).element
            profile_tab.click()

            logger.info("已进入个人主页", "Navigated to profile page")

    def _open_post_menu(self):
        """点击帖子右上角菜单按钮"""
        menu_btn = self.driver.find_element(
            locators=[
                (AppiumBy.XPATH, '//android.widget.ImageView[@resource-id="com.xingin.xhs:id/moreOperateIV"]'),
                (AppiumBy.ANDROID_UIAUTOMATOR, '//android.widget.ImageView[@content-desc="更多"]'),
                (AppiumBy.XPATH, '//android.widget.ImageView[@content-desc="分享"]'),
            ],
            timeout=3,
            intent=("点击菜单按钮", "Click menu button"),
            critical=True
        ).element
        if menu_btn:
            menu_btn.click()
            self.driver.random_wait(1)
            logger.info("已点击菜单按钮", "Menu button clicked")
            return True

        logger.warning("未能找到菜单按钮", "Menu button not found")
        return False

    def _swipe_left_and_find_permission(self):
        """左滑编辑按钮区域，找到权限设置选项"""
        # 定位"编辑"按钮作为滑动参考点
        edit_btn = self.driver.find_element(
            locators=[
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("保存")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("引用发笔记")'),
                (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("稍后再看")'),
            ],
            timeout=5,
            intent=("定位编辑按钮", "Locate edit button"),
            critical=True
        ).element
        if not edit_btn:
            logger.error("找不到编辑按钮", "Edit button not found")
            return False

        # 获取滑动坐标
        x1, y1, x2, y2 = self.driver.element_bounds(edit_btn)
        center_x, center_y = (x1 + x2) // 2, (y1 + y2) // 2
        end_x = max(0, center_x - (x2 - x1) * 4)

        # 多次重试查找
        for i in range(3):
            self.driver.swipe_horizontal(
                (center_x, center_y), end_x=end_x, duration=300)
            self.driver.random_wait(3)

            perm_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.ANDROID_UIAUTOMATOR, 'new UiSelector().text("权限设置")'),
                ],
                timeout=2,
                intent=("查找权限设置", "Find permission settings"),
            ).element
            if perm_btn:
                perm_btn.click()
                self.driver.random_wait(1)
                return True
            self.driver.random_wait(1)

        logger.error("多次滑动后仍未找到权限设置", "Permission settings not found after swipes")
        return False

    def _set_permission_private(self):
        """选择'仅自己可见'"""
        with self.driver.step("设置权限为仅自己可见", "Set permission to private"):
            private_btn = self.driver.find_element(
                locators=[
                    (AppiumBy.XPATH, "//*[contains(@text, '仅自己可见')]"),
                ],
                timeout=5,
                intent=("选择仅自己可见", "Select private option"),
                critical=True,
            ).element
            private_btn.click()
            self.driver.random_wait(1)
            logger.info("已设置为仅自己可见", "Permission set to private")

    def _exit_post(self):
        """退出帖子详情页"""
        self.driver.press_keycode(AndroidKey.BACK)
        self.driver.random_wait(1)

    def _process_posts(self):
        """遍历并处理所有作品"""
        with self.driver.step("遍历作品并设置权限", "Iterate posts and set permissions"):
            processed_titles = []
            handled_count = 0

            while True:
                posts = self.driver.find_element(
                    find_all=True,
                    locators=[
                        (AppiumBy.XPATH,
                         '//android.widget.FrameLayout[starts-with(@content-desc, "笔记,")] | '
                         '//android.widget.FrameLayout[starts-with(@content-desc, "视频,")]'),
                    ],
                    timeout=5,
                    intent=("查找作品列表", "Find post list"),
                ).elements

                if not posts:
                    logger.info("未找到更多作品，结束任务", "No more posts found, ending task")
                    break

                for post in posts:
                    try:
                        content_desc = post.get_attribute("content-desc")
                        if content_desc in processed_titles:
                            logger.info("作品已处理过，跳过: {}", "Post already processed, skip: {}", content_desc)
                            continue

                        post.click()
                        self.driver.random_wait(2)

                        if self._open_post_menu():
                            if self._swipe_left_and_find_permission():
                                self._set_permission_private()
                                self.driver.record(("设为仅自己可见", "setting post private"),
                                                   subject=content_desc,
                                                   result=("权限已保存", "Permission saved"))
                        self._exit_post()

                        processed_titles.append(content_desc)
                        handled_count += 1
                    except Exception as e:
                        logger.warning("处理作品失败: {}", "Failed to process post: {}", e)
                        self.driver.record(("设置权限", "setting permission"),
                                           result=("处理作品失败：%s" % str(e)[:60],
                                                   "Failed to process post: %s" % str(e)[:60]))
                        self._exit_post()
                        continue

                # 检查是否达到指定数量
                if self.hide_recent_n_posts != 0 and handled_count >= self.hide_recent_n_posts:
                    logger.info("已处理完 {} 条作品，结束任务", "Processed {} posts, ending", handled_count)
                    break

                # 向上滑动加载更多
                self.driver.smart_swipe(direction='UP', degree='MIDDLE')
                self.driver.random_wait(2)

            self.driver.record(("完成权限设置", "finishing permission setup"),
                               result=("共处理 %d 条作品" % handled_count,
                                       "%d posts processed" % handled_count))
            logger.info("共处理 {} 条作品", "Total {} posts processed", handled_count)

    def run_flow(self):
        """主业务流"""

        # 检查登录状态
        self.login_checker.ensure_logged_in()

        self.driver.record(("开始设置权限", "starting permission setup"),
                           result=("准备将作品设为仅自己可见",
                                   "Ready to set posts private"))

        # 进入个人主页
        self._go_to_profile()

        # 遍历并设置权限
        self._process_posts()

        logger.info("所有作品权限设置完成", "All posts permission setting completed")


# ==============================================================
# 程序入口：组装底层引擎，驱动业务类运行
# ==============================================================
if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    # 公共参数 + 业务参数由 DataClass 统一注册
    add_dataclass_arguments(parser, XHSPermissionSetterParams)

    args = parser.parse_args()

    package_info = (Platform.XHS.package, Platform.XHS.activity)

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
                    app_name=Platform.XHS.app_name, app_version="1.0.0", task_name=register_task_name("小红书作品权限设置", "XHS Permission Setter"))

    # 2. 实例化业务类
    setter = XHSPermissionSetter(driver=driver, **vars(args))

    # 3. 交给健壮的引擎运行
    TaskRunner(driver=driver).run(
        task_func=setter.run_flow
    )
