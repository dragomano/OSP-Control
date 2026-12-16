use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use crate::{error::CommandError, paths::normalize_project_domain, project_workspace, update_files};

const FOLDER_COMMENT: &str = "OSP Control project folder v1\n";

pub(super) fn folder_name(path: &Path) -> Result<&str, CommandError> {
    path.file_name().and_then(|name| name.to_str()).ok_or_else(|| CommandError::new("err.accessDenied"))
}

pub(super) fn folder_comment(path: &Path) -> Result<String, CommandError> {
    let folder = folder_name(path)?;
    validate_folder(folder)?;
    Ok(format!("{FOLDER_COMMENT}{folder}"))
}

pub(super) fn archived_folder(comment: &[u8]) -> Result<Option<&str>, CommandError> {
    let Some(folder) = comment.strip_prefix(FOLDER_COMMENT.as_bytes()) else { return Ok(None) };
    let folder = std::str::from_utf8(folder).map_err(|_| super::damaged_backup())?;
    validate_folder(folder).map_err(|_| super::damaged_backup())?;
    Ok(Some(folder))
}

fn validate_folder(folder: &str) -> Result<(), CommandError> {
    if folder.starts_with('.') || folder.contains('/') {
        return Err(CommandError::new("err.accessDenied"));
    }
    update_files::relative(folder).map(|_| ())
}

pub(super) fn target_changed(domain: &str) -> CommandError {
    CommandError::new("err.backupProjectFolder").with("domain", domain)
}

// A saved domain section takes precedence over a coincidental folder name.
// Keep all explicit owners so conflicting configuration cannot choose a target by scan order.
pub(super) fn owners(home: &Path) -> Result<BTreeMap<String, Vec<PathBuf>>, CommandError> {
    let mut owners: BTreeMap<String, Vec<PathBuf>> = BTreeMap::new();
    let mut standalone: BTreeMap<String, Vec<PathBuf>> = BTreeMap::new();
    for entry in fs::read_dir(home)? {
        let entry = entry?;
        let folder = entry.file_name();
        let Some(folder) = folder.to_str() else { continue };
        if !entry.file_type()?.is_dir() || validate_folder(folder).is_err() {
            continue;
        }
        let Ok(dir) = update_files::child_dir(home, folder) else { continue };
        match project_workspace::sections_if_present(&dir) {
            Ok(Some(sections)) => {
                for domain in sections.into_keys() {
                    owners.entry(domain).or_default().push(dir.clone());
                }
            }
            Ok(None) => {
                if let Ok(domain) = normalize_project_domain(folder)
                    && !matches!(domain.as_str(), "auto" | "localhost")
                {
                    standalone.entry(domain).or_default().push(dir);
                }
            }
            Err(_) => (),
        }
    }
    for (domain, dirs) in standalone {
        owners.entry(domain).or_insert(dirs);
    }
    Ok(owners)
}

pub(super) fn owner<'a>(
    owners: &'a BTreeMap<String, Vec<PathBuf>>,
    domain: &str,
) -> Result<Option<&'a Path>, CommandError> {
    match owners.get(domain).map(Vec::as_slice) {
        None => Ok(None),
        Some([dir]) => Ok(Some(dir)),
        _ => Err(target_changed(domain)),
    }
}

pub(super) fn check_restore_target(
    home: &Path,
    folder: &str,
    domain: &str,
    staged: &Path,
    existing: Option<&Path>,
) -> Result<(), CommandError> {
    validate_folder(folder)?;
    let owners = owners(home)?;
    let archived_sections = project_workspace::sections_if_present(staged)?;
    if let Some(sections) = &archived_sections {
        if !sections.contains_key(domain) {
            return Err(target_changed(domain));
        }
        for name in sections.keys() {
            if let Some(dir) = owner(&owners, name)?
                && existing != Some(dir)
            {
                return Err(target_changed(name));
            }
        }
    }

    match owner(&owners, domain)? {
        Some(dir) if existing == Some(dir) => Ok(()),
        // A deleted shared folder can be recreated if the staged INI proves its ownership.
        None if existing.is_none()
            && (archived_sections.is_some()
                || normalize_project_domain(folder).is_ok_and(|name| name == domain)) =>
        {
            Ok(())
        }
        _ => Err(target_changed(domain)),
    }
}
