//! Backups: common listing and deletion, plus config and project archiving.

use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::{collections::BTreeSet, fs};

use serde::Serialize;
use tempfile::{NamedTempFile, TempPath};

use crate::error::CommandError;
use crate::paths::{
    dir_stats, explorer_open, is_valid_domain, is_valid_module_name, modified_secs, normalize_project_domain,
    resolve_installation, unix_now, within_installation,
};

mod project;
mod restore;

pub(crate) const RESTORE_STAGE_PREFIX: &str = ".backup-restore-";

// Subject identifies the module or project covered by a backup.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupEntry {
    pub(crate) id: String,
    pub(crate) created_at: u64,
    pub(crate) size_bytes: u64,
    pub(crate) files: u64,
    pub(crate) kind: String,
    pub(crate) subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) profile: Option<String>,
    pub(crate) damaged: bool,
}

pub(crate) fn backups_root(custom_path: Option<&str>) -> Result<PathBuf, CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path)?)?;
    backups_at(&root)
}

pub(crate) fn backups_at(root: &Path) -> Result<PathBuf, CommandError> {
    let backups = root.join("backups");
    fs::create_dir_all(&backups)?;
    let backups = fs::canonicalize(backups)?;
    if !backups.starts_with(root) {
        return Err(CommandError::new("err.accessDenied"));
    }
    Ok(backups)
}

// Opens the backups folder in Explorer: all dumps live in one backups/,
// so /select is unnecessary — selecting a file there is redundant.
#[tauri::command]
pub fn open_backups_folder(custom_path: Option<String>) -> Result<(), CommandError> {
    let backups = backups_root(custom_path.as_deref())?;
    let canonical = fs::canonicalize(&backups)
        .map_err(|_| CommandError::new("err.folderNotFound").with("path", backups.display().to_string()))?;
    if !within_installation(&canonical, custom_path.as_deref()) {
        return Err(CommandError::new("err.folderOutsideRoot"));
    }
    explorer_open(&canonical)
}

// --- Backups ---
// Backups are stored in backups/ as files: backup-<unix>.zip (configs),
// backup-<unix>-db-<module>.sql or .zip (databases), backup-<unix>-proj-<domain>.zip
// (projects), and backup-<unix>-module-<module>.zip (whole modules).
// The -auto suffix marks an automatic copy made before a restore.
// Legacy directory backups backup-<unix>/config/ are still supported (readable).

// Keep original files available for recovery if a rollback fails.
pub(crate) struct BackupStage {
    pub(crate) path: PathBuf,
    directory: tempfile::TempDir,
}

impl BackupStage {
    pub(crate) fn new(parent: &Path, prefix: &str) -> Result<Self, CommandError> {
        let directory = tempfile::Builder::new().prefix(prefix).tempdir_in(parent)?;
        let name = directory
            .path()
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| CommandError::new("err.accessDenied"))?;
        let path = crate::update_files::child_dir(parent, name)?;
        Ok(Self { path, directory })
    }

    pub(crate) fn preserve(&mut self) {
        self.directory.disable_cleanup(true);
    }
}

// Keep the existing numeric IDs. Only the filename advances on a collision,
// never the creation time shown in the backup list.
pub(crate) fn publish_backup(
    backups: &Path,
    mut temporary: TempPath,
    created_at: u64,
    suffix: &str,
    extension: &str,
) -> Result<String, CommandError> {
    for number in created_at..=u64::MAX {
        let id = format!("backup-{number}{suffix}");
        // An archive with the same ID would hide a legacy directory during restore.
        if backups.join(&id).try_exists()? {
            continue;
        }
        // Another writer may finish at the same time. Never replace its file.
        match temporary.persist_noclobber(backups.join(format!("{id}.{extension}"))) {
            Ok(()) => return Ok(id),
            Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => temporary = err.path,
            Err(err) => return Err(err.error.into()),
        }
    }
    Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists).into())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BackupKind {
    Config,
    Db(String),
    Project(String),
    Module(String),
    Menu,
}

impl BackupKind {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            BackupKind::Config => "config",
            BackupKind::Db(_) => "db",
            BackupKind::Project(_) => "project",
            BackupKind::Module(_) => "module",
            BackupKind::Menu => "menu",
        }
    }

    pub(crate) fn subject(&self) -> Option<String> {
        match self {
            BackupKind::Config | BackupKind::Menu => None,
            BackupKind::Db(module) | BackupKind::Module(module) => Some(module.clone()),
            BackupKind::Project(domain) => Some(domain.clone()),
        }
    }
}

// Parsing a backup identifier: backup-<unix>[-auto][-db-<module>|-proj-<domain>|-module-<module>].
// The module and domain are encoded in the id — the list and restore commands need
// no separate parameters and cannot diverge from the file.
pub(crate) fn parse_backup_id(id: &str) -> Option<(u64, bool, BackupKind)> {
    if let Some(timestamp) = crate::menu::backup_timestamp(id) {
        return Some((timestamp, false, BackupKind::Menu));
    }
    let rest = id.strip_prefix("backup-")?;
    let digits_end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
    if digits_end == 0 {
        return None;
    }
    let secs: u64 = rest[..digits_end].parse().ok()?;
    let mut tail = &rest[digits_end..];
    if let Some(stripped) = tail.strip_prefix('-') {
        tail = stripped;
    } else if !tail.is_empty() {
        return None;
    }

    let mut auto = false;
    if tail == "auto" {
        auto = true;
        tail = "";
    } else if let Some(stripped) = tail.strip_prefix("auto-") {
        auto = true;
        tail = stripped;
    }

    if tail.is_empty() {
        return Some((secs, auto, BackupKind::Config));
    }
    if let Some(module) = tail.strip_prefix("db-") {
        if !is_valid_module_name(module) {
            return None;
        }
        return Some((secs, auto, BackupKind::Db(module.to_string())));
    }
    if let Some(module) = tail.strip_prefix("module-") {
        return is_valid_module_name(module).then(|| (secs, auto, BackupKind::Module(module.into())));
    }
    if let Some(domain) = tail.strip_prefix("proj-") {
        if !is_valid_domain(domain) {
            return None;
        }
        return Some((secs, auto, BackupKind::Project(domain.to_string())));
    }
    None
}

// Canonicalize a backup path and check that it stays inside the backups directory.
pub(crate) fn backup_target(
    path: PathBuf,
    backups_canonical: &Path,
    id: &str,
) -> Result<PathBuf, CommandError> {
    let target =
        fs::canonicalize(path).map_err(|_| CommandError::new("err.backupNotFound").with("id", id))?;
    if !target.starts_with(backups_canonical) {
        return Err(CommandError::new("err.accessDenied"));
    }
    Ok(target)
}

pub(crate) const EXCLUSIONS_KEY: &str = "ospanel.backupExcludedFolders";
const PROJECT_BACKUP_EXCLUDES: &[&str] = &["node_modules", "vendor"];

