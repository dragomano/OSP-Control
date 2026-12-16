//! Whole-module archives and staged removal/restoration.

use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    backups::{
        BackupKind, BackupStage, open_zip, parse_backup_id, publish_backup, verify_zip, zip_add_dir,
        zip_error,
    },
    error::CommandError,
    module_updates, panel_api,
    paths::{external_path, is_valid_module_name, unix_now},
    update_files as files,
};

// Remove the package first and restore it last, so it becomes available only with its data.
const PARTS: [&str; 3] = ["modules", "config", "data"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemovedModule {
    pub(crate) name: String,
    pub(crate) backup_id: String,
}

pub(crate) fn exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

fn ensure_parent(root: &Path, part: &str) -> Result<PathBuf, CommandError> {
    match fs::create_dir(root.join(part)) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err.into()),
    }
    files::child_dir(root, part)
}

fn installed_parts(root: &Path, name: &str) -> Result<Vec<(&'static str, PathBuf)>, CommandError> {
    if !is_valid_module_name(name) {
        return Err(CommandError::new("err.invalidModuleName"));
    }
    let mut parts = Vec::new();
    for part in PARTS {
        if exists(&root.join(part))? {
            let parent = files::child_dir(root, part)?;
            if exists(&parent.join(name))? {
                let source = files::child_dir(&parent, name)?;
                files::safe_tree(&source)?;
                parts.push((part, source));
            }
        }
    }
    let Some(("modules", module)) = parts.first() else {
        return Err(CommandError::new("err.serviceNotFound"));
    };
    if crate::offline::read_module_metadata(module).is_none() {
        return Err(CommandError::new("err.serviceNotFound"));
    }
    Ok(parts)
}

fn ensure_stopped(root: &Path, name: &str, module: &Path) -> Result<(), CommandError> {
    let active = panel_api::modules_from_api(root)
        .iter()
        .any(|service| service.name.eq_ignore_ascii_case(name) && service.status != "stopped");
    if active || module_updates::processes(module)? {
        return Err(CommandError::new("err.moduleRemoveRunning").with("name", name));
    }
    Ok(())
}

const STAGE_PREFIX: &str = ".module-removal-";

fn rename_absent(from: &Path, to: &Path) -> Result<(), CommandError> {
    if exists(to)? {
        return Err(
            CommandError::new("err.moduleRestoreConflict").with("path", external_path(to).to_string_lossy())
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW},
            core::PCWSTR,
        };
        let source: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        // Move without replacing a destination that appeared after the existence check.
        unsafe { MoveFileExW(PCWSTR(source.as_ptr()), PCWSTR(target.as_ptr()), MOVEFILE_WRITE_THROUGH) }
            .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?;
    }
    #[cfg(not(windows))]
    fs::rename(from, to)?;
    Ok(())
}

pub(crate) fn move_parts(
    moves: &[(PathBuf, PathBuf)],
    stage: &mut BackupStage,
    verify: impl FnOnce() -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let mut completed = 0;
    let result = (|| {
        for (from, to) in moves {
            rename_absent(from, to)?;
            completed += 1;
        }
        verify()
    })();
    if result.is_err() {
        let mut rollback_failed = false;
        for (from, to) in moves[..completed].iter().rev() {
            rollback_failed |= rename_absent(to, from).is_err();
        }
        if rollback_failed {
            stage.preserve();
            return Err(CommandError::new("err.moduleRemovalRollback")
                .with("path", external_path(&stage.path).to_string_lossy()));
        }
    }
    result
}

fn verify_archive(
    path: &Path,
    name: &str,
    parts: &[(&str, PathBuf)],
    originals: &[BTreeMap<String, String>],
) -> Result<(), CommandError> {
    let mut expected = BTreeMap::new();
    for ((part, _), manifest) in parts.iter().zip(originals) {
        let prefix = Path::new(name).join(part);
        expected.insert(prefix.clone(), "directory");
        for (path, digest) in manifest {
            expected.insert(prefix.join(path), digest.as_str());
        }
    }
    let mut archive = zip::ZipArchive::new(fs::File::open(path)?).map_err(zip_error)?;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(zip_error)?;
        // Use the same path restrictions as extraction before relying on this archive.
        let relative = files::relative(entry.name())?;
        let value = if entry.is_dir() {
            "directory".to_string()
        } else {
            let mut digest = Sha256::new();
            io::copy(&mut entry, &mut digest)?;
            format!("{:x}", digest.finalize())
        };
        if expected.remove(&relative) != Some(value.as_str()) {
            return Err(CommandError::new("err.moduleRemovalChanged").with("name", name));
        }
    }
    if !expected.is_empty() {
        return Err(CommandError::new("err.moduleRemovalChanged").with("name", name));
    }
    Ok(())
}

