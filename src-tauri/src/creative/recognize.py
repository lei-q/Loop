"""Isolated local worker. stdout carries JSON lines only, never credentials or file paths."""
import hashlib
import json
import os
from pathlib import Path
import sys


def emit(**data):
    print(json.dumps(data, ensure_ascii=False), flush=True)


def setup(root):
    import urllib.request
    files = {
        "config.json": "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a",
        "model.bin": "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9",
        "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
        "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
    }
    root.mkdir(exist_ok=True)
    for name, digest in files.items():
        target = root / name
        if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == digest:
            continue
        for url in ("https://huggingface.co/Systran/faster-whisper-base/resolve/main/",
                    "https://modelscope.cn/models/pengzhendong/faster-whisper-base/resolve/master/"):
            try:
                with urllib.request.urlopen(url + name, timeout=90) as response:
                    data = response.read(150_000_000)
                if hashlib.sha256(data).hexdigest() == digest:
                    target.write_bytes(data)
                    break
            except OSError:
                continue
        else:
            raise RuntimeError("model download")
    from faster_whisper import WhisperModel
    from rapidocr_onnxruntime import RapidOCR
    WhisperModel(str(root), device="cpu", compute_type="int8", cpu_threads=2)
    RapidOCR(intra_op_num_threads=2)


def transcript(path, root, duration):
    import av
    import re
    cues = []
    # Embedded text tracks use the same time base as the player.
    with av.open(path, options=OPTIONS) as media:
        for stream in media.streams.subtitles:
            if stream.codec_context.name not in ("mov_text", "subrip", "webvtt"):
                continue
            for packet in media.demux(stream):
                if packet.pts is None or not packet.duration:
                    continue
                start = max(0, float(packet.pts * stream.time_base) - (media.start_time or 0)/1e6)
                end = min(duration, start + float(packet.duration * stream.time_base))
                raw = bytes(packet)
                if stream.codec_context.name == "mov_text":
                    raw = raw[2:2+int.from_bytes(raw[:2], "big")]
                text = re.sub(r"<[^>]+>", "", raw.decode("utf8", "replace")).strip()
                if text and end > start:
                    cues.append(dict(start=start, end=end, text=text))
            if cues:
                return "内嵌字幕", cues
            break
        if not media.streams.audio:
            return "无音轨", []
    from faster_whisper import WhisperModel
    model = WhisperModel(str(root), device="cpu", compute_type="int8", cpu_threads=3)
    # Restrict the demuxer to local video containers. Use a file object, not a URL.
    with open(path, "rb") as audio:
        segments, _ = model.transcribe(audio, vad_filter=True, word_timestamps=True,
                                       condition_on_previous_text=False, beam_size=3)
        last = 0
        for s in segments:
            words = s.words or [s]
            group = []
            for i, w in enumerate(words):
                group.append(getattr(w, "word", "") or s.text)
                if len(group) == 1:
                    start = max(0, w.start)
                end = min(duration, w.end)
                line = "".join(group).strip()
                if i == len(words)-1 or end-start >= 5 or line.endswith(("。", "？", "！", ".", "!", "?")):
                    if line and end > start:
                        cues.append(dict(start=round(start, 3), end=round(end, 3), text=line))
                    group = []
            p = int(55*s.end/duration)
            if p >= last + 3:
                emit(progress=min(60, 5+p))
                last = p
    return "本机语音识别" if cues else "未识别到人声", cues


OPTIONS = {"protocol_whitelist": "file", "format_whitelist": "mov,matroska,webm,avi,flv,mpegts"}


def analyze(path, root):
    import av
    import cv2
    import numpy as np
    from rapidocr_onnxruntime import RapidOCR
    cv2.setNumThreads(1)
    with av.open(path, options=OPTIONS) as media:
        if not media.streams.video or not media.duration:
            raise ValueError("missing video")
        duration = media.duration / 1e6
        if not 0 < duration <= 4*3600:
            raise ValueError("duration")
    emit(progress=5)
    source, cues = transcript(path, root, duration)
    emit(progress=60)
    ocr = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1)
    shots, captions = [], []
    last_frame, last_scan, previous, progress = -1, -10, None, 60
    with av.open(path, options=OPTIONS) as media:
        for frame in media.decode(video=0):
            if frame.time is None:
                continue
            t = round(max(0, frame.time-(media.start_time or 0)/1e6), 3)
            if t-last_frame < max(.25, duration/3600) or t >= duration:
                continue
            last_frame = t
            tiny = frame.reformat(width=64, height=48, format="bgr24").to_ndarray()
            cut = previous is None or np.mean(cv2.absdiff(tiny, previous)) > 35
            previous = tiny
            if cut and (not shots or t-shots[-1] >= .6):
                shots.append(t)
            if t-last_scan < max(.7, duration/180) or (not cut and t-last_scan < max(2, duration/90)):
                continue
            last_scan = t
            scale = min(1, 960/max(frame.width, frame.height))
            image = frame.reformat(width=max(1,int(frame.width*scale)), height=max(1,int(frame.height*scale)), format="bgr24").to_ndarray()
            if frame.rotation:
                image = np.ascontiguousarray(np.rot90(image, round(frame.rotation/90)))
            lines, _ = ocr(image)
            text = " ".join(line[1] for line in (lines or []) if line[2] >= .65)
            if text and (not captions or captions[-1]["text"] != text or t-captions[-1]["end"] > 3):
                captions.append(dict(start=t, end=min(duration, t+max(2,duration/90)), text=text))
            elif text:
                captions[-1]["end"] = min(duration, t+max(2,duration/90))
            p = int(60+39*t/duration)
            if p >= progress+2:
                emit(progress=p)
                progress = p
    if last_frame < 0:
        raise ValueError("empty")
    emit(result=dict(duration=duration, source=source, cues=cues, shots=shots, captions=captions))


if __name__ == "__main__":
    os.environ["HF_HUB_OFFLINE"] = "1"
    root = Path(sys.argv[1])
    if len(sys.argv) == 2:
        setup(root)
    else:
        analyze(sys.argv[2], root)
