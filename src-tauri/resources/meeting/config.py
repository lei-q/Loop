"""Only the host-selected, isolated meeting directory is writable."""
import os
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ["LOOP_MEETING_DATA"]).resolve()
MODEL_CACHE = DATA / "models"
RECORDINGS_DIR = DATA / "recordings"
FAVORITES_DIR = DATA / "favorites"
HOTWORDS_FILE = DATA / "hotwords.txt"
SETTINGS_FILE = DATA / "settings.json"
VERSION = "1"
for folder in (RECORDINGS_DIR, FAVORITES_DIR, MODEL_CACHE):
    folder.mkdir(parents=True, exist_ok=True)

def meeting_path(mid):
    if not mid or mid in (".", "..") or any(c in mid for c in "/\\:\0") or mid.rstrip(". ") != mid:
        raise ValueError("无效的会议编号")
    for base in (FAVORITES_DIR, RECORDINGS_DIR):
        path = base / mid
        if path.resolve().parent != base.resolve() or path.is_symlink():
            raise ValueError("无效的会议路径")
        if path.is_dir():
            return path
    return path


SR = 16000                                # 统一采样率

# ---- 实时转写 ----
LIVE_ASR_MODEL = "iic/SenseVoiceSmall"    # 快速、支持中英日韩粤混说
VAD_MODEL = "fsmn-vad"
SPK_MODEL = "cam++"
PARTIAL_INTERVAL = 0.8                    # 说话过程中每隔多少秒刷新一次临时字幕
MAX_SEGMENT_SEC = 15.0                    # 单句最长时长，超过则强制断句
VAD_END_SILENCE_MS = 500                  # 停顿多久算一句话结束（越小越容易在换人处断开）
NEW_SPK_MIN_SEC = 2.0                     # 至少这么长的一句话，才可能被认成“新的说话人”
MERGE_TH = 0.72                           # 实时：保守合并，避免不同的人被合成一人
MIN_SPK_SEC = 1.0                         # 短于此时长的片段不单独判断说话人

# ---- 会后精校 ----
OFFLINE_ASR_MODEL = "paraformer-zh"       # Paraformer-large（支持热词）
PUNC_MODEL = "ct-punc"
ENROLLED_MARGIN = 0.12                    # 最像的人要比第二像的人高出这么多，才算认出
LIVE_NAME_MIN_SEC = 2.0                   # 实时字幕里，至少这么长的一句话才拿去和声纹库比对
OFFLINE_CLUSTER_TH = 0.58
ONLINE_CLUSTER_TH = 0.60                  # 实时聚类：归为已有说话人的阈值

LANGUAGES = {                             # 设置项 -> (实时 SenseVoice 语种, 精校用的模型)
    "zh": ("zh", "paraformer"),           # 中文（推荐）
    "mixed": ("auto", "paraformer"),      # 中英混合
    "en": ("en", "sensevoice"),
    "yue": ("yue", "sensevoice"),         # 粤语
    "ja": ("ja", "sensevoice"),           # 日语
    "ko": ("ko", "sensevoice"),           # 韩语
}
LANG_NAMES = {"zh": "中文", "mixed": "中英混合", "en": "英文", "yue": "粤语", "ja": "日语", "ko": "韩语"}
FOREIGN = {"en", "ja", "ko"}              # 这些语种的内容会翻译成中文


def load_settings():
    import json
    d = {"language": "zh", "ai_auto": False, "ai_proofread": False, "ai_translate": False,
         "enabled": False}
    if SETTINGS_FILE.exists():
        try:
            d.update(json.loads(SETTINGS_FILE.read_text(encoding="utf-8")))
        except ValueError:
            pass
    if d["language"] not in LANGUAGES:
        d["language"] = "zh"
    return d


_settings_lock = threading.Lock()


def save_settings(**kw):
    import json
    with _settings_lock:
        d = load_settings()
        d.update(kw)
        tmp = SETTINGS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(SETTINGS_FILE)
        return d
