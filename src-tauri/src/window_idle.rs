//! Release hidden tray windows after their frontend confirms that it can be restarted.

use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::{app, tray_panel};

pub(crate) const MAIN: &str = "main";
const CHECK_IDLE: &str = "osp-check-window-idle";
const IDLE_DELAY: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
struct IdleCheck {
    ticket: u32,
    since: Instant,
}

#[derive(Default)]
struct IdleWindows {
    next_ticket: u32,
    main: Option<IdleCheck>,
    popup: Option<IdleCheck>,
}

impl IdleWindows {
    fn slot(&mut self, label: &str) -> &mut Option<IdleCheck> {
        if label == MAIN { &mut self.main } else { &mut self.popup }
    }

    fn start(&mut self, label: &str) -> Option<u32> {
        if self.slot(label).is_some() {
            return None;
        }
        self.next_ticket = self.next_ticket.wrapping_add(1);
        let ticket = self.next_ticket;
        *self.slot(label) = Some(IdleCheck { ticket, since: Instant::now() });
        Some(ticket)
    }

    fn matches(&mut self, label: &str, ticket: u32) -> bool {
        self.slot(label).is_some_and(|check| check.ticket == ticket && check.since.elapsed() >= IDLE_DELAY)
    }
}

#[derive(Default)]
struct WindowActivity {
    destroying: Option<String>,
    standalone_action: bool,
}

#[derive(Default)]
pub(crate) struct WindowIdle {
    idle: Mutex<IdleWindows>,
    // Creation runs on a worker. An unload on the event loop must never block on that worker.
    windows: Mutex<()>,
    activity: Mutex<WindowActivity>,
    activity_changed: Condvar,
    saved_view: Mutex<Option<Value>>,
    navigation: Mutex<Option<Value>>,
}

pub(crate) fn with_windows(app: &AppHandle, opening_main: bool, work: impl FnOnce()) {
    let state = app.state::<WindowIdle>();
    let _windows = state.windows.lock().unwrap();
    let activity = state.activity.lock().unwrap();
    drop(
        state
            .activity_changed
            .wait_while(activity, |activity| {
                activity.destroying.is_some() || (opening_main && activity.standalone_action)
            })
            .unwrap(),
    );
    work();
}

fn cancel(window: &WebviewWindow) {
    let state = window.state::<WindowIdle>();
    *state.idle.lock().unwrap().slot(window.label()) = None;
}

pub(crate) fn resume(window: &WebviewWindow) {
    cancel(window);
    set_memory_saving(window, false);
    set_controller_visible(window, true);
}

// Hiding the host HWND alone leaves WebView2 and document.visibilityState visible.
// Keep scripts running so the frontend can still acknowledge the idle check.
fn set_controller_visible(window: &WebviewWindow, visible: bool) {
    #[cfg(windows)]
    let _ = window.with_webview(move |webview| unsafe {
        let _ = webview.controller().SetIsVisible(visible);
    });
    #[cfg(not(windows))]
    let _ = (window, visible);
}

pub(crate) fn hide(window: &WebviewWindow) {
    if window.hide().is_err() {
        return;
    }
    set_controller_visible(window, false);
    set_memory_saving(window, true);
    let state = window.state::<WindowIdle>();
    let Some(ticket) = state.idle.lock().unwrap().start(window.label()) else { return };
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    std::thread::spawn(move || {
        let state = app.state::<WindowIdle>();
        loop {
            std::thread::sleep(IDLE_DELAY);
            if !state.idle.lock().unwrap().matches(&label, ticket) {
                return;
            }
            let _ = app.emit_to(label.as_str(), CHECK_IDLE, ticket);
        }
    });
}

#[tauri::command]
pub(crate) fn unload_idle_window(window: WebviewWindow, ticket: u32, view: Option<Value>) {
    let label = window.label();
    if label != MAIN && label != tray_panel::WINDOW_LABEL {
        return;
    }
    let state = window.state::<WindowIdle>();
    let Ok(_windows) = state.windows.try_lock() else { return };
    let mut activity = state.activity.lock().unwrap();
    if activity.destroying.is_some()
        || activity.standalone_action
        || !state.idle.lock().unwrap().matches(label, ticket)
        || !matches!(window.is_visible(), Ok(false))
    {
        return;
    }
    if label == MAIN {
        // A live popup uses the main window's current state and operation locks.
        if !app::close_to_tray_enabled(window.app_handle().clone())
            || window.get_webview_window(tray_panel::WINDOW_LABEL).is_some()
            || view.is_none()
        {
            return;
        }
    }
    if window.destroy().is_ok() {
        activity.destroying = Some(label.to_owned());
        if label == MAIN {
            *state.saved_view.lock().unwrap() = view;
        }
        cancel(&window);
    }
}

