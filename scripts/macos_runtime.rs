// Clang emits __isPlatformVersionAtLeast for Objective-C++ @available checks.
// Rust links with -nodefaultlibs, so request the matching compiler runtime explicitly.
pub fn link() {
    let output = std::process::Command::new("xcrun")
        .args(["clang", "-print-file-name=libclang_rt.osx.a"])
        .output()
        .expect("locate macOS compiler runtime");
    assert!(output.status.success(), "xcrun clang failed");
    let path = String::from_utf8(output.stdout).expect("invalid Clang runtime path");
    let archive = std::path::Path::new(path.trim());
    assert!(archive.is_file(), "missing {}", archive.display());
    println!(
        "cargo:rustc-link-search=native={}",
        archive.parent().unwrap().display()
    );
    println!("cargo:rustc-link-lib=static:-bundle=clang_rt.osx");
}