fn valid_exclusion_component(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_lowercase();
    let reserved = ["con", "prn", "aux", "nul"].contains(&stem.as_str())
        || ["com", "lpt"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|n| n.len() == 1 && matches!(n.as_bytes()[0], b'1'..=b'9'))
        });
    !name.is_empty()
        && name.trim() == name
        && name.encode_utf16().count() <= 255
        && !name.ends_with(['.', ' '])
        && !reserved
        && !name.chars().any(|c| c < '\u{20}' || "<>:\"\\|?*".contains(c))
}

pub(crate) fn validate_exclusions(folders: &[String]) -> Result<(), CommandError> {
    let mut seen = std::collections::BTreeSet::new();
    for path in folders {
        if !path.split('/').all(valid_exclusion_component) || !seen.insert(path.to_lowercase()) {
            return Err(CommandError::new("err.settingsInvalid"));
        }
    }
    Ok(())
}

pub(crate) fn saved_exclusions(store: &crate::settings::SettingsStore) -> Result<Vec<String>, CommandError> {
    let snapshot = store.load()?;
    match snapshot.values.get(EXCLUSIONS_KEY) {
        Some(text) => {
            let folders: Vec<String> =
                serde_json::from_str(text).map_err(|_| CommandError::new("err.settingsInvalid"))?;
            validate_exclusions(&folders)?;
            Ok(folders)
        }
        None => Ok(PROJECT_BACKUP_EXCLUDES.iter().map(|name| (*name).into()).collect()),
    }
}

// A rule can match a complete folder path at any depth within the project.
fn matches_excluded_folder(path: &str, exclusions: &[String]) -> bool {
    exclusions.iter().any(|excluded| {
        path.strip_suffix(excluded.as_str()).is_some_and(|parent| parent.is_empty() || parent.ends_with('/'))
    })
}

// Directory walk depth while archiving — protection against symlink/junction loops.
const ZIP_MAX_DEPTH: usize = 64;

// zip crate errors are reported the same way as ordinary I/O errors.
pub(crate) fn zip_error(error: zip::result::ZipError) -> CommandError {
    CommandError::new("err.ioFailed").with("detail", error.to_string())
}

pub(crate) fn damaged_backup() -> CommandError {
    CommandError::new("err.backupDamaged")
}

pub(crate) fn open_zip(path: &Path) -> Result<zip::ZipArchive<fs::File>, CommandError> {
    let file = fs::File::open(path).map_err(|_| damaged_backup())?;
    zip::ZipArchive::new(file).map_err(|_| damaged_backup())
}

fn zip_entry_path(entry: &zip::read::ZipFile<'_, fs::File>, top: &str) -> Result<PathBuf, CommandError> {
    let path = crate::update_files::relative(entry.name())?;
    let mut components = path.components();
    let in_root = components
        .next()
        .and_then(|component| component.as_os_str().to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(top));
    if !in_root || (!entry.is_dir() && components.next().is_none()) || entry.is_symlink() {
        return Err(CommandError::new("err.accessDenied"));
    }
    Ok(path)
}

pub(crate) fn verify_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    top: &str,
    metadata: Option<&str>,
) -> Result<u64, CommandError> {
    let mut files = 0;
    let mut buffer = vec![0; 64 * 1024];
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| damaged_backup())?;
        if metadata != Some(entry.name()) {
            zip_entry_path(&entry, top).map_err(|_| damaged_backup())?;
            files += u64::from(!entry.is_dir());
        }
        copy_zip_entry(&mut entry, io::sink(), &mut buffer)?;
    }
    Ok(files)
}

fn copy_zip_entry(
    entry: &mut zip::read::ZipFile<'_, fs::File>,
    mut output: impl Write,
    buffer: &mut [u8],
) -> Result<(), CommandError> {
    let mut remaining = entry.size();
    // Reading to EOF checks the CRC. Keep archive read errors distinct from destination write errors.
    loop {
        let read = entry.read(buffer).map_err(|_| damaged_backup())?;
        if read == 0 {
            break;
        }
        remaining = remaining.checked_sub(read as u64).ok_or_else(damaged_backup)?;
        output.write_all(&buffer[..read])?;
    }
    if remaining != 0 {
        return Err(damaged_backup());
    }
    Ok(())
}

// Packing a directory into a zip: all entries live under top/ (on restore the first
// path component is checked against that name). Returns (size, files).
fn zip_dir(
    src: &Path,
    top: &str,
    file: fs::File,
    skip: &[&str],
    comment: Option<String>,
) -> Result<(u64, u64), CommandError> {
    let mut writer = zip::ZipWriter::new(file);
    if let Some(comment) = comment {
        writer.set_comment(comment);
    }
    let excluded_folders: Vec<String> = skip.iter().map(|path| path.to_lowercase()).collect();
    let files = zip_add_dir(&mut writer, src, top, &excluded_folders, 0)?;
    let file = writer.finish().map_err(zip_error)?;
    file.sync_all()?;
    let size_bytes = file.metadata()?.len();
    Ok((size_bytes, files))
}

fn archive_directory(
    src: &Path,
    backups: &Path,
    project: Option<&str>,
    automatic: bool,
    created_at: u64,
    skip: &[&str],
) -> Result<BackupEntry, CommandError> {
    let (file, temporary) = NamedTempFile::new_in(backups)?.into_parts();
    let top = project.unwrap_or("config");
    let comment = project.map(|_| project::folder_comment(src)).transpose()?;
    let (size_bytes, files) = zip_dir(src, top, file, skip, comment)?;
    if verify_zip(&mut open_zip(&temporary)?, top, None)? != files {
        return Err(damaged_backup());
    }
    let auto = if automatic { "-auto" } else { "" };
    let (kind, suffix) = match project {
        Some(domain) => (BackupKind::Project(domain.into()), format!("{auto}-proj-{domain}")),
        None => (BackupKind::Config, auto.to_string()),
    };
    let id = publish_backup(backups, temporary, created_at, &suffix, "zip")?;
    Ok(BackupEntry {
        id,
        created_at,
        size_bytes,
        files,
        kind: kind.as_str().into(),
        subject: kind.subject(),
        profile: None,
        damaged: false,
    })
}

pub(crate) fn zip_add_dir(
    writer: &mut zip::ZipWriter<fs::File>,
    dir: &Path,
    prefix: &str,
    excluded_folders: &[String],
    depth: usize,
) -> Result<u64, CommandError> {
    if depth > ZIP_MAX_DEPTH {
        return Err(CommandError::new("err.ioFailed").with("detail", "archive depth limit"));
    }

    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut files = 0;

    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if path.is_dir() {
            let child = format!("{}/{}", prefix, name);
            if !excluded_folders.is_empty()
                && child.split_once('/').is_some_and(|(_, relative)| {
                    matches_excluded_folder(&relative.to_lowercase(), excluded_folders)
                })
            {
                continue;
            }
            // A directory entry also preserves empty folders on restore.
            writer.add_directory(&child, options).map_err(zip_error)?;
            files += zip_add_dir(writer, &path, &child, excluded_folders, depth + 1)?;
        } else {
            // The entry path is the file name inside the current directory (prefix
            // already contains all the levels above it).
            let relative = path.strip_prefix(dir).unwrap_or(&path);
            let mut entry_name = prefix.to_string();
            for part in relative.components() {
                entry_name.push('/');
                entry_name.push_str(&part.as_os_str().to_string_lossy());
            }
            let mut source = fs::File::open(&path)?;
            writer
                .start_file(&entry_name, options.large_file(source.metadata()?.len() >= u32::MAX.into()))
                .map_err(zip_error)?;
            std::io::copy(&mut source, writer)?;
            files += 1;
        }
    }

    Ok(files)
}

