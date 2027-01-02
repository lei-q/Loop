"""On-demand meeting environment. Library browsing needs only Python."""
import importlib.util
import os
import shutil
import subprocess
import sys
import threading
import service as s
from config import DATA, ROOT

runtime = DATA / "runtime"
python = runtime / ("Scripts/python.exe" if os.name=="nt" else "bin/python")
ready = runtime / "ready-v1"
required = ("torch","torchaudio","funasr","soxr","soundfile","jieba","docx","PIL","pyaudiowpatch" if os.name=="nt" else "sounddevice")
available = all(importlib.util.find_spec(name) for name in required)
setup = {"stage":"","error":"","restart":False}
install_lock = threading.Lock()

def status():
    return dict(setup, available=available, ffmpeg=bool(shutil.which("ffmpeg")), python=sys.version.split()[0])

def install(cpu):
    if s.rec or s.state["models"]=="loading" or any(s._busy(j["id"]) for j in s.jobs):
        raise ValueError("请等录音和转写结束")
    if not install_lock.acquire(blocking=False):
        raise ValueError("会议组件正在安装")
    setup.update(stage="准备 Python 环境", error="", restart=False)
    def work():
        def run(*args):
            subprocess.run(list(args), check=True, stdout=log, stderr=log, stdin=subprocess.DEVNULL,
                            creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        try:
            if not (3,11)<=sys.version_info[:2]<=(3,12):
                raise ValueError("请使用 Python 3.11 或 3.12 安装会议组件")
            with (DATA/"install.log").open("w",encoding="utf8") as log:
                run(sys.executable,"-I","-m","venv",runtime)
                pip=[python,"-I","-m","pip","install","--disable-pip-version-check"]
                gpu=not cpu and os.name=="nt" and shutil.which("nvidia-smi") and subprocess.run(
                    ["nvidia-smi","-L"], stdout=log,stderr=log,creationflags=subprocess.CREATE_NO_WINDOW).returncode==0
                setup["stage"]="安装 PyTorch · "+("NVIDIA" if gpu else "CPU")
                run(*pip,"torch==2.6.0","torchaudio==2.6.0",*(["--index-url",
                    "https://download.pytorch.org/whl/"+("cu124" if gpu else "cpu")] if os.name=="nt" else []))
                setup["stage"]="安装语音识别、音频和导出组件"
                run(*pip,"-r",ROOT/"requirements.txt")
                setup["stage"]="检查语音环境"
                run(python,"-I","-c","import "+",".join(required))
                ready.touch()
                setup.update(restart=True,stage="")
        except Exception as exc:
            setup.update(error=f"安装失败 · {exc}。详见 {DATA / 'install.log'}", stage="")
        finally:
            install_lock.release()
    threading.Thread(target=work,daemon=True).start()
    return status()

def load():
    if not available:
        raise ValueError("请先安装会议组件")
    with s.lock:
        if s.state["models"] not in ("loading","ready"):
            s.state.update(models="loading",error=None)
            threading.Thread(target=s.preload,daemon=True).start()
    return status()

