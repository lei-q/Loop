"""Copy selected meeting files into a private staging folder before publishing them."""
import json
import os
import shutil
import sys
import tempfile
import threading
from pathlib import Path

import service as s
from config import DATA, RECORDINGS_DIR, FAVORITES_DIR, meeting_path

MEDIA = {".mp3",".flac",".m4a",".wav",".ogg",".opus",".aac",".wma",".amr",".aiff",".silk",".mp4",".mov",".mkv",".webm",".m4v"}
FILES = {"result.json","minutes.json","marks.json","completed.json","chat.json","live.md",
         "transcript.md","transcript.txt","audio.wav","audio_mono16k.wav","audio.mp3",
         "video.mp4","video.mkv","video.webm","playback.mp3","audio.m4a"}
FIELDS = set("title created duration source language num_speakers screen_name video_map summary tags tags_by category category_by auto_category important annotation archived projects auto_projects title_by title_before original source_hash".split())
gate = threading.Lock()

def regular(path):
    return path.is_file() and not path.is_symlink() and path.resolve().parent == path.parent.resolve()

def media(d):
    def first(*names):
        return next((str(d / name) for name in names if regular(d / name)), None)
    source = next((p for p in d.glob("source.*") if p.suffix.lower() in MEDIA and regular(p)), None)
    audio = first("audio_mono16k.wav","audio.mp3","playback.mp3","audio.m4a","audio.wav")
    video = first("video.mp4","video.webm","video.mkv")
    if source and source.suffix.lower() in {".mp4",".webm",".m4v",".mov",".mkv"}:
        video = video or str(source)
    return {"audio":audio or (str(source) if source and not video else None), "video":video}

def history(root):
    if (root / "data" / "recordings").is_dir() or (root / "data" / "favorites").is_dir():
        root = root / "data"
    if (root / "meeting.json").is_file() or (root / "result.json").is_file():
        return [root]
    bases = [root] if root.name in ("recordings","favorites") else [root / "recordings", root / "favorites"]
    return [d for base in bases if base.is_dir() and base.resolve().parent==base.parent.resolve()
            for d in sorted(base.iterdir()) if d.is_dir() and d.resolve().parent==base.resolve()]

def copy_history(d):
    if DATA in d.resolve().parents or d.is_symlink():
        raise ValueError("请选择会声的原始会议目录")
    if not any(regular(d / name) for name in ("meeting.json","result.json")):
        raise ValueError("缺少会议信息")
    meta = s.read_meta(d)
    if s.kind_of(meta) != "meeting":
        return None
    dest = (FAVORITES_DIR if d.parent.name=="favorites" else RECORDINGS_DIR) / d.name
    if meeting_path(d.name).exists():
        return False
    with tempfile.TemporaryDirectory(dir=DATA) as tmp:
        stage = Path(tmp)/"meeting"
        stage.mkdir()
        for item in d.iterdir():
            if (item.name in FILES or item.stem=="source" and item.suffix.lower() in MEDIA) and regular(item):
                shutil.copy2(item,stage/item.name)
        old = d / "minutes_history"
        if old.is_dir() and old.resolve().parent==d.resolve():
            (stage / old.name).mkdir()
            for item in old.glob("*.json"):
                if regular(item):
                    shutil.copy2(item,stage/old.name/item.name)
        info = {k:v for k,v in meta.items() if k in FIELDS}
        info.update(kind="meeting", archived=bool(meta.get("archived") or regular(d/"archive.json")))
        s.write_meta(stage,**info)
        for f in stage.glob("*.json"):
            json.loads(f.read_text("utf-8"))
        s.meeting_summary(stage)
        stage.rename(dest)
    return d.name

def import_file(path, lang):
    if path.suffix.lower() not in MEDIA or not path.is_file():
        raise ValueError("请选择会议音频或视频")
    with path.open("rb") as f:
        digest = s.file_digest(f)
    for d in s.all_meeting_dirs():
        if s.read_meta(d).get("source_hash")==digest:
            return False
    title = s.safe_name(path.stem, "会议录音")
    with tempfile.TemporaryDirectory(dir=DATA) as tmp:
        stage = Path(tmp) / "meeting"
        stage.mkdir()
        name = "source"+path.suffix.lower()
        shutil.copyfile(path,stage/name)
        s.write_meta(stage, title=title, created=s.dt.datetime.now().isoformat(timespec="seconds"),
                     source="file", kind="meeting", language=lang, original=path.name, source_hash=digest)
        with s.lock:
            dest = s.new_meeting_dir(title)
            dest.rmdir()
            stage.rename(dest)
            s.enqueue(dest.name, dest/name)
    return dest.name

def ingest(body, old):
    result = {"ids":[], "skipped":0,"errors":[]}
    with gate:
        paths = history(Path(body["folder"]).resolve()) if old else map(Path,body["files"])
        for d in paths:
            try:
                mid = copy_history(d) if old else import_file(d,body.get("language","zh"))
                if mid:
                    result["ids"].append(mid)
                    s.hub.emit({"type":"meetings"})
                else:
                    result["skipped"] += 1
            except Exception as e:
                result["errors"].append(f"{d.name} · {e}")
    return result

def long_image(d, out):
    from PIL import Image, ImageDraw, ImageFont
    path = os.path.join(os.environ.get("WINDIR","C:/Windows"),"Fonts","msyh.ttc") if sys.platform=="win32" else "/System/Library/Fonts/PingFang.ttc"
    fonts = {n:ImageFont.truetype(path,n) for n in (26,32,44)}
    lines = []
    height = 64
    for line in (d/"transcript.md").read_text("utf-8").splitlines():
        size = 44 if line.startswith("# ") else 32 if line.startswith("##") else 26
        text = line.lstrip("# ").replace("**","").replace(chr(96),"")
        if not text:
            height += 16
        while text:
            end = min(60,len(text))
            while end>1 and fonts[size].getlength(text[:end])>950:
                end-=1
            lines.append((height,text[:end],size))
            height += size+17
            text=text[end:]
            if height>60000:
                raise ValueError("全文过长，请导出 Word 或 Markdown")
    img=Image.new("RGB",(1080,height+64),"white")
    draw=ImageDraw.Draw(img)
    for y,line,size in lines:
        draw.text((64,y),line,font=fonts[size],fill="#1C2836" if size==26 else "#16584A")
    img.save(out,"PNG")

def export(mid, fmt):
    import offline
    d=s.mdir(mid)
    if fmt not in ("md","txt","docx","png") or not s.load_result(d):
        raise ValueError("请先完成转写并选择导出格式")
    if fmt in ("docx","png"):
        try:
            __import__("docx" if fmt=="docx" else "PIL")
        except ImportError:
            raise ValueError("请先安装会议组件")
    offline.write_outputs(d)
    target=d/("transcript."+fmt)
    if fmt=="png":
        long_image(d,target)
    return str(target)

