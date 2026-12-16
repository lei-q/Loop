#!/usr/bin/env python3
"""汇总 .tasks/metrics.jsonl：越界率、首次通过率、平均文件数。"""
import json, os, statistics as st, sys
sys.path.insert(0, os.path.dirname(__file__))
from scope_lib import *

p = project_root() / TASK_DIR / "metrics.jsonl"
if not p.exists():
    sys.exit("还没有指标数据（先用 finish_task.py 完成几个任务）。")
rows = [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()]
n = len(rows)
pct = lambda k: 100 * sum(1 for r in rows if r[k]) / n
print(f"已完成任务: {n}")
print(f"越界修改率: {pct('ever_violated'):.0f}%   (目标 <10%)")
print(f"一次通过率: {pct('first_pass'):.0f}%")
print(f"平均文件数: {st.mean(r['files'] for r in rows):.1f}  中位数 {st.median(r['files'] for r in rows)}   (目标 ≤5；持续上升=架构问题)")
print(f"平均改动行: {st.mean(r['diff_lines'] for r in rows):.0f}")
print(f"每任务范围变更请求: {st.mean(r['scope_requests'] for r in rows):.1f}   (偏高=任务单边界划得不准，或架构耦合)")
print("最近 5 个:", ", ".join(f"{r['id']}({r['files']}f)" for r in rows[-5:]))
