"""由宿主在隔离目录内以 -I 启动。仅接受宿主校验过的源码和参数，不执行脚本的 CLI 入口。"""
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


def normalize_xhs_handle(value):
    """Compare the stored account handle with the value shown on the profile page.

    The account table keeps the user-facing label in some older records, for
    example ``小红书号：42375314546``.  The profile page exposes the identifier
    after that label.  Comparing the two raw strings makes every publish task
    wait until its identity check times out.
    """
    text = str(value or '').strip().lstrip('@').strip()
    for prefix in ('头像,', '头像，', '小红书号：', '小红书号:', '小红书号'):
        if text.startswith(prefix):
            text = text[len(prefix):].strip()
            break
    return text.lstrip('@').strip()


def ensure_xhs_home(driver):
    """上一个任务可能把小红书留在消息页等位置；只允许点一次底部「首页」，仍不在首页就中止。"""
    import time
    if home_selected(driver):
        return
    for node in driver.driver.find_elements('xpath', '//*[@text="首页" or @content-desc="首页"]'):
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
    return any((n.get('text') == '首页' or (n.get('content-desc') or '').startswith('首页')) and (n.get('selected') == 'true' or n.get('clickable') == 'true') for n in root.iter())


def ensure_weibo_feed(driver):
    if not weibo_feed_selected(driver):
        raise RuntimeError('not on weibo feed')


def douyin_feed_selected(driver):
    """抖音把选中状态写在无障碍描述里：顶部「推荐」标签为「已选中，推荐，按钮」。"""
    import xml.etree.ElementTree as ET
    root = ET.fromstring(driver.driver.page_source)
    return any(n.get('package') == 'com.ss.android.ugc.aweme'
               and ((n.get('content-desc') or '').replace(' ', '').replace(',', '，') == '已选中，推荐，按钮'
                    or (n.get('selected') == 'true' and '推荐' in (n.get('text'), n.get('content-desc'))))
               for n in root.iter())


def ensure_douyin_feed(driver):
    """上一个任务可能把抖音留在拍摄、消息、直播等页面；不在推荐流就中止，不去点击或返回。"""
    if not douyin_feed_selected(driver):
        raise RuntimeError('not on douyin feed')


def browse_spec(script):
    """所有限时浏览脚本的差异声明；执行流程本身保持统一。"""
    from sma_autoui.platform import Platform
    specs = {
        'xhs/base/xhs_ces_nurturing': (Platform.XHS, 'XHSNurturing', 'xhs', False, False),
        'douyin/douyin_nurturing': (Platform.DOUYIN, 'DouyinNurturing', 'douyin', True, False),
        'ks/ks_nurturing': (Platform.KS_LITE, 'KuaishouNurturing', 'kuaishou', False, False),
        'bilibili/bili_nurturing': (Platform.BILIBILI, 'BilibiliNurturing', 'bilibili', True, True),
        'weibo/weibo_nurturing': (Platform.WEIBO, 'WeiboNurturing', 'weibo', True, True),
    }
    try:
        return specs[script]
    except KeyError:
        raise RuntimeError('script is not a browse ScriptSpec')


def browse_flow(mod, driver, params, spec):
    platform, class_name, _, disable_tap, block_cards = spec
    cls = getattr(mod, class_name)
    overrides = dict(search_keywords='', like_action_prob=0, follow_action_prob=0,
                     collect_action_prob=0, search_action_prob=0)
    if class_name == 'XHSNurturing':
        overrides.update(only_follow_page=0, enable_ai_agent=0, collect_hot_post=0)
    merged = dict(overrides)
    merged.update(params)
    flow = cls(driver=driver, **merged)
    if block_cards:
        if hasattr(flow, '_watch_random_video'):
            flow._watch_random_video = lambda *args, **kwargs: None
        if hasattr(flow, 'try_click_card'):
            flow.try_click_card = lambda *args, **kwargs: False
    return flow


def ensure_browse_entry(driver, spec):
    _, _, entry, _, _ = spec
    checks = {'xhs': ensure_xhs_home, 'douyin': ensure_douyin_feed, 'kuaishou': ensure_kuaishou_feed,
              'bilibili': ensure_bilibili_feed, 'weibo': ensure_weibo_feed}
    checks[entry](driver)


