"""构建已审阅 SMA 脚本 bundle；只复制白名单脚本并生成哈希清单。"""
import argparse
import hashlib
import json
import shutil
from pathlib import Path

SCRIPTS = {
    "douyin/douyin_comment": "douyin/douyin_comment.py",
    "xhs/base/xhs_ces_nurturing": "xhs/base/xhs_ces_nurturing.py",
    "douyin/douyin_nurturing": "douyin/douyin_nurturing.py",
    "ks/ks_nurturing": "ks/ks_nurturing.py",
    "bilibili/bili_nurturing": "bilibili/bili_nurturing.py",
    "weibo/weibo_nurturing": "weibo/weibo_nurturing.py",
}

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
    for script_id, relative in SCRIPTS.items():
        path = source / relative
        if not path.is_file() or path.stat().st_size > 128 * 1024:
            raise SystemExit(f"缺少或过大的脚本: {relative}")
        data = path.read_bytes()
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
