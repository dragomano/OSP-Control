//! Windows console PHP selection, independent of the OSPanel project and module profiles.

use serde::Serialize;

use crate::error::CommandError;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConsolePhp {
    configured: bool,
    selected: Option<String>,
    active: Option<String>,
    conflict: Option<Conflict>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Conflict {
    path: String,
    revision: Option<String>,
    #[serde(skip)]
    entries: Vec<String>,
}

fn path_error() -> CommandError {
    CommandError::new("err.consolePhpPath")
}

#[cfg(windows)]
#[path = "console_php_windows.rs"]
mod platform;
#[cfg(windows)]
pub(crate) use platform::clear_machine_path;

#[tauri::command]
pub(crate) async fn get_console_php(custom_path: Option<String>) -> Result<ConsolePhp, CommandError> {
    run(move || platform::read(custom_path.as_deref())).await
}

#[tauri::command]
pub(crate) async fn set_console_php(
    name: Option<String>,
    custom_path: Option<String>,
) -> Result<ConsolePhp, CommandError> {
    run(move || platform::set(custom_path.as_deref(), name.as_deref())).await
}

#[tauri::command]
pub(crate) async fn clear_console_php_conflict(
    revision: String,
    custom_path: Option<String>,
) -> Result<ConsolePhp, CommandError> {
    run(move || platform::clear_conflict(custom_path.as_deref(), &revision)).await
}

async fn run(
    operation: impl FnOnce() -> Result<ConsolePhp, CommandError> + Send + 'static,
) -> Result<ConsolePhp, CommandError> {
    tauri::async_runtime::spawn_blocking(operation).await.map_err(|_| path_error())?
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub(super) fn read(_: Option<&str>) -> Result<ConsolePhp, CommandError> {
        Err(path_error())
    }

    pub(super) fn set(_: Option<&str>, _: Option<&str>) -> Result<ConsolePhp, CommandError> {
        Err(path_error())
    }

    pub(super) fn clear_conflict(_: Option<&str>, _: &str) -> Result<ConsolePhp, CommandError> {
        Err(path_error())
    }
}
