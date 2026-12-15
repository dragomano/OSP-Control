use crate::{error::CommandError, window_idle::MAIN};
use serde::Deserialize;
use tauri::WebviewWindow;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WindowBackdrop {
    Solid,
    Mica,
    Acrylic,
}

#[tauri::command]
pub(crate) fn set_window_backdrop(
    window: WebviewWindow,
    backdrop: WindowBackdrop,
    dark: bool,
) -> Result<(), CommandError> {
    if window.label() != MAIN {
        return Err(CommandError::new("err.windowBackdrop"));
    }

    #[cfg(windows)]
    {
        use window_vibrancy::{apply_acrylic, apply_mica, clear_acrylic, clear_mica};

        // Clear both effects because older Windows builds use different APIs for each material.
        // A clear can fail on a build that does not support that effect.
        let _ = clear_acrylic(&window);
        let _ = clear_mica(&window);
        match backdrop {
            WindowBackdrop::Solid => Ok(()),
            WindowBackdrop::Mica => apply_mica(&window, Some(dark)),
            WindowBackdrop::Acrylic => apply_acrylic(&window, None),
        }
        .map_err(|_| CommandError::new("err.windowBackdrop"))
    }

    #[cfg(not(windows))]
    {
        let _ = dark;
        match backdrop {
            WindowBackdrop::Solid => Ok(()),
            _ => Err(CommandError::new("err.windowBackdrop")),
        }
    }
}
