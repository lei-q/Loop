"""可选的本地会后精校模型。只下载官方仓库的配置、词表和 safetensors 权重。"""
import hashlib
import json
import re
import threading

import requests
from filelock import FileLock

from config import MODEL_CACHE, load_settings, save_settings

WHISPER = "whisper-large-v3"
REPO = "openai/whisper-large-v3"
BASE = "https://huggingface.co"
FOLDER = MODEL_CACHE / WHISPER
REQUIRED = {"model.safetensors", "config.json", "generation_config.json",
            "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt"}
EXTRAS = {"added_tokens.json", "normalizer.json", "tokenizer.json", "special_tokens_map.json"}
LOCK = threading.RLock()
JOB = dict(status="idle", file="", done=0, total=0, error="")


def installed():
    try:
        files = json.loads((FOLDER / "installed.json").read_text(encoding="utf-8"))["files"]
        return REQUIRED.issubset(files) and all((FOLDER / name).stat().st_size == size
                                                for name, size in files.items())
    except (OSError, ValueError, KeyError, TypeError):
        return False


def selected():
    return WHISPER if load_settings().get("offline_model") == WHISPER else "default"


def state():
    with LOCK:
        ready = installed()
        job = JOB.copy()
        if ready and job["status"] == "idle":
            job["status"] = "ready"
        return {"selected": selected(), "installed": ready, "download": job}


def select(name):
    if name not in ("default", WHISPER):
        raise ValueError("未知的精校模型")
    if name == WHISPER and not installed():
        raise RuntimeError("请先完成模型下载和校验")
    save_settings(offline_model=name)
    return state()


def _download():
    meta = requests.get(f"{BASE}/api/models/{REPO}", params={"blobs": "true"}, timeout=(10, 30))
    meta.raise_for_status()
    data = meta.json()
    revision = data["sha"]
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("模型仓库版本无效")
    files = {f["rfilename"]: f for f in data["siblings"] if f["rfilename"] in REQUIRED | EXTRAS}
    if not REQUIRED.issubset(files):
        raise ValueError("官方仓库缺少模型文件")
    total = sum(f["size"] for f in files.values())
    done = 0
    for name, spec in files.items():
        target = FOLDER / name
        part = FOLDER / (name + "." + revision + ".part")
        size = spec["size"]
        lfs = spec.get("lfs")
        expected = lfs["sha256"] if lfs else spec["blobId"]
        digest = hashlib.sha256() if lfs else hashlib.sha1(f"blob {size}\0".encode())
        with LOCK:
            JOB.update(total=total, file=name, done=done)
        if target.is_file() and target.stat().st_size == size:
            with target.open("rb") as old:
                check = digest.copy()
                for chunk in iter(lambda: old.read(2**20), b""):
                    check.update(chunk)
            if check.hexdigest() == expected:
                done += size
                continue
        offset = part.stat().st_size if part.is_file() else 0
        if offset < size:
            headers = {"Range": f"bytes={offset}-"} if offset else {}
            with requests.get(f"{BASE}/{REPO}/resolve/{revision}/{name}", stream=True, headers=headers,
                              timeout=(15, 90)) as response:
                response.raise_for_status()
                append = offset and response.status_code == 206
                if not append:
                    offset = 0
                with part.open("ab" if append else "wb") as out:
                    for chunk in response.iter_content(2**20):
                        out.write(chunk)
                        offset += len(chunk)
                        with LOCK:
                            JOB["done"] = done + offset
        with part.open("rb") as downloaded:
            for chunk in iter(lambda: downloaded.read(2**20), b""):
                digest.update(chunk)
        if part.stat().st_size != size or digest.hexdigest() != expected:
            part.unlink()
            raise ValueError(f"{name} 校验失败，请重试")
        part.replace(target)
        done += size
    manifest = FOLDER / "installed.tmp"
    manifest.write_text(json.dumps({"revision": revision, "files": {n: f["size"] for n, f in files.items()}}),
                        encoding="utf-8")
    manifest.replace(FOLDER / "installed.json")
    with LOCK:
        JOB.update(status="ready", file="", done=total)


def start_download():
    def work():
        try:
            FOLDER.mkdir(parents=True, exist_ok=True)
            with FileLock(str(FOLDER / "download.lock"), timeout=0):
                _download()
        except Exception as exc:
            with LOCK:
                JOB.update(status="error", error=str(exc) or type(exc).__name__)

    with LOCK:
        if not installed() and JOB["status"] != "downloading":
            JOB.update(status="downloading", file="", done=0, total=0, error="")
            threading.Thread(target=work, daemon=True).start()
        return state()


def transcribe(audio, language, progress):
    """按现有 VAD 语音区间识别，复用会后声纹、句子时间轴与导出。"""
    import torch
    import models
    from transformers import WhisperForConditionalGeneration, WhisperProcessor
    from config import SR

    if not installed():
        raise RuntimeError("Whisper 权重缺失，请到设置重新下载或切回默认精校模型")
    device = models.DEVICE
    dtype = torch.float16 if device.startswith("cuda") else torch.float32
    processor = WhisperProcessor.from_pretrained(str(FOLDER), local_files_only=True)
    model = WhisperForConditionalGeneration.from_pretrained(str(FOLDER), dtype=dtype,
                                                             local_files_only=True, use_safetensors=True)
    model.to(device).eval()
    speech = models.vad().generate(input=audio, disable_pbar=True)[0]["value"]
    ranges = [(i, min(i + 25000, end)) for beg, end in speech for i in range(beg, end, 25000)]
    sentences = []
    with torch.inference_mode():
        for n, (beg, end) in enumerate(ranges, 1):
            progress(f"Whisper large-v3 精校 {n}/{len(ranges)}")
            chunk = audio[beg * SR // 1000:end * SR // 1000]
            features = processor(chunk, sampling_rate=SR, return_tensors="pt", return_attention_mask=True)
            ids = model.generate(input_features=features.input_features.to(device, dtype),
                                 attention_mask=features.attention_mask.to(device), task="transcribe",
                                 language=None if language == "auto" else language)
            text = processor.batch_decode(ids, skip_special_tokens=True)[0].strip()
            if text:
                sentences.append({"start": beg, "end": end, "text": text})
    return sentences
