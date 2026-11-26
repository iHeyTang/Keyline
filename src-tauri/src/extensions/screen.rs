use tauri::{Manager, WebviewWindow};

use super::{check_tool_capability, extension_job, files, ToolCapability};

#[tauri::command]
pub async fn extension_view_pick_color(
    window: WebviewWindow,
    extension_id: String,
) -> Result<Option<String>, String> {
    if !super::allows_extension(&window, &extension_id) {
        return Err("当前窗口无法取色。".into());
    }
    extension_job(window.app_handle().clone(), move |app| {
        check_tool_capability(app, &extension_id, ToolCapability::ScreenPickColor)
    })
    .await?;
    #[cfg(target_os = "macos")]
    {
        let slot = files::window_slot(window.label()).ok_or("当前窗口无法取色。")?;
        let dialog = window.state::<files::FileSaveState>().begin(slot)?;
        let (tx, mut rx) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                crate::platform::sample_screen_color(move |result| {
                    drop(dialog);
                    let _ = tx.try_send(result);
                });
            })
            .map_err(super::friendly)?;
        rx.recv().await.ok_or("取色已中断。")?
    }
    #[cfg(not(target_os = "macos"))]
    Err("当前系统尚不支持屏幕取色。".into())
}
