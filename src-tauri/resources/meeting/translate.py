"""把外语文字稿翻译成中文（按句对照，保留原文）。

整理好的会议 / 视频：分批翻译，每翻完一批就通知界面，边翻边看。
录音时：一句一句实时翻译（LiveTranslator）。
"""
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import llm
from config import LANG_NAMES

SCHEMA = {
    "type": "object",
    "properties": {"items": {"type": "array", "items": {
        "type": "object", "properties": {"id": {"type": "integer"}, "zh": {"type": "string"}},
        "required": ["id", "zh"], "additionalProperties": False}}},
    "required": ["items"], "additionalProperties": False,
}
SYSTEM = """你是专业的字幕翻译。把语音识别得到的外语文字稿逐句翻译成简体中文。

- 每行是“[编号] 原文”，每个编号都要给出译文，编号一一对应，不要合并或拆分句子；
- 语音识别可能有错词或断句问题，按上下文理解原意来翻译；
- 译文自然、口语化，像中文字幕；人名、品牌、产品名、代码保留原文；
- 只翻译，不解释、不总结。"""
CHUNK_CHARS = 2500
WORKERS = 4


def _batches(sents, todo):
    cur, size = [], 0
    for i in todo:
        n = len(sents[i]["text"]) + 8
        if cur and size + n > CHUNK_CHARS:
            yield cur
            cur, size = [], 0
        cur.append(i)
        size += n
    if cur:
        yield cur


def translate(meeting_dir, provider, hotwords="", progress=lambda t: None, on_batch=lambda items: None):
    """翻译 result.json 里还没翻译的句子；返回翻译的句数。on_batch([(句号, 译文)]) 每批完成时调用。"""
    meeting_dir = Path(meeting_dir)
    f = meeting_dir / "result.json"
    result = json.loads(f.read_text(encoding="utf-8"))
    sents = result["sentences"]
    todo = [i for i, s in enumerate(sents) if s["text"].strip() and not s.get("zh")]
    if not todo:
        return 0
    lang = LANG_NAMES.get(result.get("language", ""), "外语")
    batches = list(_batches(sents, todo))
    lock, done, count = threading.Lock(), [0], [0]
    system = SYSTEM + (f"\n\n这些词可能出现（人名、术语）：{hotwords}" if hotwords else "")

    def work(ids):
        # 带上前两句做上下文（只参考，不翻译）
        ctx = [sents[k]["text"] for k in range(max(0, ids[0] - 2), ids[0])]
        user = (f"原文是{lang}。" + (f"\n上文（只作参考，不用翻译）：{' '.join(ctx)}" if ctx else "")
                + "\n\n" + "\n".join(f"[{i}] {sents[i]['text']}" for i in ids))
        try:
            data, _ = llm.call(provider, system, [{"role": "user", "content": user}], SCHEMA, max_tokens=32000,
                               purpose="翻译", meeting=meeting_dir.name)
        except llm.Truncated:
            if len(ids) < 2:
                raise
            h = len(ids) // 2            # 太长：拆成两半再翻
            work(ids[:h])
            work(ids[h:])
            return
        got = [(int(x["id"]), str(x["zh"]).strip()) for x in data.get("items", [])
               if str(x.get("id", "")).lstrip("-").isdigit() and int(x["id"]) in ids and str(x.get("zh", "")).strip()]
        with lock:
            for i, zh in got:
                sents[i]["zh"] = zh
            done[0] += 1
            count[0] += len(got)
            f.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
            progress(f"翻译成中文 {done[0]}/{len(batches)}")
        on_batch(got)

    progress(f"翻译成中文 0/{len(batches)}")
    errors = []
    with ThreadPoolExecutor(WORKERS) as ex:
        for fut in [ex.submit(work, b) for b in batches]:
            try:
                fut.result()
            except llm.LLMError as e:
                errors.append(e)
    result = json.loads(f.read_text(encoding="utf-8"))
    result["translated"] = {"to": "zh", "from": result.get("language", ""), "provider": provider.get("name", ""),
                            "model": provider.get("model", ""), "missing": sum(1 for s in result["sentences"]
                                                                              if s["text"].strip() and not s.get("zh"))}
    f.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    if errors and not count[0]:
        raise errors[0]
    return count[0]


# ------------------------------------------------------------------ 录音时实时翻译
LIVE_SYSTEM = """你是同声传译。把会议里刚说的一两句外语，翻译成简体中文字幕。
每行是“[编号] 原文”，每个编号给出译文；“上文”只用来理解，不用翻译。
译文简短自然；人名、品牌、产品名保留原文；语音识别有错词时按上下文理解。"""


class LiveTranslator:
    """录音时逐句翻译：攒一小批（最多等 0.8 秒）一起发，翻完调用 on_done(编号, 译文)。"""

    def __init__(self, provider, language, on_done, meeting=""):
        self.p, self.lang, self.on_done, self.meeting = provider, LANG_NAMES.get(language, "外语"), on_done, meeting
        self.pending, self.history = [], []
        self.cv = threading.Condition()
        self.closed = False
        self.error = ""
        threading.Thread(target=self._run, daemon=True).start()

    def add(self, idx, text):
        with self.cv:
            self.pending.append((idx, text))
            self.cv.notify()

    def close(self):
        with self.cv:
            self.closed = True
            self.cv.notify()

    def _run(self):
        while True:
            with self.cv:
                while not self.pending and not self.closed:
                    self.cv.wait()
                if self.closed and not self.pending:
                    return
            time.sleep(0.8)
            with self.cv:
                batch, self.pending = self.pending[:8], self.pending[8:]
            ctx = " ".join(self.history[-3:])
            user = (f"原文是{self.lang}。" + (f"\n上文：{ctx}" if ctx else "") + "\n\n"
                    + "\n".join(f"[{i}] {t}" for i, t in batch))
            try:
                data, _ = llm.call(self.p, LIVE_SYSTEM, [{"role": "user", "content": user}], SCHEMA,
                                   max_tokens=2000, purpose="实时翻译", meeting=self.meeting)
                for x in data.get("items", []):
                    if any(int(x.get("id", -1)) == i for i, _ in batch) and str(x.get("zh", "")).strip():
                        self.on_done(int(x["id"]), str(x["zh"]).strip())
                self.error = ""
            except (llm.LLMError, ValueError, TypeError) as e:
                self.error = str(e)
                self.on_done(batch[-1][0], None)
            self.history += [t for _, t in batch]
