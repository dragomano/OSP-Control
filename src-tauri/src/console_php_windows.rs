use std::{
    ffi::OsStr,
    fs,
    path::{Component, Path, PathBuf, Prefix},
};

use sha2::{Digest, Sha256};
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

use super::{Conflict, ConsolePhp, path_error};
use crate::{
    error::CommandError,
    module_updates,
    paths::{external_path, is_valid_module_name, resolve_installation},
    php_releases,
    update_files::{child, child_dir},
};

const USER_KEY: PCWSTR = w!("Environment");
const MACHINE_KEY: PCWSTR = w!(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
const PATH: PCWSTR = w!("Path");
const PHP_TARGET: PCWSTR = w!("OSP_CONTROL_PHP");
const PHP_SLOT: &str = "%OSP_CONTROL_PHP%";
const MAX_ENV_CHARS: usize = 32767;

#[derive(PartialEq, Eq)]
struct RegistryString {
    value: String,
    kind: REG_VALUE_TYPE,
}

fn read_value(hive: HKEY, key: PCWSTR, name: PCWSTR) -> Result<Option<RegistryString>, CommandError> {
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

fn write_value(hive: HKEY, key: PCWSTR, name: PCWSTR, value: &RegistryString) -> Result<(), CommandError> {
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

fn notify_windows() {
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

fn entries(path: &str) -> impl Iterator<Item = &str> {
    let mut quoted = false;
    path.split(move |ch| {
        if ch == '"' {
            quoted = !quoted;
        }
        ch == ';' && !quoted
    })
}

fn unquote(entry: &str) -> &str {
    let entry = entry.trim();
    entry.strip_prefix('"').and_then(|entry| entry.strip_suffix('"')).unwrap_or(entry)
}

fn is_slot(entry: &str) -> bool {
    unquote(entry).eq_ignore_ascii_case(PHP_SLOT)
}

fn edit_user_path(previous: Option<&RegistryString>, select: bool) -> Result<RegistryString, CommandError> {
    let raw = previous.map_or("", |path| path.value.as_str());
    let kind = previous.map_or(REG_EXPAND_SZ, |path| path.kind);
    // A plain registry string may contain literal percent signs. Converting it could expand them.
    if select && kind == REG_SZ && raw.contains('%') {
        return Err(path_error());
    }
    let remaining = entries(raw).filter(|entry| kind != REG_EXPAND_SZ || !is_slot(entry));
    let value = if select {
        std::iter::once(PHP_SLOT).chain(remaining.filter(|_| !raw.is_empty())).collect::<Vec<_>>().join(";")
    } else {
        remaining.collect::<Vec<_>>().join(";")
    };
    Ok(RegistryString { value, kind: if select { REG_EXPAND_SZ } else { kind } })
}

fn expanded(raw: &str) -> Option<String> {
    let raw: Vec<_> = raw.encode_utf16().chain([0]).collect();
    let size = unsafe { ExpandEnvironmentStringsW(PCWSTR(raw.as_ptr()), None) } as usize;
    if !(1..=MAX_ENV_CHARS).contains(&size) {
        return None;
    }
    let mut value = vec![0; size];
    let written = unsafe { ExpandEnvironmentStringsW(PCWSTR(raw.as_ptr()), Some(&mut value)) } as usize;
    (1..=size).contains(&written).then(|| String::from_utf16(&value[..written - 1]).ok()).flatten()
}

fn absolute_local(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_)))
}

fn root(custom_path: Option<&str>) -> Option<PathBuf> {
    let root = fs::canonicalize(resolve_installation(custom_path).ok()?).ok()?;
    child_dir(&root, "modules").ok()
}

fn valid_module(name: &str) -> bool {
    is_valid_module_name(name) && php_releases::branch(name).is_some()
}

fn module_dir(modules: &Path, name: &str) -> Result<PathBuf, CommandError> {
    if !valid_module(name) {
        return Err(CommandError::new("err.invalidModuleName"));
    }
    let missing = || CommandError::new("err.consolePhpMissing").with("name", name);
    let dir = child_dir(modules, name).map_err(|_| missing())?;
    if !child(&dir, "php.exe").is_ok_and(|exe| exe.is_file()) {
        return Err(missing());
    }
    Ok(dir)
}

fn target_value(dir: &Path) -> Result<RegistryString, CommandError> {
    let text = dir.to_str().ok_or_else(path_error)?;
    if text.chars().any(|ch| ch.is_control() || ";%\"".contains(ch)) {
        return Err(path_error());
    }
    // REG_SZ is read before Windows expands the user Path (REG_EXPAND_SZ).
    Ok(RegistryString { value: text.into(), kind: REG_SZ })
}

fn module_at(modules: &Path, directory: &Path) -> Option<String> {
    let directory = fs::canonicalize(directory).ok()?;
    let name = directory.file_name()?.to_str()?;
    (directory.parent()? == modules && module_dir(modules, name).ok()? == directory).then(|| name.into())
}

fn resolve_entry(entry: &str, kind: REG_VALUE_TYPE, target: Option<&str>) -> Option<String> {
    if kind != REG_EXPAND_SZ {
        return Some(entry.into());
    }
    if is_slot(entry) {
        return target.map(str::to_owned);
    }
    expanded(entry)
}

// Look for the usual executable and script extensions without running any PATH program.
fn php_on_path<'a>(
    path: &'a RegistryString,
    target: Option<&'a str>,
) -> impl Iterator<Item = (&'a str, PathBuf)> {
    entries(&path.value).filter_map(move |entry| {
        let value = resolve_entry(entry, path.kind, target)?;
        let program = entries(&value).find_map(|dir| {
            let dir = Path::new(unquote(dir));
            if !dir.is_absolute() {
                return None;
            }
            ["php.com", "php.exe", "php.bat", "php.cmd"]
                .into_iter()
                .map(|exe| dir.join(exe))
                .find(|p| p.is_file())
        })?;
        Some((entry, program))
    })
}

