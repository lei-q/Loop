use std::{env, fs, path::PathBuf};

fn main() {
    // 与 Vite 共用清单；只嵌入元数据，不编译、执行空间中的任何脚本。
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spaces");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut manifests = Vec::new();
    for entry in fs::read_dir(root).expect("缺少 spaces 目录") {
        let dir = entry.expect("读取空间目录失败");
        if !dir.file_type().unwrap().is_dir() || dir.file_name().to_string_lossy().starts_with('.')
        {
            continue;
        }
        let path = dir.path().join("space.json");
        manifests.push(
            fs::read_to_string(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display())),
        );
    }
    manifests.sort();
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(
        out.join("spaces.json"),
        format!("[{}]", manifests.join(",")),
    )
    .unwrap();
}
