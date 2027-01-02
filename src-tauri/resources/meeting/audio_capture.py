"""录音：同时采集麦克风与系统声音，按统一时钟对齐。

- Windows：系统声音用 WASAPI loopback（pyaudiowpatch）
- macOS：系统没有现成的“电脑声音”输入，装了 BlackHole 这类虚拟声卡时把它当作系统声音（sounddevice）

- 保存为 16kHz 双声道 WAV：左声道=麦克风，右声道=系统声音
- 通过 on_audio 回调实时输出混合后的单声道音频，供实时转写使用
"""
import threading
import time

import sys

import numpy as np
import soundfile as sf
import soxr

from config import SR

IS_WIN = sys.platform == "win32"
if IS_WIN:
    import pyaudiowpatch as pyaudio
else:
    import sounddevice as sd

# macOS 上这些名字的输入设备是“虚拟声卡”，用来录电脑里放出来的声音
VIRTUAL = ("blackhole", "loopback", "soundflower", "vb-cable", "background music")


def list_devices():
    """返回 (麦克风列表, 系统声音列表, 默认麦克风 index, 默认系统声音 index)。"""
    if not IS_WIN:
        return _list_devices_sd()
    p = pyaudio.PyAudio()
    try:
        wasapi = p.get_host_api_info_by_type(pyaudio.paWASAPI)
        mics, loops = [], []
        for i in range(p.get_device_count()):
            d = p.get_device_info_by_index(i)
            if d["hostApi"] != wasapi["index"]:
                continue
            if d.get("isLoopbackDevice"):
                loops.append(d)
            elif d["maxInputChannels"] > 0:
                mics.append(d)
        default_mic = wasapi.get("defaultInputDevice", -1)
        try:
            default_loop = p.get_default_wasapi_loopback()["index"]
        except Exception:
            default_loop = loops[0]["index"] if loops else -1
        return mics, loops, default_mic, default_loop
    finally:
        p.terminate()


def _list_devices_sd():
    mics, loops = [], []
    for i, d in enumerate(sd.query_devices()):
        if d["max_input_channels"] <= 0:
            continue
        item = {"index": i, "name": d["name"], "defaultSampleRate": d["default_samplerate"],
                "maxInputChannels": d["max_input_channels"]}
        (loops if any(v in d["name"].lower() for v in VIRTUAL) else mics).append(item)
    try:
        default_mic = int(sd.default.device[0])
    except (TypeError, ValueError):
        default_mic = -1
    if default_mic not in [m["index"] for m in mics]:
        default_mic = mics[0]["index"] if mics else -1
    return mics, loops, default_mic, (loops[0]["index"] if loops else -1)