fn excluded_entry(name: &str, directory: bool, exclusions: &[String]) -> bool {
    if exclusions.is_empty() {
        return false;
    }
    let Some((_, relative)) = name.trim_end_matches('/').split_once('/') else {
        return false;
    };
    let folder =
        if directory { relative } else { relative.rsplit_once('/').map_or("", |(parent, _)| parent) };
    let folder = folder.to_lowercase();
    // ZIPs can omit parent directory entries, so check every ancestor of the entry.
    folder
        .match_indices('/')
        .map(|(end, _)| &folder[..end])
        .chain(std::iter::once(folder.as_str()))
        .any(|path| matches_excluded_folder(path, exclusions))
}

fn unzip_to(
    archive: &mut zip::ZipArchive<fs::File>,
    destination: &Path,
    top: &str,
    skip: &[&str],
) -> Result<(), CommandError> {
    let excluded_folders: Vec<String> = skip.iter().map(|path| path.to_lowercase()).collect();
    let mut buffer = vec![0; 64 * 1024];
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|_| damaged_backup())?;
        let path = zip_entry_path(&entry, top).map_err(|_| damaged_backup())?;
        if excluded_entry(entry.name(), entry.is_dir(), &excluded_folders) {
            copy_zip_entry(&mut entry, io::sink(), &mut buffer)?;
            continue;
        }
        let mut parts = path.components();
        parts.next();
        let target = destination.join(parts.as_path());
        if entry.is_dir() {
            fs::create_dir_all(&target)?;
            copy_zip_entry(&mut entry, io::sink(), &mut buffer)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut output = fs::OpenOptions::new().write(true).create_new(true).open(&target)?;
        copy_zip_entry(&mut entry, &mut output, &mut buffer)?;
        output.sync_all()?;
    }
    Ok(())
}

#[tauri::command(rename = "list_backups")]
pub async fn list_backups_command(
    custom_path: Option<String>,
    verify_integrity: Option<bool>,
) -> Result<Vec<BackupEntry>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        if verify_integrity.unwrap_or(true) {
            list_backups(custom_path)
        } else {
            scan_backups(custom_path, false)
        }
    })
    .await
    .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

pub fn list_backups(custom_path: Option<String>) -> Result<Vec<BackupEntry>, CommandError> {
    scan_backups(custom_path, true)
}

fn backup_file_details(
    path: &Path,
    extension: &str,
    kind: &BackupKind,
) -> Result<(u64, Option<String>), CommandError> {
    let count = match kind {
        BackupKind::Config => verify_zip(&mut open_zip(path)?, "config", None)?,
        BackupKind::Project(name) => {
            let mut archive = open_zip(path)?;
            project::archived_folder(archive.comment())?;
            verify_zip(&mut archive, name, None)?
        }
        BackupKind::Module(name) => verify_zip(&mut open_zip(path)?, name, None)?,
        BackupKind::Db(module) if extension == "zip" => {
            let (count, profile) = crate::db_profile_backup::verify_archive(path, module)?;
            return Ok((count, Some(profile)));
        }
        BackupKind::Db(module) => {
            crate::db::open_sql_dump(path, module)?;
            1
        }
        BackupKind::Menu => 1,
    };
    Ok((count, None))
}

fn scan_backups(
    custom_path: Option<String>,
    verify_integrity: bool,
) -> Result<Vec<BackupEntry>, CommandError> {
    let backups = backups_root(custom_path.as_deref())?;
    let mut file_entries: Vec<BackupEntry> = Vec::new();
    let mut dir_entries: Vec<BackupEntry> = Vec::new();

    if let Ok(entries) = fs::read_dir(&backups) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let meta = entry.metadata().ok();
            let created_at = meta.as_ref().map(modified_secs).unwrap_or(0);

            if path.is_file() {
                let extension = path.extension().and_then(|ext| ext.to_str()).unwrap_or("");
                let Some(stem) = (if extension == "bak" {
                    name.strip_suffix(".dat.bak")
                } else {
                    path.file_stem().and_then(|stem| stem.to_str())
                }) else {
                    continue;
                };
                let Some((timestamp, _, kind)) = parse_backup_id(stem) else {
                    continue;
                };
                let supported = match (&kind, extension) {
                    (BackupKind::Db(module), "zip") => crate::db_profile_backup::kind(module).is_some(),
                    (BackupKind::Db(_), "sql") | (BackupKind::Menu, "bak") => true,
                    (BackupKind::Config | BackupKind::Project(_) | BackupKind::Module(_), "zip") => true,
                    _ => false,
                };
                if !supported {
                    continue;
                }
                let details = if verify_integrity {
                    backup_target(path.clone(), &backups, stem)
                        .and_then(|path| backup_file_details(&path, extension, &kind))
                        .ok()
                } else {
                    Some((0, None))
                };
                let damaged = details.is_none();
                let (files, profile) = details.unwrap_or_default();
                file_entries.push(BackupEntry {
                    id: stem.to_string(),
                    created_at: if kind == BackupKind::Menu { timestamp } else { created_at },
                    size_bytes: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                    files,
                    kind: kind.as_str().into(),
                    subject: kind.subject(),
                    profile,
                    damaged,
                });
            } else if path.is_dir() {
                // Legacy backups are backup-<unix>/ directories; unrelated ones are not shown.
                let Some((_, _, kind)) = parse_backup_id(&name) else {
                    continue;
                };
                if matches!(kind, BackupKind::Menu | BackupKind::Module(_)) {
                    continue;
                }
                let (size_bytes, files) = dir_stats(&path);
                dir_entries.push(BackupEntry {
                    id: name,
                    created_at,
                    size_bytes,
                    files,
                    kind: kind.as_str().into(),
                    subject: kind.subject(),
                    profile: None,
                    damaged: false,
                });
            }
        }
    }

    // A same-named directory (leftover of the old format) is hidden when an archive
    // with the same id exists: archive-based restore takes priority, regardless of timestamps.
    let mut list = file_entries;
    for dir in dir_entries {
        if !list.iter().any(|item| item.id == dir.id) {
            list.push(dir);
        }
    }
    list.sort_by_key(|a| std::cmp::Reverse(a.created_at));
    Ok(list)
}

#[tauri::command]
pub fn create_backup(custom_path: Option<String>) -> Result<BackupEntry, CommandError> {
    let root = resolve_installation(custom_path.as_deref())?;
    let config = root.join("config");
    if !config.is_dir() {
        return Err(CommandError::new("err.configDirNotFound"));
    }

    let backups = backups_root(custom_path.as_deref())?;
    archive_directory(&config, &backups, None, false, unix_now(), &[])
}