def business_params(spec, supplied):
    p = supplied.copy()
    fields = spec['fields']
    kind = spec['kind']
    if kind == 'publish':
        title = p.pop('title', '')
        body = p.pop('body')
        if 'post_title' in fields:
            p.update(post_title=title, text=body)
        elif 'description' in fields:
            p.update(text=title, description=body)
        elif 'text' in fields and 'content' in fields:
            p.update(text=title, content=body)
        else:
            p['content' if 'content' in fields else 'text'] = (title + '\n' if title else '') + body
        # The upstream Threads publisher now defaults to the first gallery item.
        if spec['flow'] == 'ThreadsPublisher' and spec['media'] == 'text':
            p['images_nums'] = 0
    elif kind == 'comment' and 'text' in fields:
        p['text'] = p.pop('comment_list')
    elif kind == 'article':
        p['action'] = 0
    elif spec['flow'] == 'DouyinNurturing':
        # The upstream "collect" field actually enables following accounts.
        words = p.get('search_keywords', '').strip()
        return dict(run_seconds=p['run_seconds'], search_keywords=words, collect_action_prob=0,
                    search_action_prob=p.get('search_action_prob', 50) if words else 0,
                    like_action_prob=p.get('like_action_prob', 10) if '点赞' in spec['gates'] else 0)
    elif spec['flow'] == 'XHSNurturing':
        # The reviewed XHSNurturing source supports several nurturing modes.
        # Fill safe defaults only when the caller omitted a field. Preserve
        # explicit script parameters so the catalog and the runtime agree.
        defaults = {
            'like_action_prob': 15 if '点赞' in spec['gates'] else 0,
            'collect_action_prob': 0,
            'follow_action_prob': 0,
            'only_follow_page': 0,
            'search_action_prob': 50 if p.get('search_keywords') else 0,
            'enable_ai_agent': 0,
            'collect_hot_post': 0,
        }
        for key, value in defaults.items():
            p.setdefault(key, value)
    elif kind == 'reply':
        p['max_reply_count'] = 1
    elif kind == 'profile':
        p['images_nums'] = 0
    if 'meme_prob' in fields:
        p['meme_prob'] = 0
    return {k: v for k, v in p.items() if k in fields}


class XhsBrowse:
    """Observe the existing flow only. A card selection isn't a detail view."""
    def __init__(self, flow):
        self.flow = flow
        self.searches = {}
        self.notes = self.videos = self.likes = self.saves = self.follows = self.comments = 0
        find = flow.driver.find_element

        def observe(*args, **kwargs):
            hit = find(*args, **kwargs)
            intent = kwargs.get('intent')
            if intent == ('检测视频页面', 'Detect video page') and hit.element:
                self.videos += 1
            elif intent == ('检测图文笔记', 'Detect image-text note') and hit.element:
                self.notes += 1
            return hit
        flow.driver.find_element = observe

    def record(self, action, subject, result):
        if action == '搜索关键词' and result == '已提交' and isinstance(subject, str) and subject.strip():
            word = subject.strip()
            self.searches[word] = self.searches.get(word, 0) + 1
        elif action == '点赞' and result == '双击屏幕':
            self.likes += 1
        elif action == '收藏' and result == '已点击收藏':
            self.saves += 1
        elif action == '关注':
            self.follows += 1
        elif action in ('评论', '发送评论'):
            self.comments += 1
    def receipt(self, events):
        rounds = self.flow.view_count
        reached = f'浏览 {rounds} 轮，达到设定时长 {self.flow.run_seconds} 秒' in events
        return dict(rounds=rounds, reached=reached, searches=self.searches,
                    notes=self.notes, videos=self.videos, likes=self.likes, saves=self.saves,
                    follows=self.follows, comments=self.comments)


