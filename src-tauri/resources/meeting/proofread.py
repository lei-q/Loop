"""AI 校对：让大模型结合上下文改正语音识别的错字（同音字、术语、人名、断句），不改写、不润色。

- 每句话有编号，模型只返回需要改的句子；时间戳不变
- 改动过大的（像是在改写而不是纠错）自动丢弃
- 原文保存在句子的 orig 字段里，界面可以切换查看
"""
import difflib
import json
import threading
from contextlib import nullcontext
from pathlib import Path

import llm

SCHEMA = {
    "type": "object",
    "properties": {
        "fixes": {
            "type": "array",
            "description": "只列出需要改的句子；没错的句子不要列",
            "items": {
                "type": "object",
                "properties": {"id": {"type": "integer"}, "text": {"type": "string"}},
                "required": ["id", "text"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["fixes"],
    "additionalProperties": False,
}

SYSTEM = """你在校对一份会议的语音识别文字稿。识别把声音“听”对了，但常把字写错：同音字、近音字、专业术语、产品名、人名、英文缩写、数字写法、断句和标点。

请结合整段上下文，把这些识别错误改正过来。规则：
- 只改识别错误，不改写、不润色、不删减口语（“嗯”“那个”“就是”等语气词保留原样）；
- 拿不准的地方保持原样；
- 中文口语里的英文词、产品名按常见写法写（例如 APP、agent、API）；
- 每句话前面的 [编号] 是句子编号，返回时用它指明改的是哪一句，text 是这一句改好后的完整内容（不含编号）；
- 没有错的句子不要返回。"""

CHUNK_CHARS = 2000          # 每次发给模型的文字量，太大容易漏改
result_lock = threading.RLock()


def write_result(path, data):
    tmp = path.with_suffix(".edit.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def examples(sents):
    return [(s["edit_before"], s["text"]) for s in sents
            if s.get("edited") and s.get("edit_before") and s["text"] and s["text"] != s["edit_before"]]


def _similar(a, b):
    return difflib.SequenceMatcher(None, a, b).ratio()


def _ask(provider, ctx, chunk, meeting, usages):
    """校对一块；输出被截断就拆成两半分别校对。"""
    user = ctx + "\n\n文字稿：\n" + "\n".join(line for _, line in chunk)
    try:
        data, usage = llm.complete_json(provider, SYSTEM, user, SCHEMA, max_tokens=32000, purpose="校对", meeting=meeting)
    except llm.Truncated:
        if len(chunk) == 1:
            raise
        h = len(chunk) // 2
        return _ask(provider, ctx, chunk[:h], meeting, usages) + _ask(provider, ctx, chunk[h:], meeting, usages)
    usages.append(usage)
    return data.get("fixes", []) or []


def proofread(meeting_dir, provider, hotwords="", progress=lambda m: None, similar_words=False, commit_guard=nullcontext):
    """校对 result.json 里的句子，原地改写并返回 (改了几句, 用量列表)。"""
    meeting_dir = Path(meeting_dir)
    f = meeting_dir / "result.json"
    result = json.loads(f.read_text(encoding="utf-8"))
    sents = result["sentences"]
    names = sorted({i["label"] for i in result["speakers"].values()})

    # 按字数切块；每块带上发言人，方便模型理解谁在说
    chunks, cur, size = [], [], 0
    for i, s in enumerate(sents):
        if s.get("edited"):
            continue
        line = f"[{i}] {result['speakers'].get(s['spk'], {}).get('label', '')}：{s['text']}"
        if cur and size + len(line) > CHUNK_CHARS:
            chunks.append(cur)
            cur, size = [], 0
        cur.append((i, line))
        size += len(line)
    if cur:
        chunks.append(cur)

    ctx = f"会议：{result.get('meeting', '')}。发言人：{'、'.join(names)}。"
    if hotwords:
        ctx += f"\n这些词在会上可能出现，同音的错字请按它们改：{hotwords}"
    if similar_words:
        pairs = examples(sents)
        if not pairs:
            raise llm.LLMError("请先在文字稿中修改并保存一个用词")
        ctx += "\n本轮只检查与下列人工修改相关的人名、术语及同音近音写法。按上下文判断是否指同一个词，其他字词保持原样。\n"
        ctx += json.dumps([{"改前": a, "改后": b} for a, b in pairs], ensure_ascii=False)
    changes, usages = {}, []
    for n, chunk in enumerate(chunks, 1):
        progress(f"AI 校对 {n}/{len(chunks)}")
        ids = {i for i, _ in chunk}
        try:
            fixes = _ask(provider, ctx, chunk, Path(meeting_dir).name, usages)
        except llm.LLMError as e:
            raise llm.LLMError(f"第 {n}/{len(chunks)} 段校对失败：{e}") from e
        for fx in fixes:
            i, text = fx.get("id"), (fx.get("text") or "").strip()
            if i not in ids or not text:
                continue
            for nm in names:                  # 模型有时把“[i] 姓名：”的姓名也抄进来
                for sep in ("：", ":"):
                    if text.startswith(nm + sep):
                        text = text[len(nm) + 1:].strip()
            s = sents[i]
            before = s["text"]
            if text == before:
                continue
            # 改动过大：更像是改写而不是纠错，丢弃
            if ((_similar(before, text) < 0.5 and not (similar_words and (before, text) in pairs))
                    or abs(len(text) - len(before)) > max(8, len(before) * 0.6)):
                continue
            changes[i] = text
    with result_lock, commit_guard():
        latest = json.loads(f.read_text(encoding="utf-8"))
        changed = 0
        for i, text in changes.items():
            if i >= len(latest["sentences"]):
                continue
            sent = latest["sentences"][i]
            if sent.get("edited") or any(sent[k] != sents[i][k] for k in ("start", "end", "text")):
                continue
            sent.setdefault("orig", sent["text"])
            sent["text"] = text
            changed += 1
        latest["proofread"] = {"changed": changed, "provider": provider.get("name", ""),
                               "model": provider.get("model", ""), "similar_words": similar_words}
        write_result(f, latest)
    return changed, usages


def revert(meeting_dir):
    """撤销 AI 校对，恢复识别原文。"""
    f = Path(meeting_dir) / "result.json"
    result = json.loads(f.read_text(encoding="utf-8"))
    for s in result["sentences"]:
        if "orig" in s and not s.get("edited"):
            s["text"] = s.pop("orig")
    result.pop("proofread", None)
    write_result(f, result)
