//! The same executable runs this mode before creating a webview or tray.
use crate::{app_updates::Handoff, error::CommandError, update_files};
use std::{fs, path::Path, process::Command, time::Duration};

const RESOURCE_DIRS: [&str; 3] = ["locales", "docs", "starters"];

fn invalid() -> CommandError {
    CommandError::new("err.appUpdateHandoff")
}

#[cfg(windows)]
fn wait_parent(pid: u32, stage: &Path) -> Result<(), CommandError> {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
    };
    // Holding the handle prevents PID reuse while waiting. Failure never authorizes replacement.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, false, pid).map_err(|_| invalid())?;
        fs::write(stage.join("ready"), b"ready")?;
        let result = WaitForSingleObject(handle, 60_000);
        let _ = CloseHandle(handle);
        if result.0 != 0 {
            return Err(invalid());
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn wait_parent(_: u32, _: &Path) -> Result<(), CommandError> {
    Err(invalid())
}

fn rename_retry(from: &Path, to: &Path) -> Result<(), CommandError> {
    for _ in 0..100 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
    fs::rename(from, to).map_err(Into::into)
}

/// A verified snapshot is retained independently of staging and never rotated automatically.
fn snapshot(target: &Path, stage: &Path) -> Result<(), CommandError> {
    let parent = target.parent().ok_or_else(invalid)?;
    let backups = parent.join(".osp-control-backups");
    if !backups.exists() {
        fs::create_dir(&backups)?;
    }
    update_files::safe_tree(&backups)?;
    let nonce =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| invalid())?.as_nanos();
    let backup = backups.join(format!("{nonce}-{}", std::process::id()));
    fs::create_dir(&backup)?;
    let result = (|| {
        // Copy and verify the complete backup before moving any installed file.
        fs::copy(target, backup.join("osp-control.exe"))?;
        for name in RESOURCE_DIRS {
            let source = parent.join(name);
            match fs::symlink_metadata(&source) {
                Ok(_) => {
                    let source = update_files::child_dir(parent, name)?;
                    update_files::safe_tree(&source)?;
                    let copy = backup.join(name);
                    fs::create_dir(&copy)?;
                    update_files::overlay(&source, &copy)?;
                    if update_files::manifest(&source)? != update_files::manifest(&copy)? {
                        return Err(invalid());
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    fs::write(backup.join(format!("no-{name}")), b"Directory was absent before the update.")?;
                }
                Err(error) => return Err(error.into()),
            }
        }
        use sha2::{Digest, Sha256};
        if Sha256::digest(fs::read(target)?) != Sha256::digest(fs::read(backup.join("osp-control.exe"))?) {
            return Err(invalid());
        }
        fs::write(stage.join("backup-path.txt"), backup.to_string_lossy().as_bytes())?;
        fs::write(backup.join("complete"), b"Backup verified before installation")?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(backup);
    }
    result
}

fn keep_custom_starters(previous: &Path, shipped: &Path) -> Result<(), CommandError> {
    update_files::safe_tree(previous)?;
    for entry in fs::read_dir(previous)? {
        let entry = entry?;
        let destination = shipped.join(entry.file_name());
        // A release replaces each matching package as a unit so obsolete files cannot linger.
        if destination.try_exists()? {
            continue;
        }
        if entry.file_type()?.is_dir() {
            fs::create_dir(&destination)?;
            update_files::overlay(&entry.path(), &destination)?;
        } else {
            fs::copy(entry.path(), destination)?;
        }
    }
    Ok(())
}

struct Replacement<'a> {
    target: &'a Path,
    stage: &'a Path,
    payload: &'a Path,
    old_exe: bool,
    new_exe: bool,
    resources: [ResourceReplacement; RESOURCE_DIRS.len()],
}

struct ResourceReplacement {
    name: &'static str,
    moved_previous: bool,
    installed: bool,
}
impl<'a> Replacement<'a> {
    fn new(target: &'a Path, stage: &'a Path, payload: &'a Path) -> Self {
        Self {
            target,
            stage,
            payload,
            old_exe: false,
            new_exe: false,
            resources: RESOURCE_DIRS.map(|name| ResourceReplacement {
                name,
                moved_previous: false,
                installed: false,
            }),
        }
    }

    fn install(
        &mut self,
        mut move_file: impl FnMut(&Path, &Path) -> Result<(), CommandError>,
    ) -> Result<(), CommandError> {
        let parent = self.target.parent().ok_or_else(invalid)?;
        move_file(self.target, &self.stage.join("previous.exe"))?;
        self.old_exe = true;
        move_file(&self.payload.join("osp-control.exe"), self.target)?;
        self.new_exe = true;
        for resource in &mut self.resources {
            let name = resource.name;
            let shipped = self.payload.join(name);
            // Some archives omit optional resource directories.
            if name != "locales" && !shipped.try_exists()? {
                continue;
            }
            let installed = parent.join(name);
            if installed.try_exists()? {
                let previous = self.stage.join(format!("previous-{name}"));
                move_file(&installed, &previous)?;
                resource.moved_previous = true;
                if name == "starters" {
                    keep_custom_starters(&previous, &shipped)?;
                }
            }
            move_file(&shipped, &installed)?;
            resource.installed = true;
        }
        Ok(())
    }

    fn rollback(&self) -> Result<(), CommandError> {
        self.rollback_with(rename_retry)
    }

    fn rollback_with(
        &self,
        mut move_file: impl FnMut(&Path, &Path) -> Result<(), CommandError>,
    ) -> Result<(), CommandError> {
        let parent = self.target.parent().ok_or_else(invalid)?;
        let mut restore_resources = Ok(());
        for resource in &self.resources {
            let name = resource.name;
            let installed = parent.join(name);
            let restored = (|| {
                if resource.installed {
                    move_file(&installed, &self.stage.join(format!("failed-{name}")))?;
                }
                if resource.moved_previous {
                    move_file(&self.stage.join(format!("previous-{name}")), &installed)?;
                }
                Ok(())
            })();
            restore_resources = restore_resources.and(restored);
        }
        // Recovery of each directory and the executable is independent.
        let restore_exe = (|| {
            if self.new_exe {
                move_file(self.target, &self.stage.join("failed.exe"))?;
            }
            if self.old_exe {
                move_file(&self.stage.join("previous.exe"), self.target)?;
            }
            Ok(())
        })();
        restore_resources.and(restore_exe)
    }
}

pub(crate) fn run() -> Result<(), CommandError> {
    let exe = fs::canonicalize(std::env::current_exe()?)?;
    let stage = exe.parent().ok_or_else(invalid)?;
    if exe.file_name().is_none_or(|n| n != "helper.exe")
        || stage.file_name().is_none_or(|n| n != ".osp-control-update")
    {
        return Err(invalid());
    }
    update_files::safe_tree(stage)?;
    let handoff: Handoff =
        serde_json::from_slice(&fs::read(stage.join("handoff.json"))?).map_err(|_| invalid())?;
    let target = fs::canonicalize(&handoff.target)?;
    if target.parent() != stage.parent() || target != handoff.target || handoff.parent == std::process::id() {
        return Err(invalid());
    }
    let payload = fs::canonicalize(&handoff.payload)?;
    if !payload.starts_with(fs::canonicalize(stage.join("unpacked"))?) {
        return Err(invalid());
    }
    update_files::safe_tree(&payload)?;
    wait_parent(handoff.parent, stage)?;
    if let Err(error) = snapshot(&target, stage) {
        let _ = Command::new(&target).spawn();
        return Err(error);
    }
    let mut replacement = Replacement::new(&target, stage, &payload);
    if let Err(error) = replacement.install(rename_retry) {
        replacement.rollback()?;
        fs::write(stage.join("rolled-back"), b"rollback")?;
        let _ = Command::new(&target).spawn();
        return Err(error);
    }
    let launched = Command::new(&target).arg("--app-update-confirm").spawn();
    match launched {
        Ok(mut child) => {
            for _ in 0..600 {
                if stage.join("confirmed").is_file() {
                    return Ok(());
                }
                if !matches!(child.try_wait(), Ok(None)) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            // A failed startup must release its exe before rollback.
            let _ = child.kill();
            let _ = child.wait();
        }
        Err(_) => {}
    }
    replacement.rollback()?;
    fs::write(stage.join("rolled-back"), b"rollback")?;
    Command::new(&target).spawn()?;
    Err(invalid())
}

/// Called only once the new webview has mounted and invoked its startup command.
pub(crate) fn acknowledge() -> Result<Option<String>, CommandError> {
    let exe = fs::canonicalize(std::env::current_exe()?)?;
    let stage = exe.parent().ok_or_else(invalid)?.join(".osp-control-update");
    if !stage.exists() {
        return Ok(None);
    }
    update_files::safe_tree(&stage)?;
    let handoff: Handoff =
        match fs::read(stage.join("handoff.json")).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
        {
            Some(handoff) => handoff,
            None => return Ok(Some("interrupted".into())),
        };
    if handoff.target != exe {
        return Err(invalid());
    }
    let confirming = std::env::args().nth(1).as_deref() == Some("--app-update-confirm");
    let result = if confirming {
        fs::write(stage.join("confirmed"), b"ok")?;
        Some("updated".to_string())
    } else if stage.join("rolled-back").exists() {
        Some("rollback".to_string())
    } else {
        return Ok(Some("interrupted".into()));
    };
    // The helper is still running briefly. Cleanup is bounded and never touches the application tree.
    std::thread::spawn(move || {
        for _ in 0..100 {
            std::thread::sleep(Duration::from_millis(200));
            // Never remove the confirmation marker until the helper has released its executable.
            let removed = match fs::remove_file(stage.join("helper.exe")) {
                Ok(()) => true,
                Err(error) => error.kind() == std::io::ErrorKind::NotFound,
            };
            if removed && fs::remove_dir_all(&stage).is_ok() {
                break;
            }
        }
    });
    Ok(result)
}

#[tauri::command]
pub(crate) fn app_update_startup() -> Result<Option<String>, CommandError> {
    acknowledge()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fixture(label: &str, locales: bool) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-handoff-{label}-{}-{nonce}", std::process::id()));
        let stage = root.join(".osp-control-update");
        let payload = stage.join("unpacked");
        fs::create_dir_all(payload.join("locales")).unwrap();
        let target = root.join("osp-control.exe");
        fs::write(&target, b"old exe").unwrap();
        fs::write(root.join("settings.ini"), b"user settings").unwrap();
        if locales {
            fs::create_dir(root.join("locales")).unwrap();
            fs::write(root.join("locales/ru.json"), b"custom translation").unwrap();
            fs::write(root.join("locales/de.json"), b"custom language").unwrap();
        }
        fs::write(payload.join("osp-control.exe"), b"new exe").unwrap();
        fs::write(payload.join("locales/ru.json"), b"new translation").unwrap();
        fs::create_dir_all(payload.join("starters/example")).unwrap();
        fs::write(payload.join("starters/example/starter.json"), b"shipped manifest").unwrap();
        (root, target, stage, payload)
    }

    #[test]
    fn replacement_is_exact_and_snapshot_survives_staging_cleanup_and_next_update() {
        let (root, target, stage, payload) = fixture("success", true);
        snapshot(&target, &stage).unwrap();
        let backup = PathBuf::from(fs::read_to_string(stage.join("backup-path.txt")).unwrap());
        let mut transaction = Replacement::new(&target, &stage, &payload);
        transaction.install(|a, b| fs::rename(a, b).map_err(Into::into)).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new exe");
        assert_eq!(fs::read(root.join("locales/ru.json")).unwrap(), b"new translation");
        assert!(!root.join("locales/de.json").exists());
        fs::remove_dir_all(&stage).unwrap();
        assert_eq!(fs::read(backup.join("osp-control.exe")).unwrap(), b"old exe");
        assert_eq!(fs::read(backup.join("locales/ru.json")).unwrap(), b"custom translation");
        assert_eq!(fs::read(backup.join("locales/de.json")).unwrap(), b"custom language");
        assert!(backup.join("complete").is_file());
        fs::create_dir(&stage).unwrap();
        snapshot(&target, &stage).unwrap();
        assert_eq!(fs::read_dir(root.join(".osp-control-backups")).unwrap().count(), 2);
        assert_eq!(fs::read(backup.join("osp-control.exe")).unwrap(), b"old exe");
        assert_eq!(fs::read(root.join("settings.ini")).unwrap(), b"user settings");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn updates_replace_shipped_packages_and_preserve_custom_packages_and_edits() {
        let (root, target, stage, payload) = fixture("starters-update", true);
        let catalog = root.join("starters");
        fs::create_dir_all(catalog.join("example/files")).unwrap();
        fs::write(catalog.join("example/starter.json"), b"user-edited manifest").unwrap();
        fs::write(catalog.join("example/files/old.txt"), b"old template").unwrap();
        fs::create_dir_all(catalog.join("my-app/files")).unwrap();
        fs::write(catalog.join("my-app/starter.json"), b"custom starter").unwrap();
        fs::write(catalog.join("my-app/files/index.html"), b"custom template").unwrap();
        fs::write(catalog.join("notes.md"), b"user notes").unwrap();
        fs::create_dir(payload.join("starters/new-example")).unwrap();
        fs::write(payload.join("starters/new-example/starter.json"), b"new starter").unwrap();
        let original = update_files::manifest(&catalog).unwrap();
        let custom = update_files::manifest(&catalog.join("my-app")).unwrap();

        snapshot(&target, &stage).unwrap();
        let backup = PathBuf::from(fs::read_to_string(stage.join("backup-path.txt")).unwrap());
        let mut transaction = Replacement::new(&target, &stage, &payload);
        transaction.install(|a, b| fs::rename(a, b).map_err(Into::into)).unwrap();
        assert_eq!(fs::read(catalog.join("example/starter.json")).unwrap(), b"shipped manifest");
        assert!(!catalog.join("example/files/old.txt").exists());
        assert_eq!(fs::read(catalog.join("new-example/starter.json")).unwrap(), b"new starter");
        assert_eq!(update_files::manifest(&catalog.join("my-app")).unwrap(), custom);
        assert_eq!(fs::read(catalog.join("notes.md")).unwrap(), b"user notes");
        fs::remove_dir_all(&stage).unwrap();
        assert_eq!(update_files::manifest(&backup.join("starters")).unwrap(), original);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn archives_without_starters_keep_the_installed_catalog() {
        let (root, target, stage, payload) = fixture("starters-omitted", true);
        fs::rename(payload.join("starters"), root.join("starters")).unwrap();
        let original = update_files::manifest(&root.join("starters")).unwrap();
        snapshot(&target, &stage).unwrap();
        let mut transaction = Replacement::new(&target, &stage, &payload);
        transaction.install(|a, b| fs::rename(a, b).map_err(Into::into)).unwrap();
        assert_eq!(update_files::manifest(&root.join("starters")).unwrap(), original);
        assert!(!stage.join("previous-starters").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn every_failed_move_and_failed_startup_restore_the_original_installation() {
        for had_resources in [false, true] {
            // Moving aside each existing directory adds a rename before installing its replacement.
            let count = if had_resources { 8 } else { 5 };
            let starter_file = "starters/example/starter.json";
            // The last iteration represents a fully installed release that failed startup.
            for fail_at in 0..=count {
                let (root, target, stage, payload) = fixture("rollback", had_resources);
                fs::create_dir(payload.join("docs")).unwrap();
                fs::write(payload.join("docs/index.html"), "new site").unwrap();
                if had_resources {
                    fs::create_dir(root.join("docs")).unwrap();
                    fs::write(root.join("docs/index.html"), "old site").unwrap();
                    fs::create_dir_all(root.join("starters/example")).unwrap();
                    fs::write(root.join(starter_file), "edited starter").unwrap();
                }
                snapshot(&target, &stage).unwrap();
                let backup = PathBuf::from(fs::read_to_string(stage.join("backup-path.txt")).unwrap());
                let mut transaction = Replacement::new(&target, &stage, &payload);
                let mut step = 0;
                let result = transaction.install(|a, b| {
                    let current = step;
                    step += 1;
                    if current == fail_at {
                        return Err(invalid());
                    }
                    fs::rename(a, b).map_err(Into::into)
                });
                assert_eq!(result.is_ok(), fail_at == count);
                if result.is_ok() {
                    assert_eq!(fs::read(root.join("docs/index.html")).unwrap(), b"new site");
                    assert_eq!(fs::read(root.join(starter_file)).unwrap(), b"shipped manifest");
                }
                transaction.rollback().unwrap();
                assert_eq!(fs::read(&target).unwrap(), b"old exe");
                assert_eq!(root.join("locales").exists(), had_resources);
                assert_eq!(root.join("starters").exists(), had_resources);
                if had_resources {
                    assert_eq!(fs::read(root.join("locales/ru.json")).unwrap(), b"custom translation");
                    assert_eq!(fs::read(root.join("locales/de.json")).unwrap(), b"custom language");
                    assert_eq!(fs::read(root.join("docs/index.html")).unwrap(), b"old site");
                    assert_eq!(fs::read(backup.join("docs/index.html")).unwrap(), b"old site");
                    assert_eq!(fs::read(root.join(starter_file)).unwrap(), b"edited starter");
                    assert_eq!(fs::read(backup.join(starter_file)).unwrap(), b"edited starter");
                } else {
                    assert!(!root.join("docs").exists());
                    assert!(backup.join("no-docs").is_file());
                    assert!(backup.join("no-starters").is_file());
                }
                assert_eq!(fs::read(root.join("settings.ini")).unwrap(), b"user settings");
                fs::remove_dir_all(root).unwrap();
            }
        }
    }

    #[test]
    fn failed_locales_rollback_still_recovers_exe_and_preserves_backups() {
        for fail_at in [0, 1] {
            let (root, target, stage, payload) = fixture("rollback-failure", true);
            snapshot(&target, &stage).unwrap();
            let backup = PathBuf::from(fs::read_to_string(stage.join("backup-path.txt")).unwrap());
            let mut transaction = Replacement::new(&target, &stage, &payload);
            transaction.install(|a, b| fs::rename(a, b).map_err(Into::into)).unwrap();
            let mut step = 0;
            assert!(
                transaction
                    .rollback_with(|a, b| {
                        let current = step;
                        step += 1;
                        if current == fail_at {
                            return Err(invalid());
                        }
                        fs::rename(a, b).map_err(Into::into)
                    })
                    .is_err()
            );
            assert_eq!(fs::read(target).unwrap(), b"old exe");
            assert_eq!(fs::read(backup.join("locales/ru.json")).unwrap(), b"custom translation");
            assert!(stage.join("previous-locales").exists());
            assert!(!stage.join("rolled-back").exists());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn backup_failure_leaves_installed_files_untouched() {
        let (root, target, stage, _) = fixture("backup-failure", true);
        fs::write(root.join(".osp-control-backups"), b"not a directory").unwrap();
        assert!(snapshot(&target, &stage).is_err());
        assert_eq!(fs::read(target).unwrap(), b"old exe");
        assert_eq!(fs::read(root.join("locales/ru.json")).unwrap(), b"custom translation");
        assert!(!stage.join("previous.exe").exists());
        fs::remove_dir_all(root).unwrap();
    }
}
