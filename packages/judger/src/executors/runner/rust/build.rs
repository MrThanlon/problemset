use std::path::PathBuf;
use std::process::Command;

fn main() {
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR not set"));
    let obj = out.join("ffi_shim.o");
    let lib = out.join("libffishim.a");

    let status = Command::new("gcc")
        .args(["-O2", "-c", "ffi_shim.c", "-o"])
        .arg(&obj)
        .status()
        .expect("failed to run gcc for ffi_shim.c");
    assert!(status.success(), "gcc failed to compile ffi_shim.c");

    let status = Command::new("ar")
        .arg("rcs")
        .arg(&lib)
        .arg(&obj)
        .status()
        .expect("failed to run ar for ffi_shim.o");
    assert!(status.success(), "ar failed to create libffishim.a");

    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=ffishim");
    println!("cargo:rustc-link-lib=ffi");
    println!("cargo:rerun-if-changed=ffi_shim.c");
}
