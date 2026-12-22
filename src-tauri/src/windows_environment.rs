//! Access to the persistent Windows environment without expanding registry strings on read.

use std::sync::{Mutex, MutexGuard};

use windows::{
    Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, LPARAM, WPARAM},
        System::{
            Environment::ExpandEnvironmentStringsW,
            Registry::{
                HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
                RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegDeleteKeyValueW, RegGetValueW,
                RegSetKeyValueW,
            },
        },
        UI::WindowsAndMessaging::{HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE},
    },
    core::{PCWSTR, w},
};

use crate::error::CommandError;

pub(crate) const USER_KEY: PCWSTR = w!("Environment");
pub(crate) const MACHINE_KEY: PCWSTR = w!(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
pub(crate) const PATH: PCWSTR = w!("Path");
pub(crate) const PHP_SLOTS: &[&str] = &["%OSP_CONTROL_PHP%"];
pub(crate) const GO_WORKSPACE_BIN: PCWSTR = w!("OSP_CONTROL_GO_WORKSPACE_BIN");
pub(crate) const GO_SDK_SLOT: &str = "%OSP_CONTROL_GO%";
pub(crate) const GO_WORKSPACE_SLOT: &str = "%OSP_CONTROL_GO_WORKSPACE_BIN%";
pub(crate) const GO_SLOTS: &[&str] = &[GO_SDK_SLOT, GO_WORKSPACE_SLOT];
pub(crate) const NVM_SLOTS: &[&str] = &["%OSP_CONTROL_NVM%"];
pub(crate) const PYTHON_SLOTS: &[&str] = &["%OSP_CONTROL_PYTHON%", r"%OSP_CONTROL_PYTHON%\Scripts"];
pub(crate) const RUST_SLOTS: &[&str] = &["%OSP_CONTROL_RUST%"];

const PATH_PREFIX: &str = r"%SystemRoot%\System32";
pub(crate) const SETTINGS_KEY: PCWSTR = w!(r"Software\OSP Control");
const PATH_PREFIX_OWNER: PCWSTR = w!("ConsolePathPrefix");

static MUTATION: Mutex<()> = Mutex::new(());

pub(crate) fn lock() -> Result<MutexGuard<'static, ()>, CommandError> {
    MUTATION.lock().map_err(|_| path_error())
}

fn path_error() -> CommandError {
    CommandError::new("err.windowsPath")
}

const MAX_ENV_CHARS: usize = 32767;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RegistryString {
    pub(crate) value: String,
    pub(crate) kind: REG_VALUE_TYPE,
}

pub(crate) fn read_value(
    hive: HKEY,
    key: PCWSTR,
    name: PCWSTR,
) -> Result<Option<RegistryString>, CommandError> {
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
    let mut size = 0;
    let mut kind = REG_SZ;
    match unsafe { RegGetValueW(hive, key, name, flags, None, None, Some(&mut size)) } {
        ERROR_FILE_NOT_FOUND => return Ok(None),
        ERROR_SUCCESS if size as usize <= MAX_ENV_CHARS * 2 && size % 2 == 0 => (),
        _ => return Err(path_error()),
    }
    let mut buffer = vec![0u16; size as usize / 2 + 1];
    size += 2;
    let result = unsafe {
        RegGetValueW(
            hive,
            key,
            name,
            flags,
            Some(&mut kind),
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if result != ERROR_SUCCESS || size < 2 || size % 2 != 0 {
        return Err(path_error());
    }
    let value = &buffer[..size as usize / 2 - 1];
    if value.contains(&0) {
        return Err(path_error());
    }
    let value = String::from_utf16(value).map_err(|_| path_error())?;
    Ok(Some(RegistryString { value, kind }))
}

pub(crate) fn write_value(
    hive: HKEY,
    key: PCWSTR,
    name: PCWSTR,
    value: &RegistryString,
) -> Result<(), CommandError> {
    let buffer: Vec<_> = value.value.encode_utf16().chain([0]).collect();
    if buffer.len() > MAX_ENV_CHARS {
        return Err(path_error());
    }
    unsafe {
        RegSetKeyValueW(
            hive,
            key,
            name,
            value.kind.0,
            Some(buffer.as_ptr().cast()),
            (buffer.len() * 2) as u32,
        )
    }
    .ok()
    .map_err(|_| path_error())
}

pub(crate) fn notify_windows() {
    // Explorer uses this notification to refresh the environment for newly launched programs.
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(0),
            LPARAM(w!("Environment").as_ptr() as isize),
            SMTO_ABORTIFHUNG,
            200,
            None,
        );
    }
}

pub(crate) fn entries(path: &str) -> impl Iterator<Item = &str> {
    let mut quoted = false;
    path.split(move |ch| {
        if ch == '"' {
            quoted = !quoted;
        }
        ch == ';' && !quoted
    })
}

pub(crate) fn unquote(entry: &str) -> &str {
    let entry = entry.trim();
    entry.strip_prefix('"').and_then(|entry| entry.strip_suffix('"')).unwrap_or(entry)
}