// Called from App::run after Tauri has removed the old label from its manager.
pub(crate) fn window_destroyed(app: &AppHandle, label: &str) {
    if label == MAIN || label == tray_panel::WINDOW_LABEL {
        let state = app.state::<WindowIdle>();
        *state.idle.lock().unwrap().slot(label) = None;
        let mut activity = state.activity.lock().unwrap();
        if activity.destroying.as_deref() == Some(label) {
            activity.destroying = None;
        }
        if label == tray_panel::WINDOW_LABEL {
            activity.standalone_action = false;
        }
        state.activity_changed.notify_all();
    }
}

pub(crate) fn set_navigation(app: &AppHandle, navigation: Value) {
    let state = app.state::<WindowIdle>();
    // An explicit tray shortcut takes priority over the previous project's editor.
    if let Some(Value::Object(view)) = state.saved_view.lock().unwrap().as_mut() {
        view.remove("projectWorkspace");
    }
    *state.navigation.lock().unwrap() = Some(navigation);
}

#[cfg(windows)]
pub(crate) fn prepare_backdrop(window: &WebviewWindow, backdrop: &str) {
    // The replacement HWND has no prior material to clear. Use the last resolved theme
    // for Mica until the frontend can check for a system theme change.
    let state = window.state::<WindowIdle>();
    let applied = match backdrop {
        "acrylic" => window_vibrancy::apply_acrylic(window, None),
        "mica" => {
            let dark = state
                .saved_view
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|view| view.get("darkMica"))
                .and_then(Value::as_bool);
            window_vibrancy::apply_mica(window, dark)
        }
        _ => return,
    };
    if applied.is_ok()
        && let Some(Value::Object(view)) = state.saved_view.lock().unwrap().as_mut()
    {
        view.insert("preparedBackdrop".into(), Value::String(backdrop.into()));
    }
}

#[tauri::command]
pub(crate) fn take_tray_navigation(window: WebviewWindow) -> Option<Value> {
    if window.label() != MAIN {
        return None;
    }
    window.state::<WindowIdle>().navigation.lock().unwrap().take()
}

#[tauri::command]
pub(crate) fn take_main_view(window: WebviewWindow) -> Option<Value> {
    if window.label() != MAIN {
        return None;
    }
    window.state::<WindowIdle>().saved_view.lock().unwrap().take()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrayContext {
    main_available: bool,
    saved_view: Option<Value>,
}

#[tauri::command]
pub(crate) fn tray_context(window: WebviewWindow) -> Option<TrayContext> {
    if window.label() != tray_panel::WINDOW_LABEL {
        return None;
    }
    Some(TrayContext {
        main_available: window.get_webview_window(MAIN).is_some(),
        saved_view: window.state::<WindowIdle>().saved_view.lock().unwrap().clone(),
    })
}

#[tauri::command]
pub(crate) fn begin_standalone_tray_action(
    window: WebviewWindow,
) -> Result<bool, crate::error::CommandError> {
    let blocked = || crate::error::CommandError::new("err.operationNotAllowed");
    if window.label() != tray_panel::WINDOW_LABEL {
        return Err(blocked());
    }
    let state = window.state::<WindowIdle>();
    let _windows = state.windows.try_lock().map_err(|_| blocked())?;
    if window.get_webview_window(MAIN).is_some() {
        return Ok(false);
    }
    let mut activity = state.activity.lock().unwrap();
    if activity.standalone_action || activity.destroying.is_some() {
        return Err(blocked());
    }
    activity.standalone_action = true;
    Ok(true)
}

#[tauri::command]
pub(crate) fn end_standalone_tray_action(window: WebviewWindow) {
    if window.label() == tray_panel::WINDOW_LABEL {
        let state = window.state::<WindowIdle>();
        state.activity.lock().unwrap().standalone_action = false;
        state.activity_changed.notify_all();
    }
}

#[cfg(windows)]
pub(crate) fn set_memory_saving(window: &WebviewWindow, enabled: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows_core::Interface;

    let _ = window.with_webview(move |webview| {
        // Tauri invokes this on the WebView2 controller's owning thread.
        // Older runtimes may not expose the memory target interface.
        unsafe {
            if let Ok(core) =
                webview.controller().CoreWebView2().and_then(|core| core.cast::<ICoreWebView2_19>())
            {
                let level = if enabled {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                };
                let _ = core.SetMemoryUsageTargetLevel(level);
            }
        }
    });
}

#[cfg(not(windows))]
pub(crate) fn set_memory_saving(_window: &WebviewWindow, _enabled: bool) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_hidden_interval_can_unload_a_window() {
        let mut windows = IdleWindows::default();
        let first = windows.start(MAIN).unwrap();
        assert!(!windows.matches(MAIN, first));
        assert!(windows.start(MAIN).is_none());

        *windows.slot(MAIN) = None;
        let second = windows.start(MAIN).unwrap();
        windows.slot(MAIN).as_mut().unwrap().since = Instant::now() - IDLE_DELAY;
        assert!(!windows.matches(MAIN, first));
        assert!(windows.matches(MAIN, second));
        assert!(!windows.matches(tray_panel::WINDOW_LABEL, second));
    }
}
