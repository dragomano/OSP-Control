use std::{
    fs,
    path::{Path, PathBuf},
};

use windows::{
    Win32::System::Registry::{REG_EXPAND_SZ, REG_SZ},
    core::{PCWSTR, w},
};

use super::{ConsoleRuntime, ConsoleRuntimeId as Runtime, unavailable};
use crate::{
    addons,
    error::CommandError,
    go_versions, module_updates,
    paths::{external_path, resolve_installation},
    python_addon, rust_addon,
    windows_environment::{self as env, PATH, RegistryString, entries, unquote},
};

#[path = "rust_console_windows.rs"]
mod rust_console;
pub(crate) use rust_console::previous_rust_home;

impl Runtime {
    fn variable(self) -> PCWSTR {
        match self {
            Self::Go => w!("OSP_CONTROL_GO"),
            Self::Nvm => w!("OSP_CONTROL_NVM"),
            Self::Python => w!("OSP_CONTROL_PYTHON"),
            Self::Rust => w!("OSP_CONTROL_RUST"),
        }
    }

    fn slots(self) -> &'static [&'static str] {
        match self {
            Self::Go => env::GO_SLOTS,
            Self::Nvm => env::NVM_SLOTS,
            Self::Python => env::PYTHON_SLOTS,
            Self::Rust => env::RUST_SLOTS,
        }
    }

    fn selection_slots(self) -> &'static [&'static str] {
        match self {
            Self::Go => &[env::GO_SDK_SLOT],
            _ => self.slots(),
        }
    }

    fn commands(self) -> &'static [&'static str] {
        match self {
            Self::Go => &["go", "gofmt"],
            Self::Nvm => &["node", "npm", "npx"],
            Self::Python => &["python", "pip"],
            Self::Rust => &["rustc", "cargo", "rustdoc", "rustup"],
        }
    }

    fn directory(self, root: &Path, version: &str) -> Result<PathBuf, CommandError> {
        match self {
            Self::Go => go_versions::console_directory(root, version),
            Self::Nvm => addons::console_node_directory(root, version),
            Self::Python => python_addon::console_directory(root, version),
            Self::Rust => rust_addon::console_directories(root, version).map(|[bin, ..]| bin),
        }
    }

    fn version_at(self, root: &Path, dir: &Path) -> Option<String> {
        if matches!(self, Self::Go) {
            return go_versions::console_version(root, dir);
        }
        if matches!(self, Self::Rust) {
            return rust_console::selected(root, dir).ok().flatten();
        }
        let version = match self {
            Self::Nvm => dir.file_name()?.to_str()?.strip_prefix('v')?,
            Self::Python => dir.file_name()?.to_str()?,
            Self::Go | Self::Rust => unreachable!(),
        };
        (self.directory(root, version).ok()?.as_path() == dir).then(|| version.to_owned())
    }

    fn with_installation_lock<T>(
        self,
        action: impl FnOnce() -> Result<T, CommandError>,
    ) -> Result<T, CommandError> {
        if matches!(self, Self::Nvm) {
            let _guard = module_updates::mutation()?;
            return action();
        }
        let lock = match self {
            Self::Go => &go_versions::OPERATIONS,
            Self::Python => &python_addon::OPERATIONS,
            Self::Rust => &rust_addon::OPERATIONS,
            Self::Nvm => unreachable!(),
        };
        let _guard = lock.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
        action()
    }
}

fn path_error() -> CommandError {
    CommandError::new("err.windowsPath")
}

fn rollback_error() -> CommandError {
    CommandError::new("err.consoleRuntimeRollback")
}

fn target_value(directory: &Path) -> Result<RegistryString, CommandError> {
    let directory = external_path(directory);
    let value = directory.to_str().ok_or_else(path_error)?;
    if !directory.is_absolute() || value.chars().any(|ch| ch.is_control() || ";%\"".contains(ch)) {
        return Err(path_error());
    }
    Ok(RegistryString { value: value.into(), kind: REG_SZ })
}

fn has_slot(path: Option<&RegistryString>, slot: &str) -> bool {
    path.is_some_and(|path| {
        path.kind == REG_EXPAND_SZ
            && entries(&path.value).any(|entry| unquote(entry).eq_ignore_ascii_case(slot))
    })
}

fn command_in(directory: &Path, command: &str) -> Option<PathBuf> {
    [".com", ".exe", ".bat", ".cmd"]
        .into_iter()
        .map(|extension| directory.join(format!("{command}{extension}")))
        .find(|file| file.is_file())
}

