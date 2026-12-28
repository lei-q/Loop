"""Read-only XHS note adapter. Included with bridge.py in the isolated runner."""
import json
from pathlib import Path
import re
import time
import xml.etree.ElementTree as ET


def _rect(node):
    values = [int(v) for v in re.findall(r'-?\d+', node.get('bounds', ''))]
    return values if len(values) == 4 else [0, 0, 0, 0]


def _text(node):
    return node.get('text', '').strip() or node.get('content-desc', '').strip()


def _row(node, width):
    # The body can be a single digit or emoji. Identify it by its role, never
    # by string length, absolute x position, or page-wide text adjacency.
    parts = [e for e in node.iter() if e is not node and _text(e) and e.get('password') != 'true']
    body = next((e for e in parts if e.get('long-clickable') == 'true'), None)
    if body is None:
        return
    before = parts[:parts.index(body)]
    after = parts[parts.index(body) + 1:]
    author = next((_text(e) for e in before if e.get('clickable') == 'true'), '')
    if not author:
        return
    left, top, _, bottom = _rect(node)
    likes = ''
    for e in after:
        x, y, _, end = _rect(e)
        if x > width * .65 and re.fullmatch(r'\d+(?:\.\d+)?[万亿wW]?\+?', _text(e)):
            # RecyclerView can expose stale child bounds from the previous page.
            likes = _text(e) if top <= y < end <= bottom else '位置冲突，未核实'
    meta = next((_text(e) for e in after if _text(e).endswith('回复')), '')
    return dict(author=author, text=_text(body), reply=left > width * .06,
                owner=any(_text(e) == '作者' for e in before[1:]),
                owner_liked=any(_text(e) == '作者赞过' for e in after),
                meta=meta.removesuffix('回复').strip(), likes=likes)


def xhs_page(source):
    root = ET.fromstring(source)
    width = max(_rect(e)[2] for e in root.iter())
    page = dict(rows=[], controls=[], total=None, start=False, bottom=False, entry=None,
                article=[], panel=None, author='', skipped=0)
    for node in root.iter():
        if node.get('package', 'com.xingin.xhs') != 'com.xingin.xhs':
            continue
        label = _text(node)
        desc = node.get('content-desc', '')
        if re.fullmatch(r'评论\s*\d+', desc) and node.get('clickable') == 'true':
            page.update(entry=node, total=int(re.search(r'\d+', desc)[0]))
        if not page['author'] and label and node.get('class', '').endswith('TextView'):
            page['author'] = label
        if node.get('class', '').endswith('RecyclerView'):
            # Match the comment list, not the carousel in the note.
            if any(e.get('long-clickable') == 'true' and len(e) or
                   re.fullmatch(r'共\s*\d+\s*条评论', _text(e)) for e in node.iter()):
                page['panel'] = node
        if label and node.get('class', '').endswith('TextView') and node.get('clickable') != 'true':
            page['article'].append(label)
    panel = page['panel']
    if panel is None:
        return page
    page['article'] = []
    parents = {c: p for p in panel.iter() for c in p}
    def visit(node):
        if node.get('password') == 'true' or node.get('package', 'com.xingin.xhs') != 'com.xingin.xhs':
            return
        if node.get('long-clickable') == 'true' and len(node):
            row = _row(node, width)
            if row:
                page['rows'].append(row)
            elif _rect(node)[1] > _rect(panel)[1] and _rect(node)[3] < _rect(panel)[3]:
                page['skipped'] += 1
            return  # No comment text can be a control or a bottom marker.
        label = _text(node)
        if re.fullmatch(r'共\s*\d+\s*条评论', label):
            page.update(start=True, total=int(re.search(r'\d+', label)[0]))
        elif label in ('已到底', '没有更多了', '没有更多评论了', '已经到底了'):
            page['bottom'] = True
        elif re.fullmatch(r'(?:展开|查看|再展开)\s*\d+\s*条回复|查看被折叠的评论', label):
            target = node if node.get('clickable') == 'true' else parents.get(node)
            if target is not None and target.get('clickable') == 'true' and target is not panel:
                page['controls'].append((label, target))
        for child in node:
            visit(child)
    visit(panel)
    return page


def _key(row):
    return (row['author'], row['text'], row['reply'])


def merge_rows(seen, rows, screen):
    for row in rows:
        key = _key(row)
        if key not in seen:
            seen[key] = dict(row, screen=screen)
            continue
        old = seen[key]
        old['owner'] |= row['owner']
        old['owner_liked'] |= row['owner_liked']
        old['meta'] = old['meta'] or row['meta']
        if row['likes'] and row['likes'][0].isdigit():
            old['likes'] = row['likes']


def _write_opinion(report):
    temp = Path('opinion.tmp')
    temp.write_text(json.dumps({'records': [report]}, ensure_ascii=False), encoding='utf-8')
    temp.replace('result.json')


