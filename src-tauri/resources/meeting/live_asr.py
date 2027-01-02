"""实时转写：流式 VAD 断句 + SenseVoice 识别 + 在线说话人聚类。

- 说话过程中每 ~0.8 秒刷新一次临时字幕（on_partial：{text,start,speaker}，None 表示撤销）
- 检测到一句话结束（或超过最长时长）时输出定稿（on_final）
"""
import queue
import re
import threading

import numpy as np

import models
from config import SR, PARTIAL_INTERVAL, MAX_SEGMENT_SEC, MIN_SPK_SEC, ONLINE_CLUSTER_TH, VAD_END_SILENCE_MS, LIVE_NAME_MIN_SEC, NEW_SPK_MIN_SEC, MERGE_TH

BLOCK = int(SR * 0.2)          # VAD 每次处理 200ms
KEEP = int(SR * 30)            # 非说话状态下最多保留 30 秒历史
_TAG = re.compile(r"<\|[^|]*\|>")


_hot = {"mtime": None, "words": ""}


def _hotwords():
    from config import HOTWORDS_FILE
    try:
        m = HOTWORDS_FILE.stat().st_mtime
    except OSError:
        return ""
    if m != _hot["mtime"]:
        lines = HOTWORDS_FILE.read_text(encoding="utf-8").splitlines()
        _hot.update(mtime=m, words=" ".join(x.strip() for x in lines if x.strip() and not x.startswith("#")))
    return _hot["words"]


def recognize_final(audio: np.ndarray, language="zh") -> str:
    """一句话说完后的定稿：中文 / 中英混合用 Paraformer-large（准很多，支持热词）；其他语种用 SenseVoice。
    实测（10 分钟真实会议）：SenseVoice 字错率 7.4%，Paraformer 0.7%，每句多花约 0.1 秒。"""
    if language not in ("zh", "auto"):
        return recognize(audio, language)
    try:
        kw = {"input": audio, "disable_pbar": True}
        words = _hotwords()
        if words:
            kw["hotword"] = words
        res = models.offline_asr().generate(**kw)
        text = (res[0].get("text") or "").strip() if res else ""
        return text or recognize(audio, language)
    except Exception:  # noqa: BLE001
        return recognize(audio, language)


def recognize(audio: np.ndarray, language="zh") -> str:
    res = models.live_asr().generate(input=audio, language=language, use_itn=True,
                                     cache={}, disable_pbar=True)
    text = _TAG.sub("", res[0]["text"]) if res else ""
    # 去掉 SenseVoice 的事件表情符号
    text = "".join(c for c in text if ord(c) < 0x1F000 and not 0x2600 <= ord(c) <= 0x27BF)
    return text.strip()


class OnlineSpeakers:
    """先与声纹库比对；没匹配上则在本场会议内做在线聚类。

    防止“越录人越多”（长会议里同一个人的声音会有起伏）：
    - 短句（< NEW_SPK_MIN_SEC）不能开新的说话人，只能归到最像的已有说话人；
    - 设了参会人数时，说话人不会超过这个数；
    - 两个说话人的声纹越来越像时自动合并，并通过 on_merge 通知界面把以前的字幕也改过来。
    """

    def __init__(self, vp_db, max_speakers=None, on_merge=None):
        self.db = vp_db
        self.max = max_speakers
        self.on_merge = on_merge
        self.centroids = {}     # label -> [向量和, 次数, 累计秒数]
        self.last = None
        self.count = 0

    def _mean(self, label):
        v = self.centroids[label][0]
        return v / (np.linalg.norm(v) + 1e-8)

    def _best(self, emb):
        best, score = None, -1.0
        for label in self.centroids:
            c = models.cos(emb, self._mean(label))
            if c > score:
                best, score = label, c
        return best, score

    def _add(self, label, emb, sec):
        c = self.centroids.setdefault(label, [np.zeros_like(emb), 0, 0.0])
        c[0] = c[0] + emb * sec            # 长句权重大
        c[1] += 1
        c[2] += sec

    def peek(self, audio):
        """说话过程中的临时判断：不更新聚类，认不出返回 None。"""
        if len(audio) < SR * 1.5:
            return None
        emb = models.embed_robust(audio[-SR * 8:])
        if len(audio) >= SR * LIVE_NAME_MIN_SEC:
            name, _ = self.db.match(emb)
            if name:
                return name
        best, score = self._best(emb)
        return best if score >= ONLINE_CLUSTER_TH else None

    def assign(self, audio):
        sec = len(audio) / SR
        if sec < MIN_SPK_SEC:
            return self.last or "说话人?"
        emb = models.embed_robust(audio[-SR * 10:])
        label = None
        if sec >= LIVE_NAME_MIN_SEC:
            name, _ = self.db.match(emb)
            if name:
                label = name
        if label is None:
            best, score = self._best(emb)
            full = self.max is not None and len(self.centroids) >= self.max
            if best is not None and (score >= ONLINE_CLUSTER_TH or full or sec < NEW_SPK_MIN_SEC):
                label = best
                if score < ONLINE_CLUSTER_TH:       # 只是“最像”，不够确定：不拿它更新声纹
                    self.last = label
                    return label
            else:
                self.count += 1
                label = f"说话人{self.count}"
        self._add(label, emb, sec)
        self.last = label
        self._merge()
        return self.last

    def _merge(self):
        labels = list(self.centroids)
        for i, a in enumerate(labels):
            for b in labels[i + 1:]:
                if a in self.centroids and b in self.centroids and                         models.cos(self._mean(a), self._mean(b)) >= MERGE_TH:
                    # 保留：认出名字的 > 说得多的
                    keep, drop = (a, b) if (not a.startswith("说话人"), self.centroids[a][2]) >=                         (not b.startswith("说话人"), self.centroids[b][2]) else (b, a)
                    k, d = self.centroids[keep], self.centroids.pop(drop)
                    k[0], k[1], k[2] = k[0] + d[0], k[1] + d[1], k[2] + d[2]
                    if self.last == drop:
                        self.last = keep
                    if self.on_merge:
                        self.on_merge(drop, keep)


