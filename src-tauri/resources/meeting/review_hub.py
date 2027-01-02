"""Local evidence and follow-up state. Original meeting minutes are never rewritten."""
from collections import defaultdict, deque
from datetime import datetime
import hashlib
import json
import re
import threading
import uuid

from errors import MeetingError


import minutes
import reading
from config import DATA, meeting_path

FILE = DATA / "review_hub.json"
LOCK = threading.RLock()
STATUS = {
    "insights": ["待核对", "已确认", "不相关"],
    "decisions": ["待复盘", "执行中", "已验证", "已调整", "已取消"],
    "promises": ["待跟进", "进行中", "已完成"],
    "issues": ["未解决", "跟进中", "已解决", "已搁置"],
}
TYPES = {"decisions": "决定", "promises": "纪要待办", "issues": "问题", "speech": "历史发言", "findings": "发现"}
CLAIM = re.compile(r"(?:我(?:来|会|负责|这周|今天|明天|周[一二三四五六日])|交给我|由我|我安排|我保证)")
WORDS = re.compile(r"[\u3400-\u9fff]+|[a-zA-Z0-9_]+")
NEGATIVE = re.compile("取消|暂停|延后|不再|暂不|放弃|下线|停止|否决")


def _load():
    with LOCK:
        if FILE.exists():
            return json.loads(FILE.read_text("utf-8"))
        return {"manual": {}, "changes": {}}


def _save(state):
    draft = FILE.with_suffix(".tmp")
    draft.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    draft.replace(FILE)


def _id(*parts):
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()[:32]


def _terms(text):
    terms = set()
    for word in WORDS.findall(text.casefold()):
        if word.isascii():
            if len(word) > 1:
                terms.add(word)
        else:
            terms.update(word[i:i+2] for i in range(len(word)-1))
    return terms - {"我们", "这个", "需要", "大家", "可以", "本周", "下周", "关于", "目前", "一个", "今天", "什么", "怎么", "如何", "是否"}


def _meeting_rows(issues_only):
    for d in _directories():
        try:
            meta = _metadata(d)
            if meta.get("kind") == "video" or meta.get("source") == "video":
                continue
            doc = (minutes.load(d) or {}).get("data", {})
            common = dict(source=meta["title"], mid=d.name, date=meta["created"], owner="", due="", at=None)
            result = {} if issues_only else _result(d) or {}
            sentences = result.get("sentences", [])
        except (OSError, ValueError):
            continue
        duplicates = defaultdict(int)
        def entry(kind, text, at, **extra):
            key = _id(d.name, kind, text, extra.get("key", ""))
            duplicates[key] += 1
            row = dict(common, id=_id(key, duplicates[key]), kind=kind, text=text, label=TYPES[kind], **extra)
            if isinstance(at, (float, int)) and at >= 0:
                row["at"] = at
            return row
        for x in doc.get("issues", []):
            if x.get("text"):
                yield entry("issues", x["text"], x.get("start_sec"))
        if issues_only:
            continue
        for x in doc.get("decisions", []):
            if x.get("text"):
                yield entry("decisions", x["text"], x.get("start_sec"))
        for x in reading.finding_items(doc):
            at = next((e["start"] for e in x["evidence"] if "start" in e), None)
            yield entry("findings", " · ".join(filter(None, (x.get("title"), x.get("insight")))), at)
        tasks = doc.get("todos", [])
        times = {}
        anchors = set()
        for x, state in zip(tasks, reading.progress(d, tasks)):
            if not x.get("task"):
                continue
            row = entry("promises", x["task"], x.get("start_sec"), **state)
            row.update(owner=x.get("owner") or "", due=x.get("due") or "", scheduled=times.get(row["key"], {}).get("start"))
            if row["at"] is not None:
                anchors.add(int(row["at"]))
            yield row
        for x in sentences:
            text = x.get("text") or ""
            if len(text) < 8:
                continue
            at = x.get("start")
            if int(at or 0) in anchors:
                continue
            speaker = result.get("speakers", {}).get(x.get("spk"), {}).get("label", "")
            if CLAIM.search(text):
                row = entry("promises", text, at, speaker=speaker)
                row.update(label="发言线索 · 待核对", candidate=True)
                yield row
            elif len(text) >= 12:
                yield entry("speech", text, at, speaker=speaker)