fn machine_conflict(runtime: Runtime, machine: &RegistryString, target: &Path) -> Option<String> {
    let target = external_path(target);
    let scripts = matches!(runtime, Runtime::Python).then(|| target.join("Scripts"));
    let directories: Vec<_> =
        entries(&machine.value)
            .filter_map(|entry| {
                if machine.kind == REG_EXPAND_SZ { env::expanded(entry) } else { Some(entry.to_owned()) }
            })
            .flat_map(|entry| entries(&entry).map(|part| PathBuf::from(unquote(part))).collect::<Vec<_>>())
            .filter(|directory| directory.is_absolute())
            .collect();
    runtime.commands().iter().find_map(|command| {
        let intended =
            std::iter::once(&target).chain(scripts.as_ref()).find_map(|dir| command_in(dir, command))?;
        let first = directories.iter().find_map(|dir| command_in(dir, command))?;
        (!same_file(&first, &intended)).then(|| first.to_string_lossy().into_owned())
    })
}

fn same_file(a: &Path, b: &Path) -> bool {
    fs::canonicalize(a).ok().zip(fs::canonicalize(b).ok()).is_some_and(|(a, b)| a == b)
}

fn set_go_path(
    target: Option<&RegistryString>,
    workspace: Option<&RegistryString>,
    previous_workspace: Option<&RegistryString>,
) -> Result<(), CommandError> {
    env::set_console_path_with(
        Runtime::Go.variable(),
        env::GO_SLOTS,
        target,
        &[(env::USER_KEY, env::GO_WORKSPACE_BIN, previous_workspace, workspace)],
    )?;
    Ok(())
}

fn refresh(runtime: Runtime, root: Option<&Path>) -> Result<ConsoleRuntime, CommandError> {
    let path = env::user_value(PATH)?;
    let target = env::user_value(runtime.variable())?;
    let mut configured = target.is_some()
        || runtime.slots().iter().any(|slot| has_slot(path.as_ref(), slot))
        || (matches!(runtime, Runtime::Rust) && rust_console::has_backup()?);
    let directory = target
        .as_ref()
        .filter(|value| {
            value.kind == REG_SZ && runtime.selection_slots().iter().all(|slot| has_slot(path.as_ref(), slot))
        })
        .and_then(|value| fs::canonicalize(&value.value).ok());
    let selected = root.zip(directory.as_deref()).and_then(|(root, dir)| runtime.version_at(root, dir));
    if matches!(runtime, Runtime::Go) {
        let previous_workspace = env::user_value(env::GO_WORKSPACE_BIN)?;
        configured |= previous_workspace.is_some();
        // Upgrade existing selections only after matching their SDK to this OSPanel installation.
        if let (Some(root), Some(target), Some(_)) = (root, target.as_ref(), &selected) {
            let workspace = target_value(&go_versions::console_workspace_bin(root)?)?;
            if previous_workspace.as_ref() != Some(&workspace)
                || !has_slot(path.as_ref(), env::GO_WORKSPACE_SLOT)
            {
                set_go_path(Some(target), Some(&workspace), previous_workspace.as_ref())?;
            }
        }
    }
    let conflict = if let (Some(_), Some(dir)) = (&selected, &directory) {
        env::machine_path()?.as_ref().and_then(|machine| machine_conflict(runtime, machine, dir))
    } else {
        None
    };
    Ok(ConsoleRuntime { configured, selected, conflict })
}

pub(super) fn get(runtime: Runtime, custom_path: Option<&str>) -> Result<ConsoleRuntime, CommandError> {
    let root = resolve_installation(custom_path).ok().and_then(|path| fs::canonicalize(path).ok());
    let _guard = env::lock()?;
    refresh(runtime, root.as_deref())
}

pub(super) fn set(
    runtime: Runtime,
    version: Option<&str>,
    custom_path: Option<&str>,
) -> Result<ConsoleRuntime, CommandError> {
    runtime.with_installation_lock(|| {
        let root = resolve_installation(custom_path).and_then(|path| Ok(fs::canonicalize(path)?));
        let _guard = env::lock()?;
        let root = root.as_deref().ok();
        if matches!(runtime, Runtime::Rust) {
            rust_console::set(root, version)?;
        } else {
            let desired = version
                .map(|version| target_value(&runtime.directory(root.ok_or_else(unavailable)?, version)?))
                .transpose()?;
            if matches!(runtime, Runtime::Go) {
                let workspace = version
                    .map(|_| target_value(&go_versions::console_workspace_bin(root.ok_or_else(unavailable)?)?))
                    .transpose()?;
                let previous_workspace = env::user_value(env::GO_WORKSPACE_BIN)?;
                set_go_path(desired.as_ref(), workspace.as_ref(), previous_workspace.as_ref())?;
            } else {
                env::set_console_path(runtime.variable(), runtime.slots(), desired.as_ref())?;
            }
        }
        refresh(runtime, root)
    })
}

