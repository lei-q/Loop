#!/usr/bin/env python3
"""把 import-linter 当前报出的违规导入转成 ignore_imports 清单（冻结存量债务）。
用法: freeze_importlinter.py [--runner "uv run"]   输出可直接粘贴进对应 contract 的 ignore_imports。
注意：会把所有 contract 的违规混在一起输出，请按 contract 名称分别粘贴，并人工确认。"""
import argparse, re, subprocess, sys

ap = argparse.ArgumentParser()
ap.add_argument("--runner", default="", help='例如 "uv run" 或 "poetry run"')
a = ap.parse_args()
cmd = (a.runner + " lint-imports --verbose").split()
out = subprocess.run([c for c in cmd if c], capture_output=True, text=True)
text = out.stdout + out.stderr
lines = text.splitlines()
broken = {m.group(1) for l in lines if (m := re.match(r"^(.+?)\s+BROKEN\s*$", l.strip()))}
cur, found = None, {}
for i, line in enumerate(lines):
    t = line.strip()
    # 详情段里，契约名后面紧跟一行纯横线
    if t in broken and i + 1 < len(lines) and re.fullmatch(r"-{3,}", lines[i + 1].strip()):
        cur = t
        continue
    m = re.match(r"^\s*-\s*([\w.]+)\s+->\s+([\w.]+)\s+\(l\.\d+", line)
    if m and cur:
        found.setdefault(cur, set()).add(f'    "{m.group(1)} -> {m.group(2)}",')
if not found:
    print("没有发现违规（或输出格式无法解析）。原始输出如下：\n" + text[-1500:])
    sys.exit(0)
for name, lines in found.items():
    print(f"# contract: {name}\nignore_imports = [")
    print("\n".join(sorted(lines)))
    print("]\n")
