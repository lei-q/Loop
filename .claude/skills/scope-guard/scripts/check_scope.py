#!/usr/bin/env python3
"""对照激活任务单检查当前改动是否越界。用法: check_scope.py [--task T-001]"""
import argparse, sys, os
sys.path.insert(0, os.path.dirname(__file__))
from scope_lib import *

ap = argparse.ArgumentParser()
ap.add_argument("--task")
a = ap.parse_args()
root = project_root()
active = load_active(root)
tid = a.task or (active or {}).get("id")
if not tid:
    sys.exit("没有激活任务，也没指定 --task")
base = (active or {}).get("base", "HEAD")
task = load_task(root, tid)
files, lines = changed_files(root, base), diff_lines(root, base)
v = evaluate(task, files, lines)
print(f"任务 {tid}：改动 {len(files)} 个文件 / {lines} 行（基线 {base[:8]}）")
if v:
    print("越界：\n  - " + "\n  - ".join(v))
    sys.exit(1)
print("范围检查通过。")