class LiveTranscriber:
    def __init__(self, vp_db, on_partial, on_final, language="zh", max_speakers=None, on_merge=None):
        self.language = language
        self.on_partial = on_partial
        self.on_final = on_final
        self.speakers = OnlineSpeakers(vp_db, max_speakers, on_merge)
        self.q = queue.Queue()
        self.pending = np.zeros(0, np.float32)
        self.buf = np.zeros(0, np.float32)
        self.base = 0              # buf[0] 对应的全局采样位置
        self.total = 0             # 已送入 VAD 的采样数
        self.vcache = {}
        self.seg_start = None
        self.last_partial = 0
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def feed(self, audio):
        self.q.put(audio)

    def close(self):
        self.q.put(None)
        self.thread.join()

    # ------------------------------------------------------------
    def _slice(self, a, b):
        return self.buf[max(0, a - self.base): max(0, b - self.base)]

    def _loop(self):
        while True:
            x = self.q.get()
            final = x is None
            if not final:
                self.pending = np.concatenate([self.pending, x])
            while len(self.pending) >= BLOCK:
                blk, self.pending = self.pending[:BLOCK], self.pending[BLOCK:]
                self._vad(blk, False)
            if final:
                blk = np.concatenate([self.pending, np.zeros(BLOCK - len(self.pending), np.float32)])
                self._vad(blk, True)
                if self.seg_start is not None:
                    self._finalize(self.total)
                return
            if self.seg_start is not None and self.q.qsize() < 5:
                now = self.total
                if now - self.seg_start >= SR * MAX_SEGMENT_SEC:
                    self._finalize(now)
                    self.seg_start = now           # 仍在说话，接着开始新的一句
                elif now - self.last_partial >= SR * PARTIAL_INTERVAL:
                    self.last_partial = now
                    seg = self._slice(self.seg_start, now)
                    try:
                        text = recognize(seg, self.language)
                        spk = self.speakers.peek(seg)
                    except Exception as e:  # noqa: BLE001
                        text, spk = f"[识别出错: {e}]", None
                    if text:
                        self.on_partial({"text": text, "start": self.seg_start / SR, "speaker": spk})

    def _vad(self, blk, is_final):
        self.buf = np.concatenate([self.buf, blk])
        self.total += len(blk)
        res = models.vad().generate(input=blk, cache=self.vcache, is_final=is_final,
                                    chunk_size=200, max_end_silence_time=VAD_END_SILENCE_MS,
                                    disable_pbar=True)
        for beg, end in (res[0]["value"] if res else []):
            if beg != -1 and self.seg_start is None:
                self.seg_start = beg * SR // 1000
                self.last_partial = self.seg_start
            if end != -1 and self.seg_start is not None:
                self._finalize(min(end * SR // 1000, self.total))
        # 裁剪历史缓冲
        keep_from = self.total - KEEP
        if self.seg_start is not None:
            keep_from = min(keep_from, self.seg_start)
        if keep_from > self.base:
            self.buf = self.buf[keep_from - self.base:]
            self.base = keep_from

    def _finalize(self, end):
        start, self.seg_start = self.seg_start, None
        audio = self._slice(start, end)
        if len(audio) < SR * 0.3:
            self.on_partial(None)
            return
        try:
            text = recognize_final(audio, self.language)
        except Exception as e:  # noqa: BLE001
            text = f"[识别出错: {e}]"
        if not text:
            self.on_partial(None)
            return
        try:
            speaker = self.speakers.assign(audio)
        except Exception:  # noqa: BLE001
            speaker = "说话人?"
        self.on_final({"start": start / SR, "end": end / SR, "speaker": speaker, "text": text})
