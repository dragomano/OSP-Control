//! Independent Windows console defaults for installed portable add-on versions.

use serde::{Deserialize, Serialize};
#[cfg(not(windows))]
use std::path::Path;

use crate::error::CommandError;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConsoleRuntimeId {
    Go,
    Nvm,
    Python,
    Rust,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConsoleRuntime {
    configured: bool,
    selected: Option<String>,
    conflict: Option<String>,
}

#[cfg(windows)]
pub(crate) fn unavailable() -> CommandError {
    CommandError::new("err.consoleRuntimeMissing")
}

#[cfg(windows)]
#[path = "console_runtime_windows.rs"]
mod platform;

#[cfg(windows)]
pub(crate) use platform::{
    previous_rust_home, protect_rust_selection, protect_selection, relocate_go, replace_nvm_selection,
};

#[tauri::command]
pub(crate) async fn get_console_runtime(
    runtime: ConsoleRuntimeId,
    custom_path: Option<String>,
) -> Result<Option<ConsoleRuntime>, CommandError> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || platform::get(runtime, custom_path.as_deref()).map(Some))
            .await
            .map_err(|_| CommandError::new("err.windowsPath"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (runtime, custom_path);
        Ok(None)
    }
}

#[tauri::command]
pub(crate) async fn set_console_runtime(
    runtime: ConsoleRuntimeId,
    version: Option<String>,
    custom_path: Option<String>,
) -> Result<ConsoleRuntime, CommandError> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            platform::set(runtime, version.as_deref(), custom_path.as_deref())
        })
        .await
        .map_err(|_| CommandError::new("err.windowsPath"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (runtime, version, custom_path);
        Err(CommandError::new("err.desktopOnly"))
    }
}

#[cfg(not(windows))]
pub(crate) fn protect_selection(_: ConsoleRuntimeId, _: &Path) -> Result<(), CommandError> {
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn relocate_go(
    _: &Path,
    _: &Path,
    _: Option<&Path>,
    commit: impl FnOnce() -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    commit()
}

#[cfg(not(windows))]
pub(crate) fn replace_nvm_selection(_: &Path, _: &str, _: &str) -> Result<(), CommandError> {
    Ok(())
}
