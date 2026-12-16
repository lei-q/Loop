#!/usr/bin/env python3
"""创建任务单骨架：自动编号、识别技术栈并预置 deny 默认值。Non-goals/验收仍留 TODO，必须由 AI 填写、人审批。
用法: new_task.py "标题" --type feature --allow 'src/orders/**' --allow 'tests/orders/**' [--max-files 8] [--max-diff-lines 400]"""
import argparse, os, re, subprocess, sys
from pathlib import Path

DENY = {
    "java": ["pom.xml", "build.gradle*", "settings.gradle*", "src/main/resources/db/migration/**",
             "src/main/resources/application*.yml", "src/main/resources/application*.properties"],
    "python": ["pyproject.toml", "uv.lock", "poetry.lock", "requirements*.txt", "alembic.ini",
               "alembic/versions/**", "migrations/**", ".env*"],
    "node": ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "tsconfig*.json",
             ".env*", "**/migrations/**", "eslint.config.*", ".eslintrc*", "jest.config.*", "vitest.config.*"],
    "rust": ["Cargo.toml", "**/Cargo.toml", "Cargo.lock", "build.rs", "rust-toolchain*", ".cargo/**", "migrations/**"],
}


def root():
    e = os.environ.get("CLAUDE_PROJECT_DIR")
    if e:
        return Path(e)
    return Path(subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True).stdout.strip() or ".")


def stacks(r: Path):
    s = []
    if any((r / m).exists() for m in ("pom.xml", "build.gradle", "build.gradle.kts")): s.append("java")
    if any((r / m).exists() for m in ("pyproject.toml", "requirements.txt", "setup.py")): s.append("python")
    if (r / "package.json").exists(): s.append("node")
    if (r / "Cargo.toml").exists(): s.append("rust")
    return s


ap = argparse.ArgumentParser()
ap.add_argument("title")
ap.add_argument("--type", default="feature", choices=["feature", "bugfix", "refactor"])
ap.add_argument("--allow", action="append", required=True)
ap.add_argument("--deny", action="append", default=[])
ap.add_argument("--max-files", type=int, default=8)
ap.add_argument("--max-diff-lines", type=int, default=400)
a = ap.parse_args()
r = root()
td = r / ".tasks"
td.mkdir(exist_ok=True)
n = max([int(m.group(1)) for p in td.glob("T-*.md") if (m := re.match(r"T-(\d+)\.md$", p.name))] + [0]) + 1
tid = f"T-{n:03d}"
deny = []
for s in stacks(r):
    deny += [d for d in DENY[s] if d not in deny]
deny += [d for d in a.deny if d not in deny]
deny = [d for d in deny if d not in a.allow]
fm = ["---", f"id: {tid}", f"title: {a.title}", f"type: {a.type}", "status: draft", "allow:"]
fm += [f"  - {x}" for x in a.allow] + ["deny:"] + [f"  - {x}" for x in deny]
fm += [f"max_files: {a.max_files}", f"max_diff_lines: {a.max_diff_lines}", "---", ""]
tpl = (Path(__file__).resolve().parent.parent / "assets" / "task-template.md").read_text(encoding="utf-8")
body = tpl.split("\n---\n", 1)[1]
(td / f"{tid}.md").write_text("\n".join(fm) + body, encoding="utf-8")
act = Path(__file__).resolve().parents[2] / "scope-guard" / "scripts" / "activate.py"
print(f"已创建 .tasks/{tid}.md（技术栈: {','.join(stacks(r)) or '未识别'}）。请填写 TODO 项：目标 / Non-goals / 验收 / 必读上下文，然后停下等人审批。")
print(f"人审批后激活（只能由人执行）:  ! python3 {act} {tid}")
if not (r / ".gitignore").exists() or ".tasks/ACTIVE" not in (r / ".gitignore").read_text(encoding="utf-8"):
    print("提示：.gitignore 里还没有 .tasks/ACTIVE，建议先运行一次 scope-guard 的 init_project.py")
