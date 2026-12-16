#!/usr/bin/env python3
"""收尾：范围检查 → 验证闸门 → 记录指标 → 关闭任务。失败返回非 0，修复后可重复执行。"""
import argparse, json, re, subprocess, sys, os, datetime
from pathlib import Path
sys.path.insert(0, os.path.dirname(__file__))
from scope_lib import *

ap = argparse.ArgumentParser()
ap.add_argument("--verify-cmd", help="默认使用同级 context-discipline skill 的 scripts/verify.sh")
ap.add_argument("--skip-verify", action="store_true")
a = ap.parse_args()
root = project_root()
active = load_active(root)
if not active:
    sys.exit("没有激活任务。")
tid, base = active["id"], active.get("base", "HEAD")
task = load_task(root, tid)
active["finish_attempts"] = active.get("finish_attempts", 0) + 1
files, lines = changed_files(root, base), diff_lines(root, base)
v = evaluate(task, files, lines)
if v:
    active["ever_violated"] = True
    save_active(root, active)
    print("范围检查失败：\n  - " + "\n  - ".join(v))
    sys.exit(1)
ok = True
if not a.skip_verify:
    verify_sh = Path(__file__).resolve().parents[2] / "context-discipline" / "scripts" / "verify.sh"  # 与本脚本同级的 skill，脚本安装/插件安装都适用
    cmd = a.verify_cmd or f"bash {verify_sh}"
    r = subprocess.run(cmd, shell=True, cwd=root, capture_output=True, text=True)
    print((r.stdout + r.stderr).strip()[-3000:])
    ok = r.returncode == 0
save_active(root, active)
if not ok:
    print("验证未通过，任务不能关闭。")
    sys.exit(1)
req = root / TASK_DIR / f"{tid}.requests.md"
scr = len(re.findall(r"(?m)^##\s+SCR-", req.read_text(encoding="utf-8"))) if req.exists() else 0
rec = {"id": tid, "finished": datetime.datetime.now().isoformat(timespec="seconds"),
       "files": len(files), "diff_lines": lines, "scope_requests": scr,
       "ever_violated": active.get("ever_violated", False),
       "first_pass": active["finish_attempts"] == 1}
with open(root / TASK_DIR / "metrics.jsonl", "a", encoding="utf-8") as f:
    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
set_status(root, tid, "done")
active_file(root).unlink(missing_ok=True)
print(f"任务 {tid} 完成：{len(files)} 文件 / {lines} 行，首次通过={rec['first_pass']}，范围变更请求={scr}")
