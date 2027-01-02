"""会后精校：Paraformer-large + 标点 + 说话人分离 + 声纹匹配 + 导出。"""
import json
import re
from pathlib import Path



from offline_text import PARA_CHARS, join  # noqa: F401  (minutes 等也从这里取)
from config import SR, HOTWORDS_FILE, OFFLINE_CLUSTER_TH

MONO_NAME = "audio_mono16k.wav"


def _hotwords():
    if not HOTWORDS_FILE.exists():
        return ""
    words = [l.strip() for l in HOTWORDS_FILE.read_text(encoding="utf-8").splitlines()
             if l.strip() and not l.startswith("#")]
    return " ".join(words)


def fmt_time(sec):
    sec = int(sec)
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h:d}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


_WORD = re.compile(r"[A-Za-z0-9']+|[㐀-鿿豈-﫿]|[^\s\W]", re.UNICODE)


def split_on_pauses(sents, gap_ms=600):
    """句子内部停顿超过 gap_ms 就拆开：换人时常常只停顿 1 秒，识别器却把两人的话连成一句。"""
    out = []
    for s in sents:
        ts, text = s.get("timestamp") or [], s["text"]
        spans = [m.span() for m in _WORD.finditer(text)]
        if len(spans) != len(ts) or len(ts) < 2:
            out.append(s)
            continue
        cuts = [i for i in range(1, len(ts)) if ts[i][0] - ts[i - 1][1] > gap_ms]
        if not cuts:
            out.append(s)
            continue
        bounds = [0] + cuts + [len(ts)]
        for a, b in zip(bounds, bounds[1:]):
            t0 = spans[a][0] if a else 0
            t1 = spans[b][0] if b < len(spans) else len(text)
            piece = text[t0:t1].strip()
            if piece:
                out.append({"text": piece, "start": ts[a][0], "end": ts[b - 1][1], "timestamp": ts[a:b]})
    return out


def _diarize(audio, sents, num_speakers=None):
    """按句提取声纹 -> 层次聚类 -> 短句就近归属。返回 (每句的簇编号, {簇: 质心})。"""
    import numpy as np
    import models
    from scipy.cluster.hierarchy import fcluster, linkage
    n = len(sents)
    durs = [(s["end"] - s["start"]) / 1000 for s in sents]
    embs = [None] * n
    for i, s in enumerate(sents):
        a = audio[int(s["start"] * SR / 1000): int(s["end"] * SR / 1000)]
        if len(a) >= SR * 0.8:
            embs[i] = models.embed_robust(a[:SR * 15])
    reliable = [i for i in range(n) if embs[i] is not None and durs[i] >= 1.2] or                [i for i in range(n) if embs[i] is not None]
    labels = {}
    if len(reliable) == 1:
        labels[reliable[0]] = 1
    elif reliable:
        Z = linkage(np.stack([embs[i] for i in reliable]), method="average", metric="cosine")
        lab = (fcluster(Z, t=int(num_speakers), criterion="maxclust") if num_speakers else
               fcluster(Z, t=1 - OFFLINE_CLUSTER_TH, criterion="distance"))
        labels = {i: int(l) for i, l in zip(reliable, lab)}

    def centroids():
        c = {}
        for i, l in labels.items():
            c[l] = c.get(l, 0) + embs[i] * durs[i]
        return {l: v / (np.linalg.norm(v) + 1e-8) for l, v in c.items()}

    # 总时长过短（<3 秒）的簇多半是噪声/口头禅，并入最近的簇
    if not num_speakers:
        cent = centroids()
        tot = {}
        for i, l in labels.items():
            tot[l] = tot.get(l, 0) + durs[i]
        big = [l for l in cent if tot[l] >= 3]
        if big:
            for i, l in list(labels.items()):
                if l not in big:
                    labels[i] = max(big, key=lambda b: models.cos(embs[i], cent[b]))
    cent = centroids()
    # 未聚类的句子：有声纹就找最近的簇，否则跟随前一句
    for i in range(n):
        if i in labels:
            continue
        if embs[i] is not None and cent:
            labels[i] = max(cent, key=lambda b: models.cos(embs[i], cent[b]))
    prev = next((labels[i] for i in range(n) if i in labels), 1)
    for i in range(n):
        if i in labels:
            prev = labels[i]
        else:
            labels[i] = prev
    return [labels[i] for i in range(n)], cent


