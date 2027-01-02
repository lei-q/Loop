"""Single-user meeting service. The desktop host communicates via private pipes."""
import reading
from errors import MeetingError

class Anonymous:
    def match(self, _):
        return None, -1.0

class Updates:
    revision = 0
    def emit(self, event):
        if event["type"] not in ("partial", "final", "merge", "live_tr", "mark"):
            self.revision += 1

hub = Updates()
chat_busy = set()

def active_provider():
    return {"id":"loop","protocol":"loop","model":"chat","name":"LOOP"}

def public_state():
    current = public_rec()
    if current:
        current["levels"] = rec.recorder.levels
    return {**state, "recording": current, "jobs": public_jobs(), "revision": hub.revision,
            "ai": dict(ai_jobs)}

import datetime as dt
import json
import os
import queue
import re
import shutil
import hashlib
import sys
import threading
import time
import traceback
from contextlib import contextmanager
import meeting_catalog
from config import FAVORITES_DIR, meeting_path, VERSION, FOREIGN, HOTWORDS_FILE, LANGUAGES, RECORDINGS_DIR, ROOT, load_settings
from offline_text import PARA_CHARS, join
state = {"models": "idle", "error": None, "device": None, "version": VERSION, "platform": sys.platform}
db = None                       # session labels only
rec = None                      # 当前录音 Session
jobs = []                       # 精校任务（最近 30 个）
job_q = queue.Queue()
lock = threading.RLock()


class Session:
    def __init__(self, mid, title):
        self.id, self.title = mid, title
        self.finals = []
        self.marks = []
        self.partial = None
        self.started = time.time()
        self.recorder = self.live = self.tr = self.screen = None


# ================================================================ 工具
def all_meeting_dirs():
    ds = [p for base in (RECORDINGS_DIR, FAVORITES_DIR) for p in base.iterdir() if p.is_dir()]
    return sorted(ds, key=lambda p: p.name, reverse=True)


def mdir(mid):
    d = meeting_path(mid).resolve()
    if d.parent not in (RECORDINGS_DIR.resolve(), FAVORITES_DIR.resolve()) or not d.is_dir():
        raise MeetingError(404, "会议不存在")
    return d


def read_meta(d):
    f = d / "meeting.json"
    meta = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    if "title" not in meta:
        m = re.match(r"\d{4}-\d{2}-\d{2}_\d{4,6}_(.*)", d.name)
        meta["title"] = m.group(1) if m else d.name
    if "created" not in meta:
        m = re.match(r"(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})", d.name)
        meta["created"] = (f"{m[1]}-{m[2]}-{m[3]}T{m[4]}:{m[5]}:00" if m else
                           dt.datetime.fromtimestamp(d.stat().st_mtime).isoformat(timespec="seconds"))
    return meta


meta_lock = threading.RLock()


def write_meta(d, **kw):
    with meta_lock:
        meta = read_meta(d)
        meta.update(kw)
        if meta.get("projects") is None:
            meta.pop("projects", None)
        draft = d / "meeting.json.tmp"
        draft.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        draft.replace(d / "meeting.json")
        return meta


def safe_name(s, default="会议"):
    s = "".join(c for c in (s or "").strip() if c not in '\\/:*?"<>|\r\n\t')
    return s[:60] or default


def new_meeting_dir(title):
    base = f"{dt.datetime.now():%Y-%m-%d_%H%M%S}_{safe_name(title)}".rstrip(". ")
    d, k = RECORDINGS_DIR / base, 2
    while d.exists() or (FAVORITES_DIR / d.name).exists():
        d, k = RECORDINGS_DIR / f"{base}-{k}", k + 1
    d.mkdir(parents=True)
    return d


def load_result(d):
    f = d / "result.json"
    try:
        return json.loads(f.read_text(encoding="utf-8")) if f.exists() else None
    except ValueError:
        return None


def kind_of(meta):
    return meta.get("kind") or ("video" if meta.get("source") == "video" else "meeting")


def needs_naming(result):
    used = {x["spk"] for x in result["sentences"]}
    return [s for s, i in result["speakers"].items()
            if s in used and not i.get("matched") and not i.get("named") and not i.get("skipped")]


def job_for(mid):
    for j in reversed(jobs):
        if j["id"] == mid:
            return j
    return None


def meeting_summary(d, events=None):
    meta = read_meta(d)
    result = load_result(d)
    j = job_for(d.name)
    if rec and rec.id == d.name:
        status = "recording"
    elif j and j["status"] in ("queued", "running", "downloading"):
        status = "processing"
    elif result is not None:
        status = "done"
    elif meta.get("error"):
        status = "failed"
    else:
        status = "unprocessed"
    people = len({i["label"] for i in result["speakers"].values()}) if result else 0
    return {
        "id": d.name, "title": meta["title"], "created": meta["created"],
        "source": meta.get("source", "record"), "site": meta.get("site", ""),
        "duration": (result or {}).get("duration") or meta.get("duration"),
        "status": status, "stage": j["stage"] if j and status == "processing" else None,
        "archived": bool(meta.get("archived")) or (d / "archive.json").exists(),
        "needs": len(needs_naming(result)) if result and kind_of(meta) == "meeting" else 0, "people": people,
        "kind": kind_of(meta), "screen": bool(meta.get("video_map")), "favorite": d.parent == FAVORITES_DIR, "event": meta.get("event_id", ""),
        "tags": meta.get("tags", []), "category": meta.get("category", ""),
        **(meeting_catalog.classify(meta, result, events) if kind_of(meta) == "meeting" else {}),
    }


def list_meetings(q="", kind=""):
    q = q.strip().lower()
    events = meeting_catalog.calendar_index() if kind != "video" else {}
    out = []
    for d in all_meeting_dirs():
        try:
            s = meeting_summary(d, events)
        except Exception:  # noqa: BLE001
            continue
        if kind and s["kind"] != kind:
            continue
        if q:
            meta = read_meta(d)
            hay = " ".join([s["title"], s["category"], *s["tags"], meta.get("summary", ""),
                            *s.get("projects", []), *s.get("participants", []), s.get("annotation", "")]).lower()
            for f in ("transcript.txt", "live.md"):
                if q in hay:
                    break
                if (d / f).exists():
                    hay += (d / f).read_text(encoding="utf-8", errors="ignore").lower()
            if q not in hay:
                continue
        out.append(s)
    return sorted(out, key=lambda m: m["created"], reverse=True)


