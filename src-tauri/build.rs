fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=hosts-helper");
        println!("cargo:rerun-if-changed=src/context/pointer_color.m");
        println!("cargo:rerun-if-changed=src/context/menu_cursor.m");
        println!("cargo:rerun-if-changed=src/platform/macos/notifications.m");
        println!("cargo:rerun-if-changed=src/platform/macos/permissions.m");
        println!("cargo:rerun-if-changed=src/platform/macos/screenshot.m");
        println!("cargo:rerun-if-changed=src/platform/macos/speech.m");
        cc::Build::new()
            .file("src/context/pointer_color.m")
            .file("src/context/menu_cursor.m")
            .file("src/platform/macos/notifications.m")
            .file("src/platform/macos/permissions.m")
            .file("src/platform/macos/screenshot.m")
            .file("src/platform/macos/speech.m")
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=13.0")
            .compile("keyline_pointer_color");
        println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Speech");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        let process_energy = "src/extensions/system_utilities/macos/process_energy.c";
        println!("cargo:rerun-if-changed={process_energy}");
        cc::Build::new()
            .file(process_energy)
            .compile("keyline_process_energy");
        cc::Build::new()
            .files([
                "hosts-helper/client.m",
                "hosts-helper/ipc.m",
                "hosts-helper/service.m",
            ])
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=13.0")
            .compile("keyline_hosts_bridge");
        for framework in ["Foundation", "Security", "ServiceManagement"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build();
}