fn same_path(left: &Path, right: &Path) -> bool {
    left == right || left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy())
}

// Elevated cleanup is limited to literal OSPanel PHP directories. Expansion, junctions and
// arbitrary executable directories are never used to decide which registry entries to delete.
fn removable_entry(modules: &Path, entry: &str) -> bool {
    let path = Path::new(unquote(entry));
    absolute_local(path)
        && !unquote(entry).chars().any(|ch| ch == '%' || ch.is_control())
        && path.file_name().and_then(OsStr::to_str).is_some_and(valid_module)
        && path.parent().is_some_and(|p| same_path(p, modules))
}

fn strip_machine_entries(modules: &Path, value: &str, approved: &[String]) -> Result<String, CommandError> {
    let current: Vec<_> = entries(value).collect();
    if approved.is_empty()
        || approved.iter().any(|entry| !current.contains(&entry.as_str()) || !removable_entry(modules, entry))
    {
        return Err(path_error());
    }
    Ok(current
        .into_iter()
        .filter(|entry| !approved.iter().any(|item| item == entry))
        .collect::<Vec<_>>()
        .join(";"))
}

fn revision(path: &RegistryString) -> String {
    let mut hash = Sha256::new();
    hash.update(path.kind.0.to_le_bytes());
    hash.update(&path.value);
    format!("{:x}", hash.finalize())
}

fn machine_path() -> Result<Option<RegistryString>, CommandError> {
    read_value(HKEY_LOCAL_MACHINE, MACHINE_KEY, PATH)
}

fn user_path() -> Result<Option<RegistryString>, CommandError> {
    read_value(HKEY_CURRENT_USER, USER_KEY, PATH)
}

fn target() -> Result<Option<RegistryString>, CommandError> {
    read_value(HKEY_CURRENT_USER, USER_KEY, PHP_TARGET)
}

