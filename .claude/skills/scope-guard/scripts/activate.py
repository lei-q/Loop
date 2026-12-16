#!/usr/bin/env python3
"""激活任务单（由人执行）：校验任务单 → 记录基线 commit → 写 .tasks/ACTIVE。
用法: activate.py T-001 | activate.py --deactivate"""
import argparse, subprocess, sys, os, datetime
sys.path.insert(0, os.path.dirname(__file__))
from scope_lib import *

ap = argparse.ArgumentParser()
ap.add_argument("id", nargs="?")
ap.add_argument("--deactivate", action="store_true")
ap.add_argument("--force", action="store_true", help="忽略工作区不干净")
a = ap.parse_args()
root = project_root()

if a.deactivate:
    active_file(root).unlink(missing_ok=True)
    print("已取消激活。")
    sys.exit(0)
if not a.id:
    ap.error("需要任务 ID，例如 T-001")
if load_active(root):
    sys.exit(f"已有激活任务 {load_active(root)['id']}，请先 finish_task.py 或 --deactivate。")
p = task_path(root, a.id)
if not p.exists():
    sys.exit(f"找不到 {p}")
t = load_task(root, a.id)
text = p.read_text(encoding="utf-8")
problems = []
if not t.get("allow"):
    problems.append("allow 为空")
for sec in ("## 目标", "## Non-goals", "## 验收"):
    if sec not in text:
        problems.append(f"缺少章节 {sec}")
if "TODO" in text:
    problems.append("任务单里还有 TODO 未填")
if problems:
    sys.exit("任务单不合格：\n  - " + "\n  - ".join(problems))
dirty = [l for l in subprocess.run(["git", "status", "--porcelain"], cwd=root, capture_output=True,
         text=True).stdout.splitlines() if not l[3:].startswith(TASK_DIR + "/")]
if dirty and not a.force:
    sys.exit("工作区有未提交改动，基线会被污染。请先提交/暂存，或加 --force：\n  " + "\n  ".join(dirty[:10]))
sha = head_sha(root)
if not sha:
    sys.exit("仓库还没有任何 commit。")
save_active(root, {"id": a.id, "base": sha, "started": datetime.datetime.now().isoformat(timespec="seconds"),
                   "finish_attempts": 0, "ever_violated": False})
set_status(root, a.id, "in-progress")
print(f"已激活 {a.id}，基线 {sha[:8]}。allow={t.get('allow')} deny={t.get('deny', [])}")
