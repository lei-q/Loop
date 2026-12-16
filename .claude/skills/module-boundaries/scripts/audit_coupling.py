#!/usr/bin/env python3
"""多语言模块耦合审计（Java / Python / TypeScript / JavaScript / Rust）。仅标准库。
输出：模块依赖、循环依赖(SCC)、扇入扇出、git 改动足迹、共同变更对。
用法: audit_coupling.py [--lang auto|java|python|ts|js|rust] [--src DIR] [--depth 1] [--since 6.months]
  --src 指向"其子目录就是模块"的目录：java=src/main/java  python=app 或 src/<pkg>  ts/js=src  rust=src 或 crates"""
import argparse, collections, itertools, re, statistics as st, subprocess, sys
from pathlib import Path

EXT = {"java": {".java"}, "python": {".py"}, "ts": {".ts", ".tsx", ".mts", ".cts"},
       "js": {".js", ".jsx", ".mjs", ".cjs"}, "rust": {".rs"}}
SKIP_DIRS = {"node_modules", "dist", "build", "target", ".venv", "venv", "__pycache__", ".git", "coverage"}
TEST_RE = re.compile(r"(\.(spec|test)\.[jt]sx?$)|(^|/)(tests?|__tests__)/|(^|/)test_[^/]*\.py$|_test\.py$")


def detect_lang():
    for lang, marks in (("rust", ["Cargo.toml"]), ("java", ["pom.xml", "build.gradle", "build.gradle.kts"]),
                        ("ts", ["tsconfig.json"]), ("js", ["package.json"]),
                        ("python", ["pyproject.toml", "requirements.txt", "setup.py"])):
        if any(Path(m).exists() for m in marks):
            return lang
    sys.exit("无法自动识别语言，请用 --lang 指定")


def default_src(lang):
    cands = {"java": ["src/main/java"], "python": ["app", "src"], "ts": ["src"], "js": ["src"],
             "rust": ["crates", "src"]}[lang]
    for c in cands:
        if Path(c).is_dir():
            return c
    return "."


def walk(src: Path, lang, include_tests):
    for p in src.rglob("*"):
        if not p.is_file() or p.suffix not in EXT[lang]:
            continue
        if any(part in SKIP_DIRS for part in p.parts):
            continue
        rel = p.relative_to(src).as_posix()
        if lang in ("ts", "js") and p.name.endswith(".d.ts"):
            continue
        if not include_tests and TEST_RE.search(rel):
            continue
        yield p


def resolve_dirs(root: Path, segs, depth, allow_file_stem=False):
    out, cur = [], root
    for s in segs:
        if len(out) >= depth:
            break
        if (cur / s).is_dir():
            out.append(s); cur = cur / s
        elif allow_file_stem and (cur / f"{s}.rs").exists():
            out.append(s); break
        else:
            break
    return ".".join(out) or "(root)"


# ---------------- 各语言扫描：返回 [(module, set(dep_modules))] ----------------
JAVA_IMPORT = re.compile(r"^\s*import\s+(static\s+)?([\w.]+(?:\.\*)?)\s*;", re.M)
JAVA_PKG = re.compile(r"^\s*package\s+([\w.]+)\s*;", re.M)


def _java_pkg(static, name):
    parts = name.split(".")
    wild = parts[-1] == "*"
    if wild:
        parts = parts[:-1]
    if static:
        parts = parts[:-1] if wild else parts[:-2]
    elif not wild:
        parts = parts[:-1]
    return ".".join(parts)


def _java_mod(pkg, base, depth):
    if pkg == base:
        return "(root)"
    if not pkg.startswith(base + "."):
        return None
    return ".".join(pkg[len(base) + 1:].split(".")[:depth])