#[tauri::command]
pub fn restore_backup(id: String, custom_path: Option<String>) -> Result<(), CommandError> {
    let Some((_, _, kind)) = parse_backup_id(&id) else {
        return Err(CommandError::new("err.invalidBackupId"));
    };
    if kind != BackupKind::Config {
        return Err(CommandError::new("err.operationNotAllowed"));
    }

    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let backups = backups_at(&root)?;
    let save = |_: &Path, config: Option<&Path>| {
        if let Some(config) = config {
            archive_directory(config, &backups, None, true, unix_now(), &[])?;
        }
        Ok(())
    };

    // The new backup is a backup-<unix>.zip archive.
    let archive_path = backups.join(format!("{id}.zip"));
    if archive_path.is_file() {
        let archive = backup_target(archive_path, &backups, &id)?;
        return restore::directory(
            &root,
            "config",
            |stage| unzip_to(&mut open_zip(&archive)?, stage, "config", &[]),
            save,
        );
    }

    // Legacy backups are backup-<unix>/config/ directories.
    let source = backup_target(backups.join(&id), &backups, &id)?;
    if !source.join("config").is_dir() {
        return Err(CommandError::new("err.backupNoConfig"));
    }
    let source = crate::update_files::child_dir(&source, "config")?;
    restore::directory(
        &root,
        "config",
        |stage| {
            fs::create_dir(stage)?;
            crate::update_files::overlay(&source, stage)
        },
        save,
    )
}

#[tauri::command]
pub fn delete_backup(id: String, custom_path: Option<String>) -> Result<(), CommandError> {
    let Some((_, _, kind)) = parse_backup_id(&id) else {
        return Err(CommandError::new("err.invalidBackupId"));
    };
    if kind == BackupKind::Menu {
        return crate::menu::delete_menu_backup(&id, custom_path.as_deref());
    }
    if matches!(kind, BackupKind::Module(_)) {
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        return crate::module_removal::delete_archive(&root, &id);
    }

    let backups = backups_root(custom_path.as_deref())?;
    let backups_canonical = fs::canonicalize(&backups)?;

    // The file is preferred over the same-named directory leftover of the old format.
    let mut target = backups.join(format!("{}.zip", id));
    if !target.is_file() {
        target = backups.join(format!("{}.sql", id));
        if !target.is_file() {
            target = backups.join(&id);
        }
    }
    let target = backup_target(target, &backups_canonical, &id)?;

    if target.is_dir() {
        fs::remove_dir_all(&target)?;
    } else {
        fs::remove_file(&target)?;
    }
    Ok(())
}

// --- Project archives ---

#[tauri::command]
pub fn create_project_backup(
    store: tauri::State<'_, crate::settings::SettingsStore>,
    domain: String,
    base_dir: Option<String>,
    custom_path: Option<String>,
) -> Result<BackupEntry, CommandError> {
    let folders = saved_exclusions(&store)?;
    let skip: Vec<&str> = folders.iter().map(String::as_str).collect();
    archive_project(&domain, base_dir.as_deref(), custom_path.as_deref(), &skip)
}

#[cfg(test)]
pub(crate) fn create_project_backup_at(
    domain: String,
    custom_path: Option<String>,
    skip: &[&str],
) -> Result<BackupEntry, CommandError> {
    archive_project(&domain, None, custom_path.as_deref(), skip)
}

fn archive_project(
    domain: &str,
    base_dir: Option<&str>,
    custom_path: Option<&str>,
    skip: &[&str],
) -> Result<BackupEntry, CommandError> {
    let domain = normalize_project_domain(domain)?;
    let root = fs::canonicalize(resolve_installation(custom_path)?)?;
    let home = crate::update_files::child_dir(&root, "home")?;
    let owners = project::owners(&home)?;
    let directory = project::owner(&owners, &domain)?
        .ok_or_else(|| CommandError::new("err.projectNotFound").with("domain", &domain))?;
    if let Some(base_dir) = base_dir
        && (!Path::new(base_dir).is_absolute()
            || fs::canonicalize(base_dir).ok().as_deref() != Some(directory))
    {
        return Err(project::target_changed(&domain));
    }
    let backups = backups_at(&root)?;
    archive_directory(directory, &backups, Some(&domain), false, unix_now(), skip)
}

