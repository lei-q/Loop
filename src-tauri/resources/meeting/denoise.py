"""降噪：针对电流声 / 嗡嗡声 / 风扇底噪这类“稳定噪声”。

做法（谱减 + 噪声跟踪，纯 numpy，CPU 上实时）：
1. 80 Hz 高通，去掉低频隆隆声；
2. 对每个频点持续跟踪“最安静时”的能量当作噪声谱（最小值统计），
   所以电流声的基频和各次谐波、固定的啸叫都会被单独学到并压低；
3. 按信噪比给每个频点算增益，时间和频率上做平滑，避免“水声”失真。

StreamDenoiser 用于实时（逐块输入，延迟 = 一帧 32ms）；denoise_file 用于会后整理（整段两遍处理，更干净）。
"""
import numpy as np
from scipy.signal import butter, sosfilt, sosfilt_zi

from config import SR

N_FFT = 512                 # 32 ms
HOP = 256                   # 16 ms
WIN = np.sqrt(np.hanning(N_FFT + 1)[:-1]).astype(np.float32)   # 平方根汉宁窗，分析 + 合成满足完美重建


def _highpass():
    return butter(4, 80, btype="highpass", fs=SR, output="sos")


class StreamDenoiser:
    def __init__(self, strength=1.0, floor_db=-18.0):
        self.sos = _highpass()
        self.zi = sosfilt_zi(self.sos) * 0.0
        self.inbuf = np.zeros(0, np.float32)
        self.prev = np.zeros(N_FFT, np.float32)           # 上一帧输入（用于重叠）
        self.ola = np.zeros(N_FFT - HOP, np.float32)      # 重叠相加尾巴
        self.noise = None                                  # 噪声功率谱估计
        self.smooth_p = None
        self.gain = np.ones(N_FFT // 2 + 1, np.float32)
        self.strength = strength
        self.floor = 10 ** (floor_db / 20)
        self.frames = 0
        self.history = []                                  # 最近几秒的平滑功率，用于最小值统计
        self.hist_len = int(2.5 * SR / HOP)                # 2.5 秒窗口

    def process(self, x):
        x, self.zi = sosfilt(self.sos, x.astype(np.float32), zi=self.zi)
        self.inbuf = np.concatenate([self.inbuf, x.astype(np.float32)])
        out = []
        while len(self.inbuf) >= HOP:
            hop, self.inbuf = self.inbuf[:HOP], self.inbuf[HOP:]
            frame = np.concatenate([self.prev[HOP:], hop])
            self.prev = frame
            out.append(self._frame(frame))
        return np.concatenate(out) if out else np.zeros(0, np.float32)

    def _frame(self, frame):
        spec = np.fft.rfft(frame * WIN)
        p = (spec.real ** 2 + spec.imag ** 2).astype(np.float32)
        self.smooth_p = p if self.smooth_p is None else 0.7 * self.smooth_p + 0.3 * p
        self.history.append(self.smooth_p)
        if len(self.history) > self.hist_len:
            self.history.pop(0)
        self.frames += 1
        # 每 8 帧更新一次噪声谱：窗口内最小值 × 偏差补偿
        if self.noise is None or self.frames % 8 == 0:
            m = np.min(self.history, axis=0) * 1.8
            self.noise = m if self.noise is None else np.minimum(np.maximum(m, self.noise * 0.9), self.noise * 1.25)
        g = self._gain(p, self.noise)
        self.gain = 0.6 * self.gain + 0.4 * g               # 时间平滑
        y = np.fft.irfft(spec * self.gain, N_FFT).astype(np.float32) * WIN
        y[: N_FFT - HOP] += self.ola
        self.ola = y[HOP:].copy()
        return y[:HOP]

    def _gain(self, p, noise):
        snr = np.maximum(p / (noise + 1e-12) - 1.0, 0.0)
        g = snr / (snr + self.strength)                      # 维纳增益
        g = np.convolve(g, np.ones(3) / 3, mode="same")      # 频率平滑
        return np.maximum(g, self.floor).astype(np.float32)


def denoise_file(x, strength=1.2, floor_db=-20.0):
    """整段处理：先用整段里最安静的 10% 帧估计噪声谱，再逐帧做增益。"""
    x = sosfilt(_highpass(), x.astype(np.float32)).astype(np.float32)
    if len(x) < N_FFT * 4:
        return x
    pad = np.concatenate([np.zeros(N_FFT - HOP, np.float32), x, np.zeros(N_FFT, np.float32)])
    n = (len(pad) - N_FFT) // HOP + 1
    idx = np.arange(N_FFT)[None, :] + HOP * np.arange(n)[:, None]
    spec = np.fft.rfft(pad[idx] * WIN, axis=1)
    p = (spec.real ** 2 + spec.imag ** 2).astype(np.float32)
    # 噪声谱：按帧能量挑最安静的 10% 帧，取各频点中位数
    e = p.sum(axis=1)
    quiet = p[e <= np.percentile(e, 10)]
    noise = np.median(quiet, axis=0) * 1.5
    # 平滑后的功率算增益
    ps = p.copy()
    for t in range(1, n):
        ps[t] = 0.6 * ps[t - 1] + 0.4 * p[t]
    snr = np.maximum(ps / (noise + 1e-12) - 1.0, 0.0)
    g = snr / (snr + strength)
    g = np.apply_along_axis(lambda r: np.convolve(r, np.ones(3) / 3, mode="same"), 1, g)
    floor = 10 ** (floor_db / 20)
    g = np.maximum(g, floor)
    for t in range(1, n):                                    # 时间平滑（快起慢落，保护字头）
        g[t] = np.where(g[t] > g[t - 1], g[t], 0.5 * g[t - 1] + 0.5 * g[t])
    y = np.fft.irfft(spec * g, N_FFT, axis=1).astype(np.float32) * WIN
    out = np.zeros(len(pad), np.float32)
    for t in range(n):
        out[t * HOP: t * HOP + N_FFT] += y[t]
    return out[N_FFT - HOP: N_FFT - HOP + len(x)]
