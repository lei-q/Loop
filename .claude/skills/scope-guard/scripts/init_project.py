#!/usr/bin/env python3
"""插件模式下的一次性项目初始化（脚本安装模式 install.py 已包含此步骤）。
在项目根目录运行：创建 .tasks/、backlog.md，并把 ACTIVE 与验证日志加入 .gitignore。幂等。"""
import os, sys
from pathlib import Path
sys.path.insert(0, os.path.dirname(__file__))
from scope_lib import project_root, TASK_DIR

root = project_root()
(root / TASK_DIR).mkdir(exist_ok=True)
bl = root / TASK_DIR / "backlog.md"
if not bl.exists():
    bl.write_text("# Backlog（顺手发现、本任务不修的问题）\n", encoding="utf-8")
gi = root / ".gitignore"
cur = gi.read_text(encoding="utf-8") if gi.exists() else ""
add = [l for l in (".tasks/ACTIVE", ".tasks/.last-verify.log") if l not in cur]
if add:
    gi.write_text(cur.rstrip("\n") + ("\n" if cur else "") + "\n".join(add) + "\n", encoding="utf-8")
print(f"已初始化 {root}/{TASK_DIR}" + (f"，.gitignore 新增 {add}" if add else ""))
print("请提交：git add .tasks .gitignore && git commit -m 'chore: init scope kit'（activate.py 需要干净的工作区和至少一个 commit）")