#[tauri::command]
pub async fn create_all_project_backups(
    store: tauri::State<'_, crate::settings::SettingsStore>,
    custom_path: Option<String>,
) -> Result<Vec<BackupEntry>, CommandError> {
    let folders = saved_exclusions(&store)?;
    tauri::async_runtime::spawn_blocking(move || {
        let skip: Vec<&str> = folders.iter().map(String::as_str).collect();
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        archive_all_projects(&root, &skip)
    })
    .await
    .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

fn archive_all_projects(root: &Path, skip: &[&str]) -> Result<Vec<BackupEntry>, CommandError> {
    let home = crate::update_files::child_dir(root, "home")?;
    let owners = project::owners(&home)?;
    let mut seen = BTreeSet::new();
    let mut targets = Vec::new();
    for domain in owners.keys() {
        if let Some(dir) = project::owner(&owners, domain)?
            && seen.insert(dir)
        {
            targets.push((domain, dir));
        }
    }
    let backups = backups_at(root)?;
    targets
        .into_iter()
        .map(|(domain, dir)| archive_directory(dir, &backups, Some(domain), false, unix_now(), skip))
        .collect()
}

#[tauri::command]
pub fn restore_project_backup(
    store: tauri::State<'_, crate::settings::SettingsStore>,
    id: String,
    custom_path: Option<String>,
) -> Result<(), CommandError> {
    let folders = saved_exclusions(&store)?;
    let skip: Vec<&str> = folders.iter().map(String::as_str).collect();
    restore_project_backup_at(id, custom_path, &skip)
}

fn restore_project_backup_at(
    id: String,
    custom_path: Option<String>,
    skip: &[&str],
) -> Result<(), CommandError> {
    let Some((_, _, kind)) = parse_backup_id(&id) else {
        return Err(CommandError::new("err.invalidBackupId"));
    };
    let BackupKind::Project(domain) = kind else {
        return Err(CommandError::new("err.operationNotAllowed"));
    };

    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let home = crate::update_files::child_dir(&root, "home")?;
    let backups = backups_at(&root)?;
    let archive = backup_target(backups.join(format!("{id}.zip")), &backups, &id)?;
    let mut zip = open_zip(&archive)?;
    // Older ZIPs stored only the domain and were created from home/<domain>.
    let folder = project::archived_folder(zip.comment())?.unwrap_or(&domain).to_owned();
    let owner = normalize_project_domain(&domain)?;
    restore::directory(
        &home,
        &folder,
        |stage| unzip_to(&mut zip, stage, &domain, skip),
        |staged, existing| {
            project::check_restore_target(&home, &folder, &owner, staged, existing)?;
            if let Some(directory) = existing {
                archive_directory(directory, &backups, Some(&domain), true, unix_now(), skip)?;
                project::check_restore_target(&home, &folder, &owner, staged, existing)?;
            }
            Ok(())
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn restore_rolls_back_when_the_second_live_file_is_locked() {
        use std::os::windows::fs::OpenOptionsExt;

        for (top, project, legacy) in
            [("config", false, false), ("config", false, true), ("example.test", true, false)]
        {
            let root = tempfile::tempdir().unwrap();
            crate::paths::write_test_cli(root.path());
            let custom = Some(root.path().to_string_lossy().into_owned());
            let parent = if project { root.path().join("home") } else { root.path().to_path_buf() };
            let target = parent.join(top);
            let first = target.join("a-existing/first.txt");
            let second = target.join("z-second.txt");
            let created = target.join("b-created");
            let created_file = created.join("child.txt");
            fs::create_dir_all(first.parent().unwrap()).unwrap();
            fs::create_dir(&created).unwrap();
            fs::write(&first, "archived first").unwrap();
            fs::write(&second, "archived second").unwrap();
            fs::write(&created_file, "archived new file").unwrap();

            let id = if project {
                create_project_backup_at(top.into(), custom.clone(), &[]).unwrap().id
            } else if legacy {
                let id = "backup-1700000000";
                let saved = backups_root(custom.as_deref()).unwrap().join(id).join("config");
                fs::create_dir_all(&saved).unwrap();
                crate::update_files::overlay(&target, &saved).unwrap();
                id.into()
            } else {
                create_backup(custom.clone()).unwrap().id
            };
            fs::write(&first, "live first").unwrap();
            fs::write(&second, "live second").unwrap();
            fs::remove_file(&created_file).unwrap();
            fs::remove_dir(&created).unwrap();
            fs::write(target.join("unrelated.txt"), "keep").unwrap();

            // Allow the safety archive to read the second file, but deny moves of that file.
            let lock = fs::OpenOptions::new().read(true).share_mode(3).open(&second).unwrap();
            let restore = || {
                if project {
                    restore_project_backup_at(id.clone(), custom.clone(), &[])
                } else {
                    restore_backup(id.clone(), custom.clone())
                }
            };
            assert_eq!(restore().unwrap_err().code, "err.ioFailed");
            assert_eq!(list_backups(custom.clone()).unwrap().len(), 2);
            assert_eq!(fs::read_to_string(&first).unwrap(), "live first");
            assert_eq!(fs::read_to_string(&second).unwrap(), "live second");
            assert!(!created.exists());
            assert!(
                !fs::read_dir(&parent)
                    .unwrap()
                    .flatten()
                    .any(|entry| { entry.file_name().to_string_lossy().starts_with(RESTORE_STAGE_PREFIX) })
            );

            drop(lock);
            restore().unwrap();
            assert_eq!(fs::read_to_string(&first).unwrap(), "archived first");
            assert_eq!(fs::read_to_string(&second).unwrap(), "archived second");
            assert_eq!(fs::read_to_string(&created_file).unwrap(), "archived new file");
            assert_eq!(fs::read_to_string(target.join("unrelated.txt")).unwrap(), "keep");
        }
    }

    #[test]
    fn damaged_zips_stay_listed_and_never_reach_the_live_directory() {
        use std::io::Write;

        let root = tempfile::tempdir().unwrap();
        crate::paths::write_test_cli(root.path());
        let custom = Some(root.path().to_string_lossy().into_owned());
        let backups = backups_root(custom.as_deref()).unwrap();
        for (id, top, parent) in [
            ("backup-1700000000", "config", root.path().to_path_buf()),
            ("backup-1700000001-proj-example.test", "example.test", root.path().join("home")),
        ] {
            let target = parent.join(top);
            let second = if top == "config" { "second.txt" } else { "cache/second.txt" };
            fs::create_dir_all(target.join(second).parent().unwrap()).unwrap();
            fs::write(target.join("first.txt"), b"current first").unwrap();
            fs::write(target.join(second), b"current second").unwrap();
            let path = backups.join(format!("{id}.zip"));
            let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
            let options =
                zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            for (name, data) in [("first.txt", b"original one"), (second, b"original two")] {
                zip.start_file(format!("{top}/{name}"), options).unwrap();
                zip.write_all(data).unwrap();
            }
            let mut archive = zip.finish().unwrap().into_inner();
            fs::write(&path, &archive).unwrap();
            let list = list_backups(custom.clone()).unwrap();
            assert!(!list[0].damaged);
            assert_eq!(list[0].files, 2);

            let payload = archive.windows(12).position(|bytes| bytes == b"original two").unwrap();
            archive[payload] ^= 1;
            fs::write(&path, &archive).unwrap();
            assert_eq!(open_zip(&path).unwrap().len(), 2, "the central directory remains readable");
            for data in [&archive[..], &archive[..archive.len() / 2]] {
                fs::write(&path, data).unwrap();
                let list = list_backups(custom.clone()).unwrap();
                assert_eq!(list.len(), 1);
                assert_eq!(list[0].id, id);
                assert_eq!(list[0].files, 0);
                assert!(list[0].damaged);
                let error = if top == "config" {
                    restore_backup(id.into(), custom.clone()).unwrap_err()
                } else {
                    restore_project_backup_at(id.into(), custom.clone(), &["cache"]).unwrap_err()
                };
                assert_eq!(error.code, "err.backupDamaged");
                assert_eq!(fs::read(target.join("first.txt")).unwrap(), b"current first");
                assert_eq!(fs::read(target.join(second)).unwrap(), b"current second");
                assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
            }
            delete_backup(id.into(), custom.clone()).unwrap();
        }
    }

    #[test]
    fn backup_stages_are_independent_and_keep_files_needed_for_recovery() {
        let root = tempfile::tempdir().unwrap();
        let first = BackupStage::new(root.path(), ".test-").unwrap();
        let mut second = BackupStage::new(root.path(), ".test-").unwrap();
        assert_ne!(first.path, second.path);
        let original = second.path.join("original");
        fs::write(&original, "data").unwrap();
        second.preserve();
        drop(first);
        drop(second);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        assert_eq!(fs::read_to_string(original).unwrap(), "data");
    }

    #[test]
    fn concurrent_writers_preserve_every_file_and_do_not_hide_legacy_directories() {
        use std::io::Write;

        let root = tempfile::tempdir().unwrap();
        let backups = root.path();
        fs::create_dir(backups.join("backup-1700000000")).unwrap();
        fs::write(backups.join("backup-1700000001.zip"), "existing").unwrap();
        let barrier = std::sync::Barrier::new(8);
        let results = std::thread::scope(|scope| {
            let mut writers = Vec::new();
            for i in 0..8 {
                let barrier = &barrier;
                writers.push(scope.spawn(move || {
                    barrier.wait();
                    let mut file = NamedTempFile::new_in(backups).unwrap();
                    write!(file, "writer {i}").unwrap();
                    publish_backup(backups, file.into_temp_path(), 1700000000, "", "zip").unwrap()
                }));
            }
            writers.into_iter().map(|writer| writer.join().unwrap()).collect::<Vec<_>>()
        });
        assert!(!backups.join("backup-1700000000.zip").exists());
        assert_eq!(fs::read_to_string(backups.join("backup-1700000001.zip")).unwrap(), "existing");
        for (i, id) in results.iter().enumerate() {
            assert_eq!(fs::read_to_string(backups.join(format!("{id}.zip"))).unwrap(), format!("writer {i}"));
        }
        assert_eq!(fs::read_dir(backups).unwrap().count(), 10);
    }

    #[test]
    fn same_second_config_and_project_archives_restore_both_manual_and_safety_versions() {
        for project in [None, Some("example.test")] {
            for automatic in [false, true] {
                let root = tempfile::tempdir().unwrap();
                crate::paths::write_test_cli(root.path());
                let custom = Some(root.path().to_string_lossy().into_owned());
                let backups = backups_root(custom.as_deref()).unwrap();
                let source = root.path().join(if project.is_some() { "home/example.test" } else { "config" });
                fs::create_dir_all(&source).unwrap();
                let file = source.join("data.txt");
                let save = |content: &str| {
                    fs::write(&file, content).unwrap();
                    archive_directory(&source, &backups, project, automatic, 1700000000, &[]).unwrap()
                };
                let first = save("original");
                let second = save("changed");
                assert_ne!(first.id, second.id);
                assert_eq!(first.created_at, second.created_at);
                assert_eq!(list_backups(custom.clone()).unwrap().len(), 2);
                for (entry, expected) in [(first, "original"), (second, "changed")] {
                    assert_eq!(entry.subject.as_deref(), project);
                    assert_eq!(parse_backup_id(&entry.id).unwrap().1, automatic);
                    if project.is_some() {
                        restore_project_backup_at(entry.id, custom.clone(), &[]).unwrap();
                    } else {
                        restore_backup(entry.id, custom.clone()).unwrap();
                    }
                    assert_eq!(fs::read_to_string(&file).unwrap(), expected);
                }
                assert_eq!(list_backups(custom).unwrap().len(), 4);
            }
        }
    }

    // The id encodes the kind, the subject and the "auto" flag — the restore commands
    // need no separate parameters and cannot diverge from the file.
    #[test]
    fn backup_ids_encode_kind_subject_and_auto_flag() {
        assert_eq!(parse_backup_id("backup-1700000000"), Some((1700000000, false, BackupKind::Config)));
        assert_eq!(parse_backup_id("backup-1700000000-auto"), Some((1700000000, true, BackupKind::Config)));
        assert_eq!(
            parse_backup_id("backup-1700000000-db-MySQL-8.0"),
            Some((1700000000, false, BackupKind::Db("MySQL-8.0".into())))
        );
        assert_eq!(
            parse_backup_id("backup-1700000000-auto-db-PostgreSQL-17"),
            Some((1700000000, true, BackupKind::Db("PostgreSQL-17".into())))
        );
        assert_eq!(
            parse_backup_id("backup-1700000000-proj-example.test"),
            Some((1700000000, false, BackupKind::Project("example.test".into())))
        );
        assert_eq!(
            parse_backup_id("backup-1700000000-auto-proj-example.test"),
            Some((1700000000, true, BackupKind::Project("example.test".into())))
        );
    }

    #[test]
    fn backup_id_parser_rejects_trash_and_traversal() {
        for id in [
            "",
            "backup-",
            "backup-x1",
            "backup-1-x",
            "backup-1-autoX",
            "backup-1-db-",
            "backup-1-db-../evil",
            "backup-1-auto-db-..",
            "backup-1-proj-..",
            "backup-1-proj-.hidden",
            "backup-1.zip",
            "../../etc",
        ] {
            assert!(parse_backup_id(id).is_none(), "must reject {id}");
        }
    }

    // Project archive: node_modules/vendor (including nested ones) are left out of the zip,
    // the rest restores; a foreign archive is not unpacked past <domain>/.
    #[test]
    fn project_archive_skips_dependency_dirs_and_restores() {
        let root = std::env::temp_dir().join(format!("osp-ui-zip-{}", std::process::id()));
        let project = root.join("home").join("example.test");
        fs::create_dir_all(project.join("app").join("node_modules")).unwrap();
        fs::create_dir_all(project.join("vendor")).unwrap();
        fs::create_dir_all(project.join("empty")).unwrap();
        fs::write(project.join("app").join("index.php"), "<?php v1").unwrap();
        fs::write(project.join("app").join("node_modules").join("x.js"), "1").unwrap();
        fs::write(project.join("vendor").join("lib.php"), "2").unwrap();

        let archive = root.join("out.zip");
        let (size_bytes, files) = zip_dir(
            &project,
            "example.test",
            fs::File::create(&archive).unwrap(),
            PROJECT_BACKUP_EXCLUDES,
            None,
        )
        .unwrap();
        assert_eq!(files, 1, "node_modules/vendor must not be archived");
        assert!(size_bytes > 0);

        let restored = root.join("restored/example.test");
        unzip_to(&mut open_zip(&archive).unwrap(), &restored, "example.test", &[]).unwrap();
        assert_eq!(fs::read_to_string(restored.join("app/index.php")).unwrap(), "<?php v1");
        assert!(!restored.join("vendor").exists());
        assert!(!restored.join("app/node_modules").exists());
        // An empty folder is preserved — a directory entry stays in the archive.
        assert!(restored.join("empty").is_dir());

        // Entries outside the source directory (first component mismatch) are rejected.
        let mut evil = zip::ZipWriter::new(fs::File::create(root.join("evil.zip")).unwrap());
        {
            use std::io::Write;
            evil.start_file("other.site/x.txt", zip::write::SimpleFileOptions::default()).unwrap();
            evil.write_all(b"x").unwrap();
            evil.finish().unwrap();
        }
        let denied = unzip_to(&mut open_zip(&root.join("evil.zip")).unwrap(), &restored, "example.test", &[])
            .unwrap_err();
        assert_eq!(denied.code, "err.backupDamaged");

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn custom_and_empty_exclusions_affect_only_matching_folders() {
        let root = std::env::temp_dir().join(format!("osp-custom-exclusions-{}", std::process::id()));
        let project = root.join("project");
        for dir in ["nested/CACHE", "node_modules", "vendor"] {
            fs::create_dir_all(project.join(dir)).unwrap();
            fs::write(project.join(dir).join("data.txt"), "data").unwrap();
        }
        fs::write(project.join("cache"), "a file with the same name is kept").unwrap();
        let archive = root.join("custom.zip");
        let (_, files) =
            zip_dir(&project, "example.test", fs::File::create(&archive).unwrap(), &["cache"], None).unwrap();
        assert_eq!(files, 3);
        let restored = root.join("restored/example.test");
        unzip_to(&mut open_zip(&archive).unwrap(), &restored, "example.test", &[]).unwrap();
        assert!(!restored.join("nested/CACHE").exists());
        assert!(restored.join("cache").is_file());
        assert!(restored.join("node_modules/data.txt").is_file());
        let (_, files) =
            zip_dir(&project, "example.test", fs::File::create(root.join("all.zip")).unwrap(), &[], None)
                .unwrap();
        assert_eq!(files, 4);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn path_exclusions_match_complete_folder_paths_at_any_depth() {
        let root = std::env::temp_dir().join(format!("osp-path-exclusions-{}", std::process::id()));
        let project = root.join("project");
        let skipped = ["storage/logs", "nested/STORAGE/LOGS", "apps/packages/test/xxx"];
        let kept = ["logs", "other/logs", "mystorage/logs", "storage/logs-old", "storage/nested/logs"];
        for dir in skipped.iter().chain(&kept) {
            fs::create_dir_all(project.join(dir)).unwrap();
            fs::write(project.join(dir).join("data.txt"), "data").unwrap();
        }
        fs::create_dir_all(project.join("example/storage")).unwrap();
        fs::write(project.join("example/storage/logs"), "file").unwrap();

        let archive = root.join("custom.zip");
        let (_, files) = zip_dir(
            &project,
            "example.test",
            fs::File::create(&archive).unwrap(),
            &["storage/logs", "packages/test/xxx", "example.test/logs"],
            None,
        )
        .unwrap();
        assert_eq!(files, kept.len() as u64 + 1);

        let restored_project = root.join("restored/example.test");
        unzip_to(&mut open_zip(&archive).unwrap(), &restored_project, "example.test", &[]).unwrap();
        for dir in skipped {
            assert!(!restored_project.join(dir).exists(), "{dir} should be excluded");
        }
        for dir in kept {
            assert!(restored_project.join(dir).join("data.txt").is_file(), "{dir} should be archived");
        }
        assert!(restored_project.join("example/storage/logs").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    // Full config backup cycle: a zip instead of a directory, an auto copy before
    // restore, the list with kind, deletion, unrelated files do not interfere.
    #[test]
    fn config_backup_lifecycle_on_temp_install() {
        let root = std::env::temp_dir().join(format!("osp-ui-bkconf-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        fs::create_dir_all(root.join("config").join("Apache")).unwrap();
        fs::write(root.join("config").join("Apache").join("httpd.conf"), "old").unwrap();
        let custom = Some(root.to_string_lossy().into_owned());

        let created = create_backup(custom.clone()).unwrap();
        assert_eq!(created.kind, "config");
        assert!(created.subject.is_none());
        assert_eq!(created.files, 1);
        assert!(root.join("backups").join(format!("{}.zip", created.id)).is_file());

        // Change the config and restore: the old content comes back,
        // the current state goes into the automatic copy.
        fs::write(root.join("config").join("Apache").join("httpd.conf"), "new").unwrap();
        restore_backup(created.id.clone(), custom.clone()).unwrap();
        assert_eq!(fs::read_to_string(root.join("config").join("Apache").join("httpd.conf")).unwrap(), "old");

        // Unrelated files in backups/ do not appear in the list.
        fs::write(root.join("backups").join("notes.txt"), "x").unwrap();
        fs::create_dir_all(root.join("backups").join("scratch")).unwrap();

        let list = list_backups(custom.clone()).unwrap();
        assert_eq!(list.len(), 2, "the created backup + the auto copy before the restore");
        assert!(list.iter().all(|item| item.kind == "config"));
        assert!(list.iter().any(|item| item.id.ends_with("-auto")));

        delete_backup(created.id.clone(), custom.clone()).unwrap();
        assert_eq!(list_backups(custom.clone()).unwrap().len(), 1);

        let missing = delete_backup(created.id, custom.clone()).unwrap_err();
        assert_eq!(missing.code, "err.backupNotFound");

        fs::remove_dir_all(&root).unwrap();
    }

    // Legacy format (a backup-<ts>/config/ directory) is read and restored.
    #[test]
    fn legacy_directory_backup_still_restores() {
        let root = std::env::temp_dir().join(format!("osp-ui-bklegacy-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        fs::create_dir_all(root.join("config").join("Nginx")).unwrap();
        fs::write(root.join("config").join("Nginx").join("conf"), "current").unwrap();
        let legacy = root.join("backups").join("backup-1600000000").join("config").join("Nginx");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("conf"), "saved").unwrap();
        let custom = Some(root.to_string_lossy().into_owned());

        let list = list_backups(custom.clone()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "backup-1600000000");
        assert_eq!(list[0].kind, "config");

        restore_backup("backup-1600000000".into(), custom.clone()).unwrap();
        assert_eq!(fs::read_to_string(root.join("config").join("Nginx").join("conf")).unwrap(), "saved");

        fs::remove_dir_all(&root).unwrap();
    }

    // Full project archive cycle: the list with kind/subject, restoring an older
    // version, auto-archiving the current folder before the restore.
    #[test]
    fn project_backup_lifecycle_on_temp_install() {
        let root = std::env::temp_dir().join(format!("osp-ui-bkproj-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        let project = root.join("home").join("example.test");
        fs::create_dir_all(project.join("app")).unwrap();
        fs::write(project.join("app").join("index.php"), "<?php v1").unwrap();
        let custom = Some(root.to_string_lossy().into_owned());

        let created =
            create_project_backup_at("example.test".into(), custom.clone(), PROJECT_BACKUP_EXCLUDES).unwrap();
        assert_eq!(created.kind, "project");
        assert_eq!(created.subject.as_deref(), Some("example.test"));
        assert_eq!(created.files, 1);
        assert!(root.join("backups").join(format!("{}.zip", created.id)).is_file());

        fs::write(project.join("app").join("index.php"), "<?php v2").unwrap();
        restore_project_backup_at(created.id.clone(), custom.clone(), PROJECT_BACKUP_EXCLUDES).unwrap();
        assert_eq!(fs::read_to_string(project.join("app").join("index.php")).unwrap(), "<?php v1");

        let list = list_backups(custom.clone()).unwrap();
        assert_eq!(list.len(), 2, "the project archive + the auto archive before the restore");
        assert!(
            list.iter().all(|item| item.kind == "project" && item.subject.as_deref() == Some("example.test"))
        );

        let bad = create_project_backup_at("..\\evil".into(), custom.clone(), &[]).unwrap_err();
        assert_eq!(bad.code, "err.invalidDomain");

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn shared_project_backups_use_the_owned_directory_for_manual_and_safety_copies() {
        let root = tempfile::tempdir().unwrap();
        crate::paths::write_test_cli(root.path());
        let canonical = fs::canonicalize(root.path()).unwrap();
        let custom = canonical.to_str().unwrap();
        let shared = canonical.join("home/shared site");
        let decoy = canonical.join("home/shop.test");
        fs::create_dir_all(shared.join(".osp")).unwrap();
        fs::write(shared.join(".osp/project.ini"), "[shop.test]\n[api.shop.test]\n").unwrap();
        fs::write(shared.join("index.html"), "shared version").unwrap();

        archive_project("shop.test", shared.to_str(), Some(custom), &[]).unwrap();
        fs::create_dir(&decoy).unwrap();
        fs::write(decoy.join("index.html"), "unrelated").unwrap();
        let error = archive_project("shop.test", decoy.to_str(), Some(custom), &[]).unwrap_err();
        assert_eq!(error.code, "err.backupProjectFolder");

        let saved = archive_project("shop.test", shared.to_str(), Some(custom), &[]).unwrap();
        fs::write(shared.join("index.html"), "edited version").unwrap();
        restore_project_backup_at(saved.id, Some(custom.into()), &[]).unwrap();
        assert_eq!(fs::read_to_string(shared.join("index.html")).unwrap(), "shared version");
        assert_eq!(fs::read_to_string(decoy.join("index.html")).unwrap(), "unrelated");

        let safety = list_backups(Some(custom.into()))
            .unwrap()
            .into_iter()
            .find(|entry| parse_backup_id(&entry.id).is_some_and(|(_, automatic, _)| automatic))
            .unwrap();
        restore_project_backup_at(safety.id, Some(custom.into()), &[]).unwrap();
        assert_eq!(fs::read_to_string(shared.join("index.html")).unwrap(), "edited version");

        let standalone = canonical.join("home/standalone.test");
        fs::create_dir(&standalone).unwrap();
        fs::write(standalone.join("index.html"), "standalone").unwrap();
        let all = archive_all_projects(&canonical, &[]).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].subject.as_deref(), Some("api.shop.test"));
        assert_eq!(all[1].subject.as_deref(), Some("standalone.test"));

        fs::rename(&shared, canonical.join("parked")).unwrap();
        fs::rename(&decoy, canonical.join("unrelated")).unwrap();
        restore_project_backup_at(all[0].id.clone(), Some(custom.into()), &[]).unwrap();
        assert_eq!(fs::read_to_string(shared.join("index.html")).unwrap(), "edited version");
        assert!(!canonical.join("home/api.shop.test").exists());
    }

    #[test]
    fn moved_or_ambiguous_domain_blocks_restore_before_writing_project_files() {
        let root = tempfile::tempdir().unwrap();
        crate::paths::write_test_cli(root.path());
        let custom = Some(root.path().to_string_lossy().into_owned());
        let original = root.path().join("home/shared");
        let new = root.path().join("home/new-shared");
        for dir in [&original, &new] {
            fs::create_dir_all(dir.join(".osp")).unwrap();
            fs::write(dir.join("index.html"), "initial").unwrap();
        }
        let ini = "[shop.test]\n";
        fs::write(original.join(".osp/project.ini"), ini).unwrap();
        let saved = create_project_backup_at("shop.test".into(), custom.clone(), &[]).unwrap();
        fs::write(original.join("index.html"), "edited").unwrap();
        fs::write(new.join(".osp/project.ini"), ini).unwrap();

        for old_ini in [ini, "[other.test]\n"] {
            fs::write(original.join(".osp/project.ini"), old_ini).unwrap();
            let error = restore_project_backup_at(saved.id.clone(), custom.clone(), &[]).unwrap_err();
            assert_eq!(error.code, "err.backupProjectFolder");
            assert_eq!(fs::read_to_string(original.join("index.html")).unwrap(), "edited");
            assert_eq!(fs::read_to_string(new.join("index.html")).unwrap(), "initial");
            assert_eq!(list_backups(custom.clone()).unwrap().len(), 1);
        }
    }

    #[test]
    fn legacy_project_zip_can_recreate_its_original_folder_but_cannot_target_a_shared_directory() {
        let root = tempfile::tempdir().unwrap();
        crate::paths::write_test_cli(root.path());
        let custom = Some(root.path().to_string_lossy().into_owned());
        let backups = backups_root(custom.as_deref()).unwrap();
        let shared = root.path().join("home/shared");
        fs::create_dir_all(shared.join(".osp")).unwrap();
        fs::write(shared.join("index.html"), "shared").unwrap();

        let id = "backup-1700000000-proj-shop.test";
        let mut writer = zip::ZipWriter::new(fs::File::create(backups.join(format!("{id}.zip"))).unwrap());
        writer.start_file("shop.test/index.html", zip::write::SimpleFileOptions::default()).unwrap();
        writer.write_all(b"legacy").unwrap();
        writer.finish().unwrap();

        let ini = shared.join(".osp/project.ini");
        fs::write(&ini, "[shop.test]\n").unwrap();
        let error = restore_project_backup_at(id.into(), custom.clone(), &[]).unwrap_err();
        assert_eq!(error.code, "err.backupProjectFolder");
        assert!(!root.path().join("home/shop.test").exists());
        assert_eq!(fs::read_to_string(shared.join("index.html")).unwrap(), "shared");

        fs::write(ini, "[other.test]\n").unwrap();
        restore_project_backup_at(id.into(), custom, &[]).unwrap();
        assert_eq!(fs::read_to_string(root.path().join("home/shop.test/index.html")).unwrap(), "legacy");
    }

    #[test]
    fn restoring_an_older_project_archive_respects_new_folder_exclusions() {
        let root = tempfile::tempdir().unwrap();
        crate::paths::write_test_cli(root.path());
        let custom = Some(root.path().to_string_lossy().into_owned());
        let domain = "example.test";
        let project = root.path().join("home").join(domain);
        let skipped = ["cache/data.txt", "nested/CACHE/deep/data.txt", "nested/STORAGE/LOGS/data.txt"];
        let restored = ["index.php", "app/cache", "cache-old/data.txt", "other/logs/data.txt"];
        let missing = project.join("cache/empty");
        for name in skipped.iter().chain(&restored) {
            let file = project.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "archived").unwrap();
        }
        fs::create_dir(&missing).unwrap();
        let original = create_project_backup_at(domain.into(), custom.clone(), &[]).unwrap();
        fs::remove_dir(&missing).unwrap();
        for name in skipped.iter().chain(&restored) {
            fs::write(project.join(name), "current").unwrap();
        }

        let exclusions = ["cache", "storage/logs"];
        restore_project_backup_at(original.id.clone(), custom.clone(), &exclusions).unwrap();
        for name in skipped {
            assert_eq!(fs::read_to_string(project.join(name)).unwrap(), "current", "{name}");
        }
        assert!(!missing.exists());
        for name in restored {
            assert_eq!(fs::read_to_string(project.join(name)).unwrap(), "archived", "{name}");
        }

        let safety = list_backups(custom.clone())
            .unwrap()
            .into_iter()
            .find(|entry| parse_backup_id(&entry.id).is_some_and(|(_, automatic, _)| automatic))
            .unwrap();
        assert_eq!(safety.files, restored.len() as u64);
        restore_project_backup_at(safety.id, custom.clone(), &exclusions).unwrap();
        for name in restored {
            assert_eq!(fs::read_to_string(project.join(name)).unwrap(), "current", "{name}");
        }

        restore_project_backup_at(original.id, custom, &[]).unwrap();
        for name in skipped {
            assert_eq!(fs::read_to_string(project.join(name)).unwrap(), "archived", "{name}");
        }
        assert!(missing.is_dir());
    }
}