def scan_java(src, files, a):
    info = []
    for f in files:
        t = f.read_text(encoding="utf-8", errors="ignore")
        m = JAVA_PKG.search(t)
        if m:
            info.append((f, m.group(1), t))
    base = a.base_package
    if not base:
        common = []
        for parts in zip(*[p.split(".") for _, p, _ in info]):
            if len(set(parts)) != 1:
                break
            common.append(parts[0])
        base = ".".join(common)
    a._java_base = base
    res = []
    for f, pkg, t in info:
        s = _java_mod(pkg, base, a.depth)
        if not s:
            continue
        deps = {d for st_, n in JAVA_IMPORT.findall(t)
                if (d := _java_mod(_java_pkg(st_, n), base, a.depth)) and d != s}
        res.append((s, deps))
    return res


PY_FROM = re.compile(r"^\s*from\s+(\.*)([\w.]*)\s+import\s+(.+)$", re.M)
PY_IMP = re.compile(r"^\s*import\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)", re.M)


def scan_python(src, files, a):
    pkg = a.package or src.resolve().name
    res = []
    for f in files:
        rel = f.relative_to(src)
        s = resolve_dirs(src, list(rel.parts[:-1]), a.depth)
        t = f.read_text(encoding="utf-8", errors="ignore")
        deps = set()

        def add_abs(segs):
            d = resolve_dirs(src, segs, a.depth)
            if d != s:
                deps.add(d)
        for dots, mod, names in PY_FROM.findall(t):
            if dots:
                up = list(rel.parts[:-1])
                up = up[:len(up) - (len(dots) - 1)] if len(dots) > 1 else up
                segs = up + [x for x in mod.split(".") if x]
                if not mod:  # from .. import payments
                    for n in re.split(r"[,\s()]+", names):
                        if n and n != "as":
                            add_abs(up + [n])
                else:
                    add_abs(segs)
            else:
                parts = mod.split(".")
                if parts[0] == pkg:
                    add_abs(parts[1:])
        for imp in PY_IMP.findall(t):
            for item in imp.split(","):
                parts = item.strip().split(" as ")[0].split(".")
                if parts[0] == pkg:
                    add_abs(parts[1:])
        res.append((s, deps))
    return res


TS_IMP = re.compile(r"""(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)""", re.S)


def scan_ts(src, files, a):
    aliases = {"@/": "", "~/": "", "src/": ""}
    for kv in a.alias or []:
        k, v = kv.split("=", 1)
        aliases[k] = v.strip("/")
    res = []
    for f in files:
        rel = f.relative_to(src)
        s = resolve_dirs(src, list(rel.parts[:-1]), a.depth)
        t = f.read_text(encoding="utf-8", errors="ignore")
        deps = set()
        for m in TS_IMP.finditer(t):
            spec = next(g for g in m.groups() if g)
            segs = None
            if spec.startswith("."):
                target = (f.parent / spec).resolve()
                try:
                    segs = list(target.relative_to(src.resolve()).parts)
                except ValueError:
                    continue
            else:
                for pre, rep in aliases.items():
                    if spec.startswith(pre):
                        segs = [x for x in (rep + "/" + spec[len(pre):]).split("/") if x]
                        break
            if segs is None:
                continue
            d = resolve_dirs(src, segs, a.depth)
            if d != s:
                deps.add(d)
        res.append((s, deps))
    return res