pub(crate) fn expanded(raw: &str) -> Option<String> {
    let raw: Vec<_> = raw.encode_utf16().chain([0]).collect();
    let size = unsafe { ExpandEnvironmentStringsW(PCWSTR(raw.as_ptr()), None) } as usize;
    if !(1..=MAX_ENV_CHARS).contains(&size) {
        return None;
    }
    let mut value = vec![0; size];
    let written = unsafe { ExpandEnvironmentStringsW(PCWSTR(raw.as_ptr()), Some(&mut value)) } as usize;
    (1..=size).contains(&written).then(|| String::from_utf16(&value[..written - 1]).ok()).flatten()
}

pub(crate) fn machine_path() -> Result<Option<RegistryString>, CommandError> {
    read_value(HKEY_LOCAL_MACHINE, MACHINE_KEY, PATH)
}

pub(crate) fn user_value(name: PCWSTR) -> Result<Option<RegistryString>, CommandError> {
    read_value(HKEY_CURRENT_USER, USER_KEY, name)
}

pub(crate) fn set_user_value(name: PCWSTR, value: Option<&RegistryString>) -> Result<(), CommandError> {
    set_current_user_value(USER_KEY, name, value)
}

fn set_current_user_value(
    key: PCWSTR,
    name: PCWSTR,
    value: Option<&RegistryString>,
) -> Result<(), CommandError> {
    if let Some(value) = value {
        return write_value(HKEY_CURRENT_USER, key, name, value);
    }
    match unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key, name) } {
        ERROR_SUCCESS | ERROR_FILE_NOT_FOUND => Ok(()),
        _ => Err(path_error()),
    }
}

fn is_console_slot(entry: &str) -> bool {
    [PHP_SLOTS, GO_SLOTS, NVM_SLOTS, PYTHON_SLOTS, RUST_SLOTS]
        .into_iter()
        .flatten()
        .any(|slot| slot.eq_ignore_ascii_case(unquote(entry)))
}

fn is_path_prefix(entry: &str) -> bool {
    PATH_PREFIX.eq_ignore_ascii_case(entry)
}

fn edit_path(
    previous: Option<&RegistryString>,
    slots: &[&str],
    select: bool,
    owned_prefix: bool,
) -> Result<(RegistryString, bool), CommandError> {
    let raw = previous.map_or("", |path| path.value.as_str());
    let kind = previous.map_or(REG_EXPAND_SZ, |path| path.kind);
    // Converting a literal Path with percent signs would change how Windows resolves it.
    if select && kind == REG_SZ && raw.contains('%') {
        return Err(path_error());
    }
    let mut previous_entries = entries(raw);
    let first = previous_entries.next().filter(|entry| is_path_prefix(entry));
    let mut owned_prefix = owned_prefix
        && kind == REG_EXPAND_SZ
        && first.is_some()
        && previous_entries.next().is_some_and(is_console_slot);
    let retained = entries(raw).filter(|entry| {
        kind != REG_EXPAND_SZ || !slots.iter().any(|slot| slot.eq_ignore_ascii_case(unquote(entry)))
    });
    let mut path = retained.collect::<Vec<_>>();
    if select {
        // Windows can open the old single-line editor when a custom variable is the first entry.
        // Keep the built-in Windows directory first and the selected add-on ahead of user tools.
        if first.is_none() {
            owned_prefix = true;
        } else {
            path.remove(0);
        }
        if raw.is_empty() {
            path.clear();
        }
        path.splice(..0, std::iter::once(first.unwrap_or(PATH_PREFIX)).chain(slots.iter().copied()));
    } else if owned_prefix && !path.iter().any(|entry| is_console_slot(entry)) {
        path.remove(0);
        owned_prefix = false;
    }
    Ok((
        RegistryString { value: path.join(";"), kind: if select { REG_EXPAND_SZ } else { kind } },
        owned_prefix,
    ))
}

pub(crate) fn set_console_path(
    variable: PCWSTR,
    slots: &[&str],
    desired: Option<&RegistryString>,
) -> Result<RegistryString, CommandError> {
    set_console_path_with(variable, slots, desired, &[])
}

pub(crate) type RegistryChange<'a> = (PCWSTR, PCWSTR, Option<&'a RegistryString>, Option<&'a RegistryString>);

