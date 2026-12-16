#!/usr/bin/env python3
"""Stop hook：模型想收工时检查有没有越界；有则 exit 2 让它先处理（只拦一次，避免死循环）。"""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from scope_lib import *

if os.environ.get("SCOPE_GUARD", "strict") != "strict":
    sys.exit(0)
try:
    data = json.load(sys.stdin)
except Exception:
    data = {}
if data.get("stop_hook_active"):
    sys.exit(0)
root = project_root()
active = load_active(root)
if not active:
    sys.exit(0)
try:
    task = load_task(root, active["id"])
except Exception:
    sys.exit(0)
base = active.get("base", "HEAD")
v = evaluate(task, changed_files(root, base), diff_lines(root, base))
if v:
    print(f"[scope-guard] 任务 {active['id']} 存在越界改动，请先处理再结束：\n  - " + "\n  - ".join(v) +
          f"\n处理方式：回滚越界改动；或写 .tasks/{active['id']}.requests.md 申请范围变更并停下等人。", file=sys.stderr)
    sys.exit(2)
sys.exit(0)
