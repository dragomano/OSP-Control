//! Rustup proxy environment for the Windows console selection.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use windows::{
    Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_EXPAND_SZ, REG_SZ},
    core::{PCWSTR, w},
};

use super::{Runtime, path_error, target_value, unavailable};
use crate::{
    error::CommandError,
    rust_addon::console_directories,
    windows_environment::{self as env, MACHINE_KEY, RegistryChange, RegistryString, SETTINGS_KEY, USER_KEY},
};

const HOME: PCWSTR = w!("RUSTUP_HOME");
const CARGO: PCWSTR = w!("CARGO_HOME");
const TOOLCHAIN: PCWSTR = w!("RUSTUP_TOOLCHAIN");
const BACKUP: PCWSTR = w!("RustConsoleEnvironment");
const VARIABLES: [PCWSTR; 3] = [HOME, CARGO, TOOLCHAIN];

#[derive(Deserialize, Serialize)]
struct StoredValue {
    value: String,
    expandable: bool,
}

impl From<&RegistryString> for StoredValue {
    fn from(value: &RegistryString) -> Self {
        Self { value: value.value.clone(), expandable: value.kind == REG_EXPAND_SZ }
    }
}

impl StoredValue {
    fn registry_value(&self) -> RegistryString {
        RegistryString {
            value: self.value.clone(),
            kind: if self.expandable { REG_EXPAND_SZ } else { REG_SZ },
        }
    }
}

#[derive(Deserialize, Serialize)]
struct SavedVariable {
    previous: Option<StoredValue>,
    applied: StoredValue,
}

impl SavedVariable {
    fn for_selection(saved: Option<&Self>, current: Option<&RegistryString>, next: &RegistryString) -> Self {
        let previous = match saved {
            Some(saved) if current == Some(&saved.applied.registry_value()) => {
                saved.previous.as_ref().map(StoredValue::registry_value)
            }
            _ => current.cloned(),
        };
        Self { previous: previous.as_ref().map(StoredValue::from), applied: StoredValue::from(next) }
    }

    fn restore(&self, current: Option<&RegistryString>) -> Option<RegistryString> {
        if current == Some(&self.applied.registry_value()) {
            self.previous.as_ref().map(StoredValue::registry_value)
        } else {
            current.cloned()
        }
    }
}

type Backup = [SavedVariable; 3];
type Values = [Option<RegistryString>; 3];

fn current_values() -> Result<Values, CommandError> {
    Ok([env::user_value(HOME)?, env::user_value(CARGO)?, env::user_value(TOOLCHAIN)?])
}

fn read_backup() -> Result<Option<RegistryString>, CommandError> {
    env::read_value(HKEY_CURRENT_USER, SETTINGS_KEY, BACKUP)
}

pub(super) fn has_backup() -> Result<bool, CommandError> {
    Ok(read_backup()?.is_some())
}

fn decode_backup(value: &RegistryString) -> Result<Backup, CommandError> {
    serde_json::from_str(&value.value).map_err(|_| path_error())
}

fn selection(root: &Path, version: &str) -> Result<(PathBuf, [RegistryString; 3]), CommandError> {
    let [bin, home, cargo] = console_directories(root, version)?;
    Ok((
        bin,
        [target_value(&home)?, target_value(&cargo)?, RegistryString { value: version.into(), kind: REG_SZ }],
    ))
}

