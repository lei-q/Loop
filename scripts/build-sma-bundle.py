"""构建已审阅 SMA 脚本 bundle；只复制白名单脚本并生成哈希清单。"""
import argparse
import ast
import hashlib
import json
import shutil
from pathlib import Path

REGISTRY = Path(__file__).resolve().parents[1] / "sma-mcp/plugin/sma_script_specs.json"


def registered(source: Path):
    specs = json.loads(REGISTRY.read_text(encoding="utf-8"))
    ids = {spec["id"] for spec in specs}
    if len(ids) != len(specs):
        raise SystemExit("重复的 SMA 脚本 ID")
    by_id = {spec["id"]: spec for spec in specs}
    for spec in specs:
        if "source" in spec:
            parent = by_id[spec["source"]]
            if any(parent[k] != spec[k] for k in ("app", "flow", "sha256")) or parent["kind"] == "manual":
                raise SystemExit(f"复用脚本登记不匹配: {spec['id']}")
    for file in source.rglob("*.py"):
        rel = file.relative_to(source)
        if rel.parts[0] == "test" or rel.with_suffix("").as_posix() in ids:
            continue
        tree = ast.parse(file.read_text(encoding="utf-8-sig"))
        if any(isinstance(n, ast.FunctionDef) and n.name == "run_flow" for n in ast.walk(tree)):
            raise SystemExit(f"发现未登记的 SMA 业务脚本，请补齐参数、授权和回执: {rel}")
    return specs


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path, help="sma_autoui 的 script 目录")
    parser.add_argument("output", type=Path, help="输出 bundle 目录")
    parser.add_argument("--version", required=True, help="bundle 版本，例如 1.0.0")
    args = parser.parse_args()
    source = args.source.resolve()
    output = args.output.resolve()
    if not source.is_dir() or output == source or output.is_relative_to(source):
        raise SystemExit("source/output 目录无效")
    staging = output.with_name(output.name + ".next")
    shutil.rmtree(staging, ignore_errors=True)
    hashes = {}
    for spec in registered(source):
        script_id = spec["id"]
        relative = f"{script_id}.py"
        if spec["kind"] == "manual" or "source" in spec:
            continue
        path = source / relative
        if not path.is_file() or path.stat().st_size > 128 * 1024:
            raise SystemExit(f"缺少或过大的脚本: {relative}")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != spec["sha256"]:
            raise SystemExit(f"脚本版本与登记不符: {relative}")
        target = staging / f"{script_id}.py"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        hashes[script_id] = hashlib.sha256(data).hexdigest()
    (staging / "sma_bundle.json").write_text(json.dumps({
        "schema": 1,
        "bundle_version": args.version,
        "scripts": hashes,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    shutil.rmtree(output, ignore_errors=True)
    staging.rename(output)
    print(f"已生成 SMA bundle {args.version}: {output}")

if __name__ == "__main__":
    main()