fn registered_at(runtime: Runtime, dir: &Path) -> Result<Option<RegistryString>, CommandError> {
    let target = env::user_value(runtime.variable())?;
    let Some(target) = target else { return Ok(None) };
    let path = env::user_value(PATH)?;
    if !runtime.selection_slots().iter().any(|slot| has_slot(path.as_ref(), slot)) {
        return Ok(None);
    }
    let dir = external_path(dir);
    Ok(Some(target).filter(|value| {
        let configured = Path::new(&value.value);
        value.kind == REG_SZ
            && (dir.to_str().is_some_and(|dir| dir.eq_ignore_ascii_case(&value.value))
                || same_file(configured, &dir))
    }))
}

pub(crate) fn protect_selection(runtime: Runtime, dir: &Path) -> Result<(), CommandError> {
    let _guard = env::lock()?;
    if registered_at(runtime, dir)?.is_some() {
        return Err(CommandError::new("err.consoleRuntimeInUse"));
    }
    Ok(())
}

pub(crate) fn protect_rust_selection(
    store: &Path,
    name: &str,
    legacy_bin: &Path,
) -> Result<(), CommandError> {
    let _guard = env::lock()?;
    let runtime = Runtime::Rust;
    if registered_at(runtime, legacy_bin)?.is_some()
        || (registered_at(runtime, &store.join("cargo").join("bin"))?.is_some()
            && rust_console::toolchain()?.as_deref() == Some(name))
    {
        return Err(CommandError::new("err.consoleRuntimeInUse"));
    }
    Ok(())
}

pub(crate) fn replace_nvm_selection(root: &Path, previous: &str, version: &str) -> Result<(), CommandError> {
    let runtime = Runtime::Nvm;
    let previous = runtime.directory(root, previous)?;
    let _guard = env::lock()?;
    if registered_at(runtime, &previous)?.is_some() {
        let desired = target_value(&runtime.directory(root, version)?)?;
        env::set_user_value(runtime.variable(), Some(&desired))?;
        env::notify_windows();
    }
    Ok(())
}

pub(crate) fn relocate_go(
    addon: &Path,
    incoming: &Path,
    previous: Option<&Path>,
    commit: impl FnOnce() -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let runtime = Runtime::Go;
    let _guard = env::lock()?;
    // Go keeps the OSPanel default SDK in the add-on root and moves it when the default changes.
    let (old, next) = if let Some(old) = registered_at(runtime, &incoming.join("bin"))? {
        (old, addon.join("bin"))
    } else if let Some(previous) = previous
        && let Some(old) = registered_at(runtime, &addon.join("bin"))?
    {
        (old, previous.join("bin"))
    } else {
        return commit();
    };
    let next = target_value(&next)?;
    env::set_user_value(runtime.variable(), Some(&next))?;
    if let Err(error) = commit() {
        env::set_user_value(runtime.variable(), Some(&old)).map_err(|_| rollback_error())?;
        return Err(error);
    }
    env::notify_windows();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_path_checks_the_first_match_for_each_command() {
        let fixture = tempfile::tempdir().unwrap();
        let portable = fixture.path().join("portable");
        let other = fixture.path().join("other");
        for dir in [&portable, &other] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("go.exe"), []).unwrap();
        }
        let machine = |a: &Path, b: &Path| RegistryString {
            value: format!("{};{}", a.display(), b.display()),
            kind: REG_SZ,
        };
        assert!(machine_conflict(Runtime::Go, &machine(&portable, &other), &portable).is_none());
        assert_eq!(
            machine_conflict(Runtime::Go, &machine(&other, &portable), &portable).as_deref(),
            other.join("go.exe").to_str(),
        );
        fs::write(portable.join("gofmt.exe"), []).unwrap();
        fs::write(other.join("gofmt.cmd"), []).unwrap();
        let first = fixture.path().join("first");
        fs::create_dir(&first).unwrap();
        fs::write(first.join("go.exe"), []).unwrap();
        let path = RegistryString {
            value: format!("{};{};{}", portable.display(), other.display(), first.display()),
            kind: REG_SZ,
        };
        // A later installation of go.exe is harmless when all of the portable commands win.
        assert!(machine_conflict(Runtime::Go, &path, &portable).is_none());
        fs::create_dir(portable.join("Scripts")).unwrap();
        fs::write(portable.join("Scripts/pip.exe"), []).unwrap();
        fs::write(other.join("pip.cmd"), []).unwrap();
        assert!(machine_conflict(Runtime::Python, &machine(&other, &portable), &portable).is_some());
    }
}