def scan_rust(src, files, a):
    res = []
    crates = [d for d in src.iterdir() if (d / "Cargo.toml").exists()] if src.is_dir() else []
    if crates:  # workspace：以 crate 为模块，依赖取自 Cargo.toml 的 path 依赖
        names = {}
        for c in crates:
            m = re.search(r'(?m)^\s*name\s*=\s*"([^"]+)"', (c / "Cargo.toml").read_text(encoding="utf-8"))
            names[m.group(1) if m else c.name] = c.name
        for c in crates:
            txt = (c / "Cargo.toml").read_text(encoding="utf-8")
            deps = set()
            for dep in re.findall(r'(?m)^\s*([\w-]+)\s*=\s*\{[^}]*\bpath\s*=', txt):
                if dep in names and names[dep] != c.name:
                    deps.add(names[dep])
            for dep in re.findall(r'(?m)^\[(?:dev-)?dependencies\.([\w-]+)\]', txt):
                if dep in names:
                    deps.add(names[dep])
            n_files = len([f for f in files if c in f.parents]) or 1
            res.extend([(c.name, deps if i == 0 else set()) for i in range(n_files)])
        return res
    for f in files:  # 单 crate：以 src 下顶层 mod 为模块
        rel = f.relative_to(src)
        parts = list(rel.parts)
        stem_parts = parts[:-1] if len(parts) > 1 else ([] if parts[0] in ("main.rs", "lib.rs") else [Path(parts[0]).stem])
        s = ".".join(stem_parts[:a.depth]) or "(root)"
        t = re.sub(r"//.*", "", f.read_text(encoding="utf-8", errors="ignore"))
        deps = set()
        for m in re.finditer(r"\bcrate::((?:\w+::)*\w+)", t):
            d = resolve_dirs(src, m.group(1).split("::"), a.depth, allow_file_stem=True)
            if d != s:
                deps.add(d)
        res.append((s, deps))
    return res


SCANNERS = {"java": scan_java, "python": scan_python, "ts": scan_ts, "js": scan_ts, "rust": scan_rust}


def scc(graph):
    idx, low, on, stack, res, c = {}, {}, set(), [], [], [0]
    sys.setrecursionlimit(10000)

    def go(v):
        idx[v] = low[v] = c[0]; c[0] += 1; stack.append(v); on.add(v)
        for w in graph.get(v, ()):
            if w not in idx:
                go(w); low[v] = min(low[v], low[w])
            elif w in on:
                low[v] = min(low[v], idx[w])
        if low[v] == idx[v]:
            comp = []
            while True:
                w = stack.pop(); on.discard(w); comp.append(w)
                if w == v:
                    break
            if len(comp) > 1:
                res.append(sorted(comp))
    for v in list(graph):
        if v not in idx:
            go(v)
    return res


