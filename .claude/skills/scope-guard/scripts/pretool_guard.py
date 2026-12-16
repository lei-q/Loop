#!/usr/bin/env python3
"""PreToolUse hook：写文件前按激活任务单的 allow/deny 放行或拦截（exit 2 = 拦截，stderr 回传给模型）。
SCOPE_GUARD=off 可临时关闭；SCOPE_GUARD=warn 只提示不拦截。"""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from scope_lib import *

mode = os.environ.get("SCOPE_GUARD", "strict")
ACTIVATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "activate.py")
if mode == "off":
    sys.exit(0)


def block(msg: str):
    print(msg, file=sys.stderr)
    sys.exit(0 if mode == "warn" else 2)


try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)

root = project_root()
tool, ti = data.get("tool_name", ""), data.get("tool_input", {}) or {}
active = load_active(root)

if tool == "Bash":
    cmd = ti.get("command", "")
    if ".tasks/ACTIVE" in cmd or "activate.py" in cmd:
        block(f"[scope-guard] 激活/切换任务只能由人执行（在会话里用 `! python3 {ACTIVATE} <ID>`）。")
    sys.exit(0)

path = ti.get("file_path") or ti.get("notebook_path")
if not path:
    sys.exit(0)
ab = os.path.realpath(path if os.path.isabs(path) else os.path.join(data.get("cwd") or root, path))
try:
    rel = os.path.relpath(ab, root).replace(os.sep, "/")
except ValueError:
    sys.exit(0)
if rel.startswith(".."):
    sys.exit(0)  # 项目外（如 /tmp）不管

if rel == f"{TASK_DIR}/ACTIVE":
    block("[scope-guard] 禁止直接修改 .tasks/ACTIVE。")

if active is None:
    if rel.startswith(TASK_DIR + "/"):
        sys.exit(0)  # 起草任务单阶段：只允许写 .tasks/
    block("[scope-guard] 当前没有激活的任务单，不允许改代码。请先用 task-contract skill 起草 .tasks/T-xxx.md，"
          f"等人审批并激活后再动手（激活命令由人执行：! python3 {ACTIVATE} <ID>）。")

tid = active["id"]
if rel.startswith(TASK_DIR + "/"):
    if rel in (f"{TASK_DIR}/{tid}.requests.md", f"{TASK_DIR}/backlog.md"):
        sys.exit(0)
    block(f"[scope-guard] 任务单 {tid} 已锁定，不可修改。需要变更范围，请追加到 .tasks/{tid}.requests.md 然后停下等人决定。")
if rel.startswith(".claude/"):
    block("[scope-guard] 激活期间禁止修改 .claude/ 下的配置。")

try:
    task = load_task(root, tid)
except Exception as e:
    block(f"[scope-guard] 读取任务单 {tid} 失败：{e}")
why = check_path(task, rel)
if why:
    block(f"[scope-guard] 拦截：{rel} {why}（任务 {tid}）。\n"
          f"不要绕过。如果确实必须改它：在 .tasks/{tid}.requests.md 追加一条 `## SCR-n`，写明 文件/原因/不改的后果/替代方案，"
          f"然后停止工作，等人决定。")
sys.exit(0)
