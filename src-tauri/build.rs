fn main() {
    println!("cargo:rerun-if-env-changed=KEYLINE_OTA_PUBLIC_KEY_HEX");
    println!("cargo:rerun-if-env-changed=KEYLINE_OTA_KEY_ID");
    if let Ok(raw_hex) = std::env::var("KEYLINE_OTA_PUBLIC_KEY_HEX") {
        let trimmed = raw_hex.trim();
        if !trimmed.is_empty()
            && (trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            panic!(
                "Invalid KEYLINE_OTA_PUBLIC_KEY_HEX: expected 64 hex characters (32-byte Ed25519 public key)"
            );
        }
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/context/pointer_color.m");
        println!("cargo:rerun-if-changed=src/context/menu_cursor.m");
        println!("cargo:rerun-if-changed=src/platform/macos/notifications.m");
        println!("cargo:rerun-if-changed=src/platform/macos/permissions.m");
        println!("cargo:rerun-if-changed=src/platform/macos/qr_decode.m");
        println!("cargo:rerun-if-changed=src/platform/macos/table_ocr.m");
        println!("cargo:rerun-if-changed=src/platform/macos/screenshot.m");
        println!("cargo:rerun-if-changed=src/platform/macos/speech.m");
        println!("cargo:rerun-if-changed=src/platform/macos/webview_bridge.m");
        println!("cargo:rerun-if-changed=src/platform/macos/chrome_import.m");
        println!("cargo:rerun-if-changed=src/platform/macos/favicons.m");
        println!("cargo:rerun-if-changed=src/platform/macos/autostart.m");
        println!("cargo:rerun-if-changed=src/platform/macos/video_poster.m");
        println!("cargo:rerun-if-changed=src/platform/macos/clipboard_files.m");
        println!("cargo:rerun-if-changed=src/platform/macos/open_with.m");
        println!("cargo:rerun-if-changed=src/platform/macos/island.m");
        cc::Build::new()
            .file("src/context/pointer_color.m")
            .file("src/context/menu_cursor.m")
            .file("src/platform/macos/notifications.m")
            .file("src/platform/macos/permissions.m")
            .file("src/platform/macos/qr_decode.m")
            .file("src/platform/macos/table_ocr.m")
            .file("src/platform/macos/screenshot.m")
            .file("src/platform/macos/speech.m")
            .file("src/platform/macos/webview_bridge.m")
            .file("src/platform/macos/chrome_import.m")
            .file("src/platform/macos/favicons.m")
            .file("src/platform/macos/autostart.m")
            .file("src/platform/macos/video_poster.m")
            .file("src/platform/macos/clipboard_files.m")
            .file("src/platform/macos/open_with.m")
            .file("src/platform/macos/island.m")
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=13.0")
            .compile("keyline_pointer_color");
        println!("cargo:rustc-link-lib=sqlite3");
        println!("cargo:rustc-link-lib=framework=CoreImage");
        println!("cargo:rustc-link-lib=framework=CoreText");
        println!("cargo:rustc-link-lib=framework=Vision");
        println!("cargo:rustc-link-lib=framework=ImageIO");
        println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Speech");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=CoreMedia");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        for framework in ["Foundation", "Security"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build();
}
