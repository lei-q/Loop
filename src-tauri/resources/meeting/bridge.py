"""Private request/response pipes. Never mix native library output with IPC."""
import json
import os
import queue
import sys
import threading
import uuid
from types import SimpleNamespace

import library
import llm
import reading
import review_hub
import runtime
import service as s
from config import load_settings, save_settings

review_hub.connect(s.all_meeting_dirs,s.read_meta,s.load_result)
writer = threading.Lock()
pending = {}
controls = threading.RLock()
edits = threading.RLock()
channel = None

def send(row):
    line = json.dumps(row, ensure_ascii=False, allow_nan=False)
    with writer:
        channel.write(line+"\n")
        channel.flush()

def infer(prompt, limit):
    key = uuid.uuid4().hex
    pending[key] = q = queue.Queue()
    try:
        send(dict(infer=key,prompt=prompt,limit=limit))
        reply=q.get(timeout=610)
        if reply.get("error"):
            raise llm.LLMError(reply["error"])
        return reply["result"]
    except queue.Empty:
        raise llm.LLMError("模型响应超时，请重试")
    finally:
        pending.pop(key,None)

def snapshot(brief=False):
    with controls:
        if brief:
            r=s.rec
            return dict(recording=dict(id=r.id,title=r.title,elapsed=r.recorder.elapsed,
                                        paused=r.recorder.paused) if r else None)
        return dict(s.public_state(),runtime=runtime.status())

def settings(b):
    values={k:bool(b[k]) for k in ("ai_auto","ai_proofread","ai_translate") if k in b}
    if values:
        save_settings(**values,enabled=any(values.values()))
    if b.get("language") in s.LANGUAGES:
        save_settings(language=b["language"])
    if "words" in b:
        s.put_hotwords(b)
    return dict(load_settings(),**s.get_hotwords(),asr=s.asr_model_status() if runtime.available else None)

def dispatch(op,mid,b):
    if op=="state":
        return snapshot()
    if op=="brief":
        return snapshot(True)
    if op=="settings":
        return settings(b)
    if op=="install":
        return runtime.install(b.get("cpu"))
    if op=="prepare":
        return runtime.load()
    if op=="asr":
        return s.set_asr_model(b) if "model" in b else s.download_asr_model()
    if op=="devices":
        return dict(s.devices(),screens=s.screens())
    if op=="region":
        return s.pick_region(b)
    if op=="list":
        return s.list_meetings(b.get("q",""),"meeting")
    if op in ("history","import"):
        if op=="import" and not runtime.available:
            raise ValueError("请先安装会议组件")
        return library.ingest(b,op=="history")
    if op=="review":
        return review_hub.overview()
    if op=="follow":
        return review_hub.update(b["id"],SimpleNamespace(status=b["status"],note=b.get("note",""),
                                                       owner=b.get("owner",""),due=b.get("due","")))
    if op=="issue":
        return review_hub.add(SimpleNamespace(text=b["text"],source=b["source"]))
    if op=="removeIssue":
        return review_hub.remove(b["id"])
    if op in ("start","stop","mark","pause","flash"):
        with controls:
            if op=="start":
                if not runtime.available:
                    raise ValueError("请先安装会议组件")
                return s.record_start(b)
            if not s.rec or mid!=s.rec.id:
                raise ValueError("当前录音已变化，请刷新")
            return {"stop":s.record_stop,"mark":s.record_mark,"pause":lambda:s.record_pause(b),
                    "flash":lambda:s.record_flash(b)}[op]()
    d=s.mdir(mid)
    if op=="detail":
        return dict(s.meeting(mid), media=library.media(d))
    if op=="terms":
        return s.meeting_word_counts(mid)
    if op=="versions":
        return s.minutes_history(mid)
    if op=="task":
        reading.toggle(d,b["key"],b["done"])
        return True
    if op in ("chat","insights"):
        if s._busy(mid):
            raise ValueError("请等当前任务完成")
        return s.chat(mid,b) if op=="chat" else s.analyze_minutes(mid)
    with edits:
        if s._busy(mid) or mid in s.chat_busy or mid in s.insights_active:
            raise ValueError("会议正在处理，请稍后重试")
        if op=="export":
            return library.export(mid,b["format"])
        if op=="process" and not runtime.available:
            raise ValueError("请先安装会议组件")
        if op=="info" and "archive" in b and not b["archive"]:
            s.write_meta(d,archived=False)
        actions={"info":s.edit_info,"rename":s.rename_meeting,"speakers":s.set_speakers,
                 "favorite":s.set_favorite,"edit":s.edit_text,"reassign":s.reassign,
                 "marks":s.edit_marks,"saveMinutes":s.edit_minutes}
        single={"process":s.reprocess,"delete":s.delete_meeting,"translate":s.make_translate,
                "revert":s.revert_proofread,"clear":s.clear_chat,"revertTitle":s.revert_title}
        if op in actions:
            actions[op](mid,b)
        elif op in single:
            single[op](mid)
        elif op=="minutes":
            s.make_minutes(mid,b.get("feedback",""))
        elif op=="proofread":
            s.make_proofread(mid,bool(b.get("similar")))
        else:
            raise ValueError("未知会议操作")
        return True

def answer(row):
    try:
        result=dispatch(row["op"],row.get("mid",""),row.get("body") or {})
        send(dict(id=row["id"],result=result))
    except Exception as exc:
        send(dict(id=row["id"],error=str(exc) or type(exc).__name__))

def main():
    global channel
    sys.modules["bridge"]=sys.modules[__name__]
    channel=os.fdopen(os.dup(1),"w",encoding="utf8",newline="\n")
    os.dup2(2,1)
    sys.stdin.reconfigure(encoding="utf8")
    threading.Thread(target=s.worker,daemon=True).start()
    try:
        for line in sys.stdin:
            row=json.loads(line)
            if "infer" in row:
                q=pending.get(row["infer"])
                if q:
                    q.put(row)
            else:
                threading.Thread(target=answer,args=(row,),daemon=True).start()
    finally:
        with controls:
            if s.rec:
                s.stop_recording()

if __name__=="__main__":
    main()

