"""模型加载（单例）与声纹工具。"""
import os
import threading

from config import (MODEL_CACHE, LIVE_ASR_MODEL, VAD_MODEL, SPK_MODEL,
                    OFFLINE_ASR_MODEL, PUNC_MODEL, SR)

os.environ.setdefault("MODELSCOPE_CACHE", str(MODEL_CACHE))

import numpy as np  # noqa: E402
import torch  # noqa: E402
from funasr import AutoModel  # noqa: E402

DEVICE = "cuda:0" if torch.cuda.is_available() else "cpu"
_lock = threading.Lock()
_embed_lock = threading.Lock()
_cache = {}


# FunASR 简称 -> ModelScope 模型 ID。模型下载过一次后直接从本地文件夹加载，不再联网：
# 联网检查时 ModelScope 的后台下载线程会和模型加载同时跑，实测会偶发内存损坏导致崩溃。
_HUB_IDS = {
    "paraformer-zh": "iic/speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch",
    "fsmn-vad": "iic/speech_fsmn_vad_zh-cn-16k-common-pytorch",
    "ct-punc": "iic/punc_ct-transformer_cn-en-common-vocab471067-large",
    "cam++": "iic/speech_campplus_sv_zh-cn_16k-common",
}


def _local(name):
    hub = _HUB_IDS.get(name, name)
    d = MODEL_CACHE / "models" / hub.replace("/", "--") / "snapshots" / "master"
    return str(d) if (d / "config.yaml").exists() and (d / "model.pt").exists() or         (d / "config.yaml").exists() and any(d.glob("*.bin")) else name


def _get(key, **kw):
    if key in _cache:
        return _cache[key]
    with _lock:
        if key not in _cache:
            for k in ("model", "vad_model", "punc_model", "spk_model"):
                if k in kw:
                    kw[k] = _local(kw[k])
            _cache[key] = AutoModel(device=DEVICE, disable_update=True, log_level="ERROR", **kw)
        return _cache[key]


def live_asr():
    return _get("live_asr", model=LIVE_ASR_MODEL)


def vad():
    return _get("vad", model=VAD_MODEL)


def spk():
    return _get("spk", model=SPK_MODEL)


def _patch_jieba():
    """标点模型加载时要把 30 多万个词逐个加进 jieba，纯 CPU 计算约 20 秒。
    部分 Intel 13/14 代 CPU 在这种持续高负载下会偶发崩溃，所以第一次成功后把结果缓存起来，之后直接读取。"""
    import pickle
    import jieba
    if getattr(jieba, "_cached_patch", False):
        return
    orig = jieba.load_userdict

    def load_userdict(f):
        st = os.stat(f)
        cache = MODEL_CACHE / f"jieba_userdict_{st.st_size}_{int(st.st_mtime)}.pkl"
        dt = jieba.dt
        if cache.exists():
            try:
                dt.check_initialized()
                with open(cache, "rb") as fh:
                    dt.FREQ, dt.total, dt.user_word_tag_tab = pickle.load(fh)
                return
            except Exception:  # noqa: BLE001  缓存损坏就重新计算
                cache.unlink(missing_ok=True)
        orig(f)
        tmp = cache.with_suffix(".tmp")
        with open(tmp, "wb") as fh:
            pickle.dump((dt.FREQ, dt.total, dt.user_word_tag_tab), fh, protocol=pickle.HIGHEST_PROTOCOL)
        os.replace(tmp, cache)

    jieba.load_userdict = load_userdict
    jieba._cached_patch = True


def offline_asr():
    _patch_jieba()
    return _get("offline", model=OFFLINE_ASR_MODEL, vad_model=VAD_MODEL,
                punc_model=PUNC_MODEL)


# ---------------- 声纹 ----------------

def embed(audio16k: np.ndarray) -> np.ndarray:
    """提取单位化的说话人向量。"""
    with _embed_lock:
        res = spk().generate(input=audio16k.astype(np.float32), disable_pbar=True)
    e = res[0]["spk_embedding"]
    e = e.detach().cpu().numpy() if hasattr(e, "detach") else np.asarray(e)
    e = e.reshape(-1).astype(np.float32)
    return e / (np.linalg.norm(e) + 1e-8)


def trim_speech(audio16k: np.ndarray, min_rms: float = 0.008) -> np.ndarray:
    """去掉声纹片段首尾的静音，避免录音底噪影响 CAM++ 向量。"""
    x = np.asarray(audio16k, dtype=np.float32).reshape(-1)
    if len(x) < SR // 2:
        return x
    frame = max(160, SR // 50)
    n = len(x) // frame
    rms = np.sqrt(np.mean(x[:n * frame].reshape(n, frame) ** 2, axis=1))
    # 相对底噪和绝对阈值取较大值，避免空调声被当成语音。
    threshold = max(float(min_rms), float(np.percentile(rms, 25)) * 2.2)
    voiced = np.flatnonzero(rms >= threshold)
    if not len(voiced):
        return x
    left = max(0, int(voiced[0]) - 2) * frame
    right = min(n, int(voiced[-1]) + 3) * frame
    return x[left:right] if right - left >= SR // 2 else x


def embed_robust(audio16k: np.ndarray) -> np.ndarray:
    """从有效语音区域提取声纹，保留原始 embed 作为单次模型调用入口。"""
    return embed(trim_speech(audio16k))


def cos(a, b):
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-8))


def load_audio(path) -> np.ndarray:
    """读取任意音频/视频为 16k 单声道 float32（多声道直接混合）。"""
    import subprocess
    from pathlib import Path
    import soundfile as sf
    import soxr
    head = open(path, "rb").read(16)
    if b"#!SILK" in head:                       # 微信 / QQ 的 silk 语音
        import tempfile
        try:
            import pilk
        except ImportError:
            raise RuntimeError("这个版本还不能导入微信 / QQ 的语音文件（silk 格式）") from None
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "in.silk"
            data = open(path, "rb").read()
            src.write_bytes(data[1:] if data[:1] == b"\x02" else data)   # 微信的文件头多一个 0x02
            pcm = Path(tmp) / "out.pcm"
            pilk.decode(str(src), str(pcm), pcm_rate=24000)
            x = np.frombuffer(pcm.read_bytes(), dtype=np.int16).astype(np.float32) / 32768
        return soxr.resample(x, 24000, SR).astype(np.float32)
    try:
        x, sr = sf.read(str(path), dtype="float32", always_2d=True)
        x = x.mean(axis=1)
        if sr != SR:
            x = soxr.resample(x, sr, SR)
        return x.astype(np.float32)
    except Exception:
        out = subprocess.run(
            ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", str(path),
             "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
            capture_output=True, check=True).stdout
        return np.frombuffer(out, dtype=np.float32).copy()