def collect_opinion(flow):
    session = flow.driver.driver
    report = dict(flow='XHSPublicOpinion', comments=[], start=False, bottom=False, total=None,
                  gaps=False, stop='中断', analysis='', analyzed=0, screens=0)
    seen = {}
    previous = None
    stale = 0
    opened = False
    attempted = set()
    deadline = time.monotonic() + 680
    author = None
    article = []
    def check():
        if session.current_package != 'com.xingin.xhs' or 'note' not in session.current_activity.lower():
            raise RuntimeError('foreground changed')

    for screen in range(1, 401):
        if time.monotonic() >= deadline:
            report['stop'] = '采集时间上限'
            break
        check()
        page = xhs_page(session.page_source)
        if author and page['author'] != author:
            report['stop'] = '笔记页标识变化'
            break
        author = page['author']
        panel = page['panel']
        if panel is None:
            if opened or previous is not None or page['entry'] is None:
                report['stop'] = '未识别评论列表'
                break
            article = [s for s in page['article'] if s not in (author, '关注', '说点什么...')]
            opened = True
            entry = page['entry']
            check()
            desc = entry.get('content-desc')
            buttons = session.find_elements('xpath', f'//*[@content-desc="{desc}" and @clickable="true"]')
            if len(buttons) != 1:
                report['stop'] = '评论入口不唯一'
                break
            buttons[0].click()
            time.sleep(1)
            continue

        report['screens'] += 1
        if page['total'] is not None:
            report['total'] = page['total']
        report['start'] |= page['start']
        report['gaps'] |= bool(page['skipped'])
        keys = [_key(r) for r in page['rows']]
        if previous and keys and report['start'] and not set(keys).intersection(previous):
            report['gaps'] = True
        stale = stale + 1 if keys == previous else 0
        previous = keys
        merge_rows(seen, page['rows'], screen)
        report['comments'] = list(seen.values())
        if seen:
            _write_opinion(report)  # Preserve rows even if analysis fails or times out.
        if stale >= 3:
            report['stop'] = '连续三次页面无变化'
            break
        left, top, right, bottom = _rect(panel)
        if bottom <= top or right <= left:
            report['stop'] = '评论列表位置无效'
            break
        # A note already open mid-list must be scanned in both directions.
        # Only expand exact reply/fold controls outside comment containers.
        if report['start']:
            clicked = False
            for label, control in page['controls']:
                _, y, _, end = _rect(control)
                if not top <= y < end <= bottom:
                    continue
                signature = (tuple(keys), label, y)
                if signature in attempted:
                    report['gaps'] = True
                    continue
                attempted.add(signature)
                bounds = control.get('bounds', '')
                if not re.fullmatch(r'\[\d+,\d+\]\[\d+,\d+\]', bounds):
                    continue
                check()
                xpath = (f'//*[@bounds="{bounds}" and @clickable="true" and '
                         f'(@text="{label}" or @content-desc="{label}" or .//*[@text="{label}"])]')
                matches = session.find_elements('xpath', xpath)
                if len(matches) == 1:
                    matches[0].click()
                    time.sleep(.8)
                    clicked = True
                    break
            if clicked:
                continue
            if page['bottom']:
                report['bottom'] = True
                report['gaps'] |= bool(page['controls'])
                report['stop'] = '已到底'
                break
        x = (left + right) // 2
        a, b = top + (bottom - top) * 3 // 4, top + (bottom - top) // 3
        if not report['start']:
            a, b = b, a
        check()
        session.swipe(x, a, x, b, 700)
        time.sleep(.65)
    else:
        report['stop'] = '采集步数上限'
    if not seen:
        raise RuntimeError('no comment rows')
    _write_opinion(report)
    return report, article


def run_opinion(flow):
    if flow.resume_current:
        flow._resume_current_page()
    else:
        flow.login_checker.ensure_logged_in()
        if flow.target_url:
            flow.current_url = flow.target_url
            opened = flow._open_url()
        else:
            flow._search_user(flow.author_user_id)
            opened = flow._open_by_title()
        if not opened:
            raise RuntimeError('no comment rows')
    report, article = collect_opinion(flow)
    # The bundled ContentAgent normally caps the list at 60 and each row at
    # 200 characters. Keep the unabridged receipt separate from model output.
    if not flow.content_agent.available:
        return
    lines = [('回复' if r['reply'] else '主评') + ('（作者）' if r['owner'] else '') +
             ' ' + r['author'] + '：' + r['text'] for r in report['comments']]
    flow.content_agent.MAX_COMMENTS = len(lines)
    flow.content_agent.MAX_COMMENT_CHARS = max(map(len, lines))
    analysis = flow._analyze(dict(title=article[0] if article else flow.article_title,
                                  content='\n'.join(article[1:]), comments=lines, screenshots=[]))
    if analysis and analysis.strip():
        report.update(analysis=analysis, analyzed=len(lines))
        _write_opinion(report)