class Evidence:
    def __init__(self):
        self.events = []
        self.rows = []
        self.searches = {}
        self.browse = None

    def record(self, action=None, subject=None, result=None, **kwargs):
        if isinstance(result, tuple):
            result = result[0]
        action = action[0] if isinstance(action, tuple) else action
        if self.browse:
            self.browse.record(action, subject, result)
        elif action == '搜索关键词' and result == '已提交' and isinstance(subject, str):
            self.searches[subject] = self.searches.get(subject, 0) + 1
        if isinstance(result, str):
            self.events.append(result)

    def attach(self, driver, checkpoint=False):
        driver.report = self
        # SMA 1.5 drops non-display fields (action/result) on flush. Capture
        # exactly what the business flow submitted before that projection.
        report = driver.key_result
        add = report.add

        def capture(**row):
            add(**row)
            self.rows.append({k: v for k, v in row.items() if isinstance(v, (str, bool, int, float))})
            if checkpoint:
                temp = Path('collection.tmp')
                temp.write_text(json.dumps({'records': self.rows}, ensure_ascii=False), encoding='utf-8')
                temp.replace('collection.json')
        report.add = capture

    def verify(self, spec, flow, params):
        import re
        kind = spec['kind']
        events = self.events
        if kind in ('publish', 'collect', 'lead', 'check', 'question', 'analysis', 'reply', 'comment'):
            if not self.rows:
                raise RuntimeError('no business record')
            return self.rows
        if kind == 'nurture':
            ok = max(getattr(flow, k, 0) for k in ('view_count', 'total_scanned')) > 0
            if spec['flow'] == 'XHSNurturing':
                ok = ok and any('达到设定时长' in v for v in events)
            if spec['flow'] == 'DouyinNurturing':
                ok = (ok and flow.driver.expired and not flow.follow_count
                      and flow.search_count == sum(self.searches.values())
                      and (not flow.like_count or '点赞' in spec['gates']))
            if spec['flow'] == 'TikTokNurturing':
                ok = f"达到设定时长 {params['run_seconds']} 秒" in events
        elif kind == 'profile':
            ok = all(not params.get(k) or params[k] in flow.driver.driver.page_source
                     for k in ('text', 'bio', 'introduce'))
        elif kind == 'privacy':
            ok = events.count('权限已保存') == params['hide_recent_n_posts']
        elif kind == 'article':
            ok = any(v in ('已进入笔记详情', '已完成本轮互动') or v.startswith('点赞 ') for v in events)
        elif kind == 'send':
            ok = events.count('已发送') == 1 and '共发送 1 条' in events
        elif kind == 'dm':
            ok = sum(v in ('已发送', '私信已发送') for v in events) == 1
        elif kind == 'health':
            ok = isinstance(flow.result.get('has_issue'), bool) and 'risk_level' in flow.result
        elif kind == 'live_comment':
            ok = events.count('已发送') == 1
        elif kind == 'live_like':
            ok = f"已完成 {params['like_count']} 次点赞" in events
        elif kind == 'join':
            ok = '已进入目标直播间' in events
        elif kind in ('live_browse', 'monitor'):
            ok = any(re.fullmatch(r'共(?:浏览 [1-9]\d* 个直播间|上报 [1-9]\d* 次)', v) for v in events)
        elif kind == 'close':
            ok = flow.driver.driver.current_package != spec['app']
        else:
            ok = False
        if not ok:
            raise RuntimeError('business result unconfirmed')
        row = dict(flow=spec['flow'], verified=True)
        if self.browse:
            row.update(self.browse.receipt(events))
        if spec['flow'] == 'DouyinNurturing':
            row.update(reached=True, rounds=flow.view_count, likes=flow.like_count,
                       follows=flow.follow_count, searches=self.searches)
        return [row]


def unique_element(driver, xpath):
    from selenium.webdriver.support.ui import WebDriverWait
    def resolve(session):
        found = [el for el in session.find_elements('xpath', xpath) if el.is_displayed()]
        return found[0] if len(found) == 1 else False
    return WebDriverWait(driver.driver, 8).until(resolve)


