"""由宿主以内嵌 -I -c 启动。仅接受宿主校验过的源码和参数，不执行脚本的 CLI 入口。"""
import json
from pathlib import Path
import sys
import types


def local_only(event, args):
    if event in ('socket.connect', 'socket.getaddrinfo', 'socket.sendto'):
        addr = args[0] if event == 'socket.getaddrinfo' else args[1]
        host = addr[0] if isinstance(addr, tuple) else addr
        if host not in ('127.0.0.1', '::1', 'localhost'):
            raise PermissionError('SMA local only')


def load_script(job):
    module = types.ModuleType('loop_sma_business')
    module.__file__ = str(Path.cwd() / 'business.py')
    sys.modules[module.__name__] = module
    exec(compile(job['source'].lstrip('\ufeff'), module.__file__, 'exec'), module.__dict__)
    return module


def home_selected(driver):
    """底部「首页」标签（自身或上两级父节点）处于选中状态才算在首页推荐流。"""
    import xml.etree.ElementTree as ET
    root = ET.fromstring(driver.driver.page_source)
    parents = {c: p for p in root.iter() for c in p}
    for node in root.iter():
        if node.get('text') == '首页' or node.get('content-desc') == '首页':
            cur = node
            for _ in range(3):
                if cur is None:
                    break
                if cur.get('selected') == 'true':
                    return True
                cur = parents.get(cur)
    return False


def ensure_xhs_home(driver):
    """上一个任务可能把小红书留在消息页等位置；只允许点一次底部「首页」，仍不在首页就中止。"""
    import time
    if home_selected(driver):
        return
    for node in driver.driver.find_elements('xpath', '//*[@text="首页"]'):
        node.click()
        break
    time.sleep(1.5)
    if not home_selected(driver):
        raise RuntimeError('not on xhs home')


def xhs_flow(mod, driver, params):
    # 不传搜索词、不进关注页；不进入会按 CES 自动上调互动概率的帖子详情分支。
    # 不经过 TaskRunner 时也必须挂载报告：wheel 1.5.0 的 smart_swipe 直接调用 report.record。
    return mod.XHSNurturing(driver=driver, **params, search_keywords='', only_follow_page=0,
                            like_action_prob=0, collect_action_prob=0, follow_action_prob=0,
                            search_action_prob=0, enable_ai_agent=0, collect_hot_post=0)


def kuaishou_feed_selected(driver):
    """快手首页底部「首页」标签应处于选中状态。"""
    import xml.etree.ElementTree as ET
    root = ET.fromstring(driver.driver.page_source)
    for node in root.iter():
        desc = (node.get('content-desc') or '').replace(' ', '')
        text = node.get('text') or ''
        if (text == '首页' or desc.startswith('首页')) and node.get('selected') == 'true':
            return True
    return False


def ensure_kuaishou_feed(driver):
    if not kuaishou_feed_selected(driver):
        raise RuntimeError('not on kuaishou feed')


def bilibili_feed_selected(driver):
    """B 站底部「首页」标签应处于选中状态。"""
    import xml.etree.ElementTree as ET
    root = ET.fromstring(driver.driver.page_source)
    for node in root.iter():
        desc = (node.get('content-desc') or '').replace(' ', '')
        text = node.get('text') or ''
        if (text in ('首页', '主页') or desc.startswith(('首页', '主页'))) and node.get('selected') == 'true':
            return True
    return False


def ensure_bilibili_feed(driver):
    if not bilibili_feed_selected(driver):
        raise RuntimeError('not on bilibili feed')


def weibo_feed_selected(driver):
    import xml.etree.ElementTree as ET
    root = ET.fromstring(driver.driver.page_source)
    return any((n.get('text') == '首页' or (n.get('content-desc') or '').startswith('首页')) and n.get('selected') == 'true' for n in root.iter())


def ensure_weibo_feed(driver):
    if not weibo_feed_selected(driver):
        raise RuntimeError('not on weibo feed')


def douyin_feed_selected(driver):
    """抖音把选中状态写在无障碍描述里：顶部「推荐」标签为「已选中，推荐，按钮」。"""
    import xml.etree.ElementTree as ET
    root = ET.fromstring(driver.driver.page_source)
    return any(n.get('package') == 'com.ss.android.ugc.aweme'
               and (n.get('content-desc') or '').replace(' ', '') in ('已选中，推荐，按钮', '已选中,推荐,按钮')
               for n in root.iter())


def ensure_douyin_feed(driver):
    """上一个任务可能把抖音留在拍摄、消息、直播等页面；不在推荐流就中止，不去点击或返回。"""
    if not douyin_feed_selected(driver):
        raise RuntimeError('not on douyin feed')