def module_of_path(lang, path, src_rel, a, workspace):
    """git 历史里的路径 → 模块名（None 表示不属于 src）"""
    if lang == "java":
        base_path = a._java_base.replace(".", "/") + "/"
        i = path.find(base_path)
        if i < 0:
            return None
        rest = path[i + len(base_path):].split("/")[:-1]
        return ".".join(rest[:a.depth]) if rest else "(root)"
    prefix = "" if src_rel in ("", ".") else src_rel.rstrip("/") + "/"
    if not path.startswith(prefix):
        return None
    parts = path[len(prefix):].split("/")
    if lang == "rust":
        if workspace:
            return parts[0] if len(parts) > 1 else None
        if len(parts) == 1:
            return "(root)" if parts[0] in ("main.rs", "lib.rs") else Path(parts[0]).stem
    dirs = parts[:-1]
    return ".".join(dirs[:a.depth]) if dirs else "(root)"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lang", default="auto", choices=["auto", "java", "python", "ts", "js", "rust"])
    ap.add_argument("--src")
    ap.add_argument("--base-package", help="Java 基础包，默认取公共前缀")
    ap.add_argument("--package", help="Python 顶层包名，默认取 --src 目录名")
    ap.add_argument("--alias", action="append", help="TS/JS 路径别名，如 --alias @app/=src")
    ap.add_argument("--depth", type=int, default=1, help="取几层目录/包作为模块名")
    ap.add_argument("--since", default="6.months")
    ap.add_argument("--max-files", type=int, default=60, help="忽略改动文件数超过此值的批量提交")
    ap.add_argument("--include-tests", action="store_true")
    a = ap.parse_args()
    lang = detect_lang() if a.lang == "auto" else a.lang
    src = Path(a.src or default_src(lang))
    files = list(walk(src, lang, a.include_tests))
    if not files:
        sys.exit(f"{src} 下没有 {lang} 源文件")
    scanned = SCANNERS[lang](src, files, a)
    workspace = lang == "rust" and any((d / "Cargo.toml").exists() for d in src.iterdir() if d.is_dir())
    print(f"# 耦合审计\n语言: {lang}  源目录: `{src}`  模块深度: {a.depth}  源文件: {len(files)}"
          + (f"  Java 基础包: `{a._java_base}`" if lang == "java" else "") + "\n")

    edges, mod_files = collections.Counter(), collections.Counter()
    for m, deps in scanned:
        mod_files[m] += 1
        for d in deps:
            edges[(m, d)] += 1
    graph = collections.defaultdict(set)
    fin, fout = collections.Counter(), collections.Counter()
    for (s, d), n in edges.items():
        graph[s].add(d); graph.setdefault(d, set()); fout[s] += 1; fin[d] += 1
    for m in mod_files:
        graph.setdefault(m, set())

    print("## 模块规模与扇入/扇出（依赖的不同模块数）")
    print("| 模块 | 文件数 | 扇出 | 扇入 |\n|---|---|---|---|")
    for m, n in mod_files.most_common():
        print(f"| {m} | {n} | {fout[m]} | {fin[m]} |")
    cycles = scc(graph)
    print("\n## 循环依赖")
    print("无" if not cycles else "\n".join(f"- {' ⇄ '.join(c)}" for c in cycles))
    print("\n## 最重的跨模块依赖（引用该模块的文件数）")
    for (s, d), n in edges.most_common(12):
        print(f"- {s} → {d}: {n}")

    r = subprocess.run(["git", "log", f"--since={a.since}", "--no-merges", "--name-only", "--pretty=format:@@%h"],
                       capture_output=True, text=True)
    commits, cur = [], None
    for line in r.stdout.splitlines():
        if line.startswith("@@"):
            cur = []; commits.append(cur)
        elif line.strip() and cur is not None and Path(line).suffix in EXT[lang] \
                and not (not a.include_tests and TEST_RE.search(line)):
            cur.append(line)
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True).stdout.strip()
    try:
        src_rel = Path(src).resolve().relative_to(Path(top).resolve()).as_posix()
    except Exception:
        src_rel = str(src)
    fp_files, fp_mods, pairs = [], [], collections.Counter()
    for fl in commits:
        if not fl or len(fl) > a.max_files:
            continue
        mods = {m for p in fl if (m := module_of_path(lang, p, src_rel, a, workspace))}
        fp_files.append(len(fl)); fp_mods.append(len(mods))
        for x, y in itertools.combinations(sorted(mods), 2):
            pairs[(x, y)] += 1
    print(f"\n## 改动足迹（最近 {a.since}，忽略 >{a.max_files} 文件的批量提交，默认不含测试文件）")
    if fp_files:
        q = lambda xs: sorted(xs)[min(len(xs) - 1, -(-len(xs) * 9 // 10) - 1)]
        print(f"- 有效提交 {len(fp_files)} 个")
        print(f"- 每提交文件数: 均值 {st.mean(fp_files):.1f} / 中位 {st.median(fp_files)} / p90 {q(fp_files)}   (目标：中位 ≤5)")
        print(f"- 每提交模块数: 均值 {st.mean(fp_mods):.1f} / 中位 {st.median(fp_mods)} / p90 {q(fp_mods)}   (目标：中位 ≤2)")
        print("\n## 最常一起被改的模块对（隐性耦合）")
        for (x, y), n in pairs.most_common(10):
            print(f"- {x} + {y}: {n} 次")
    else:
        print("没有可用的 git 历史。")
    print("\n## 下一步建议")
    print("1. 先处理循环依赖和扇入最高的模块；2. 共同变更次数高的模块对，检查是否应合并或抽出窄接口；"
          "3. 用本语言的边界工具冻结现状（见 SKILL.md 工具表），只让债务减少。")


main()