def _related(rows):
    # Compare only passages with multiple shared terms; issue no claim about causality.
    postings = defaultdict(lambda: deque(maxlen=48))
    sizes = []
    matches = {}
    for i, row in enumerate(rows):
        words = _terms(row["text"][:360])
        sizes.append(len(words))
        candidates = defaultdict(int)
        for word in words:
            for j in postings[word]:
                if rows[j]["mid"] != row["mid"]:
                    candidates[j] += 1
            postings[word].append(i)
        for j, count in candidates.items():
            if count < 3:
                continue
            score = count / min(len(words), sizes[j])
            if score < .27:
                continue
            peer = rows[j]
            key = tuple(sorted((row["mid"], peer["mid"])))
            score *= min(10, count)
            if key in matches and matches[key][0] >= score:
                continue
            matches[key] = (score, peer, row)
    for _, a, b in sorted(matches.values(), key=lambda x:x[0], reverse=True)[:120]:
        first, last = sorted((a,b), key=lambda x:x["date"])
        if bool(NEGATIVE.search(a["text"])) != bool(NEGATIVE.search(b["text"])):
            topic = "方向是否发生变化？"
        elif "issues" in (a["kind"], b["kind"]):
            topic = "同一问题是否有了新进展？"
        elif "promises" in (a["kind"], b["kind"]):
            topic = "后续发言是否回应了待办？"
        else:
            topic = "两个阶段的说法是否一致？"
        yield dict(id=_id(*sorted((a["id"], b["id"]))), kind="insights", label="可能相关", text=topic,
                   date=last["date"], mid="", at=None, source=first["source"]+" / "+last["source"],
                   owner="", due="", evidence=[first, last])


def _collect(issues_only=False):
    state = _load()
    rows = list(_meeting_rows(issues_only))
    result = [row for row in rows if row["kind"] in STATUS]
    if not issues_only:
        result.extend(_related(rows))
    result.extend(state["manual"].values())
    for row in result:
        row.update(status=STATUS[row["kind"]][0], note="")
        row.update(state["changes"].get(row["id"], {}))
        if row.get("key"):
            if row["done"]:
                row["status"] = "已完成"
            elif row["status"] == "已完成":
                row["status"] = "待跟进"
    return sorted(result, key=lambda row:row["date"], reverse=True)


def open_issues():
    return [x for x in _collect(True) if x["status"] in STATUS["issues"][:2]]


def connect(directories, metadata, result):
    global _directories, _metadata, _result
    _directories, _metadata, _result = directories, metadata, result

def overview():
    return {"rows": _collect(), "statuses": STATUS}

def add(body):
    if not body.text.strip() or not body.source.strip():
        raise MeetingError(400, "请填写问题和来源")
    row = dict(id=uuid.uuid4().hex, kind="issues", label="手动收录", source=body.source.strip(),
               text=body.text.strip(), date=datetime.now().isoformat(timespec="seconds"),
               mid="", owner="", due="", at=None)
    with LOCK:
        state = _load()
        state["manual"][row["id"]] = row
        _save(state)
    return row

def update(rid: str, body):
    issue = body.status in STATUS["issues"]
    row = next((r for r in _collect(issues_only=issue) if r["id"] == rid), None)
    if row is None:
        raise MeetingError(409, "来源已变化，请刷新后再试")
    if body.status not in STATUS[row["kind"]]:
        raise MeetingError(400, "无效的跟进状态")
    with LOCK:
        state = _load()
        patch = dict(status=body.status, note=body.note.strip(), updated=datetime.now().isoformat(timespec="seconds"))
        if row.get("key"):
            reading.toggle(meeting_path(row["mid"]), row["key"], body.status=="已完成")
        else:
            patch.update(owner=body.owner.strip(), due=body.due.strip())
        state["changes"][rid] = patch
        _save(state)
        return patch

def remove(rid: str):
    with LOCK:
        state = _load()
        if rid not in state["manual"]:
            raise MeetingError(404, "未找到手动收录的问题")
        del state["manual"][rid]
        state["changes"].pop(rid, None)
        _save(state)
    return {"ok":True}