def execute(job):
    sys.addaudithook(local_only)
    from sma_autoui.config import Config
    from sma_autoui.driver import Device, Driver
    from sma_autoui.platform import Platform
    if Config.runtime_mode() != 'local' or any(f() for f in (
        Config.upload_enabled, Config.mysql_enabled, Config.redis_enabled,
        Config.tdengine_enabled, Config.adb_rebuild_enabled,
    )):
        raise RuntimeError('local required')
    mod = load_script(job)
    comment = job['script'] == 'douyin/douyin_comment'
    douyin_browse = job['script'] == 'douyin/douyin_nurturing'
    kuaishou_browse = job['script'] == 'ks/ks_nurturing'
    bilibili_browse = job['script'] == 'bilibili/bili_nurturing'
    weibo_browse = job['script'] == 'weibo/weibo_nurturing'
    platform = (Platform.DOUYIN if comment or douyin_browse else Platform.KS_LITE if kuaishou_browse else Platform.BILIBILI if bilibili_browse else Platform.WEIBO if weibo_browse else Platform.XHS)
    serial = job['serial']
    caps = dict(platformName='Android', automationName='UiAutomator2', udid=serial,
                deviceName=serial, systemPort=job['systemPort'], adbPort=5037,
                appPackage=platform.package, appActivity=platform.activity,
                noReset=True, fullReset=False, skipUnlock=True, skipLogcatCapture=True,
                skipDeviceInitialization=True, disableSuppressAccessibilityService=True,
                skipServerInstallation=job['reuseServer'], newCommandTimeout=90)
    driver = Driver(Device(serial, 5037), job['url'], job['id'], caps,
                    app_name=platform.app_name, task_name='Loop SMA', auto_recover=False)
    params = dict(job['params'], job_id=job['id'], account_id=job['account'])
    if comment:
        flow = mod.DouyinCommenter(driver=driver, **params)
        # 原脚本不检查打开链接的返回值，打开失败绝不能在旧作品上做动作。
        original = driver.browser.open_url_in_app
        def checked_open(*args, **kwargs):
            if not original(*args, **kwargs) or driver.driver.current_package != platform.package:
                raise RuntimeError('open failed')
            return True
        driver.browser.open_url_in_app = checked_open
    else:
        if douyin_browse:
            # 概率全部归零：不搜索、不点赞、不关注（该脚本的「collect」概率实际驱动关注）。
            flow = mod.DouyinNurturing(driver=driver, **params, search_keywords='', like_action_prob=0,
                                       collect_action_prob=0, search_action_prob=0)
        elif kuaishou_browse:
            # 快手纯浏览同样关掉搜索、点赞、关注。
            flow = mod.KuaishouNurturing(driver=driver, **params, search_keywords='', like_action_prob=0,
                                       follow_action_prob=0, search_action_prob=0)
        elif bilibili_browse:
            # B 站脚本默认会点进卡片；纯浏览模式禁用卡片点击，只保留推荐流上滑。
            flow = mod.BilibiliNurturing(driver=driver, **params, search_keywords='', like_action_prob=0,
                                        follow_action_prob=0, search_action_prob=0)
        elif weibo_browse:
            # 微博纯浏览关闭搜索、点赞，禁用内容卡点击。
            flow = mod.WeiboNurturing(driver=driver, **params, search_keywords='', like_action_prob=0,
                                     follow_action_prob=0, search_action_prob=0)

        if douyin_browse or kuaishou_browse or bilibili_browse or weibo_browse:
            class Report:
                def record(self, *args, **kwargs):
                    pass
            driver.report = Report()
        else:
            flow = xhs_flow(mod, driver, params)
            driver.report = flow.report
        # 纯浏览只允许定位登录标记和向上滑动，不能让定位自愈代为点击。
        driver._locator.healing = None

        if douyin_browse or bilibili_browse or weibo_browse:
            def no_tap(*args, **kwargs):
                raise RuntimeError('tap is not allowed in browse')
            driver.tap_by_adb = no_tap
        if bilibili_browse:
            def no_card_click(*args, **kwargs):
                raise RuntimeError('card click is not allowed in browse')
            driver._locator.healing = None
            flow._watch_random_video = lambda *args, **kwargs: None
        if weibo_browse:
            flow.try_click_card = lambda *args, **kwargs: False
        swipe = driver.smart_swipe
        swipes = 0

        def browse_swipe(direction, *args, **kwargs):
            nonlocal swipes
            if direction != 'UP' or driver.driver.current_package != platform.package:
                raise RuntimeError('unexpected swipe or foreground app')
            swipe(direction, *args, **kwargs)
            swipes += 1

        driver.smart_swipe = browse_swipe
    try:
        driver.connect()
        if driver.driver.capabilities.get('udid') != serial:
            raise RuntimeError('device mismatch')
        Path('session').write_text(driver.driver.session_id, encoding='ascii')
        if driver.driver.current_package != platform.package:
            raise RuntimeError('unexpected foreground app')
        if douyin_browse:
            ensure_douyin_feed(driver)
        elif kuaishou_browse:
            ensure_kuaishou_feed(driver)
        elif bilibili_browse:
            ensure_bilibili_feed(driver)
        elif weibo_browse:
            ensure_weibo_feed(driver)
        elif not comment:
            ensure_xhs_home(driver)
        flow.run_flow()
        report = driver.key_result
        if not comment:
            report.register_field('rounds', type='number')
            report.register_field('swipes', type='number')
            report.add(rounds=flow.view_count, swipes=swipes)
        report.flush()
        if report._path:
            data = json.loads(Path(report._path).read_text(encoding='utf-8'))
            Path('result.json').write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
    finally:
        # 不使用原 CLI 的自动重试、直播上报和按 HOME / 清后台收尾。
        driver.disconnect()


if __name__ == '__main__':
    try:
        execute(json.loads(sys.stdin.buffer.read()))
    except Exception as exc:
        if any(word in str(exc) for word in ('未登录', '验证码', '风控', '安全验证')):
            sys.exit(20)
        sys.exit(21)