pub(super) fn set(root: Option<&Path>, version: Option<&str>) -> Result<(), CommandError> {
    let runtime = Runtime::Rust;
    let old_backup = read_backup()?;
    let backup = old_backup.as_ref().map(decode_backup).transpose()?;
    if version.is_none() && backup.is_none() {
        // Registrations made before the Rustup proxy setup only changed the executable path.
        env::set_console_path(runtime.variable(), runtime.slots(), None)?;
        return Ok(());
    }
    let current = current_values()?;
    let (target, next, next_backup) = if let Some(version) = version {
        let (bin, values) = selection(root.ok_or_else(unavailable)?, version)?;
        let saved: Backup = std::array::from_fn(|index| {
            SavedVariable::for_selection(
                backup.as_ref().map(|saved| &saved[index]),
                current[index].as_ref(),
                &values[index],
            )
        });
        let encoded = serde_json::to_string(&saved).map_err(|_| path_error())?;
        (Some(target_value(&bin)?), values.map(Some), Some(RegistryString { value: encoded, kind: REG_SZ }))
    } else {
        let backup = backup.as_ref().ok_or_else(path_error)?;
        let restored = std::array::from_fn(|index| backup[index].restore(current[index].as_ref()));
        (None, restored, None)
    };
    let mut changes: [RegistryChange<'_>; 4] = [
        (SETTINGS_KEY, BACKUP, old_backup.as_ref(), next_backup.as_ref()),
        (USER_KEY, VARIABLES[0], current[0].as_ref(), next[0].as_ref()),
        (USER_KEY, VARIABLES[1], current[1].as_ref(), next[1].as_ref()),
        (USER_KEY, VARIABLES[2], current[2].as_ref(), next[2].as_ref()),
    ];
    if version.is_none() {
        changes.rotate_left(1);
    }
    env::set_console_path_with(runtime.variable(), runtime.slots(), target.as_ref(), &changes)?;
    Ok(())
}

pub(super) fn toolchain() -> Result<Option<String>, CommandError> {
    Ok(env::user_value(TOOLCHAIN)?.filter(|value| value.kind == REG_SZ).map(|value| value.value))
}

pub(super) fn selected(root: &Path, bin: &Path) -> Result<Option<String>, CommandError> {
    let Some(version) = toolchain()? else { return Ok(None) };
    let Ok((expected_bin, expected)) = selection(root, &version) else { return Ok(None) };
    Ok((bin == expected_bin && current_values()? == expected.map(Some)).then_some(version))
}

// When the app inherited the portable homes, recover the values used by an external Rustup.
pub(crate) fn previous_rust_home(name: &str) -> Option<PathBuf> {
    let (index, variable) = match name {
        "RUSTUP_HOME" => (0, HOME),
        "CARGO_HOME" => (1, CARGO),
        _ => return None,
    };
    let _guard = env::lock().ok()?;
    let backup = decode_backup(&read_backup().ok()??).ok()?;
    let rooted = backup[index]
        .previous
        .as_ref()
        .map(StoredValue::registry_value)
        .or_else(|| env::read_value(HKEY_LOCAL_MACHINE, MACHINE_KEY, variable).ok().flatten())?;
    if rooted.kind == REG_EXPAND_SZ {
        env::expanded(&rooted.value).map(PathBuf::from)
    } else {
        Some(PathBuf::from(rooted.value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(value: &str) -> RegistryString {
        RegistryString { value: value.into(), kind: REG_SZ }
    }

    #[test]
    fn switching_toolchains_keeps_the_original_value_and_registry_type_for_reset() {
        let original = RegistryString { value: r"%USERPROFILE%\.rustup".into(), kind: REG_EXPAND_SZ };
        let stable = plain("stable-x86_64-pc-windows-msvc");
        let nightly = plain("nightly-x86_64-pc-windows-msvc");
        let saved = SavedVariable::for_selection(None, Some(&original), &stable);
        let saved = SavedVariable::for_selection(Some(&saved), Some(&stable), &nightly);
        assert_eq!(saved.restore(Some(&nightly)), Some(original));
        let unset = SavedVariable::for_selection(None, None, &stable);
        assert_eq!(unset.restore(Some(&stable)), None);
    }

    #[test]
    fn differences_written_outside_osp_control_are_preserved() {
        let first = plain(r"D:\Portable Rust\cargo");
        let external_change = plain(r"D:\Custom Rust\cargo");
        let next = plain(r"D:\Other Portable Rust\cargo");
        let saved = SavedVariable::for_selection(None, None, &first);
        assert_eq!(saved.restore(Some(&external_change)), Some(external_change.clone()));
        let saved = SavedVariable::for_selection(Some(&saved), Some(&external_change), &next);
        assert_eq!(saved.restore(Some(&next)), Some(external_change));
    }
}