def check_xhs_identity(driver, expected):
    import xml.etree.ElementTree as ET
    from selenium.common.exceptions import TimeoutException
    from selenium.webdriver.support.ui import WebDriverWait
    handle = normalize_xhs_handle(expected)
    if not handle:
        raise RuntimeError('missing xhs account handle')
    try:
        unique_element(driver, '//*[@content-desc="我" or @text="我"]').click()
    except TimeoutException as exc:
        # Some XHS builds expose the bottom tab only in pixels and omit both
        # text/content-desc from the accessibility tree. Give the normal tree
        # lookup its full 8-second window first, then capture one fresh screen
        # and use the shared OCR locator to recover the visible tab coordinate.
        try:
            visual = driver.find_ocr(
                texts=['我'],
                intent=('OCR 查找小红书账号入口', 'OCR locate Xiaohongshu account tab'),
            )
        except Exception:
            visual = None
        if visual is None or not visual.found:
            raise TimeoutError('小红书发布流程在「账号入口」等待超时') from exc
        try:
            driver.tap_by_adb(*visual.point)
        except Exception as tap_error:
            raise TimeoutError('小红书发布流程在「账号入口」点击失败') from tap_error
    def matches(session):
        tree = ET.fromstring(session.page_source)
        names = set()
        profile = False
        for node in tree.iter():
            for key in ('text', 'content-desc'):
                label = node.get(key, '').strip()
                if label in ('编辑资料', '编辑主页', '编辑个人资料'):
                    profile = True
                for prefix in ('头像,', '头像，', '小红书号：', '小红书号:'):
                    if label.startswith(prefix):
                        names.add(normalize_xhs_handle(label))
                if node.get('resource-id', '').split('/')[-1] in ('user_name', 'nickname', 'profile_username'):
                    names.add(normalize_xhs_handle(label))
        return profile and handle in names
    try:
        WebDriverWait(driver.driver, 10).until(matches)
    except TimeoutException as exc:
        raise TimeoutError('小红书发布流程在「账号身份核验」等待超时') from exc
    ensure_xhs_home(driver)


def xhs_publish(flow, spec, params):
    # The upstream submit method may tap twice and dismiss a declaration.
    # Submit only once, after reading back the exact confirmed fields.
    from selenium.common.exceptions import TimeoutException
    from selenium.webdriver.support.ui import WebDriverWait
    driver = flow.driver
    flow.login_checker.ensure_logged_in()
    def stage(name, action):
        try:
            return action()
        except TimeoutException as exc:
            raise TimeoutError(f'小红书发布流程在「{name}」等待超时') from exc

    stage('打开发布页', flow._open_publish_page)
    media = spec['media']
    if media == 'text':
        stage('选择文字发布', lambda: unique_element(driver, '//*[@text="写文字" or @content-desc="写文字"]').click())
        card = stage('定位正文输入框', lambda: unique_element(driver, '//android.widget.EditText'))
        card.send_keys(params['content'])
        if card.text != params['content']:
            raise RuntimeError('card mismatch')
        for _ in range(2):
            unique_element(driver, '//*[@text="下一步"]').click()
            driver.random_wait(2)
    else:
        stage('打开相册', flow._select_album)
        if media == 'video':
            stage('选择视频素材', flow._choose_videos)
            stage('确认视频素材', flow._confirm_selected_videos)
            stage('处理背景音乐', flow._skip_background_music)
            stage('选择封面', flow._choose_cover)
            stage('确认封面', flow._confirm_cover)
        else:
            stage('选择图片素材', flow._choose_images)
            stage('确认图片素材', flow._confirm_selected_images)
            stage('处理背景音乐', flow._skip_background_music)
    title = None
    if flow.text:
        title = stage('定位标题输入框', lambda: unique_element(driver, '//android.widget.EditText[contains(@text,"标题") or contains(@hint,"标题")]'))
        title.send_keys(flow.text)
    body = stage('定位正文输入框', lambda: unique_element(driver, '//android.widget.EditText[contains(@text,"描述") or contains(@hint,"描述") or contains(@text,"正文") or contains(@hint,"正文")]'))
    body.send_keys(flow.content)
    button = stage('定位发布按钮', lambda: unique_element(driver, '//*[@text="发笔记" or @text="发布"]'))
    fields = [e.text for e in driver.driver.find_elements('class name', 'android.widget.EditText')]
    if driver.driver.current_package != spec['app'] or body.text != flow.content or (flow.text and title.text != flow.text):
        raise RuntimeError('post mismatch')
    if len(fields) != 2 or not button.is_enabled():
        raise RuntimeError('unexpected editor')
    button.click()
    def submitted(session):
        if session.current_package != spec['app']:
            return False
        return session.find_elements('xpath', '//*[@text="发布成功" or @text="笔记发布成功"]') or (
            not session.find_elements('class name', 'android.widget.EditText') and home_selected(driver))
    WebDriverWait(driver.driver, 90).until(submitted)
    driver.key_result.add(action='publish', result='发布成功', title=flow.text, content=flow.content,
                          content_type={'text': '文字', 'video': '视频', 'image': '图文'}[media])


