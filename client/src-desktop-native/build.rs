use std::{env, path::PathBuf, process::Command};

fn main() {
    if env::var_os("CARGO_FEATURE_ADDON").is_none() {
        return;
    }
    napi_build::setup();
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        _ => panic!("unsupported Mac architecture"),
    };
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let obj = out.join("capture.o");
    println!("cargo:rerun-if-changed=src/screen_surface.m");
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    let mut cc = Command::new("xcrun");
    cc.args([
        "--sdk",
        "macosx",
        "clang",
        "-arch",
        arch,
        "-fobjc-arc",
        "-fvisibility=hidden",
        "-O2",
        "-Wall",
        "-Werror",
        "-c",
        "src/screen_surface.m",
        "-o",
    ])
    .arg(&obj);
    if env::var_os("MACOSX_DEPLOYMENT_TARGET").is_none() {
        cc.arg("-mmacosx-version-min=11.0");
    }
    if env::var_os("CARGO_FEATURE_SCREEN_LAB").is_some() {
        cc.arg("-DSCREEN_LAB");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
    assert!(cc.status().unwrap().success());
    assert!(Command::new("xcrun")
        .args(["libtool", "-static", "-o"])
        .arg(out.join("libcapture.a"))
        .arg(obj)
        .status()
        .unwrap()
        .success());
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=capture");
    for name in [
        "Foundation",
        "CoreGraphics",
        "CoreMedia",
        "CoreVideo",
        "IOSurface",
    ] {
        println!("cargo:rustc-link-lib=framework={name}");
    }
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
}