# ================================================================ 后台：模型 & 精校队列
def preload():
    global db
    try:
        import models
        db = Anonymous()
        # 实时字幕只依赖 VAD 和实时识别模型。声纹、标点和离线整理模型
        # 体积较大，延后到后台加载，避免启动窗口长时间停在“加载中”。
        models.vad(); models.live_asr()
        state.update(models="ready", device="GPU" if "cuda" in models.DEVICE else "CPU")
        hub.emit({"type": "state", "state": public_state()})

        def warm_secondary():
            try:
                models.spk()
            except Exception:
                # 声纹识别失败不应阻塞录音和实时转写，使用未命名发言人继续。
                pass

        threading.Thread(target=warm_secondary, name="warm-secondary-models", daemon=True).start()
    except Exception:  # noqa: BLE001
        state.update(models="error", error=traceback.format_exc())
    hub.emit({"type": "state", "state": public_state()})


def enqueue(mid, audio):
    with lock:
        j = {"id": mid, "title": read_meta(meeting_path(mid))["title"], "audio": str(audio),
             "status": "queued", "stage": "排队中"}
        jobs.append(j)
        jobs[:] = [x for x in jobs[:-30] if x["status"] in ("queued", "running")] + jobs[-30:]
    job_q.put(j)
    hub.emit({"type": "jobs", "jobs": public_jobs()})