def _sensevoice_sentences(audio, language, progress):
    """英文 / 粤语：VAD 切段后用 SenseVoice 识别（指定语种）。"""
    import models
    from live_asr import recognize
    segs = models.vad().generate(input=audio, disable_pbar=True)[0]["value"]
    out = []
    for index, (beg, end) in enumerate(segs, 1):
        if index == 1 or index == len(segs) or index % max(1, len(segs)//100) == 0:
            progress(f"精校识别 {index}/{len(segs)}")
        for b in range(beg, end, 15000):                    # 长段切成 ≤15 秒
            e = min(end, b + 15000)
            text = recognize(audio[b * SR // 1000: e * SR // 1000], language)
            if text:
                out.append({"text": text, "start": b, "end": e})
    return out


def detect_language(audio):
    """自动判断语种：取几段有人说话的地方让 SenseVoice 判断，投票。返回 LANGUAGES 里的键。"""
    import models
    segs = models.vad().generate(input=audio[: SR * 600], disable_pbar=True)[0]["value"]
    segs = sorted(segs, key=lambda x: x[0] - x[1])[:8]          # 最长的几段
    votes = {}
    for b, e in segs:
        e = min(e, b + 15000)
        res = models.live_asr().generate(input=audio[b * SR // 1000: e * SR // 1000], language="auto",
                                         use_itn=True, cache={}, disable_pbar=True)
        m = re.search(r"<\|(zh|en|yue|ja|ko)\|>", res[0]["text"] if res else "")
        if m:
            votes[m.group(1)] = votes.get(m.group(1), 0) + (e - b)
    return max(votes, key=votes.get) if votes else "zh"


def audio_ranges(audio):
    """Cut near a quiet 200 ms window before each five-minute boundary."""
    import numpy as np
    start = 0
    step = SR // 5
    while len(audio) - start > 310 * SR:
        end = min(range(start + 290 * SR, start + 300 * SR, step),
                  key=lambda i: np.mean(np.abs(audio[i:i+step]))) + step // 2
        yield start, end
        start = end
    yield start, len(audio)


def transcribe(audio_path, meeting_dir, db, progress=print, num_speakers=None, language="zh", asr_model=None):
    import soundfile as sf
    import models
    import asr_models
    from config import LANGUAGES
    import denoise
    meeting_dir = Path(meeting_dir)
    progress("读取音频…")
    audio = models.load_audio(audio_path)
    if language == "auto":
        progress("判断语种…")
        language = detect_language(audio)
    live_lang, engine = LANGUAGES.get(language, LANGUAGES["zh"])

    progress("加载精校模型…")
    if (asr_model or asr_models.selected()) == asr_models.WHISPER:
        engine = asr_models.WHISPER
        sents = asr_models.transcribe(audio, live_lang, progress)
    elif engine == "sensevoice":
        progress(f"精校识别中（音频 {fmt_time(len(audio) / SR)}）…")
        sents = _sensevoice_sentences(audio, live_lang, progress)
    else:
        model = models.offline_asr()
        progress(f"精校识别中（音频 {fmt_time(len(audio) / SR)}）…")
        # 识别和声纹都用原始音频：实测降噪会让识别和区分说话人变差
        raw = meeting_dir / "_asr_input.wav"
        kw = {"input": str(raw), "batch_size_s": 300, "sentence_timestamp": True, "disable_pbar": True}
        hot = _hotwords()
        if hot:
            kw["hotword"] = hot
        ranges = list(audio_ranges(audio))
        sents = []
        try:
            for index, (start, end) in enumerate(ranges, 1):
                progress(f"精校识别 {index}/{len(ranges)}")
                sf.write(str(raw), audio[start:end], SR, subtype="PCM_16")
                res = model.generate(**kw)
                if not res:
                    raise RuntimeError(f"第 {index} 段没有返回识别结果")
                offset = start * 1000 // SR
                for row in split_on_pauses(res[0].get("sentence_info") or []):
                    if row["text"].strip():
                        sents.append(dict(text=row["text"], start=row["start"]+offset, end=row["end"]+offset))
        finally:
            raw.unlink(missing_ok=True)

    if not sents:
        raise RuntimeError("未识别到语音，请检查录音或识别语言")
    progress("降噪…")
    # 回放 / 导出用降噪后的音频（去掉电流声、嗡嗡声）
    sf.write(str(meeting_dir / MONO_NAME), denoise.denoise_file(audio, strength=3.0), SR, subtype="PCM_16")

    progress("区分说话人…")
    labels, _ = _diarize(audio, sents, num_speakers)

    # 按首次发言顺序重新编号
    order = list(dict.fromkeys(labels))
    remap = {l: str(k) for k, l in enumerate(order)}
    speakers = {}
    for k, l in enumerate(order):
        idx = [i for i, x in enumerate(labels) if x == l]
        longest = max(idx, key=lambda i: sents[i]["end"] - sents[i]["start"])
        name, score = None, -1.0
        speakers[str(k)] = {"label": name or f"说话人{k + 1}", "matched": name,
                            "score": round(score, 3),
                            "sample": [sents[longest]["start"], sents[longest]["end"]],
                            "sample_text": sents[longest]["text"]}


    title = meeting_dir.name
    try:
        title = json.loads((meeting_dir / "meeting.json").read_text(encoding="utf-8")).get("title") or title
    except (OSError, ValueError):
        pass
    result = {
        "meeting": title,
        "audio": MONO_NAME,
        "duration": len(audio) / SR,
        "language": language,
        "asr_model": engine,
        "speakers": speakers,
        "sentences": [{"spk": remap[l], "start": s["start"] / 1000, "end": s["end"] / 1000,
                       "text": s["text"]} for s, l in zip(sents, labels)],
    }
    (meeting_dir / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2),
                                             encoding="utf-8")
    keep = [m for m in load_marks(meeting_dir) if m.get("kind") in ("手动", "闪念")]
    save_marks(meeting_dir, keep + suggest_marks(result["sentences"]))
    write_outputs(meeting_dir)
    progress("精校完成")
    return result


def paragraphs(result):
    """把连续同一说话人的句子合并成段落（有译文时一起合并）。"""
    out = []
    for s in result["sentences"]:
        label = result["speakers"].get(s["spk"], {}).get("label", s["spk"])
        if out and out[-1]["speaker"] == label and len(out[-1]["text"]) < PARA_CHARS:
            out[-1]["text"] = join(out[-1]["text"], s["text"])
            out[-1]["zh"] += s.get("zh", "")
            out[-1]["end"] = s["end"]
        else:
            out.append({"speaker": label, "start": s["start"], "end": s["end"], "text": s["text"], "zh": s.get("zh", "")})
    return out


def _minutes_sections(m):
    def todo(x):
        extra = " · ".join(v for v in (x["owner"], x["due"]) if v)
        return f"[ ] {x['task']}" + (f"（{extra}）" if extra else "")
    return [(t, items, f) for t, items, f in (
        ("要点", m.get("key_points", []), lambda x: x["text"]),
        ("金句", m.get("quotes", []), lambda x: f"“{x['text']}”"),
        ("议题", m.get("topics", []), lambda x: f"**{x['title']}**：{x['summary']}"),
        ("决定", m.get("decisions", []), lambda x: x["text"]),
        ("待办", m.get("todos", []), todo),
        ("待解决的问题", m.get("issues", []), lambda x: x["text"]),
    ) if items]


def write_outputs(meeting_dir):
    meeting_dir = Path(meeting_dir)
    result = json.loads((meeting_dir / "result.json").read_text(encoding="utf-8"))
    paras = paragraphs(result)
    labels = list(dict.fromkeys(p["speaker"] for p in paras))
    title = result["meeting"]

    md = [f"# {title}", "", f"- 时长：{fmt_time(result['duration'])}",
          f"- 发言人：{'、'.join(labels)}"]
    mt = meeting_dir / "meeting.json"
    meta = json.loads(mt.read_text(encoding="utf-8")) if mt.exists() else {}
    if meta.get("category"):
        md.append(f"- 类型：{meta['category']}")
    if meta.get("tags"):
        md.append(f"- 标签：{'、'.join(meta['tags'])}")
    md.append("")
    mf = meeting_dir / "minutes.json"
    mins = json.loads(mf.read_text(encoding="utf-8"))["data"] if mf.exists() else None
    marks = [m for m in load_marks(meeting_dir) if m.get("status") == "on"]
    if mins:                       # 有纪要时，决定/待办/问题已写在纪要里，“重点”只列手动标的
        marks = [m for m in marks if m.get("source") != "ai"]
        md += ["## 会议纪要" if not mins.get("key_points") else "## 视频笔记", "", mins["summary"], ""]
        for section, items, line in _minutes_sections(mins):
            md += [f"### {section}", ""] + [f"- {line(x)} `{fmt_time(x['start_sec'])}`" for x in items] + [""]
        if not marks:
            md += ["## 全文", ""]
    if marks:
        md += ["## 重点", ""]
        md += [f"- `{fmt_time(m['start'])}` {'' if m['kind'] == '手动' else '【' + m['kind'] + '】'}{mark_text(m, result['sentences'])}"
               for m in marks]
        md += ["", "## 全文", ""]
    chaps = sorted((c for c in (mins or {}).get("chapters", []) if c.get("label")), key=lambda c: c.get("start_sec") or 0)
    ci = 0
    for p in paras:
        while ci < len(chaps) and (chaps[ci].get("start_sec") or 0) <= p["start"] + 1:   # 分段标题
            md += [f"### {chaps[ci]['label']} `{fmt_time(chaps[ci].get('start_sec') or 0)}`", ""]
            ci += 1
        md += [f"**{p['speaker']}** `{fmt_time(p['start'])}`", "", p["text"], ""]
        if p["zh"]:
            md += [f"> {p['zh']}", ""]
    (meeting_dir / "transcript.md").write_text("\n".join(md), encoding="utf-8")

    txt = [f"[{fmt_time(p['start'])}] {p['speaker']}：{p['text']}" + ("\n        " + p["zh"] if p["zh"] else "")
           for p in paras]
    (meeting_dir / "transcript.txt").write_text("\n".join(txt), encoding="utf-8")

    try:
        from docx import Document
        from docx.oxml.ns import qn
        from docx.shared import Pt, RGBColor
        doc = Document()
        style = doc.styles["Normal"]
        style.font.name = "微软雅黑"
        style.element.rPr.rFonts.set(qn("w:eastAsia"), "微软雅黑")
        style.font.size = Pt(11)
        doc.add_heading(title, level=1)
        doc.add_paragraph(f"时长：{fmt_time(result['duration'])}    发言人：{'、'.join(labels)}")
        if mins:
            doc.add_heading("会议纪要", level=2)
            from summary_format import write_word
            write_word(doc, mins["summary"])
            for title, items, line in _minutes_sections(mins):
                doc.add_heading(title, level=3)
                for x in items:
                    doc.add_paragraph(f"{fmt_time(x['start_sec'])}  {line(x)}", style="List Bullet")
        if marks:
            doc.add_heading("重点", level=2)
            for m in marks:
                doc.add_paragraph(f"{fmt_time(m['start'])}  {mark_text(m, result['sentences'])}", style="List Bullet")
            doc.add_heading("全文", level=2)
        for p in paras:
            para = doc.add_paragraph()
            r = para.add_run(p["speaker"])
            r.bold = True
            t = para.add_run(f"  {fmt_time(p['start'])}")
            t.font.color.rgb = RGBColor(0x88, 0x88, 0x88)
            t.font.size = Pt(9)
            doc.add_paragraph(p["text"])
            if p["zh"]:
                z = doc.add_paragraph().add_run(p["zh"])
                z.font.color.rgb = RGBColor(0x55, 0x55, 0x55)
        doc.save(str(meeting_dir / "transcript.docx"))
    except (PermissionError, ImportError):
        pass  # Word 正打开该文件时跳过


def load_result(meeting_dir):
    f = Path(meeting_dir) / "result.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.exists() else None


def name_speakers(meeting_dir, names, db, skip=()):
    """给发言人起名（同名即视为同一人），仅影响本场会议。

    names: {spk_id: 姓名}；skip: 不想命名的 spk_id 列表。
    """
    meeting_dir = Path(meeting_dir)
    result = load_result(meeting_dir)
    for spk, name in names.items():
        name = (name or "").strip()
        if not name or spk not in result["speakers"]:
            continue
        info = result["speakers"][spk]
        info["label"] = name
        info["named"] = True
        info.pop("skipped", None)

    for spk in skip:
        if spk in result["speakers"]:
            result["speakers"][spk]["skipped"] = True
    (meeting_dir / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2),
                                             encoding="utf-8")
    write_outputs(meeting_dir)
    return result


# ---------------------------------------------------------------- 重点
MARK_RULES = [   # (类别, 正则)。规则只是“建议”，由用户采纳或忽略
    ("决定", r"(最终决定|一致同意|我们决定|会议决定|确定采用|决定采用|就这么定|那就按|结论是|就用这个方案)"),
    ("待办", r"((负责|跟进|下一步|待办)([^。！？\n]{0,16})(完成|给到|发给|交付|提交|处理|跟进|安排|截止|弄好|搞定)|你来(做|弄|跟|负责|处理)|我来(做|弄|跟|负责|处理)|安排一下|截止|之前(完成|给到|发给|弄好|搞定)|deadline|DDL|ddl|"
             r"(明天|后天|下周[一二三四五六日天]?|周[一二三四五六日天]|月底|这周)之?前?(要|把|给|发|交|完成|弄好|搞定|出))"),
    ("问题", r"(主要风险是|目前卡在|仍然缺少|仍未解决|导致.{2,16}(无法|延期)|无法按期交付)"),
]


def suggest_marks(sentences):
    out = []
    for s in sentences:
        t = s["text"].strip()
        if len(t) < 8 or t.endswith(("？", "?", "吗", "吗。")):
            continue
        for kind, pat in MARK_RULES:
            if re.search(pat, t):
                out.append({"start": round(s["start"], 2), "end": round(s["end"], 2), "kind": kind,
                            "text": t, "status": "suggested"})
                break
    return out


def load_marks(meeting_dir):
    f = Path(meeting_dir) / "marks.json"
    try:
        return json.loads(f.read_text(encoding="utf-8")) if f.exists() else []
    except ValueError:
        return []


def save_marks(meeting_dir, marks):
    marks = sorted(marks, key=lambda m: m["start"])
    for i, m in enumerate(marks):
        m["id"] = i
    (Path(meeting_dir) / "marks.json").write_text(json.dumps(marks, ensure_ascii=False, indent=2), encoding="utf-8")
    return marks


def mark_text(m, sentences):
    """录音时按的“标记重点”只有时间：取按键前后那几句话当作内容。"""
    if m.get("text"):
        return m["text"]
    near = [s["text"] for s in sentences if s["end"] >= m["start"] - 6 and s["start"] <= m["start"] + 2]
    return "".join(near)[:120] or "（这段没有识别到文字）"
