#[path = "../scripts/macos_runtime.rs"]
mod macos_runtime;

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=native/mirror.mm");
        cc::Build::new()
            .cpp(true)
            .std("c++17")
            .file("native/mirror.mm")
            .flag("-fobjc-arc")
            .compile("loop_mirror");
        println!("cargo:rerun-if-changed=../scripts/macos_runtime.rs");
        macos_runtime::link();
        for framework in [
            "AppKit",
            "AVFoundation",
            "CoreMedia",
            "CoreVideo",
            "QuartzCore",
            "Metal",
            "VideoToolbox",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build()
}