def run_business(mod, driver, job):
    spec = job['spec']
    params = business_params(spec, job['params'])
    events = Evidence()
    events.attach(driver, job.get('checkpoint', False))
    driver._locator.healing = None
    # Album lifecycle belongs to the host. No global media cleanup or retries.
    mod.cleanup_media_files = lambda *args, **kwargs: None
    flow = getattr(mod, spec['flow'])(driver=driver, job_id=job['id'], account_id=job['account'], **params)
    if spec['flow'] == 'XHSPublicOpinion':
        # This adapter checkpoints the original rows before calling the model.
        run_opinion(flow)
        return
    followers = None
    if spec['flow'] == 'XHSMetricsTsdbScraper':
        mod.tsdb.write_user_info = lambda **kwargs: False
        mod.post_metrics_store.write_post_metrics = lambda **kwargs: False
        collect = flow._collect_user_info
        def observed_profile():
            nonlocal followers
            user = collect()
            # Upstream defaults missing counts to zero. Only persist visible counts.
            for el in driver.driver.find_elements('xpath', '//android.widget.Button[contains(@content-desc,"粉丝")]'):
                raw = el.get_attribute('content-desc').replace('粉丝', '').strip()
                if raw and any(c.isdigit() for c in raw):
                    followers = mod.parse_social_number(raw)
            return user
        flow._collect_user_info = observed_profile
    if spec['kind'] == 'publish' and spec['platform'] == 'xhs':
        check_xhs_identity(driver, job['expectedHandle'])
        xhs_publish(flow, spec, params)
    elif spec['kind'] == 'send':
        recipient = job['params']['recipient']
        def verify_chat():
            session = driver.driver
            if session.current_package != params['package']:
                raise RuntimeError('app changed')
            top = session.get_window_size()['height'] * 0.2
            labels = session.find_elements('class name', 'android.widget.TextView')
            if not any(el.text == recipient and el.rect['y'] < top for el in labels):
                raise RuntimeError('recipient mismatch')
        verify_chat()
        entry = unique_element(driver, '//android.widget.EditText')
        if entry.text and entry.text != entry.get_attribute('hint'):
            raise RuntimeError('existing draft')
        flow._find_input = lambda: entry
        flow.send_mode = 'button'
        def send_once():
            verify_chat()
            if entry.text != params['content']:
                raise RuntimeError('message mismatch')
            unique_element(driver, '//*[@text="发送" or @content-desc="发送" or @text="Send"]').click()
            return True
        flow._click_send = send_once
        flow.run_flow()
        if entry.text and entry.text != entry.get_attribute('hint'):
            raise RuntimeError('message unconfirmed')
    elif spec['flow'] == 'XHSVideoComment':
        flow.login_checker.ensure_logged_in()
        flow._open_link(params['target_url_list'])
        if driver.driver.current_package != spec['app']:
            raise RuntimeError('link mismatch')
        flow._leave_comment(params['comment_list'])
    elif spec['kind'] == 'close':
        driver.driver.terminate_app(spec['app'])
    else:
        if spec['flow'] == 'WeiboVideoPublisher':
            flow.text = params['text']
        if spec['flow'] == 'TikTokLiveComment':
            flow._pre_comment_interaction = lambda: None
        if spec['flow'] == 'TikTokLiveNurturing':
            flow._send_emoji = lambda: None
        if spec['flow'] == 'TikTokLiveLike':
            def exact_likes():
                for _ in range(params['like_count']):
                    if driver.driver.current_package != spec['app']:
                        raise RuntimeError('foreground changed')
                    flow._like_once()
                driver.record('直播间点赞', result=f"已完成 {params['like_count']} 次点赞")
            flow._like_live = exact_likes
        if spec['flow'] == 'DouyinNurturing':
            ensure_douyin_feed(driver)
            like = flow._like_post

            def checked_like():
                if not params['like_action_prob'] or driver.driver.current_package != spec['app']:
                    raise RuntimeError('unexpected foreground app')
                like()
            flow._like_post = checked_like
        if spec['flow'] == 'XHSNurturing':
            ensure_xhs_home(driver)
            events.browse = XhsBrowse(flow)
            # CES scores may otherwise raise both like and save probabilities.
            flow._adjust_interaction_probability = lambda score: None
            if not params.get('search_keywords'):
                flow.search_keywords_list = ['']
        if spec['flow'] == 'XHSProfileEditor':
            flow._edit_avatar = lambda: unique_element(driver, '//*[@text="编辑资料" or @text="编辑主页"]').click()
        if spec['kind'] == 'publish' and spec['platform'] in ('instagram', 'bilibili'):
            # These scripts otherwise select the newest item in the whole gallery.
            method = '_choose_video' if spec['platform'] == 'bilibili' else '_select_media'
            select = getattr(flow, method)
            def select_album():
                unique_element(driver, '//*[@text="Recents" or @text="最近项目" or @text="全部" or @text="全部视频"]').click()
                unique_element(driver, f'//*[@text="{params["folder_name"]}"]').click()
                select()
            setattr(flow, method, select_album)
        flow.run_flow()
    rows = events.verify(spec, flow, params)
    Path('result.json').write_text(json.dumps({'records': rows, 'followers': followers}, ensure_ascii=False), encoding='utf-8')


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
    business = job.get('spec')
    browse = not comment and (not business or business['browse'])
    spec = browse_spec(job['script']) if browse else None
    if browse:
        platform = spec[0]
    elif comment:
        platform = Platform.DOUYIN
    else:
        platform = next(p for p in Platform if p.package == business['app']) if business['kind'] != 'send' else types.SimpleNamespace(
            package=job['params']['package'], activity=None, app_name='foreground')
    serial = job['serial']
    caps = dict(platformName='Android', automationName='UiAutomator2', udid=serial,
                deviceName=serial, systemPort=job['systemPort'], adbPort=5037,
                appPackage=platform.package, appActivity=platform.activity,
                noReset=True, fullReset=False, skipUnlock=True, skipLogcatCapture=True,
                skipDeviceInitialization=True, disableSuppressAccessibilityService=True,
                skipServerInstallation=job['reuseServer'], newCommandTimeout=90)
    if business and business['flow'] == 'XHSPublicOpinion' and job['params'].get('resume_current'):
        # Appium must attach to the page the user prepared. Launching the app here
        # would discard the note context before the SMA flow can verify it.
        caps['autoLaunch'] = False
    if business and business['kind'] == 'send':
        caps.pop('appPackage')
        caps.pop('appActivity')
        caps['autoLaunch'] = False
    driver = Driver(Device(serial, 5037), job['url'], job['id'], caps,
                    app_name=platform.app_name, task_name='Loop SMA', auto_recover=False)
    params = dict(job['params'], job_id=job['id'], account_id=job['account'])
    if comment:
        flow = mod.DouyinCommenter(driver=driver, **params)
    elif browse:
        flow = browse_flow(mod, driver, params, spec)
        class Report:
            def record(self, *args, **kwargs):
                pass
        driver.report = Report()
        # 纯浏览只允许定位登录标记和向上滑动，不能让定位自愈代为点击。
        driver._locator.healing = None
        if spec[3]:
            def no_tap(*args, **kwargs):
                raise RuntimeError('tap is not allowed in browse')
            driver.tap_by_adb = no_tap
        swipe = driver.smart_swipe
        swipes = 0

        def browse_swipe(direction, *args, **kwargs):
            nonlocal swipes
            if direction != 'UP' or driver.driver.current_package != platform.package:
                raise RuntimeError('unexpected swipe or foreground app')
            swipe(direction, *args, **kwargs)
            swipes += 1

        driver.smart_swipe = browse_swipe
    if comment or (business and business['flow'] == 'ThreadsArticleSearch'):
        # 原脚本不检查打开链接的返回值，打开失败绝不能在旧作品上做动作。
        original = driver.browser.open_url_in_app
        def checked_open(*args, **kwargs):
            if not original(*args, **kwargs) or driver.driver.current_package != platform.package:
                raise RuntimeError('open failed')
            return True
        driver.browser.open_url_in_app = checked_open
    try:
        driver.connect()
        if driver.driver.capabilities.get('udid') != serial:
            raise RuntimeError('device mismatch')
        Path('session').write_text(driver.driver.session_id, encoding='ascii')
        if driver.driver.current_package != platform.package:
            raise RuntimeError('unexpected foreground app')
        if browse:
            ensure_browse_entry(driver, spec)
        if not browse and not comment:
            run_business(mod, driver, job)
            return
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


