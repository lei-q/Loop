"""本地资料检索与会后跟进。任务状态独立于纪要版本。"""
import hashlib
import json
import threading

from errors import MeetingError

_lock = threading.RLock()


def task_ids(items):
    counts = {}
    keys = []
    for item in items:
        fields = [str(item.get(k) or "").strip() for k in ("task", "owner", "due")]
        key = hashlib.sha256(json.dumps(fields).encode()).hexdigest()
        counts[key] = counts.get(key, 0) + 1
        keys.append(f"{key}:{counts[key]}")
    return keys


def completed(d):
    path = d / "completed.json"
    return set(json.loads(path.read_text("utf-8"))) if path.exists() else set()


def progress(d, items):
    done = completed(d)
    return [{"key": key, "done": key in done} for key in task_ids(items)]


def _check_task(d, key):
    import minutes
    current = minutes.load(d) or {}
    if key not in task_ids(current.get("data", {}).get("todos", [])):
        raise MeetingError(409, "纪要已变化，请刷新后再操作")


def toggle(d, key, value):
    import minutes
    with _lock, minutes.revision_lock:
        _check_task(d, key)
        done = completed(d)
        if value:
            done.add(key)
        else:
            done.discard(key)
        draft = d / "completed.tmp"
        draft.write_text(json.dumps(sorted(done)), encoding="utf-8")
        draft.replace(d / "completed.json")


def snippet(text, needle):
    i = text.casefold().find(needle)
    return text[max(0, i-30):i+90] if i >= 0 else ""


def finding_items(doc):
    """Only public insight fields and cited speech belong in search or shared material."""
    for item in doc.get("findings") or ():
        if not isinstance(item, dict):
            continue
        fields = {key: (item.get(key) or "").strip() for key in ("title", "insight", "impact", "verify")
                  if isinstance(item.get(key), str) and item[key].strip()}
        if not fields:
            continue
        evidence = []
        for ref in item.get("evidence") or ():
            if not isinstance(ref, dict) or not isinstance(ref.get("text"), str) or not ref["text"].strip():
                continue
            entry = dict(text=ref["text"].strip())
            if isinstance(ref.get("name"), str):
                entry["name"] = ref["name"].strip()
            if isinstance(ref.get("start"), (float, int)) and ref["start"] >= 0:
                entry["start"] = ref["start"]
            evidence.append(entry)
        yield dict(**fields, evidence=evidence)
