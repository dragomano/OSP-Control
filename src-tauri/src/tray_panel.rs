//! Position and manage the tray popup independently of the main window.

use serde::Deserialize;
use serde_json::json;
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

use crate::{app, error::CommandError, window_idle};

pub(crate) const WINDOW_LABEL: &str = "tray-panel";
const WIDTH: f64 = 400.0;
const HEIGHT: f64 = 360.0;

pub(crate) fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window_idle::hide(&window);
    }
}

pub(crate) fn destroy(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.destroy();
    }
}

pub(crate) fn toggle(app: AppHandle, click: PhysicalPosition<f64>) {
    // WebView2 must be created off the synchronous tray callback. Serialize rapid clicks.
    tauri::async_runtime::spawn_blocking(move || {
        window_idle::with_windows(&app, false, || {
            if app.tray_by_id(app::TRAY_ID).is_some() && toggle_window(&app, click).is_err() {
                app::show_main_window(&app, None);
            }
        });
    });
}

fn toggle_window(app: &AppHandle, click: PhysicalPosition<f64>) -> tauri::Result<()> {
    let window = match app.get_webview_window(WINDOW_LABEL) {
        Some(window) if window.is_visible()? => {
            window_idle::hide(&window);
            return Ok(());
        }
        Some(window) => window,
        None => {
            let window = WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("tray.html".into()))
                .title(&app.package_info().name)
                .inner_size(WIDTH, HEIGHT)
                .decorations(false)
                .resizable(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .drag_and_drop(false)
                .visible(false)
                .focused(false)
                .build()?;
            let handle = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::Focused(false) => {
                    window_idle::hide(&handle);
                }
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    window_idle::hide(&handle);
                }
                _ => {}
            });
            window
        }
    };
    if let Some(monitor) = window.monitor_from_point(click.x, click.y)?.or(window.primary_monitor()?) {
        let work = monitor.work_area();
        let (position, size) = placement(click, work.position, work.size, monitor.scale_factor());
        // Move before resizing so WebView2 receives the target monitor's DPI.
        window.set_position(position)?;
        window.set_size(size)?;
    }
    // The close-to-tray setting might have changed while WebView2 was being created.
    if app.tray_by_id(app::TRAY_ID).is_some() {
        window_idle::cancel(&window);
        window.show()?;
        window.set_focus()?;
    } else {
        window.destroy()?;
    }
    Ok(())
}

fn placement(
    click: PhysicalPosition<f64>,
    origin: PhysicalPosition<i32>,
    work: PhysicalSize<u32>,
    scale: f64,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let gap = (8.0 * scale).round() as i32;
    let width = ((WIDTH * scale).round() as u32).min(work.width.saturating_sub(2 * gap as u32));
    let height = ((HEIGHT * scale).round() as u32).min(work.height.saturating_sub(2 * gap as u32));
    let right = origin.x + work.width as i32;
    let bottom = origin.y + work.height as i32;
    let x = click.x.round() as i32;
    let y = click.y.round() as i32;
    let left = if x < origin.x { origin.x } else { x - width as i32 };
    let top = if y < origin.y { origin.y } else { y - height as i32 };
    let inset_x = gap.min(work.width.saturating_sub(width) as i32 / 2);
    let inset_y = gap.min(work.height.saturating_sub(height) as i32 / 2);
    (
        PhysicalPosition::new(
            left.clamp(origin.x + inset_x, right - width as i32 - inset_x),
            top.clamp(origin.y + inset_y, bottom - height as i32 - inset_y),
        ),
        PhysicalSize::new(width.max(1), height.max(1)),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TrayWindowAction {
    Hide,
    Show,
    CreateProject,
    ProjectSettings,
    Quit,
}

#[tauri::command]
pub(crate) fn tray_window_action(
    window: WebviewWindow,
    action: TrayWindowAction,
    domain: Option<String>,
) -> Result<(), CommandError> {
    if window.label() != WINDOW_LABEL {
        return Err(CommandError::new("err.operationNotAllowed"));
    }
    let app = window.app_handle();
    match action {
        TrayWindowAction::Hide => hide(app),
        TrayWindowAction::Show => app::show_main_window(app, None),
        TrayWindowAction::CreateProject => app::show_main_window(app, Some(json!({ "kind": "create" }))),
        TrayWindowAction::ProjectSettings => {
            let domain = domain
                .filter(|domain| !domain.is_empty())
                .ok_or_else(|| CommandError::new("err.operationNotAllowed"))?;
            app::show_main_window(app, Some(json!({ "kind": "settings", "domain": domain })));
        }
        TrayWindowAction::Quit => app.exit(0),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placement_stays_on_a_scaled_secondary_monitor() {
        let origin = PhysicalPosition::new(-1920, -180);
        let work = PhysicalSize::new(1920, 1040);
        let (position, size) = placement(PhysicalPosition::new(-70.0, 883.0), origin, work, 1.5);
        assert_eq!(size, PhysicalSize::new(600, 540));
        assert!(position.x >= origin.x && position.x + size.width as i32 <= 0);
        assert_eq!(position.y + size.height as i32, 848);
    }

    #[test]
    fn placement_fits_small_work_areas_below_a_top_taskbar() {
        let origin = PhysicalPosition::new(0, 56);
        let (position, size) =
            placement(PhysicalPosition::new(4.0, 15.0), origin, PhysicalSize::new(380, 385), 1.25);
        assert_eq!(position, PhysicalPosition::new(10, 66));
        assert_eq!(size, PhysicalSize::new(360, 365));
    }
}