PAGE_FAILURES = {
    'xhs search entry missing': '小红书首页未找到搜索入口',
    'xhs search input missing': '小红书未找到搜索输入框',
    'xhs search submit missing': '小红书未找到搜索确认按钮',
    'xhs follow tab missing': '小红书未找到关注页签',
    'douyin search entry missing': '抖音推荐页未找到搜索入口',
    'douyin search input missing': '抖音未找到搜索输入框',
    'douyin video_tab missing': '抖音搜索结果未找到视频页签',
    'douyin first_video missing': '抖音搜索结果未找到视频入口',
    'not on douyin feed': '请先打开抖音推荐页',
    'not on xhs home': '请先打开小红书首页',
}


def failure_code(exc):
    # Never put external screen text, request arguments or a traceback into chat.
    message = str(exc)
    if any(word in message for word in ('未登录', '验证码', '风控', '安全验证')):
        return 20
    if message in ('business result unconfirmed', 'no business record', 'no comment rows'):
        return 22
    if message in ('device mismatch', 'unexpected foreground app', 'foreground changed', 'app changed'):
        return 23
    if isinstance(exc, TimeoutError) or type(exc).__name__ == 'TimeoutException':
        return 24
    if isinstance(exc, ImportError):
        return 25
    if message in PAGE_FAILURES or type(exc).__name__ in ('ElementNotFoundError', 'NoSuchElementException', 'StaleElementReferenceException'):
        return 26
    if type(exc).__name__ in ('WebDriverException', 'InvalidSessionIdException', 'SessionNotCreatedException'):
        return 27
    return 21