def worker():
    """精校队列：每个任务在独立子进程里跑（见 offline_worker.py）。"""
    import subprocess
    import sys
    while True:
        j = job_q.get()
        d = meeting_path(j["id"])
        if not d.exists():
            j["status"] = "error"
            continue
        j.update(status="running", stage="开始精校")
        hub.emit({"type": "jobs", "jobs": public_jobs()})
        meta = read_meta(d)
        n = meta.get("num_speakers")
        lang = meta.get("language") or load_settings()["language"]
        import asr_models
        asr_model = asr_models.selected()
        err = None
        # 这台机器 CPU 偶发不稳定：子进程崩了就自动重试，最多 3 次
        for attempt in range(1, 4):
            err = None
            try:
                with open(d / "offline.log", "a" if attempt > 1 else "w", encoding="utf-8") as log:
                    p = subprocess.Popen(
                        [sys.executable, str(ROOT / "offline_worker.py"), j["audio"], str(d), str(n or ""), lang, asr_model],
                        cwd=str(ROOT), stdout=subprocess.PIPE, stderr=log, text=True, encoding="utf-8",
                        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    for line in p.stdout:
                        try:
                            msg = json.loads(line)
                        except ValueError:
                            continue
                        if "stage" in msg:
                            j["stage"] = msg["stage"] + (f"（第 {attempt} 次尝试）" if attempt > 1 else "")
                            hub.emit({"type": "jobs", "jobs": public_jobs()})
                        elif "error" in msg:
                            err = msg["error"]
                    code = p.wait()
                if code != 0 and not err:
                    err = f"整理程序意外退出（代码 0x{code & 0xFFFFFFFF:08X}）"
            except Exception as e:  # noqa: BLE001
                err = str(e)
            if not err:
                break
            j["stage"] = f"出错了，正在重试（{attempt}/3）"
            hub.emit({"type": "jobs", "jobs": public_jobs()})
        result = load_result(d) if not err else None
        if result:
            write_meta(d, duration=result["duration"], error=None, language=result.get("language") or lang)
            j.update(status="done", stage="完成")
            hub.emit({"type": "meeting_done", "id": j["id"], "title": j["title"],
                      "needs": len(needs_naming(result)) if kind_of(read_meta(d)) == "meeting" else 0})
            st = load_settings()
            foreign = result.get("language") in FOREIGN
            do_tr = foreign and st.get("ai_translate", True)
            if st.get("enabled") and (st.get("ai_auto") or st.get("ai_proofread") or do_tr):
                run_ai(j["id"], do_proofread=st.get("ai_proofread", True) and not foreign,
                       do_minutes=st.get("ai_auto", True), do_translate=do_tr)
        else:
            err = err or "没有生成结果"
            write_meta(d, error=err)
            j.update(status="error", stage=f"失败：{err}")
        hub.emit({"type": "jobs", "jobs": public_jobs()})
        hub.emit({"type": "meetings"})


def public_jobs():
    return [{k: v for k, v in j.items() if k != "audio"} for j in jobs]


def public_rec():
    if not rec:
        return None
    return {"id": rec.id, "title": rec.title, "elapsed": rec.recorder.elapsed if rec.recorder else 0,
            "finals": rec.finals, "partial": rec.partial, "marks": rec.marks, "captions": bool(rec.live),
            "paused": bool(rec.recorder and rec.recorder.paused), "screen": bool(rec.screen)}


def devices():
    from audio_capture import list_devices
    mics, loops, dmic, dloop = list_devices()
    return {
        "mics": [{"index": d["index"], "name": d["name"]} for d in mics],
        "loops": [{"index": d["index"], "name": d["name"].replace(" [Loopback]", "")} for d in loops],
        "default_mic": dmic, "default_loop": dloop,
    }


def record_start(body: dict):
    global rec
    from audio_capture import Recorder
    with lock:
        if rec:
            raise MeetingError(409, "已经在录音了")
        mic, sysd = body.get("mic"), body.get("sys")
        if mic is None and sysd is None:
            raise MeetingError(400, "至少选择一个声音来源")
        title = safe_name(body.get("title"), "未命名会议")
        d = new_meeting_dir(title)
        n = body.get("num_speakers")
        lang = body.get("language") if body.get("language") in LANGUAGES else load_settings()["language"]
        write_meta(d, title=title, created=dt.datetime.now().isoformat(timespec="seconds"),
                   source="record", num_speakers=int(n) if n else None, language=lang)
        s = Session(d.name, title)

        def on_partial(p):
            s.partial = p
            hub.emit({"type": "partial", "id": s.id, "partial": p})

        captions = state["models"] == "ready" and db is not None
        tr_on = captions and bool(body.get("translate")) and lang in FOREIGN and active_provider()
        if tr_on:
            import translate

            def on_tr(i, zh):
                if zh is None:
                    hub.emit({"type": "live_tr", "id": s.id, "i": i, "error": s.tr.error})
                    return
                if i < len(s.finals):
                    s.finals[i]["zh"] = zh
                hub.emit({"type": "live_tr", "id": s.id, "i": i, "zh": zh})
            s.tr = translate.LiveTranslator(active_provider(), lang, on_tr, meeting=d.name)

        def on_final(seg):
            seg["i"] = len(s.finals)
            s.finals.append(seg)
            if s.tr:
                s.tr.add(seg["i"], seg["text"])
            s.partial = None
            mm, ss = divmod(int(seg["start"]), 60)
            with open(d / "live.md", "a", encoding="utf-8") as f:
                f.write(f"[{mm:02d}:{ss:02d}] {seg['speaker']}：{seg['text']}\n\n")
            hub.emit({"type": "final", "id": s.id, "final": seg})

        def on_merge(old, new):
            for f in s.finals:
                if f["speaker"] == old:
                    f["speaker"] = new
            with open(d / "live.md", "w", encoding="utf-8") as fh:
                for f in s.finals:
                    mm, ss = divmod(int(f["start"]), 60)
                    fh.write(f"[{mm:02d}:{ss:02d}] {f['speaker']}：{f['text']}\n\n")
            hub.emit({"type": "merge", "id": s.id, "from": old, "to": new})

        if captions:
            from live_asr import LiveTranscriber
            s.live = LiveTranscriber(db, on_partial, on_final, language=LANGUAGES[lang][0],
                                     max_speakers=int(n) if n else None, on_merge=on_merge)
        s.recorder = Recorder(d / "audio.wav", mic, sysd, on_audio=s.live.feed if s.live else None)
        try:
            if body.get("screen") is not None:
                import screen
                mons = screen.monitors()
                if not mons:
                    raise RuntimeError("这台电脑上暂时不能录屏（macOS 版还不支持）")
                mon = next((m for m in mons if m["index"] == int(body["screen"])), mons[0])
                rg = body.get("region") or {}
                if all(isinstance(rg.get(k), int) for k in ("x", "y", "w", "h")) and rg["w"] >= 64 and rg["h"] >= 64:
                    mon = {**rg, "name": f"自选区域（{rg['w']}×{rg['h']}）"}
                s.screen = screen.ScreenRecorder(d / "video.mp4", mon)
                s.screen.start()                  # 先让录屏跑起来，再开始录音，好对齐时间
            s.recorder.start()
            if s.screen:
                s.screen.anchor(0)
                write_meta(d, video_map=s.screen.anchors, screen_name=mon["name"])
        except Exception as e:  # noqa: BLE001
            if s.live:
                s.live.close()
            if s.tr:
                s.tr.close()
            if s.screen:
                s.screen.stop()
            try:
                s.recorder.stop()
            except Exception:  # noqa: BLE001
                pass
            shutil.rmtree(d, ignore_errors=True)
            raise MeetingError(500, f"无法开始录音：{e}")
        rec = s
    hub.emit({"type": "state", "state": public_state()})
    hub.emit({"type": "meetings"})
    return {"id": s.id}


def stop_recording():
    global rec
    with lock:
        s, rec = rec, None
    if not s:
        return None
    s.recorder.stop()
    write_meta(meeting_path(s.id), duration=s.recorder.elapsed)
    if s.screen:
        threading.Thread(target=s.screen.stop, daemon=True).start()

    def finish():
        if s.live:
            s.live.close()
        if s.tr:
            s.tr.close()
            time.sleep(3)          # 等最后几句翻译回来，再写进实时字幕记录
            with open(meeting_path(s.id) / "live.md", "w", encoding="utf-8") as fh:
                for x in s.finals:
                    mm, ss = divmod(int(x["start"]), 60)
                    fh.write(f"[{mm:02d}:{ss:02d}] {x['speaker']}：{x['text']}\n" + (f"> {x['zh']}\n" if x.get("zh") else "") + "\n")
        enqueue(s.id, meeting_path(s.id) / "audio.wav")

    threading.Thread(target=finish, daemon=True).start()
    return s


def record_stop():
    s = stop_recording()
    if not s:
        raise MeetingError(409, "当前没有在录音")
    hub.emit({"type": "state", "state": public_state()})
    hub.emit({"type": "meetings"})
    return {"id": s.id}


def record_mark():
    """录音中按“标记重点”：记下前 5 秒到现在这一段。"""
    import offline
    s = rec
    if not s:
        raise MeetingError(409, "当前没有在录音")
    t = s.recorder.elapsed
    m = {"start": round(max(0.0, t - 5), 2), "end": round(t, 2), "kind": "手动", "status": "on", "text": ""}
    s.marks.append(m)
    offline.save_marks(meeting_path(s.id), [dict(x) for x in s.marks])
    hub.emit({"type": "mark", "id": s.id, "mark": m})
    return m


def record_flash(body: dict):
    """会议闪念：开会时临时想到的问题、想补充的话，记在这个时间点上。"""
    import offline
    s = rec
    if not s:
        raise MeetingError(409, "当前没有在录音")
    text = (body.get("text") or "").strip()[:500]
    if not text:
        raise MeetingError(400, "写点什么再记")
    t = s.recorder.elapsed
    if "line" in body:
        index = body["line"]
        if body.get("mid") != s.id or type(index) is not int or not 0 <= index < len(s.finals):
            raise MeetingError(409, "会议或原话已变更，未保存闪念")
        t = s.finals[index]["start"]
    m = {"start": round(t, 2), "end": round(t + 1, 2), "kind": "闪念", "status": "on", "text": text,
         "source": "user"}
    s.marks.append(m)
    offline.save_marks(meeting_path(s.id), [dict(x) for x in s.marks])
    hub.emit({"type": "mark", "id": s.id, "mark": m})
    return m


def record_pause(body: dict):
    s = rec
    if not s:
        raise MeetingError(409, "当前没有在录音")
    was = s.recorder.paused
    s.recorder.paused = bool(body.get("paused"))
    if s.screen and was and not s.recorder.paused:      # 继续：录屏一直在录，记一个新的对齐点
        s.screen.anchor(s.recorder.elapsed)
        write_meta(meeting_path(s.id), video_map=s.screen.anchors)
    hub.emit({"type": "state", "state": public_state()})
    return {"paused": s.recorder.paused}


def file_digest(stream):
    digest = hashlib.sha256()
    while block := stream.read(1024 * 1024):
        digest.update(block)
    return digest.hexdigest()


def meeting(mid: str):
    d = mdir(mid)
    s = meeting_summary(d)
    result = load_result(d)
    meta0 = read_meta(d)
    vid = video_file(d)
    out = {**s, "people": [], "paragraphs": [], "segments": [], "naming": [], "marks": [], "minutes": None,
           "video": bool(vid), "video_url": meta0.get("video_url", ""), "uploader": meta0.get("uploader", ""),
           "error": meta0.get("error") or "",
           "download": job_for(mid)["stage"] if job_for(mid) and job_for(mid)["status"] == "downloading" else "",
           "chapters": [], "chat": [], "usage": None, "title_before": "",
           "ai": {"status": "none", "error": ""},
           "markdown": "", "plain": "", "live": ""}
    if (d / "live.md").exists():
        out["live"] = (d / "live.md").read_text(encoding="utf-8", errors="ignore")
    out["vmap"] = meta0.get("video_map", [])
    if not result:
        return out
    # 以“姓名”聚合发言人（起了同一个名字即同一人）
    labels, dur = [], {}
    for sent in result["sentences"]:
        lab = result["speakers"][sent["spk"]]["label"]
        if lab not in labels:
            labels.append(lab)
        dur[lab] = dur.get(lab, 0) + sent["end"] - sent["start"]
    total = sum(dur.values()) or 1
    pending = set(needs_naming(result))
    for lab in labels:
        spks = [k for k, i in result["speakers"].items() if i["label"] == lab]
        known = any(result["speakers"][k].get("matched") or result["speakers"][k].get("named") for k in spks)
        out["people"].append({"label": lab, "minutes": round(dur[lab] / 60, 1),
                              "share": round(dur[lab] / total, 3), "known": known,
                              "pending": any(k in pending for k in spks), "spks": spks})
    idx = {lab: i for i, lab in enumerate(labels)}
    for si, sent in enumerate(result["sentences"]):
        p = idx[result["speakers"][sent["spk"]]["label"]]
        out["segments"].append([p, round(sent["start"], 2), round(sent["end"], 2)])
        paras = out["paragraphs"]
        orig = sent.get("orig", sent["text"])
        if paras and paras[-1]["p"] == p and len(paras[-1]["text"]) < PARA_CHARS:
            paras[-1]["text"] = join(paras[-1]["text"], sent["text"])
            paras[-1]["orig"] = join(paras[-1]["orig"], orig)
            paras[-1]["zh"] += sent.get("zh", "")
            paras[-1]["fixed"] = paras[-1]["fixed"] or "orig" in sent
            paras[-1]["last"] = si
            paras[-1]["edited"] |= bool(sent.get("edited"))
            paras[-1]["end"] = sent["end"]
        else:
            paras.append({"p": p, "start": sent["start"], "end": sent["end"], "text": sent["text"],
                          "orig": orig, "fixed": "orig" in sent, "zh": sent.get("zh", ""),
                          "first": si, "last": si, "edited": bool(sent.get("edited"))})
    out["kind"] = kind_of(meta0)
    out["vmap"] = meta0.get("video_map") or []
    if out["kind"] == "video":
        pending = set()
        for p_ in out["people"]:
            p_["pending"] = False
    for k in result["speakers"]:
        if k in pending:
            i = result["speakers"][k]
            out["naming"].append({"spk": k, "label": i["label"], "p": idx.get(i["label"], 0),
                                  "minutes": round(sum(x["end"] - x["start"] for x in result["sentences"]
                                                       if x["spk"] == k) / 60, 1),
                                  "sample": i.get("sample"), "sample_text": i.get("sample_text", "")})
    import offline
    mins = d / "minutes.json"
    out["minutes"] = json.loads(mins.read_text(encoding="utf-8")) if mins.exists() else None
    if out["minutes"]:

        import minutes
        version = out["minutes"].get("source")
        out["minutes_stale"] = bool(version and version != minutes.source_id(result))
        analyzed = out["minutes"].get("analysis_source") or version
        out["analysis_stale"] = bool(analyzed and analyzed != minutes.source_id(result))
        out["minutes_revision"] = minutes.revision_id(out["minutes"])
        out["task_state"] = reading.progress(d, out["minutes"]["data"].get("todos", []))

    with ai_job_lock:
        current_ai = dict(ai_jobs.get(mid) or {})
    out["ai"] = current_ai or {"status": "done" if out["minutes"] else "none", "stage": "", "error": ""}
    out["proofread"] = result.get("proofread")
    import proofread
    out["correction_examples"] = len(proofread.examples(result["sentences"]))
    import minutes as _m
    meta = read_meta(d)
    out["chapters"] = _m.chapters(out["minutes"])
    out["title_before"] = meta.get("title_before", "") if meta.get("title_by") == "ai" else ""
    out["chat"] = _m.load_chat(d).get("turns", [])

    out["language"] = result.get("language") or meta.get("language", "")
    out["foreign"] = out["language"] in FOREIGN
    out["translated"] = result.get("translated")
    out["subs"] = [[round(x["start"], 2), round(x["end"], 2), x["text"], x.get("zh", "")] for x in result["sentences"]]
    if not (d / "marks.json").exists():      # 旧会议第一次打开：补上建议重点
        offline.save_marks(d, offline.suggest_marks(result["sentences"]))
    stored_marks = offline.load_marks(d)
    # 历史版本把每条纪要都算作重点，并把一句建议延长到后面几句。
    # 复用已有 id，采纳、忽略和手动标注仍对应原记录。
    important = {(m["kind"], m["start"], m["text"]) for m in _m.to_marks(out["minutes"])} if out["minutes"] else None
    suggestions = {(m["kind"], m["start"]): m for m in offline.suggest_marks(result["sentences"])} if any(
        m.get("status") == "suggested" for m in stored_marks) else {}
    out["marks"] = []
    for mark in stored_marks:
        if mark.get("status") == "dismissed":
            continue
        if mark.get("source") == "ai" and important is not None and (mark["kind"], mark["start"], mark["text"]) not in important:
            continue
        if mark.get("status") == "suggested" and not mark.get("source"):
            suggestion = suggestions.get((mark["kind"], mark["start"]))
            if not suggestion:
                continue
            mark = {**mark, **suggestion}
        out["marks"].append({**mark, "text": offline.mark_text(mark, result["sentences"])})
    for name, key in (("transcript.md", "markdown"), ("transcript.txt", "plain")):
        if (d / name).exists():
            out[key] = (d / name).read_text(encoding="utf-8")
    return out


def set_speakers(mid: str, body: dict):
    import offline
    d = mdir(mid)
    if load_result(d) is None:
        raise MeetingError(409, "这场会议还没精校完")
    import proofread
    with proofread.result_lock:
        offline.name_speakers(d, body.get("names", {}), db, body.get("skip", []))
    hub.emit({"type": "meetings"})
    return meeting(mid)


def rename_meeting(mid: str, body: dict):
    import offline
    d = mdir(mid)
    title = safe_name(body.get("title"), "")
    if not title:
        raise MeetingError(400, "会议名称不能为空")
    write_meta(d, title=title, title_by="user", title_before="")
    res = load_result(d)
    if res:
        res["meeting"] = title
        (d / "result.json").write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
        offline.write_outputs(d)
    hub.emit({"type": "meetings"})
    return {"ok": True}


def reprocess(mid: str):
    d = mdir(mid)
    audio = next((d / n for n in ("audio.wav",) if (d / n).exists()), None) or next(d.glob("source.*"), None)         or video_file(d)
    if not audio:
        raise MeetingError(404, "找不到这场会议的录音文件")
    write_meta(d, error=None)
    enqueue(mid, audio)
    hub.emit({"type": "meetings"})
    return {"ok": True}


def delete_meeting(mid: str):
    d = mdir(mid)
    if rec and rec.id == mid:
        raise MeetingError(409, "正在录音的会议不能删除")
    j = job_for(mid)
    if j and j["status"] in ("queued", "running"):
        raise MeetingError(409, "正在精校的会议不能删除")
    def _retry(func, path, _exc):
        os.chmod(path, 0o666)
        func(path)
    try:
        shutil.rmtree(d, onexc=_retry) if sys.version_info >= (3, 12) else shutil.rmtree(d, onerror=_retry)
    except OSError as e:
        raise MeetingError(409, f"有文件正被别的程序占用，没删干净：{e.filename or e}。关掉占用它的程序后再试")
    ai_jobs.pop(mid, None)
    hub.emit({"type": "meetings"})
    return {"ok": True}


def reassign(mid: str, body: dict):
    """把一段话改成另一个人说的（只改这段，不动声纹库）。"""
    import offline
    d = mdir(mid)
    res = load_result(d)
    if res is None:
        raise MeetingError(409, "这场会议还没整理完")
    label = safe_name(body.get("label"), "")
    if not label:
        raise MeetingError(400, "名字不能为空")
    start, end = float(body["start"]), float(body["end"])
    spk = next((k for k, i in res["speakers"].items() if i["label"] == label), None)
    if spk is None:
        spk = str(max([int(k) for k in res["speakers"] if k.isdigit()] + [-1]) + 1)
        res["speakers"][spk] = {"label": label, "matched": None, "score": None, "named": True,
                                "sample": [start * 1000, end * 1000], "sample_text": ""}
    hit = 0
    for sent in res["sentences"]:
        if sent["start"] >= start - 0.01 and sent["end"] <= end + 0.01:
            sent["spk"] = spk
            hit += 1
    if not hit:
        raise MeetingError(404, "没找到这段话")
    (d / "result.json").write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    offline.write_outputs(d)
    hub.emit({"type": "meetings"})
    return meeting(mid)


def edit_marks(mid: str, body: dict):
    """重点：add（标记一段）/ accept（采纳建议）/ dismiss（忽略建议）/ remove（取消）。"""
    import offline
    d = mdir(mid)
    marks = offline.load_marks(d)
    act = body.get("action")
    if act == "add":
        kind = "闪念" if body.get("kind") == "闪念" else "手动"
        marks.append({"start": float(body["start"]), "end": float(body["end"]), "kind": kind,
                      "status": "on", "text": (body.get("text") or "")[:500]})
    elif act == "edit":
        m = next((x for x in marks if x.get("id") == body.get("id")), None)
        if not m:
            raise MeetingError(404, "没找到这条")
        m["text"] = (body.get("text") or "")[:500]
    else:
        m = next((x for x in marks if x.get("id") == body.get("id")), None)
        if not m:
            raise MeetingError(404, "没找到这个重点")
        if act == "accept":
            m["status"] = "on"
        elif act == "dismiss":
            m["status"] = "dismissed"
        elif act == "remove":
            marks.remove(m)
        else:
            raise MeetingError(400, "不支持的操作")
    offline.save_marks(d, marks)
    if load_result(d):
        offline.write_outputs(d)
    return meeting(mid)


def edit_text(mid: str, body: dict):
    import proofread
    with lock, proofread.result_lock:
        if _busy(mid):
            raise MeetingError(409, "正在处理这场会议，完成后再保存修改")
        return _edit_text(mid, body)


def _edit_text(mid, body):
    import offline
    import proofread
    d = mdir(mid)
    res = load_result(d)
    if res is None:
        raise MeetingError(409, "这场会议还没整理完")
    if "edits" in body:
        if not isinstance(body["edits"], list):
            raise MeetingError(400, "请提交逐句修改")
        for row in body["edits"]:
            if not isinstance(row, dict) or type(row.get("index")) is not int or not isinstance(row.get("text"), str):
                raise MeetingError(400, "句子修改无效")
            i = row["index"]
            if not 0 <= i < len(res["sentences"]):
                raise MeetingError(409, "文字稿已更新，请重新打开这一段")
            s = res["sentences"][i]
            if [round(s[k], 2) for k in ("start", "end")] != [row.get("start"), row.get("end")]:
                raise MeetingError(409, "句子时间已改变，请重新打开这一段")
            text = row["text"].strip()
            if text == s["text"]:
                continue
            if s["text"] != row.get("before"):
                raise MeetingError(409, "这句话已有其他修改，请重新打开这一段")
            s.setdefault("orig", s["text"])
            s.setdefault("edit_before", s["text"])
            s.update(text=text, edited=True)
        proofread.write_result(d / "result.json", res)
        offline.write_outputs(d)
        hub.emit({"type": "meetings"})
        return meeting(mid)
    text = (body.get("text") or "").strip()
    start, end = float(body["start"]), float(body["end"])
    idx = [i for i, x in enumerate(res["sentences"]) if x["start"] >= start - 0.01 and x["end"] <= end + 0.01]
    if not idx:
        raise MeetingError(404, "没找到这段话")
    first = res["sentences"][idx[0]]
    keep = {**first, "end": res["sentences"][idx[-1]]["end"], "text": text, "edited": True}
    keep["orig"] = keep["edit_before"] = ""
    for i in idx:
        sent = res["sentences"][i]
        keep["orig"] = join(keep["orig"], sent.get("orig", sent["text"]))
        keep["edit_before"] = join(keep["edit_before"], sent.get("edit_before", sent["text"]))
    res["sentences"] = [x for i, x in enumerate(res["sentences"]) if i not in idx[1:]]
    res["sentences"][idx[0]] = keep
    if not text:
        res["sentences"].pop(idx[0])
    (d / "result.json").write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    offline.write_outputs(d)
    hub.emit({"type": "meetings"})
    return meeting(mid)


def asr_model_status():
    import asr_models
    return asr_models.state()


def download_asr_model():
    import asr_models
    return asr_models.start_download()


def set_asr_model(body: dict):
    import asr_models
    try:
        return asr_models.select(body.get("model"))
    except ValueError as exc:
        raise MeetingError(400, str(exc)) from exc
    except RuntimeError as exc:
        raise MeetingError(409, str(exc)) from exc


ai_jobs = {}            # 会议 id -> {"status": running|error|done, "stage": str, "error": str}
ai_job_lock = threading.RLock()
def ai_job_running(mid):
    with ai_job_lock:
        return ai_jobs.get(mid, {}).get("status") == "running"


def set_ai_job(mid, expected_run=None, **fields):
    with ai_job_lock:
        job = dict(ai_jobs.get(mid) or {})
        if expected_run is not None and job.get("run_id") != expected_run:
            return None
        job.update(fields)
        ai_jobs[mid] = job
        return dict(job)


def run_ai(mid, do_proofread=False, do_minutes=True, do_translate=False, feedback="", similar_words=False, retry_run=""):
    import llm
    import minutes
    import offline
    import proofread
    d = meeting_path(mid)
    p = active_provider()
    if not p or load_result(d) is None:
        return False
    title = read_meta(d)["title"]
    with ai_job_lock:
        previous = ai_jobs.get(mid, {})
        if retry_run:
            if (previous.get("run_id") != retry_run or previous.get("task") != "proofread"
                    or previous.get("status") not in ("running", "error")):
                return False
            similar_words = previous["similar_words"]
            do_minutes = previous["then_minutes"]
            do_translate = previous["then_translate"]
        elif ai_job_running(mid):
            return False
        now = time.time()
        run_id = f"{mid}:{time.time_ns()}"
        ai_jobs[mid] = {"status": "running", "task": "proofread" if do_proofread else "translate" if do_translate else "minutes",
                        "stage": "准备中", "error": "",
                        "started_at": now, "updated_at": now, "finished_at": None,
                        "run_id": run_id, "similar_words": similar_words,
                        "then_minutes": do_minutes, "then_translate": do_translate, "revising": bool(feedback)}

    class Superseded(Exception):
        pass

    @contextmanager
    def active_run():
        with ai_job_lock:
            if ai_jobs[mid]["run_id"] != run_id:
                raise Superseded()
            yield

    def stage(t, task=None):
        with active_run():
            job = ai_jobs[mid]
            job.update(stage=t, updated_at=time.time())
            if task:
                job["task"] = task
            hub.emit({"type": "minutes", "id": mid, **job})

    def work():
        msg = []
        proof_error = ""
        try:
            words = " ".join(get_hotwords()["words"])
            if do_proofread:
                stage("AI 校对文字稿")
                try:
                    n, _ = proofread.proofread(d, p, words, progress=stage, similar_words=similar_words,
                                               commit_guard=active_run)
                    with active_run():
                        offline.write_outputs(d)
                    msg.append(f"校对改了 {n} 处")
                except llm.LLMError as e:     # 校对失败不影响翻译和纪要
                    if not do_minutes and not do_translate:
                        raise
                    proof_error = str(e)
                    msg.append(f"校对没做成（{e}）")
            if do_translate:
                import translate
                stage("翻译成中文", "translate")
                n = translate.translate(d, p, words, progress=stage,
                                        on_batch=lambda items: hub.emit({"type": "translation", "id": mid, "items": items}))
                offline.write_outputs(d)
                msg.append(f"翻译了 {n} 句")
            if do_minutes:
                stage("按反馈修订纪要" if feedback else "生成纪要", "minutes")
                m = minutes.generate(d, p, words, feedback=feedback, progress=stage)
                marks = [x for x in offline.load_marks(d) if x.get("kind") in ("手动", "闪念")]
                offline.save_marks(d, marks + minutes.to_marks(m))
                renamed = apply_meeting_info(d, m["data"])
                offline.write_outputs(d)
                if m.get("incomplete"):
                    msg.append(f"已保存纪要，待补全：{m['incomplete']}")
                else:
                    msg.append(f"纪要生成好了，会议名改成了「{renamed}」" if renamed else "纪要生成好了")
            if proof_error:
                with active_run():
                    ai_jobs[mid].update(status="error", task="proofread", stage="", error=proof_error,
                                        then_minutes=False, then_translate=False, finished_at=time.time())
                    hub.emit({"type": "minutes", "id": mid, "status": "error", "error": proof_error})
            elif set_ai_job(mid, expected_run=run_id, status="done", stage="", error="", updated_at=time.time(), finished_at=time.time()):
                hub.emit({"type": "minutes", "id": mid, "status": "done", "title": title, "note": "，".join(msg),
                          "revised": bool(feedback)})
        except Superseded:
            return
        except Exception as e:  # noqa: BLE001
            err = str(e) if isinstance(e, llm.LLMError) else f"AI 处理失败：{e}"
            traceback.print_exc()
            if set_ai_job(mid, expected_run=run_id, status="error", stage="", error=err, updated_at=time.time(), finished_at=time.time()):
                hub.emit({"type": "minutes", "id": mid, "status": "error", "error": err})
        hub.emit({"type": "meetings"})

    threading.Thread(target=work, daemon=True).start()
    return True


def apply_meeting_info(d, data):
    """把纪要里的会议名、类型、标签写进会议信息。用户自己改过名的不动；返回新名字（没改名返回空）。"""
    meta = read_meta(d)
    upd = {"category": data.get("category", ""), "summary": (data.get("summary") or "")[:300]}
    if kind_of(meta) == "video":           # 视频保留原标题
        data = {**data, "title": ""}
        upd.pop("category")
    old_tags = meta.get("tags") or []
    upd["tags"] = old_tags + [t for t in data.get("tags", []) if t not in old_tags] if meta.get("tags_by") == "user" \
        else data.get("tags", [])
    new = safe_name(data.get("title"), "")
    renamed = ""
    if new and meta.get("title_by") != "user" and new != meta["title"]:
        upd.update(title=new, title_by="ai", title_before=meta.get("title_before") or meta["title"])
        res = load_result(d)
        if res:
            res["meeting"] = new
            (d / "result.json").write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
        renamed = new
    with meta_lock:
        if kind_of(meta) == "meeting":
            upd.update(auto_category=upd["category"], auto_projects=meeting_catalog.project_names(data.get("projects")))
            if read_meta(d).get("category_by") == "user":
                upd.pop("category")
        write_meta(d, **upd)
    return renamed


def edit_info(mid: str, body: dict):
    d = mdir(mid)
    upd = {}
    if "tags" in body:
        tags = []
        for t in body["tags"] or []:
            t = safe_name(str(t), "")[:12]
            if t and t not in tags:
                tags.append(t)
        upd.update(tags=tags[:12], tags_by="user")
    with meta_lock:
        meta = read_meta(d)
        if kind_of(meta) == "meeting":
            if body.get("archive") is True and rec and rec.id == mid:
                raise MeetingError(409, "请在录音结束后归档")
            upd.update(meeting_catalog.edits(body, meta))
        elif "category" in body:
            upd["category"] = safe_name(body["category"], "")[:12]
        write_meta(d, **upd)
    hub.emit({"type": "meetings"})
    return meeting(mid)


def revert_title(mid: str):
    import offline
    d = mdir(mid)
    meta = read_meta(d)
    if not meta.get("title_before"):
        raise MeetingError(409, "没有可以恢复的名字")
    old = meta["title_before"]
    write_meta(d, title=old, title_by="user", title_before="")
    res = load_result(d)
    if res:
        res["meeting"] = old
        (d / "result.json").write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
        offline.write_outputs(d)
    hub.emit({"type": "meetings"})
    return meeting(mid)


# ---------------- 录屏：显示器
def screens():
    import screen
    return screen.monitors()


def pick_region(body: dict):
    """在选中的屏幕上拖出录屏区域。会弹出一层半透明遮罩，选完自动关掉。"""
    import subprocess
    import screen
    mons = screen.monitors()
    if not mons:
        raise MeetingError(400, "这台电脑上暂时不能录屏")
    mon = next((m for m in mons if m["index"] == int(body.get("screen") or 0)), mons[0])
    try:
        r = subprocess.run([sys.executable, str(ROOT / "region_picker.py"), str(mon["x"]), str(mon["y"]), str(mon["w"]), str(mon["h"])],
                           capture_output=True, text=True, timeout=300)
        rg = json.loads((r.stdout or "{}").strip().splitlines()[-1] or "{}")
    except (subprocess.TimeoutExpired, ValueError, IndexError):
        rg = {}
    return {"region": rg or None}


# ---------------- 收藏、清理
def _busy(mid):
    j = job_for(mid)
    return (rec and rec.id == mid) or (j and j["status"] in ("queued", "running", "downloading")) or \
        ai_job_running(mid)


def set_favorite(mid: str, body: dict):
    """收藏：整个会议文件夹挪到 data/favorites，单独存放，清理时不会动。"""
    d = mdir(mid)
    on = bool(body.get("on"))
    if (d.parent == FAVORITES_DIR) == on:
        return meeting(mid)
    if _busy(mid):
        raise MeetingError(409, "这场会议正在录音或整理，等整理完再收藏")
    dst = (FAVORITES_DIR if on else RECORDINGS_DIR) / mid
    try:
        d.rename(dst)
    except OSError as e:
        raise MeetingError(409, f"挪不动文件夹（可能有文件正被打开，比如 Word 或播放器）：{e}") from e
    hub.emit({"type": "meetings"})
    return meeting(mid)


def minutes_history(mid: str):
    import minutes
    return [{"id": minutes.revision_id(m), "at": m.get("saved_at") or m.get("edited") or m.get("created"),
             "kind": m.get("revision_kind") or "原有纪要", "data": m["data"]}
            for m in minutes.revisions(mdir(mid))]


def edit_minutes(mid: str, body: dict):
    """手动改纪要：整份替换 data（摘要、各条内容可增删改），重新生成重点和导出文件。"""
    import minutes
    import offline
    d = mdir(mid)
    data = body.get("data")
    restore = body.get("restore")
    if not restore and not isinstance(data, dict):
        raise MeetingError(400, "纪要格式不对")
    with lock, ai_job_lock, minutes.revision_lock:
        if _busy(mid):
            raise MeetingError(409, "正在进行 AI 处理，请稍后再保存")
        m = minutes.load(d)
        if not m:
            raise MeetingError(409, "这场会议还没有纪要")
        if body.get("revision") and minutes.revision_id(m) != body["revision"]:
            raise MeetingError(409, "纪要已更新，请刷新后再操作")
        if restore:
            m = next((item for item in minutes.revisions(d)[1:] if minutes.revision_id(item) == restore), None)
            if not m:
                raise MeetingError(409, "该版本不可用，请刷新版本列表")
            m["revision_kind"] = "恢复历史版本"
        else:
            m["data"] = minutes.normalize({**m["data"], **data})
            m["revision_kind"] = "手动编辑"
        m["edited"] = dt.datetime.now().isoformat(timespec="seconds")
        marks = [x for x in offline.load_marks(d) if x.get("kind") in ("手动", "闪念")]
        marks += minutes.to_marks(m)
        minutes.save(d, m)
        offline.save_marks(d, marks)
        write_meta(d, summary=(m["data"].get("summary") or "")[:300])
        offline.write_outputs(d)
    return meeting(mid)

def video_file(d):
    for n in ("video.mp4", "video.webm", "video.mkv"):
        if (d / n).exists():
            return d / n
    return None

def chat(mid: str, body: dict):
    import llm
    import minutes
    d = mdir(mid)
    if load_result(d) is None:
        raise MeetingError(409, "这场会议还没整理完")
    p = active_provider()
    if not p:
        raise MeetingError(400, "还没有可用的 AI 模型，请先到设置里添加并填好 API Key")
    if mid in chat_busy:
        raise MeetingError(409, "上一个问题还在回答")
    chat_busy.add(mid)
    try:
        turn = minutes.ask(d, p, body.get("question", ""), " ".join(get_hotwords()["words"]))
    except llm.LLMError as e:
        raise MeetingError(502, str(e)) from e
    finally:
        chat_busy.discard(mid)
    return {"turn": turn}


def clear_chat(mid: str):
    d = mdir(mid)
    f = d / "chat.json"
    if f.is_file():
        f.unlink()
    return {"ok": True}


def _need_ai(mid, retry_run=""):
    d = mdir(mid)
    if load_result(d) is None:
        raise MeetingError(409, "这场会议还没整理完")
    if not active_provider():
        raise MeetingError(400, "还没有可用的 AI 模型，请先到设置里添加并填好 API Key")
    if not retry_run and ai_job_running(mid):
        raise MeetingError(409, "这场会议正在进行 AI 处理")
    return d


def make_minutes(mid: str, feedback: str = ""):
    d = _need_ai(mid)
    feedback = feedback.strip()
    if feedback and not (d / "minutes.json").is_file():
        raise MeetingError(409, "请先生成一份纪要")
    if not run_ai(mid, feedback=feedback):
        raise MeetingError(409, "未能启动纪要生成，请刷新后重试")
    return {"status": "running"}


insights_active = set()


def analyze_minutes(mid: str):
    """Backfill observations without regenerating the user's minutes."""
    import llm
    import meeting_insights
    import minutes
    d = _need_ai(mid)
    with ai_job_lock, minutes.revision_lock:
        previous = minutes.load(d)
        if not previous or kind_of(read_meta(d)) == "video":
            raise MeetingError(409, "请先生成会议纪要")
        if mid in insights_active:
            raise MeetingError(409, "正在分析这场会议")
        transcript = load_result(d)
        source = minutes.source_id(transcript)
        instructions = minutes.context(d)
        insights_active.add(mid)
    try:
        try:
            raw, _ = llm.call(active_provider(), instructions,
                              [{"role": "user", "content": meeting_insights.PROMPT}],
                              meeting_insights.SCHEMA, max_tokens=16000, purpose="会议观察", meeting=mid)
        except llm.LLMError as exc:
            raise MeetingError(502, str(exc)) from exc
        checked = meeting_insights.verified(raw, transcript) if isinstance(raw, dict) else {}
        if len(checked) != 2 or any(raw[k] and not checked[k] for k in checked):
            raise MeetingError(502, "分析格式或原话无法核实，未覆盖原有内容，请重试")
        with ai_job_lock, minutes.revision_lock:
            if (ai_job_running(mid) or minutes.load(d) != previous or
                    not load_result(d) or minutes.source_id(load_result(d)) != source):
                raise MeetingError(409, "会议已更新，请刷新并重试")
            previous["data"].update(checked)
            previous.update(analysis_source=source, revision_kind="更新会议观察",
                            edited=dt.datetime.now().isoformat(timespec="seconds"))
            minutes.save(d, previous)
        return meeting(mid)
    finally:
        with ai_job_lock:
            insights_active.discard(mid)





def meeting_word_counts(mid: str):
    from meeting_terms import word_counts
    result = load_result(mdir(mid)) or {}
    return word_counts(result.get("sentences", []))

def make_translate(mid: str):
    _need_ai(mid)
    run_ai(mid, do_proofread=False, do_minutes=False, do_translate=True)
    return {"status": "running"}


def make_proofread(mid: str, similar_words: bool = False, retry_run: str = ""):
    import proofread
    d = _need_ai(mid, retry_run)
    if similar_words and not proofread.examples(load_result(d)["sentences"]):
        raise MeetingError(409, "请先在文字稿中修改并保存一个用词")
    if not run_ai(mid, do_proofread=True, do_minutes=False, similar_words=similar_words, retry_run=retry_run):
        raise MeetingError(409, "任务状态已更新，请刷新后重试")
    return {"status": "running"}


def revert_proofread(mid: str):
    import offline
    import proofread
    d = mdir(mid)
    with lock, proofread.result_lock:
        if _busy(mid):
            raise MeetingError(409, "这场会议正在处理，请稍后再撤销")
        proofread.revert(d)
        offline.write_outputs(d)
    return meeting(mid)

def get_hotwords():
    lines = HOTWORDS_FILE.read_text(encoding="utf-8").splitlines() if HOTWORDS_FILE.exists() else []
    return {"words": [l.strip() for l in lines if l.strip() and not l.startswith("#")]}


def put_hotwords(body: dict):
    words = [w.strip() for w in body.get("words", []) if w.strip()]
    HOTWORDS_FILE.write_text("# 每行一个热词：参会人姓名、公司名、产品名、专业术语等\n" + "\n".join(words) + "\n",
                             encoding="utf-8")
    return {"words": words}
