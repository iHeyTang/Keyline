fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/context/pointer_color.m");
        println!("cargo:rerun-if-changed=src/context/menu_cursor.m");
        println!("cargo:rerun-if-changed=src/platform/macos/notifications.m");
        println!("cargo:rerun-if-changed=src/platform/macos/permissions.m");
        println!("cargo:rerun-if-changed=src/platform/macos/qr_decode.m");
        println!("cargo:rerun-if-changed=src/platform/macos/screenshot.m");
        println!("cargo:rerun-if-changed=src/platform/macos/speech.m");
        println!("cargo:rerun-if-changed=src/platform/macos/webview_bridge.m");
        cc::Build::new()
            .file("src/context/pointer_color.m")
            .file("src/context/menu_cursor.m")
            .file("src/platform/macos/notifications.m")
            .file("src/platform/macos/permissions.m")
            .file("src/platform/macos/qr_decode.m")
            .file("src/platform/macos/screenshot.m")
            .file("src/platform/macos/speech.m")
            .file("src/platform/macos/webview_bridge.m")
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=13.0")
            .compile("keyline_pointer_color");
        println!("cargo:rustc-link-lib=framework=CoreImage");
        println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Speech");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        println!("cargo:rustc-link-lib=framework=WebKit");
        for framework in ["Foundation", "Security"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build();
}
