fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=ios/Media.m");
        cc::Build::new()
            .file("ios/Media.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("loop_ios_media");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=Photos");
        println!("cargo:rustc-link-lib=framework=UIKit");
    }
    tauri_build::build()
}