fn inspect(
    modules: Option<&Path>,
    machine: Option<&RegistryString>,
    user: Option<&RegistryString>,
    target: Option<&RegistryString>,
) -> ConsolePhp {
    let configured = user.is_some_and(|path| path.kind == REG_EXPAND_SZ && entries(&path.value).any(is_slot));
    let target = target.filter(|value| configured && value.kind == REG_SZ).map(|value| value.value.as_str());
    let selected = modules.and_then(|modules| module_at(modules, Path::new(target?)));
    let mut machine_php = machine.into_iter().flat_map(|path| php_on_path(path, None));
    let first_machine = machine_php.next();
    let conflict = first_machine.as_ref().and_then(|(entry, program)| {
        let desired = Path::new(target?).join("php.exe");
        if fs::canonicalize(program).ok().zip(fs::canonicalize(desired).ok()).is_some_and(|(a, b)| a == b) {
            return None;
        }
        let entries = modules
            .and_then(|modules| {
                let literal_modules = external_path(modules);
                std::iter::once((*entry, program.clone()))
                    .chain(machine_php)
                    .map(|(entry, program)| {
                        (removable_entry(&literal_modules, entry)
                            && program.parent().and_then(|dir| module_at(modules, dir)).is_some())
                        .then(|| entry.to_owned())
                    })
                    .collect::<Option<Vec<_>>>()
            })
            .unwrap_or_default();
        let revision = machine.filter(|_| !entries.is_empty()).map(revision);
        Some(Conflict { path: program.to_string_lossy().into_owned(), revision, entries })
    });
    let first_program = first_machine
        .map(|(_, program)| program)
        .or_else(|| user.and_then(|path| php_on_path(path, target).next()).map(|(_, program)| program));
    let active = first_program.and_then(|program| {
        program.file_name()?.eq_ignore_ascii_case("php.exe").then_some(())?;
        module_at(modules?, program.parent()?)
    });
    ConsolePhp { configured, selected, active, conflict }
}

fn read_at(modules: Option<&Path>) -> Result<ConsolePhp, CommandError> {
    Ok(inspect(modules, machine_path()?.as_ref(), user_path()?.as_ref(), target()?.as_ref()))
}

pub(super) fn read(custom_path: Option<&str>) -> Result<ConsolePhp, CommandError> {
    read_at(root(custom_path).as_deref())
}

pub(super) fn set(custom_path: Option<&str>, name: Option<&str>) -> Result<ConsolePhp, CommandError> {
    let _guard = module_updates::mutation()?;
    let modules = root(custom_path);
    let machine = machine_path()?;
    let previous_path = user_path()?;
    let previous_target = target()?;
    let new_path = edit_user_path(previous_path.as_ref(), name.is_some())?;
    let desired = name
        .map(|name| {
            let modules = modules.as_deref().ok_or_else(|| CommandError::new("err.ospanelNotFound"))?;
            target_value(&external_path(&module_dir(modules, name)?))
        })
        .transpose()?;
    if let Some(value) = &desired {
        write_value(HKEY_CURRENT_USER, USER_KEY, PHP_TARGET, value)?;
    }
    if new_path.value != previous_path.as_ref().map_or("", |p| p.value.as_str())
        || (name.is_some() && previous_path.as_ref().is_some_and(|p| p.kind != new_path.kind))
    {
        if let Err(error) = write_value(HKEY_CURRENT_USER, USER_KEY, PATH, &new_path) {
            if let Some(old) = &previous_target {
                let _ = write_value(HKEY_CURRENT_USER, USER_KEY, PHP_TARGET, old);
            } else {
                let _ = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, USER_KEY, PHP_TARGET) };
            }
            return Err(error);
        }
    }
    if desired.is_none() {
        // Path no longer references this variable. A stale value can be overwritten on the next selection.
        let _ = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, USER_KEY, PHP_TARGET) };
    }
    notify_windows();
    Ok(inspect(modules.as_deref(), machine.as_ref(), Some(&new_path), desired.as_ref()))
}

pub(super) fn clear_conflict(custom_path: Option<&str>, expected: &str) -> Result<ConsolePhp, CommandError> {
    let _guard = module_updates::mutation()?;
    let modules = root(custom_path).ok_or_else(|| CommandError::new("err.ospanelNotFound"))?;
    let current = read_at(Some(&modules))?;
    let conflict = current
        .conflict
        .filter(|conflict| current.selected.is_some() && conflict.revision.as_deref() == Some(expected))
        .ok_or_else(|| CommandError::new("err.consolePhpConflictChanged"))?;
    let path = external_path(&modules).into_os_string().into_string().map_err(|_| path_error())?;
    crate::hosts::clear_os_panel_php_from_machine_path(path, expected.into(), conflict.entries)?;
    notify_windows();
    read_at(Some(&modules))
}

