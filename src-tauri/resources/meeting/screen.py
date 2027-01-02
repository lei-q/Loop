"""录屏：用 ffmpeg 录一块屏幕，和录音的时间对齐。

对齐方式：记一组锚点 [录音第几秒, 视频第几秒]。开始时一个，每次暂停后继续再加一个
（录音暂停时视频照录，回放时按锚点跳过暂停的那段）。界面用这组锚点把文字的时间换算成视频的时间。
"""
import ctypes
import re
import subprocess
import sys
import threading
import time

SUPPORTED = sys.platform == "win32"
if SUPPORTED:
    from ctypes import wintypes
from pathlib import Path

FPS = 15


def monitors():
    """所有显示器（物理像素坐标）。primary 是主显示器。macOS 版暂不支持录屏，返回空列表。"""
    if not SUPPORTED:
        return []
    u = ctypes.windll.user32
    old = u.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))      # 只影响这个线程：拿到真实像素
    out = []

    class MI(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT),
                    ("rcWork", wintypes.RECT), ("dwFlags", wintypes.DWORD)]

    CB = ctypes.WINFUNCTYPE(ctypes.c_int, wintypes.HMONITOR, wintypes.HDC, ctypes.POINTER(wintypes.RECT), wintypes.LPARAM)

    def cb(h, _dc, _r, _l):
        mi = MI()
        mi.cbSize = ctypes.sizeof(MI)
        u.GetMonitorInfoW(h, ctypes.byref(mi))
        rc = mi.rcMonitor
        out.append({"x": rc.left, "y": rc.top, "w": rc.right - rc.left, "h": rc.bottom - rc.top,
                    "primary": bool(mi.dwFlags & 1)})
        return 1

    try:
        u.EnumDisplayMonitors(None, None, CB(cb), 0)
    finally:
        u.SetThreadDpiAwarenessContext(ctypes.c_void_p(old))
    out.sort(key=lambda m: (not m["primary"], m["x"]))
    for i, m in enumerate(out):
        m["index"] = i
        m["name"] = ("主屏幕" if m["primary"] else f"屏幕 {i + 1}") + f"（{m['w']}×{m['h']}）"
    return out


class ScreenRecorder:
    def __init__(self, out_mp4, monitor):
        self.out = Path(out_mp4)
        self.mon = monitor
        self.proc = None
        self.vtime = 0.0          # 最近一次 ffmpeg 报告的视频时长
        self.vwall = 0.0          # 报告时的系统时间
        self.error = ""
        self.anchors = []

    def _cmd(self, enc):
        m = self.mon
        w, h = m["w"] - m["w"] % 2, m["h"] - m["h"] % 2
        scale = "scale='min(1920,iw)':-2"
        codec = (["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "30"] if enc == "nvenc"
                 else ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "28"])
        return ["ffmpeg", "-hide_banner", "-y", "-loglevel", "error", "-stats",
                "-stats_period", "0.2", "-f", "gdigrab", "-framerate", str(FPS), "-draw_mouse", "1",
                "-offset_x", str(m["x"]), "-offset_y", str(m["y"]), "-video_size", f"{w}x{h}", "-i", "desktop",
                "-vf", scale, *codec, "-pix_fmt", "yuv420p",
                # 分片 mp4：程序中途被关掉，已经录下的部分也能播放
                "-movflags", "+frag_keyframe+empty_moov+default_base_moof", str(self.out)]

    def _read(self):
        buf = b""
        while True:
            ch = self.proc.stderr.read(1)
            if not ch:
                return
            if ch in b"\r\n":
                line = buf.decode("utf-8", "ignore")
                buf = b""
                m = re.search(r"time=(\d+):(\d+):(\d+\.\d+)", line)
                if m:
                    self.vtime = int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3])
                    self.vwall = time.time()
                elif line.strip():
                    self.error = line.strip()[:300]
            else:
                buf += ch

    def start(self):
        """启动并等到第一帧编码出来。失败抛 RuntimeError。"""
        for enc in ("nvenc", "x264"):
            self.vtime = self.vwall = 0.0
            self.error = ""
            self.proc = subprocess.Popen(self._cmd(enc), stdin=subprocess.PIPE, stderr=subprocess.PIPE,
                                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            threading.Thread(target=self._read, daemon=True).start()
            t0 = time.time()
            while time.time() - t0 < 10 and self.proc.poll() is None and not self.vwall:
                time.sleep(0.05)
            if self.vwall:
                return
            self._kill()
        raise RuntimeError(f"录屏启动失败：{self.error or 'ffmpeg 没有输出'}")

    def now(self):
        """视频现在录到第几秒（按最近一次报告推算）。"""
        return self.vtime + (time.time() - self.vwall) if self.vwall else 0.0

    def anchor(self, audio_t):
        self.anchors.append([round(audio_t, 3), round(self.now(), 3)])

    def _kill(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()

    def stop(self):
        if not self.proc:
            return
        try:
            self.proc.stdin.write(b"q")
            self.proc.stdin.flush()
            self.proc.wait(timeout=15)
        except Exception:  # noqa: BLE001
            self._kill()


def audio_to_video(anchors, t):
    """按锚点把录音时间换算成视频时间。"""
    if not anchors:
        return t
    a, v = anchors[0]
    for x in anchors:
        if x[0] <= t:
            a, v = x
    return v + (t - a)
