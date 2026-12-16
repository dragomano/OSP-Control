use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};

use super::{BackupStage, RESTORE_STAGE_PREFIX};
use crate::{error::CommandError, paths::external_path, update_files};

static RESTORE_LOCK: Mutex<()> = Mutex::new(());

pub(super) fn directory(
    parent: &Path,
    name: &str,
    extract: impl FnOnce(&Path) -> Result<(), CommandError>,
    save: impl FnOnce(&Path) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let _lock = RESTORE_LOCK.lock().map_err(|_| CommandError::new("err.operationNotAllowed"))?;
    // Keep the staged files on the destination volume, including when home resolves to another drive.
    let mut stage = BackupStage::new(parent, RESTORE_STAGE_PREFIX)?;
    let incoming = stage.path.join("incoming");
    fs::create_dir(&incoming)?;
    extract(&incoming)?;

    let target = parent.join(name);
    if let Some(target) = existing_target(&target, true)? {
        save(&target)?;
    }
    let incoming = incoming.join(name);
    if !incoming.is_dir() {
        return Ok(());
    }

    let mut journal = Vec::new();
    let originals = stage.path.join("original").join(name);
    if let Err(error) = apply(&incoming, &target, &originals, &mut journal) {
        rollback(&mut stage, journal)?;
        return Err(error);
    }
    Ok(())
}

fn access_denied() -> CommandError {
    CommandError::new("err.accessDenied")
}

fn existing_target(path: &Path, directory: bool) -> Result<Option<PathBuf>, CommandError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let parent = path.parent().ok_or_else(access_denied)?;
    let name = path.file_name().and_then(|name| name.to_str()).ok_or_else(access_denied)?;
    let checked = match directory {
        true if metadata.is_dir() => update_files::child_dir(parent, name)?,
        false if metadata.is_file() => update_files::child(parent, name)?,
        _ => return Err(access_denied()),
    };
    if checked.parent() != Some(parent) {
        return Err(access_denied());
    }
    Ok(Some(checked))
}

enum Change {
    Move { from: PathBuf, to: PathBuf },
    CreateDirectory(PathBuf),
}

fn check_parent(path: &Path) -> Result<(), CommandError> {
    let parent = path.parent().ok_or_else(access_denied)?;
    if fs::canonicalize(parent)? != parent {
        return Err(access_denied());
    }
    Ok(())
}

fn move_file(from: &Path, to: &Path) -> Result<(), CommandError> {
    check_parent(from)?;
    check_parent(to)?;

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW},
            core::PCWSTR,
        };

        let from: Vec<_> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<_> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        // Another process may have created the destination since the previous check.
        unsafe { MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), MOVEFILE_WRITE_THROUGH) }
            .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?;
    }
    #[cfg(not(windows))]
    {
        match fs::symlink_metadata(to) {
            Ok(_) => return Err(io::Error::from(io::ErrorKind::AlreadyExists).into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
        fs::rename(from, to)?;
    }
    Ok(())
}

fn apply(
    source: &Path,
    target: &Path,
    original: &Path,
    journal: &mut Vec<Change>,
) -> Result<(), CommandError> {
    let target = if let Some(path) = existing_target(target, true)? {
        path
    } else {
        check_parent(target)?;
        fs::create_dir(target)?;
        journal.push(Change::CreateDirectory(target.to_path_buf()));
        target.to_path_buf()
    };

    let mut children = fs::read_dir(source)?.collect::<io::Result<Vec<_>>>()?;
    children.sort_unstable_by_key(|entry| entry.file_name());
    for child in children {
        let source = child.path();
        let target = target.join(child.file_name());
        let original = original.join(child.file_name());
        if child.file_type()?.is_dir() {
            apply(&source, &target, &original, journal)?;
            continue;
        }
        let target = if let Some(existing) = existing_target(&target, false)? {
            fs::create_dir_all(original.parent().ok_or_else(access_denied)?)?;
            move_file(&existing, &original)?;
            journal.push(Change::Move { from: existing.clone(), to: original });
            existing
        } else {
            target
        };
        move_file(&source, &target)?;
        journal.push(Change::Move { from: source, to: target });
    }
    Ok(())
}

fn rollback(stage: &mut BackupStage, journal: Vec<Change>) -> Result<(), CommandError> {
    let mut failed = false;
    for change in journal.into_iter().rev() {
        let result = match change {
            Change::Move { from, to } => move_file(&to, &from),
            Change::CreateDirectory(path) => check_parent(&path).and_then(|()| Ok(fs::remove_dir(path)?)),
        };
        failed |= result.is_err();
    }
    if failed {
        stage.preserve();
        return Err(CommandError::new("err.backupRestoreRollback")
            .with("path", external_path(&stage.path).to_string_lossy()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollback_preserves_blocked_originals_and_continues_with_other_files() {
        let root = tempfile::tempdir().unwrap();
        let root_path = fs::canonicalize(root.path()).unwrap();
        let mut stage = BackupStage::new(&root_path, RESTORE_STAGE_PREFIX).unwrap();
        let staging_path = stage.path.clone();
        let originals = staging_path.join("original");
        fs::create_dir(&originals).unwrap();
        let first = root_path.join("first.txt");
        let second = root_path.join("second.txt");
        let saved_first = originals.join("first.txt");
        let saved_second = originals.join("second.txt");
        fs::write(&saved_first, "original first").unwrap();
        fs::write(&saved_second, "original second").unwrap();
        fs::write(&second, "external change").unwrap();

        let journal = vec![
            Change::Move { from: first.clone(), to: saved_first },
            Change::Move { from: second.clone(), to: saved_second.clone() },
        ];
        let error = rollback(&mut stage, journal).unwrap_err();
        assert_eq!(error.code, "err.backupRestoreRollback");
        assert_eq!(error.params["path"], external_path(&staging_path).to_string_lossy());
        drop(stage);
        assert_eq!(fs::read_to_string(first).unwrap(), "original first");
        assert_eq!(fs::read_to_string(second).unwrap(), "external change");
        assert_eq!(fs::read_to_string(saved_second).unwrap(), "original second");
    }
}