class _Source:
    """一个音频输入源：回调中降为单声道并重采样到 16k，放入缓冲区。"""

    def __init__(self, p, device_index):
        if IS_WIN:
            dev = p.get_device_info_by_index(device_index)
        else:
            d = sd.query_devices(device_index)
            dev = {"name": d["name"], "defaultSampleRate": d["default_samplerate"],
                   "maxInputChannels": d["max_input_channels"]}
        self.name = dev["name"]
        self.rate = int(dev["defaultSampleRate"])
        self.ch = max(1, int(dev["maxInputChannels"]))
        if not IS_WIN:
            self.ch = min(self.ch, 2)      # 虚拟声卡可能报几十个声道，只取前两个
        self.rs = soxr.ResampleStream(self.rate, SR, 1, dtype="float32")
        self.lock = threading.Lock()
        self.chunks = []
        self.n = 0
        self.level = 0.0
        if not IS_WIN:
            self.stream = sd.InputStream(device=device_index, channels=self.ch, samplerate=self.rate,
                                         dtype="float32", blocksize=int(self.rate * 0.05), callback=self._cb_sd)
            self.stream.start()
            return
        self.stream = p.open(
            format=pyaudio.paFloat32, channels=self.ch, rate=self.rate,
            input=True, input_device_index=device_index,
            frames_per_buffer=int(self.rate * 0.05), stream_callback=self._cb)

    def _cb(self, data, frames, info, status):
        x = np.frombuffer(data, dtype=np.float32).reshape(-1, self.ch).mean(axis=1)
        y = self.rs.resample_chunk(x)
        with self.lock:
            self.chunks.append(y)
            self.n += len(y)
        return (None, pyaudio.paContinue)

    def _cb_sd(self, indata, frames, info, status):
        y = self.rs.resample_chunk(indata.mean(axis=1).astype(np.float32))
        with self.lock:
            self.chunks.append(y)
            self.n += len(y)

    def take(self, n):
        """取出 n 个采样；不足补零（loopback 在无声音播放时不产生数据）。"""
        with self.lock:
            buf = np.concatenate(self.chunks) if self.chunks else np.zeros(0, np.float32)
            # 时钟漂移保护：积压超过 0.5 秒则丢弃最旧的部分
            excess = len(buf) - n - int(SR * 0.5)
            if excess > 0:
                buf = buf[excess:]
            out, rest = buf[:n], buf[n:]
            self.chunks = [rest] if len(rest) else []
            self.n = len(rest)
        if len(out) < n:
            out = np.concatenate([out, np.zeros(n - len(out), np.float32)])
        if len(out):
            self.level = float(np.sqrt(np.mean(out ** 2)))
        return out

    def close(self):
        try:
            if IS_WIN:
                self.stream.stop_stream()
            else:
                self.stream.stop()
            self.stream.close()
        except Exception:
            pass


class Recorder:
    def __init__(self, out_wav, mic_index=None, loop_index=None, on_audio=None):
        self.out_wav = str(out_wav)
        self.mic_index = mic_index
        self.loop_index = loop_index
        self.on_audio = on_audio
        self.mic = self.sys = None
        self.running = False
        self.paused = False
        self.elapsed = 0.0

    @property
    def levels(self):
        return (self.mic.level if self.mic else 0.0, self.sys.level if self.sys else 0.0)

    def start(self):
        if self.mic_index is None and self.loop_index is None:
            raise ValueError("至少选择一个音频来源")
        self.p = pyaudio.PyAudio() if IS_WIN else None
        if self.mic_index is not None:
            self.mic = _Source(self.p, self.mic_index)
        if self.loop_index is not None:
            self.sys = _Source(self.p, self.loop_index)
        self.writer = sf.SoundFile(self.out_wav, "w", SR, 2, "PCM_16")
        self.running = True
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def _loop(self):
        t0 = time.perf_counter()
        consumed = 0          # 按墙钟已经从声卡取走的采样数
        emitted = 0           # 实际写进录音的采样数（暂停时不写）
        last_sync = t0
        while self.running:
            time.sleep(0.05)
            target = int((time.perf_counter() - t0) * SR)
            n = target - consumed
            if n <= 0:
                continue
            m = self.mic.take(n) if self.mic else np.zeros(n, np.float32)
            s = self.sys.take(n) if self.sys else np.zeros(n, np.float32)
            consumed += n
            if self.paused:   # 暂停：声卡照常读空，但不写入、不送去识别
                continue
            self.writer.write(np.stack([m, s], axis=1))
            emitted += n
            self.elapsed = emitted / SR
            # 每 5 秒把 WAV 文件头写回磁盘：程序或电脑突然崩溃时，录音也能完整打开
            if time.perf_counter() - last_sync > 5:
                self.writer.flush()
                last_sync = time.perf_counter()
            if self.on_audio:
                self.on_audio(np.clip(m + s, -1.0, 1.0))

    def stop(self):
        self.running = False
        if hasattr(self, "thread"):
            self.thread.join(timeout=2)
        for src in (self.mic, self.sys):
            if src:
                src.close()
        self.writer.close()
        if self.p:
            self.p.terminate()
