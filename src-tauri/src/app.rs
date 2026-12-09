//! Application-level integration: tray icon, Windows autostart, user info, UI zoom.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::Value;

use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

use crate::error::{CommandError, spawn_failed};
use crate::paths::hidden_command;
use crate::settings::SettingsStore;
use crate::window_idle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserInfo {
    name: String,
}

// The autostart value name in HKCU\...\Run.
const AUTOSTART_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const AUTOSTART_VALUE: &str = "OSPControl";

// Registry processes may be slow (for example under antivirus scanning). Never wait
// for them on Tauri's event loop, which also handles input and the folder dialog.
async fn autostart_task<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, CommandError> + Send + 'static,
) -> Result<T, CommandError> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| CommandError::new("err.autostartWriteFailed"))?
}

#[tauri::command]
pub async fn set_autostart(enabled: bool) -> Result<(), CommandError> {
    autostart_task(move || write_autostart(enabled)).await
}

fn write_autostart(enabled: bool) -> Result<(), CommandError> {
    let exe = std::env::current_exe()?;
    let value = format!("\"{}\"", exe.display());
    // A missing entry being deleted is normal; an error only matters when we failed
    // to write the enabled autostart.
    let status = if enabled {
        hidden_command("reg")
            .args(["add", AUTOSTART_KEY, "/v", AUTOSTART_VALUE, "/t", "REG_SZ", "/d", &value, "/f"])
            .status()
    } else {
        hidden_command("reg").args(["delete", AUTOSTART_KEY, "/v", AUTOSTART_VALUE, "/f"]).status()
    }
    .map_err(spawn_failed)?;

    if !status.success() && enabled {
        return Err(CommandError::new("err.autostartWriteFailed"));
    }
    Ok(())
}

#[tauri::command]
pub async fn autostart_enabled() -> Result<bool, CommandError> {
    autostart_task(|| {
        let out = hidden_command("reg")
            .args(["query", AUTOSTART_KEY, "/v", AUTOSTART_VALUE])
            .output()
            .map_err(spawn_failed)?;
        Ok(out.status.success())
    })
    .await
}

// Windows user name for the sidebar card; taken from the process environment,
// no arguments — no user input involved.
#[tauri::command]
pub fn get_user_info() -> UserInfo {
    let name = std::env::var("USERNAME")
        .or_else(|_| {
            std::env::var("USERPROFILE").map(|profile| {
                Path::new(&profile)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default()
            })
        })
        .unwrap_or_default();
    UserInfo { name }
}

#[tauri::command]
pub fn set_ui_zoom(window: tauri::WebviewWindow, zoom: f64) -> Result<(), CommandError> {
    window.set_zoom(zoom.clamp(0.8, 1.3)).map_err(|_| CommandError::new("err.zoomFailed"))
}

// --- Minimize to tray instead of closing ---
// Portable settings are read before the frontend because CloseRequested needs this flag.

pub(crate) const TRAY_ID: &str = "main-tray";

// The "minimize to tray instead of closing" flag — shared by commands and window events.
pub(crate) struct TrayState {
    pub(crate) close_to_tray: AtomicBool,
}

pub(crate) fn show_main_window(app: &tauri::AppHandle, navigation: Option<Value>) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        window_idle::with_windows(&app, true, || {
            if let Some(navigation) = navigation {
                window_idle::set_navigation(&app, navigation);
            }
            let window = match app.get_webview_window(window_idle::MAIN) {
                Some(window) => window,
                None => match crate::recreate_main_window(&app) {
                    Ok(window) => window,
                    Err(error) => {
                        eprintln!("main window restore failed: {error}");
                        return;
                    }
                },
            };
            window_idle::cancel(&window);
            crate::tray_panel::hide(&app);
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = app.emit_to(window_idle::MAIN, "osp-tray-navigate", ());
        });
    });
}

fn ensure_tray(app: &tauri::AppHandle) -> Result<(), CommandError> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let tray_failed = || CommandError::new("err.trayFailed");
    let icon = app.default_window_icon().cloned().ok_or_else(tray_failed)?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(app.package_info().name.clone())
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button, button_state: MouseButtonState::Up, position, .. } = event {
                match button {
                    MouseButton::Left => show_main_window(tray.app_handle(), None),
                    MouseButton::Right => crate::tray_panel::toggle(tray.app_handle().clone(), position),
                    MouseButton::Middle => {}
                }
            }
        })
        .build(app)
        .map_err(|_| tray_failed())?;
    Ok(())
}

pub(crate) fn set_tray(app: &tauri::AppHandle, enabled: bool) -> Result<(), CommandError> {
    if enabled {
        ensure_tray(app)?;
    } else {
        app.remove_tray_by_id(TRAY_ID);
        crate::tray_panel::destroy(app);
    }
    Ok(())
}

#[tauri::command]
pub fn set_close_to_tray(app: tauri::AppHandle, enabled: bool) -> Result<(), CommandError> {
    let previous = app.state::<TrayState>().close_to_tray.load(Ordering::SeqCst);
    set_tray(&app, enabled)?;
    if let Err(error) = app
        .state::<SettingsStore>()
        .save([("ospanel.closeToTray".into(), if enabled { "1" } else { "0" }.into())].into(), false)
    {
        let _ = set_tray(&app, previous);
        return Err(error);
    }
    app.state::<TrayState>().close_to_tray.store(enabled, Ordering::SeqCst);

    Ok(())
}

#[tauri::command]
pub fn close_to_tray_enabled(app: tauri::AppHandle) -> bool {
    app.try_state::<TrayState>().map(|state| state.close_to_tray.load(Ordering::SeqCst)).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_work_does_not_run_on_the_calling_thread() {
        let caller = std::thread::current().id();
        let worker =
            tauri::async_runtime::block_on(autostart_task(|| Ok(std::thread::current().id()))).unwrap();
        assert_ne!(caller, worker);
    }

    #[test]
    fn autostart_work_preserves_results_and_errors() {
        assert!(tauri::async_runtime::block_on(autostart_task(|| Ok(true))).unwrap());
        assert!(!tauri::async_runtime::block_on(autostart_task(|| Ok(false))).unwrap());
        let error = tauri::async_runtime::block_on(autostart_task(|| {
            Err::<bool, _>(CommandError::new("err.spawnFailed"))
        }))
        .unwrap_err();
        assert_eq!(error.code, "err.spawnFailed");
    }
}
