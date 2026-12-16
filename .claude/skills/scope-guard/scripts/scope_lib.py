#!/usr/bin/env python3
"""scope-guard 公共库：任务单解析、路径匹配、git 改动统计。仅依赖标准库。"""
import json, os, re, subprocess
from pathlib import Path

TASK_DIR = ".tasks"


def project_root() -> Path:
    env = os.environ.get("CLAUDE_PROJECT_DIR")
    if env:
        return Path(os.path.realpath(env))
    try:
        out = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True,
                             text=True, check=True).stdout.strip()
        return Path(os.path.realpath(out))
    except Exception:
        return Path(os.path.realpath(os.getcwd()))


def _unq(v: str) -> str:
    return v.strip().strip("'\"")


def parse_frontmatter(text: str) -> dict:
    m = re.match(r"^---\s*\n(.*?)\n---\s*(?:\n|$)", text, re.S)
    if not m:
        raise ValueError("任务单缺少 YAML frontmatter")
    data, key = {}, None
    for raw in m.group(1).splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        if s.startswith("- ") and key is not None:
            data[key].append(_unq(s[2:].split(" #")[0]))
            continue
        if ":" in s:
            k, v = s.split(":", 1)
            k, v = k.strip(), v.split(" #")[0].strip()
            if v == "":
                data[k], key = [], k
            elif v == "[]":
                data[k], key = [], None
            else:
                data[k], key = _unq(v), None
    for k in ("max_files", "max_diff_lines"):
        if isinstance(data.get(k), str) and data[k].isdigit():
            data[k] = int(data[k])
    return data


def task_path(root: Path, tid: str) -> Path:
    return root / TASK_DIR / f"{tid}.md"


def load_task(root: Path, tid: str) -> dict:
    return parse_frontmatter(task_path(root, tid).read_text(encoding="utf-8"))


def set_status(root: Path, tid: str, status: str) -> None:
    p = task_path(root, tid)
    t = p.read_text(encoding="utf-8")
    t = re.sub(r"(?m)^status:.*$", f"status: {status}", t, count=1)
    p.write_text(t, encoding="utf-8")


def active_file(root: Path) -> Path:
    return root / TASK_DIR / "ACTIVE"


def load_active(root: Path):
    p = active_file(root)
    if not p.exists():
        return None
    raw = p.read_text(encoding="utf-8").strip()
    try:
        return json.loads(raw)
    except Exception:
        return {"id": raw, "base": "HEAD"}


def save_active(root: Path, active: dict) -> None:
    active_file(root).write_text(json.dumps(active, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------- 路径匹配 ----------
def _glob_re(pat: str):
    pat = pat[2:] if pat.startswith("./") else pat
    i, out = 0, ""
    while i < len(pat):
        c = pat[i]
        if pat.startswith("**/", i):
            out += "(?:.*/)?"; i += 3; continue
        if pat.startswith("**", i):
            out += ".*"; i += 2; continue
        out += "[^/]*" if c == "*" else "[^/]" if c == "?" else re.escape(c)
        i += 1
    return re.compile("^" + out + "$")


def matches(path: str, patterns) -> bool:
    for p in patterns:
        if p.endswith("/"):
            p += "**"
        if _glob_re(p).match(path):
            return True
        if not any(ch in p for ch in "*?") and path.startswith(p.rstrip("/") + "/"):
            return True
    return False


def check_path(task: dict, rel: str):
    """单个路径是否允许修改；返回 None 或原因。deny 优先于 allow。"""
    if matches(rel, task.get("deny", [])):
        return "命中任务单 deny 列表"
    if not matches(rel, task.get("allow", [])):
        return "不在任务单 allow 范围内"
    return None


# ---------- git ----------
def _git(root: Path, *args) -> str:
    r = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True)
    return r.stdout


def head_sha(root: Path) -> str:
    return _git(root, "rev-parse", "HEAD").strip()


def changed_files(root: Path, base: str):
    files = {f for f in _git(root, "diff", "--name-only", base).splitlines() if f}
    files |= {f for f in _git(root, "ls-files", "--others", "--exclude-standard").splitlines() if f}
    return sorted(f for f in files if not f.startswith(TASK_DIR + "/"))


def diff_lines(root: Path, base: str) -> int:
    n = 0
    for line in _git(root, "diff", "--numstat", base).splitlines():
        a, d, f = (line.split("\t") + ["", "", ""])[:3]
        if f.startswith(TASK_DIR + "/"):
            continue
        n += (int(a) if a.isdigit() else 0) + (int(d) if d.isdigit() else 0)
    for f in _git(root, "ls-files", "--others", "--exclude-standard").splitlines():
        if f.startswith(TASK_DIR + "/"):
            continue
        try:
            n += len((root / f).read_text(encoding="utf-8", errors="ignore").splitlines())
        except Exception:
            pass
    return n


def evaluate(task: dict, files, lines: int):
    v = []
    for f in files:
        why = check_path(task, f)
        if why:
            v.append(f"{f}  ← {why}")
    mf, ml = task.get("max_files"), task.get("max_diff_lines")
    if isinstance(mf, int) and len(files) > mf:
        v.append(f"改动文件数 {len(files)} 超过上限 {mf}")
    if isinstance(ml, int) and lines > ml:
        v.append(f"改动行数 {lines} 超过上限 {ml}")
    return v
