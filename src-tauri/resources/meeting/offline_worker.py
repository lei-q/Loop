"""在独立子进程里跑一次会后精校，崩溃也不会影响主程序和正在进行的录音。

用法：python offline_worker.py <音频> <会议文件夹> [人数] [语言]
进度以 JSON 行输出到 stdout：{"stage": "..."} / {"done": {...}} / {"error": "..."}
"""
import faulthandler
import json
import sys
import traceback

faulthandler.enable(sys.stderr, all_threads=True)   # 原生崩溃时把调用栈写进 offline.log


def say(**kw):
    sys.stdout.write(json.dumps(kw, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    audio, meeting_dir = sys.argv[1], sys.argv[2]
    n = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3].isdigit() else None
    language = sys.argv[4] if len(sys.argv) > 4 else "zh"
    try:
        say(stage="加载精校模型")
        import offline
        result = offline.transcribe(audio, meeting_dir, None,
                                    progress=lambda m: say(stage=m.rstrip("…")), num_speakers=n,
                                    language=language, asr_model=sys.argv[5] if len(sys.argv) > 5 else None)
        say(done={"duration": result["duration"], "needs": len(
            [s for s, i in result["speakers"].items() if not i.get("matched")])})
    except Exception as e:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        say(error=str(e) or type(e).__name__)
        sys.exit(1)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