pub(crate) fn clear_machine_path(
    modules: &str,
    expected: &str,
    approved: &[String],
) -> Result<(), CommandError> {
    let modules = Path::new(modules);
    if !absolute_local(modules)
        || modules.components().any(|part| part == Component::ParentDir)
        || !modules.file_name().is_some_and(|name| name.eq_ignore_ascii_case("modules"))
    {
        return Err(path_error());
    }
    let mut path = machine_path()?.ok_or_else(path_error)?;
    if revision(&path) != expected {
        return Err(CommandError::new("err.consolePhpConflictChanged"));
    }
    path.value = strip_machine_entries(modules, &path.value, approved)?;
    write_value(HKEY_LOCAL_MACHINE, MACHINE_KEY, PATH, &path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(value: &str, kind: REG_VALUE_TYPE) -> RegistryString {
        RegistryString { value: value.into(), kind }
    }

    #[test]
    fn prepends_a_single_selection_and_preserves_the_original_entries_on_reset() {
        let original = path(r#"%TOOLS%;"C:\Tools;Archive";;D:\Example Tools;"#, REG_EXPAND_SZ);
        let chosen = edit_user_path(Some(&original), true).unwrap();
        assert_eq!(chosen.value, format!("{PHP_SLOT};{}", original.value));
        assert_eq!(edit_user_path(Some(&chosen), true).unwrap().value, chosen.value);
        assert_eq!(edit_user_path(Some(&chosen), false).unwrap().value, original.value);

        let literal = path(r"C:\Tool%Example%", REG_SZ);
        assert!(edit_user_path(Some(&literal), true).is_err());
        assert_eq!(edit_user_path(Some(&literal), false).unwrap().value, literal.value);
    }

    #[test]
    fn approved_machine_cleanup_cannot_remove_other_or_unapproved_directories() {
        let modules = Path::new(r"D:\Example Panel\modules");
        let old = r#""D:\Example Panel\modules\PHP-8.4""#;
        let another = r"D:\Example Panel\modules\PHP-8.3";
        let external = r"C:\Example PHP";
        let raw = format!("%SystemRoot%;{old};{another};{external};{old}");
        assert_eq!(
            strip_machine_entries(modules, &raw, &[old.into()]).unwrap(),
            format!("%SystemRoot%;{another};{external}"),
        );
        assert!(strip_machine_entries(modules, &raw, &[external.into()]).is_err());
        assert!(strip_machine_entries(modules, &raw, &[r"D:\Example Panel\modules\PHP-8.2".into()]).is_err());
    }

    #[test]
    fn system_php_wins_until_conflicting_entries_are_cleared() {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let fixture = std::env::temp_dir().join(format!("osp-console-php-{}-{stamp}", std::process::id()));
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(fixture.clone());
        let modules = fixture.join("modules");
        let older = modules.join("PHP-8.4");
        let newer = modules.join("PHP-8.5");
        let other = fixture.join("Other PHP");
        for dir in [&older, &newer, &other] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("php.exe"), "fixture").unwrap();
        }
        let modules = fs::canonicalize(modules).unwrap();
        let target = target_value(&newer).unwrap();
        let user = path(PHP_SLOT, REG_EXPAND_SZ);
        let machine = path(older.to_str().unwrap(), REG_SZ);
        let state = inspect(Some(&modules), Some(&machine), Some(&user), Some(&target));
        assert_eq!(state.selected.as_deref(), Some("PHP-8.5"));
        assert_eq!(state.active.as_deref(), Some("PHP-8.4"));
        assert_eq!(state.conflict.unwrap().revision.as_deref(), Some(revision(&machine).as_str()));

        let mixed = path(&format!("{};{}", machine.value, other.display()), REG_SZ);
        assert!(
            inspect(Some(&modules), Some(&mixed), Some(&user), Some(&target))
                .conflict
                .unwrap()
                .revision
                .is_none()
        );
        let state = inspect(Some(&modules), None, Some(&user), Some(&target));
        assert_eq!(state.active.as_deref(), Some("PHP-8.5"));
        assert!(state.conflict.is_none());
    }
}
