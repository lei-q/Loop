use std::{env, fs, path::PathBuf};

#[path = "../../scripts/macos_runtime.rs"]
mod macos_runtime;

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=native/vision.mm");
        cc::Build::new()
            .cpp(true)
            .std("c++17")
            .file("native/vision.mm")
            .flag("-fobjc-arc")
            .compile("loop_vision");
        println!("cargo:rerun-if-changed=../../scripts/macos_runtime.rs");
        macos_runtime::link();
        for framework in ["Vision", "CoreGraphics", "Foundation"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    // 与 Vite 共用清单；只嵌入元数据，不编译、执行空间中的任何脚本。
    // A cached build script can have been compiled in another checkout.
    // Resolve the source directory when Cargo runs it, not when rustc builds it.
    println!("cargo:rerun-if-env-changed=LOOP_SPACE_CATALOG");
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../spaces");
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