def failure_detail(exc):
    """Write only stable diagnostics to the host, never screen text or a traceback."""
    message = str(exc).strip()
    if message in PAGE_FAILURES:
        return PAGE_FAILURES[message]
    if isinstance(exc, AttributeError):
        trace = exc.__traceback__
        while trace and trace.tb_next:
            trace = trace.tb_next
        if trace and Path(trace.tb_frame.f_code.co_filename).name in ('business.py', 'bridge.py'):
            stage = '业务脚本' if trace.tb_frame.f_code.co_filename.endswith('business.py') else '执行适配'
            return f'AttributeError（{stage}第 {trace.tb_lineno} 行）'
    if message.startswith('小红书发布流程在「'):
        return message[:120]
    if isinstance(exc, TimeoutError) or type(exc).__name__ == 'TimeoutException':
        return '脚本等待操作超时'
    if isinstance(exc, ImportError):
        return '脚本依赖加载失败'
    if message in PAGE_FAILURES or type(exc).__name__ in ('ElementNotFoundError', 'NoSuchElementException', 'StaleElementReferenceException'):
        return '页面元素未找到或已失效'
    if type(exc).__name__ in ('WebDriverException', 'InvalidSessionIdException', 'SessionNotCreatedException'):
        return '手机自动化会话异常'
    if message in ('device mismatch', 'unexpected foreground app', 'foreground changed', 'app changed'):
        return message
    return type(exc).__name__ or '脚本异常'


if __name__ == '__main__':
    try:
        execute(json.loads(sys.stdin.buffer.read()))
    except Exception as exc:
        Path('failure.json').write_text(
            json.dumps({'type': type(exc).__name__, 'detail': failure_detail(exc)}, ensure_ascii=False),
            encoding='utf-8',
        )
        sys.exit(failure_code(exc))