fn remove(
    root: &Path,
    name: &str,
    check: impl Fn(&Path) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let parts = installed_parts(root, name)?;
    let module = &parts[0].1;
    check(module)?;
    let backups = ensure_parent(root, "backups")?;
    let mut stage = BackupStage::new(&backups, STAGE_PREFIX)?;
    let original = parts.iter().map(|(_, path)| files::manifest(path)).collect::<Result<Vec<_>, _>>()?;
    let (output, temporary) = tempfile::NamedTempFile::new_in(&stage.path)?.into_parts();
    let mut writer = zip::ZipWriter::new(output);
    for (part, source) in &parts {
        let prefix = format!("{name}/{part}/");
        writer.add_directory(&prefix, zip::write::SimpleFileOptions::default()).map_err(zip_error)?;
        zip_add_dir(&mut writer, source, prefix.trim_end_matches('/'), &[], 0)?;
    }
    writer.finish().map_err(zip_error)?.sync_all()?;
    verify_archive(&temporary, name, &parts, &original)?;

    check(module)?;
    publish_backup(&backups, temporary, unix_now(), &format!("-module-{name}"), "zip")?;

    let moves: Vec<_> = parts.into_iter().map(|(part, path)| (path, stage.path.join(part))).collect();
    move_parts(&moves, &mut stage, || {
        // Keep the originals if another process changed any tree while it was being archived.
        for ((_, path), expected) in moves.iter().zip(original) {
            if files::manifest(path)? != expected {
                return Err(CommandError::new("err.moduleRemovalChanged").with("name", name));
            }
        }
        Ok(())
    })
}

fn module_archive(backups: &Path, id: &str) -> Result<PathBuf, CommandError> {
    let path = backups.join(format!("{id}.zip"));
    if !exists(&path)? {
        return Err(CommandError::new("err.backupNotFound").with("id", id));
    }
    let archive = files::child(backups, &format!("{id}.zip"))?;
    if !archive.is_file() {
        return Err(CommandError::new("err.invalidBackupId"));
    }
    Ok(archive)
}

fn restore(root: &Path, id: &str) -> Result<(), CommandError> {
    let Some((_, _, BackupKind::Module(name))) = parse_backup_id(id) else {
        return Err(CommandError::new("err.invalidBackupId"));
    };
    let backups = files::child_dir(root, "backups")
        .map_err(|_| CommandError::new("err.backupNotFound").with("id", id))?;
    let archive = module_archive(&backups, id)?;
    let installed = files::child_dir(root, "modules")?.join(&name);
    if exists(&installed)? {
        return Err(CommandError::new("err.moduleRestoreConflict")
            .with("path", external_path(&installed).to_string_lossy()));
    }
    verify_zip(&mut open_zip(&archive)?, &name, None)?;
    let mut stage = BackupStage::new(&backups, STAGE_PREFIX)?;
    let unpacked = stage.path.join("unpacked");
    files::extract_selected(&archive, &unpacked, usize::MAX, u64::MAX, |path| path.starts_with(&name))?;
    let module = files::child_dir(&unpacked, &name)?;
    if crate::offline::read_module_metadata(&module.join("modules")).is_none() {
        return Err(CommandError::new("err.updateArchive"));
    }
    let mut moves = Vec::new();
    for part in PARTS.into_iter().rev() {
        if !exists(&module.join(part))? {
            continue;
        }
        let from = files::child_dir(&module, part)?;
        let parent = ensure_parent(root, part)?;
        let to = parent.join(&name);
        // An interrupted restore may have already published an unchanged config or data tree.
        if part != "modules" && exists(&to)? {
            let target = files::child_dir(&parent, &name)?;
            if files::manifest(&from)? == files::manifest(&target)? {
                continue;
            }
        }
        if exists(&to)? {
            return Err(CommandError::new("err.moduleRestoreConflict")
                .with("path", external_path(&to).to_string_lossy()));
        }
        moves.push((from, to));
    }
    move_parts(&moves, &mut stage, || Ok(()))
}

pub(crate) fn latest_archives(root: &Path) -> Vec<RemovedModule> {
    let Ok(backups) = files::child_dir(root, "backups") else { return Vec::new() };
    let Ok(entries) = fs::read_dir(backups) else { return Vec::new() };
    let mut latest = std::collections::BTreeMap::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(id) = file_name.to_str().and_then(|name| name.strip_suffix(".zip")) else { continue };
        let Some((time, _, BackupKind::Module(name))) = parse_backup_id(id) else { continue };
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let item = latest.entry(name.to_ascii_lowercase()).or_insert((0, name.clone(), String::new()));
        if item.2.is_empty() || time > item.0 {
            *item = (time, name, id.into());
        }
    }
    latest.into_values().map(|(_, name, backup_id)| RemovedModule { name, backup_id }).collect()
}