pub(crate) fn set_console_path_with(
    variable: PCWSTR,
    slots: &[&str],
    desired: Option<&RegistryString>,
    extra: &[RegistryChange<'_>],
) -> Result<RegistryString, CommandError> {
    let old_path = user_value(PATH)?;
    let old_target = user_value(variable)?;
    let old_prefix = read_value(HKEY_CURRENT_USER, SETTINGS_KEY, PATH_PREFIX_OWNER)?;
    let prefix_marker = RegistryString { value: PATH_PREFIX.into(), kind: REG_SZ };
    let (new_path, owned_prefix) =
        edit_path(old_path.as_ref(), slots, desired.is_some(), old_prefix.as_ref() == Some(&prefix_marker))?;
    let path = (old_path.is_some() || desired.is_some()).then_some(&new_path);
    let prefix = owned_prefix.then_some(&prefix_marker);
    let target_change = (USER_KEY, variable, old_target.as_ref(), desired);
    let path_change = (USER_KEY, PATH, old_path.as_ref(), path);
    let prefix_change = (SETTINGS_KEY, PATH_PREFIX_OWNER, old_prefix.as_ref(), prefix);
    let mut updates = Vec::with_capacity(extra.len() + 3);
    if desired.is_some() {
        updates.extend_from_slice(extra);
        updates.extend([prefix_change, target_change, path_change]);
    } else {
        updates.extend([prefix_change, path_change, target_change]);
        updates.extend_from_slice(extra);
    }
    for (index, &(key, name, old, new)) in updates.iter().enumerate() {
        if old == new {
            continue;
        }
        if let Err(error) = set_current_user_value(key, name, new) {
            let mut restored = true;
            for &(key, name, old, new) in updates[..index].iter().rev() {
                if old != new && set_current_user_value(key, name, old).is_err() {
                    restored = false;
                }
            }
            return Err(if restored { error } else { CommandError::new("err.consoleRuntimeRollback") });
        }
    }
    notify_windows();
    Ok(new_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(value: &str, kind: REG_VALUE_TYPE) -> RegistryString {
        RegistryString { value: value.into(), kind }
    }

    #[test]
    fn every_console_selection_keeps_a_built_in_directory_first_and_restores_the_original_path() {
        let original = path(r#"%TOOLS%;"D:\SDK;Archive";;D:\Example;"#, REG_EXPAND_SZ);
        for slots in [PHP_SLOTS, GO_SLOTS, NVM_SLOTS, PYTHON_SLOTS, RUST_SLOTS] {
            let (selected, owned) = edit_path(Some(&original), slots, true, false).unwrap();
            assert!(owned);
            assert_eq!(selected.value, format!("{PATH_PREFIX};{};{}", slots.join(";"), original.value));
            let (again, owned) = edit_path(Some(&selected), slots, true, owned).unwrap();
            assert!(again == selected && owned);
            let (reset, owned) = edit_path(Some(&selected), slots, false, owned).unwrap();
            assert!(reset == original && !owned);
        }
    }

    #[test]
    fn registering_another_addon_repairs_a_legacy_path_without_removing_existing_selections() {
        let legacy = path(r"%OSP_CONTROL_PHP%;D:\Tools", REG_EXPAND_SZ);
        let (with_go, owned) = edit_path(Some(&legacy), GO_SLOTS, true, false).unwrap();
        assert!(owned);
        assert_eq!(with_go.value, format!("{PATH_PREFIX};{};{}", GO_SLOTS.join(";"), legacy.value));
        let (php_only, owned) = edit_path(Some(&with_go), GO_SLOTS, false, owned).unwrap();
        assert!(owned);
        assert_eq!(php_only.value, format!("{PATH_PREFIX};{}", legacy.value));
        let (reset, owned) = edit_path(Some(&php_only), PHP_SLOTS, false, owned).unwrap();
        assert!(!owned);
        assert_eq!(reset.value, r"D:\Tools");
    }

    #[test]
    fn upgrading_a_go_selection_preserves_a_manually_added_workspace_path() {
        let manual = r"D:\Example Panel\addons\Go\workspace\bin";
        let legacy = path(&format!("{PATH_PREFIX};{GO_SDK_SLOT};{manual}"), REG_EXPAND_SZ);
        let (selected, owned) = edit_path(Some(&legacy), GO_SLOTS, true, true).unwrap();
        assert_eq!(selected.value, format!("{PATH_PREFIX};{GO_SDK_SLOT};{GO_WORKSPACE_SLOT};{manual}"));
        let (reset, owned) = edit_path(Some(&selected), GO_SLOTS, false, owned).unwrap();
        assert_eq!(reset.value, manual);
        assert!(!owned);
    }

    #[test]
    fn an_existing_system_directory_is_reused_and_retained_when_clearing_the_selection() {
        let original = path(&format!(r"{PATH_PREFIX};D:\Tools"), REG_EXPAND_SZ);
        let (selected, owned) = edit_path(Some(&original), GO_SLOTS, true, false).unwrap();
        assert!(!owned);
        assert_eq!(selected.value, format!(r"{PATH_PREFIX};{};D:\Tools", GO_SLOTS.join(";")));
        let (reset, owned) = edit_path(Some(&selected), GO_SLOTS, false, owned).unwrap();
        assert!(reset == original && !owned);
    }

    #[test]
    fn a_literal_path_with_percent_signs_stays_literal() {
        let original = path(r"D:\Tool%Example%", REG_SZ);
        assert!(edit_path(Some(&original), PHP_SLOTS, true, false).is_err());
        let (reset, owned) = edit_path(Some(&original), PHP_SLOTS, false, false).unwrap();
        assert!(reset == original && !owned);
    }
}
