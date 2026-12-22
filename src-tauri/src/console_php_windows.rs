use std::{
    ffi::OsStr,
    fs,
    path::{Component, Path, PathBuf, Prefix},
};

use sha2::{Digest, Sha256};
use windows::{
    Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE},
    core::{PCWSTR, w},
};

use super::{Conflict, ConsolePhp, path_error};
use crate::{
    error::CommandError,
    module_updates,
    paths::{external_path, is_valid_module_name, resolve_installation},
    php_releases,
    update_files::{child, child_dir},
    windows_environment::{
        self, MACHINE_KEY, PATH, PHP_SLOTS, RegistryString, USER_KEY, entries, expanded, notify_windows,
        read_value, unquote, write_value,
    },
};

const PHP_TARGET: PCWSTR = w!("OSP_CONTROL_PHP");
const PHP_SLOT: &str = PHP_SLOTS[0];
fn is_slot(entry: &str) -> bool {
    unquote(entry).eq_ignore_ascii_case(PHP_SLOT)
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
    windows_environment::machine_path().map_err(|_| path_error())
}

fn user_path() -> Result<Option<RegistryString>, CommandError> {
    read_value(HKEY_CURRENT_USER, USER_KEY, PATH).map_err(|_| path_error())
}

fn target() -> Result<Option<RegistryString>, CommandError> {
    read_value(HKEY_CURRENT_USER, USER_KEY, PHP_TARGET).map_err(|_| path_error())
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
    read_at(root(custom_path).as_deref()).map_err(|_| path_error())
}

pub(super) fn set(custom_path: Option<&str>, name: Option<&str>) -> Result<ConsolePhp, CommandError> {
    let _guard = module_updates::mutation()?;
    let _environment = windows_environment::lock().map_err(|_| path_error())?;
    let modules = root(custom_path);
    let machine = machine_path()?;
    let desired = name
        .map(|name| {
            let modules = modules.as_deref().ok_or_else(|| CommandError::new("err.ospanelNotFound"))?;
            target_value(&external_path(&module_dir(modules, name)?))
        })
        .transpose()?;
    let new_path = windows_environment::set_console_path(PHP_TARGET, PHP_SLOTS, desired.as_ref())
        .map_err(|error| if error.code == "err.windowsPath" { path_error() } else { error })?;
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
    write_value(HKEY_LOCAL_MACHINE, MACHINE_KEY, PATH, &path).map_err(|_| path_error())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(value: &str, kind: REG_VALUE_TYPE) -> RegistryString {
        RegistryString { value: value.into(), kind }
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
        let fixture = tempfile::tempdir().unwrap();
        // Registry entries use ordinary drive paths even if the temp directory has another spelling.
        let fixture_path = external_path(&fs::canonicalize(fixture.path()).unwrap());
        let modules = fixture_path.join("modules");
        let older = modules.join("PHP-8.4");
        let newer = modules.join("PHP-8.5");
        let other = fixture_path.join("Other PHP");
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