pub(crate) fn delete_archive(root: &Path, id: &str) -> Result<(), CommandError> {
    let _guard = module_updates::mutation()?;
    let backups = files::child_dir(root, "backups")?;
    fs::remove_file(module_archive(&backups, id)?)?;
    Ok(())
}

#[tauri::command]
pub async fn remove_module(name: String, custom_path: Option<String>) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = module_updates::mutation()?;
        let root = module_updates::root(custom_path.as_deref())?;
        module_updates::ensure_no_recovery(&root, &name)?;
        remove(&root, &name, |module| ensure_stopped(&root, &name, module))
    })
    .await
    .map_err(|_| CommandError::new("err.moduleRemovalFailed"))?
}

#[tauri::command]
pub async fn restore_module(id: String, custom_path: Option<String>) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = module_updates::mutation()?;
        let root = module_updates::root(custom_path.as_deref())?;
        restore(&root, &id)
    })
    .await
    .map_err(|_| CommandError::new("err.moduleRestoreFailed"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn installation() -> BackupStage {
        let fixture = BackupStage::new(&std::env::temp_dir(), STAGE_PREFIX).unwrap();
        for relative in
            ["modules/Example/ospanel_data", "config/Example/default", "data/Example/default/empty"]
        {
            fs::create_dir_all(fixture.path.join(relative)).unwrap();
        }
        for (relative, bytes) in [
            ("modules/Example/ospanel_data/module.ini", b"[main]\nversion = 1.2.3\n".as_slice()),
            ("config/Example/default/settings.ini", b"port = 6001\n"),
            ("data/Example/default/state.db", b"synthetic state"),
        ] {
            fs::write(fixture.path.join(relative), bytes).unwrap();
        }
        fixture
    }

    #[test]
    fn archives_the_module_and_profiles_and_restores_them_without_consuming_the_copy() {
        let fixture = installation();
        let expected = files::manifest(&fixture.path).unwrap();
        remove(&fixture.path, "Example", |_| Ok(())).unwrap();
        for part in PARTS {
            assert!(!fixture.path.join(part).join("Example").exists());
        }
        let latest = latest_archives(&fixture.path);
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0].name, "Example");
        let id = &latest[0].backup_id;
        restore(&fixture.path, id).unwrap();
        let restored = files::manifest(&fixture.path).unwrap();
        for (path, digest) in expected {
            assert_eq!(restored.get(&path), Some(&digest));
        }
        assert_eq!(latest_archives(&fixture.path).len(), 1);
        assert_eq!(restore(&fixture.path, id).unwrap_err().code, "err.moduleRestoreConflict");
    }

    #[test]
    fn fails_before_removal_if_the_module_is_active_or_its_files_change() {
        let fixture = installation();
        let root = &fixture.path;
        let file = root.join("data/Example/default/state.db");
        let active = remove(root, "Example", |_| Err(CommandError::new("err.moduleRemoveRunning")));
        assert_eq!(active.unwrap_err().code, "err.moduleRemoveRunning");
        assert!(latest_archives(root).is_empty());
        let checks = std::cell::Cell::new(0);
        let result = remove(root, "Example", |_| {
            if checks.replace(checks.get() + 1) == 1 {
                fs::write(&file, b"external changes")?;
            }
            Ok(())
        });
        assert_eq!(result.unwrap_err().code, "err.moduleRemovalChanged");
        assert_eq!(fs::read(&file).unwrap(), b"external changes");
        assert!(root.join("modules/Example/ospanel_data/module.ini").is_file());
    }

    #[test]
    fn rejects_conflicting_data_and_a_missing_or_corrupt_backup() {
        let fixture = installation();
        let root = &fixture.path;
        assert_eq!(remove(root, "../Example", |_| Ok(())).unwrap_err().code, "err.invalidModuleName");
        remove(root, "Example", |_| Ok(())).unwrap();
        let id = &latest_archives(root)[0].backup_id;
        fs::create_dir(root.join("data/Example")).unwrap();
        assert_eq!(restore(root, id).unwrap_err().code, "err.moduleRestoreConflict");
        assert!(!root.join("modules/Example").exists());
        let archive = root.join("backups").join(format!("{id}.zip"));
        fs::write(&archive, b"not a zip").unwrap();
        assert_eq!(restore(root, id).unwrap_err().code, "err.backupDamaged");
        fs::remove_file(&archive).unwrap();
        assert!(latest_archives(root).is_empty());
        assert_eq!(restore(root, id).unwrap_err().code, "err.backupNotFound");
    }
}
