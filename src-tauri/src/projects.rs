//! Projects: project.ini settings, create/delete, engines, and autostart from project settings.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};

use serde::{Deserialize, Serialize};

use crate::addon_environment::RuntimeAddon;
use crate::error::{CommandError, spawn_failed};
use crate::panel_api::{
    Project, Service, dat_field, dat_node_map, dat_string_value, modules_from_api, parse_osp_json,
    projects_from_api,
};
use crate::paths::{
    external_path, hidden_command, is_valid_domain, normalize_project_domain, resolve_installation,
};
use crate::project_database::{self, DeletionTarget};
use crate::project_workspace::{child, domains};

mod subdomain;

// --- Per-project module versions (home/<domain>/.osp/project.ini) ---
// The file is edited by the user: only the values of the needed keys are changed,
// preserving the BOM, line endings, alignment and comments.

const ENGINE_AUTO: &str = "auto";
// Allowed values for the per-project tls_enabled key in project.ini.
// "auto" follows the global panel setting; "on"/"off" force TLS for the domain.
const TLS_VALUES: [&str; 3] = ["auto", "on", "off"];
// Key column width in the panel's own project.ini (the section is aligned to the 17th character).
const PROJECT_INI_KEY_WIDTH: usize = 17;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectModuleOptions {
    pub(crate) http_engines: Vec<String>,
    pub(crate) php_engines: Vec<String>,
    pub(crate) node_engines: Vec<String>,
    nvm_available: bool,
    runtime_addons: Vec<RuntimeAddon>,
    database_engines: Vec<String>,
    module_statuses: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectModuleOverride {
    http_engine: String,
    php_engine: String,
    node_engine: String,
    // "on" | "off" | "auto" — per-project TLS toggle (tls_enabled in project.ini).
    tls_enabled: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectSettings {
    domain: String,
    http_engine: String,
    php_engine: String,
    node_engine: String,
    tls_enabled: String,
    // false — the file does not exist yet, all values are considered auto.
    file_exists: bool,
}

impl ProjectSettings {
    fn defaults(domain: &str) -> Self {
        Self {
            domain: domain.to_string(),
            http_engine: ENGINE_AUTO.into(),
            php_engine: ENGINE_AUTO.into(),
            node_engine: ENGINE_AUTO.into(),
            tls_enabled: ENGINE_AUTO.into(),
            file_exists: false,
        }
    }
}

// Path to the project's project.ini, verifying the domain directory lies inside home/.
fn project_ini_path(root: &Path, domain: &str) -> Result<PathBuf, CommandError> {
    if !is_valid_domain(domain) {
        return Err(CommandError::new("err.invalidDomain"));
    }
    let home = root.join("home");
    let canonical_home = fs::canonicalize(&home).map_err(|_| CommandError::new("err.ospanelNotFound"))?;
    let project_dir = fs::canonicalize(home.join(domain))
        .map_err(|_| CommandError::new("err.projectNotFound").with("domain", domain))?;
    if !project_dir.starts_with(&canonical_home) {
        return Err(CommandError::new("err.accessDenied"));
    }
    Ok(project_dir.join(".osp").join("project.ini"))
}

fn scan_modules(root: &Path, prefix: &str) -> Vec<String> {
    let mut list = Vec::new();

    if let Ok(entries) = fs::read_dir(root.join("modules")) {
        for entry in entries.flatten() {
            // modules/ also holds archives like PHP-8.4.rar — only module directories count.
            if !entry.path().is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(prefix) {
                list.push(name);
            }
        }
    }

    list.sort();
    list
}

pub(crate) fn node_options(root: &Path) -> (bool, Vec<String>) {
    let scan = || -> Result<(bool, Vec<String>), CommandError> {
        let root = fs::canonicalize(root)?;
        let addons = crate::project_workspace::child(&root, "addons")?;
        let nvm = crate::project_workspace::child(&addons, "NVM")?;
        let available = crate::project_workspace::child(&nvm, "nvm.exe")?.is_file();
        let mut versions = Vec::new();
        if !available {
            return Ok((false, versions));
        }
        for entry in fs::read_dir(&nvm)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(version) = name.strip_prefix('v') else { continue };
            let parts: Vec<_> = version.split('.').collect();
            if parts.len() != 3
                || parts.iter().any(|part| {
                    part.is_empty()
                        || !part.bytes().all(|b| b.is_ascii_digit())
                        || part.parse::<u32>().is_err()
                })
            {
                continue;
            }
            let Ok(dir) = crate::project_workspace::child(&nvm, &name) else { continue };
            if dir.is_dir()
                && crate::project_workspace::child(&dir, "node.exe").is_ok_and(|path| path.is_file())
            {
                versions.push(format!("Node-{version}"));
            }
        }
        versions.sort_by_key(|version| {
            version[5..].split('.').filter_map(|part| part.parse::<u32>().ok()).collect::<Vec<_>>()
        });
        Ok((available, versions))
    };
    scan().unwrap_or_default()
}

pub(crate) fn scan_module_options(root: &Path) -> ProjectModuleOptions {
    let modules = root.join("modules");
    let http_engines = ["Apache", "Nginx", "Caddy"]
        .into_iter()
        .filter(|name| modules.join(name).is_dir())
        .map(str::to_string)
        .collect();
    let (nvm_available, node_engines) = node_options(root);
    ProjectModuleOptions {
        http_engines,
        php_engines: scan_modules(root, "PHP-"),
        node_engines,
        nvm_available,
        runtime_addons: Vec::new(),
        database_engines: crate::project_database::engines(root),
        module_statuses: BTreeMap::new(),
    }
}

fn validate_engine_value(options: &ProjectModuleOptions, key: &str, value: &str) -> Result<(), CommandError> {
    if value == ENGINE_AUTO {
        return Ok(());
    }

    let allowed: &[String] = match key {
        "http_engine" => &options.http_engines,
        "php_engine" => &options.php_engines,
        "node_engine" => &options.node_engines,
        _ => &[],
    };

    if allowed.iter().any(|item| item == value) {
        Ok(())
    } else {
        Err(CommandError::new("err.invalidSettingValue").with("value", value))
    }
}

fn is_section_header(trimmed: &str) -> Option<&str> {
    if trimmed.len() >= 2 && trimmed.starts_with('[') && trimmed.ends_with(']') {
        Some(&trimmed[1..trimmed.len() - 1])
    } else {
        None
    }
}

fn ini_sections(content: &str) -> Vec<(String, BTreeMap<String, String>)> {
    let mut sections: Vec<(String, BTreeMap<String, String>)> = Vec::new();
    // A BOM at the start of the file is normal for the panel's project.ini; otherwise the section header is not recognized.
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);

    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(name) = is_section_header(trimmed) {
            sections.push((name.to_string(), BTreeMap::new()));
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with(';') || trimmed.starts_with('#') {
            continue;
        }
        if let Some((_, values)) = sections.last_mut() {
            if let Some((key, value)) = trimmed.split_once('=') {
                values.insert(key.trim().to_ascii_lowercase(), value.trim().to_string());
            }
        }
    }

    sections
}

// The project section's values; if there is no section named after the domain, take the
// only one (a project may store settings under a different spelling of its name).
fn find_project_section(content: &str, domain: &str) -> Option<BTreeMap<String, String>> {
    let sections = ini_sections(content);
    sections
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(domain))
        .or_else(|| sections.first().filter(|_| sections.len() == 1))
        .map(|(_, values)| values.clone())
}

// Editing a single INI section key: only the value after "=" is replaced, preserving
// the line's indentation. A missing key is appended to the end of the section; a missing
// section is created at the end of the file. insert_if_missing=false avoids littering
// the file with explicit "= auto" entries.
fn ini_set_value(
    content: &str,
    section: &str,
    key: &str,
    value: &str,
    insert_if_missing: bool,
) -> (String, bool) {
    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let had_bom = content.starts_with('\u{feff}');
    let body = if had_bom { &content['\u{feff}'.len_utf8()..] } else { content };
    let ends_with_newline = body.ends_with('\n');

    let mut lines: Vec<String> = body.lines().map(str::to_string).collect();
    let mut current_section: Option<String> = None;
    let mut key_line: Option<usize> = None;
    let mut section_last: Option<usize> = None;
    let mut section_found = false;

    for (index, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if let Some(name) = is_section_header(trimmed) {
            section_found = section_found || name.eq_ignore_ascii_case(section);
            current_section = Some(name.to_string());
        } else if current_section.as_deref().map(|name| name.eq_ignore_ascii_case(section)).unwrap_or(false) {
            if let Some(eq) = trimmed.find('=') {
                if trimmed[..eq].trim().eq_ignore_ascii_case(key) {
                    key_line = Some(index);
                }
            }
            if !trimmed.is_empty() {
                section_last = Some(index);
            }
        }
    }

    if let Some(index) = key_line {
        let old_value = lines[index].split_once('=').map(|(_, value)| value.trim()).unwrap_or("");
        if old_value == value {
            return (content.to_string(), false);
        }
        // The "key = value" alignment of the original line is preserved.
        let source = lines[index].clone();
        let updated = match source.find('=') {
            Some(eq) => {
                let after = &source[eq + 1..];
                let padding = after.len() - after.trim_start().len();
                format!("{}{}{}", &source[..=eq], &after[..padding], value)
            }
            None => format!("{:<width$} = {}", key, value, width = PROJECT_INI_KEY_WIDTH),
        };
        lines[index] = updated;
    } else if section_found && insert_if_missing {
        let new_line = format!("{:<width$} = {}", key, value, width = PROJECT_INI_KEY_WIDTH);
        match section_last {
            Some(index) => lines.insert(index + 1, new_line),
            None => lines.push(new_line),
        }
    } else if !section_found && insert_if_missing {
        lines.push(String::new());
        lines.push(format!("[{}]", section));
        lines.push(format!("{:<width$} = {}", key, value, width = PROJECT_INI_KEY_WIDTH));
    } else {
        return (content.to_string(), false);
    }

    let mut result = String::with_capacity(content.len() + 32);
    if had_bom {
        result.push('\u{feff}');
    }
    result.push_str(&lines.join(newline));
    if ends_with_newline {
        result.push_str(newline);
    }
    (result, true)
}

#[tauri::command(async)]
pub fn project_module_options(custom_path: Option<String>) -> Result<ProjectModuleOptions, CommandError> {
    let root = resolve_installation(custom_path.as_deref())?;
    let mut options = scan_module_options(&root);
    if let Ok(root) = fs::canonicalize(&root) {
        options.runtime_addons =
            RuntimeAddon::ALL.into_iter().filter(|addon| addon.available(&root)).collect();
    }
    let engines: Vec<&str> = options
        .http_engines
        .iter()
        .chain(&options.php_engines)
        .chain(&options.database_engines)
        .map(String::as_str)
        .collect();
    options.module_statuses = crate::project_modules::statuses(&root, &engines);
    Ok(options)
}

pub(crate) fn validate_starter_engines(root: &Path, http: &str, php: &str) -> Result<(), CommandError> {
    let options = scan_module_options(root);
    validate_engine_value(&options, "http_engine", http)?;
    validate_engine_value(&options, "php_engine", php)
}

#[tauri::command]
pub fn read_project_settings(
    domain: String,
    custom_path: Option<String>,
) -> Result<ProjectSettings, CommandError> {
    let root = resolve_installation(custom_path.as_deref())?;
    let ini = project_ini_path(&root, &domain)?;
    if !ini.exists() {
        return Ok(ProjectSettings::defaults(&domain));
    }

    let content = fs::read_to_string(&ini)?;
    let values = find_project_section(&content, &domain);

    // Every project option falls back to the panel's default "auto" value.
    let engine =
        |key: &str| values.as_ref().and_then(|v| v.get(key)).cloned().unwrap_or_else(|| ENGINE_AUTO.into());

    Ok(ProjectSettings {
        domain,
        http_engine: engine("http_engine"),
        php_engine: engine("php_engine"),
        node_engine: engine("node_engine"),
        tls_enabled: engine("tls_enabled"),
        file_exists: true,
    })
}

#[tauri::command]
pub fn write_project_settings(
    domain: String,
    settings: ProjectModuleOverride,
    custom_path: Option<String>,
) -> Result<ProjectSettings, CommandError> {
    let root = resolve_installation(custom_path.as_deref())?;
    let options = scan_module_options(&root);
    validate_engine_value(&options, "http_engine", &settings.http_engine)?;
    validate_engine_value(&options, "php_engine", &settings.php_engine)?;
    validate_engine_value(&options, "node_engine", &settings.node_engine)?;
    if !TLS_VALUES.contains(&settings.tls_enabled.as_str()) {
        return Err(CommandError::new("err.invalidSettingValue").with("value", &settings.tls_enabled));
    }

    let ini = project_ini_path(&root, &domain)?;
    let mut content = if ini.exists() {
        fs::read_to_string(&ini)?
    } else {
        // A new file — in the panel's own format: BOM, a section named after the domain, CRLF.
        format!("\u{feff}[{}]\r\n\r\n", domain)
    };

    let mut changed = !ini.exists();
    for (key, value) in [
        ("http_engine", settings.http_engine.as_str()),
        ("php_engine", settings.php_engine.as_str()),
        ("node_engine", settings.node_engine.as_str()),
        ("tls_enabled", settings.tls_enabled.as_str()),
    ] {
        // Missing keys with the auto value are not added: that is the default anyway.
        let insert = value != ENGINE_AUTO || !ini.exists();
        let (next, key_changed) = ini_set_value(&content, &domain, key, value, insert);
        changed = changed || key_changed;
        content = next;
    }

    if changed {
        let osp_dir = ini.parent().ok_or_else(|| CommandError::new("err.accessDenied"))?;
        fs::create_dir_all(osp_dir)?;
        // The domain was already validated in project_ini_path; .osp may turn out to be a symlink —
        // write only if the directory lies inside the canonical project directory.
        let project_dir = fs::canonicalize(root.join("home").join(&domain))?;
        let canonical_osp = fs::canonicalize(osp_dir)?;
        if !canonical_osp.starts_with(&project_dir) {
            return Err(CommandError::new("err.accessDenied"));
        }
        fs::write(canonical_osp.join("project.ini"), content)?;
    }

    Ok(ProjectSettings {
        domain,
        http_engine: settings.http_engine,
        php_engine: settings.php_engine,
        node_engine: settings.node_engine,
        tls_enabled: settings.tls_enabled,
        file_exists: true,
    })
}

// --- Project log cleanup and deletion ---

fn project_log_files(root: &Path, domain: &str) -> Result<Vec<PathBuf>, CommandError> {
    if !is_valid_domain(domain) {
        return Err(CommandError::new("err.invalidDomain"));
    }
    let root = fs::canonicalize(root)?;
    let mut directory = root.clone();
    for component in ["logs", "domains"] {
        let expected = directory.join(component);
        directory = match fs::canonicalize(&expected) {
            Ok(path) => path,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        // Do not follow redirected log folders, even to another location inside the installation.
        if !directory.starts_with(&root) || directory != expected {
            return Err(CommandError::new("err.accessDenied"));
        }
    }

    let mut files = Vec::new();
    for entry in fs::read_dir(&directory)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        // OSPanel uses <domain>_<kind>.log (access, error, caddy, 404, etc.).
        // Split at the last underscore so domains containing underscores stay distinct.
        // Include rotated logs such as error.log.1 and caddy-<timestamp>.log.gz.
        let Some((owner, suffix)) = name.rsplit_once('_') else {
            continue;
        };
        if !owner.eq_ignore_ascii_case(domain) || !(suffix.ends_with(".log") || suffix.contains(".log.")) {
            continue;
        }
        let path = fs::canonicalize(entry.path())?;
        if !path.starts_with(&directory) || path != entry.path() {
            return Err(CommandError::new("err.accessDenied"));
        }
        if path.is_file() {
            files.push(path);
        }
    }
    Ok(files)
}

fn remove_project_logs(root: &Path, domain: &str) -> Result<(), CommandError> {
    for path in project_log_files(root, domain)? {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct ProjectDatabaseChoice {
    target: DeletionTarget,
    remove: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeletedProject {
    cleanup_path: Option<String>,
}

fn shared_project_directory(dir: &Path, domain: &str, registered: &[Project]) -> bool {
    registered.iter().any(|project| {
        !project.domain.eq_ignore_ascii_case(domain)
            && fs::canonicalize(&project.path).is_ok_and(|path| path == dir)
    })
}

fn project_to_delete(
    root: &Path,
    domain: &str,
    base_dir: Option<&str>,
    registered: &[Project],
) -> Result<PathBuf, CommandError> {
    if !is_valid_domain(domain) {
        return Err(CommandError::new("err.invalidDomain"));
    }
    let home = child(root, "home")?;
    let project = child(&home, domain)?;
    if !project.is_dir() {
        return Err(CommandError::new("err.projectNotFound").with("domain", domain));
    }
    if base_dir.is_some_and(|path| fs::canonicalize(path).ok().as_ref() != Some(&project)) {
        return Err(CommandError::new("err.accessDenied"));
    }
    // The panel may still report a shared base_dir after an edit, or not yet know
    // about a second section added on disk. Either source can veto deletion.
    let offline = registered.is_empty().then(|| crate::offline::scan_projects(root));
    let registered = offline.as_deref().unwrap_or(registered);
    let layout_error = || CommandError::new("err.projectDeleteLayout").with("domain", domain);
    if shared_project_directory(&project, domain, registered) {
        return Err(layout_error());
    }
    // A standalone home/<domain> project can use panel defaults without an INI.
    let ini = child(&child(&project, ".osp")?, "project.ini")?;
    if let Some(content) = crate::project_workspace::read(&ini)? {
        let sections = crate::project_workspace::parse(&content)?;
        if sections.len() != 1 || !sections.keys().any(|name| name.eq_ignore_ascii_case(domain)) {
            return Err(layout_error());
        }
    }
    Ok(project)
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ProjectDeletionPreview {
    Project { database: Option<DeletionTarget> },
    Subdomain { folder: String, revision: String },
}

fn deletion_preview(
    root: &Path,
    domain: &str,
    base_dir: &str,
    registered: &[Project],
) -> Result<ProjectDeletionPreview, CommandError> {
    let dir = fs::canonicalize(base_dir)?;
    if !dir.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(domain)) {
        return subdomain::preview(root, domain, base_dir, registered);
    }
    let project = project_to_delete(root, domain, Some(base_dir), registered)?;
    let database = project_database::server_for_deletion(&project)?.map(|db| db.deletion_target(root));
    Ok(ProjectDeletionPreview::Project { database })
}

#[tauri::command(async)]
pub(crate) fn preview_project_deletion(
    domain: String,
    custom_path: Option<String>,
    base_dir: String,
) -> Result<ProjectDeletionPreview, CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    deletion_preview(&root, &domain, &base_dir, &projects_from_api(&root))
}

fn deletion_recovery(path: &Path) -> CommandError {
    CommandError::new("err.projectDeleteRecovery").with("path", external_path(path).display().to_string())
}

static PROJECT_DELETE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn delete_project_on_disk(
    root: &Path,
    domain: &str,
    base_dir: Option<&str>,
    database: Option<ProjectDatabaseChoice>,
    registered: &[Project],
) -> Result<DeletedProject, CommandError> {
    // Recheck the directory after confirmation, before touching logs, files or the database.
    let project = project_to_delete(root, domain, base_dir, registered)?;
    let current = project_database::server_for_deletion(&project)?;
    if database.as_ref().map(|choice| &choice.target)
        != current.as_ref().map(|db| db.deletion_target(root)).as_ref()
    {
        return Err(CommandError::new("err.projectDeleteDatabaseChanged"));
    }

    let logs = project_log_files(root, domain)?;
    with_detached_directory(root, &project, &logs, |stage| {
        if let (Some(db), Some(choice)) = (current, database.filter(|choice| choice.remove)) {
            project_database::drop_database(root, stage, &db, &choice.target)?;
        } else {
            fs::remove_dir_all(stage.join("project"))?;
        }
        Ok(())
    })
}

// Detach the project and its logs while the deletion can still fail.
fn with_detached_directory(
    root: &Path,
    project: &Path,
    logs: &[PathBuf],
    commit: impl FnOnce(&Path) -> Result<(), CommandError>,
) -> Result<DeletedProject, CommandError> {
    let id = format!(
        "{}-{}-{}",
        crate::paths::unix_now(),
        std::process::id(),
        PROJECT_DELETE_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    );
    let stage = root.join(format!(".osp-delete-{id}"));
    fs::create_dir(&stage)?;
    let staged = stage.join("project");
    if let Err(error) = fs::rename(project, &staged) {
        let _ = fs::remove_dir(&stage);
        return Err(error.into());
    }
    let mut moved_logs = Vec::new();
    let result = (|| {
        if !logs.is_empty() {
            let logs_dir = stage.join("logs");
            fs::create_dir(&logs_dir)?;
            for path in logs {
                let backup = logs_dir.join(path.file_name().unwrap());
                match fs::rename(path, &backup) {
                    Ok(()) => moved_logs.push((path, backup)),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        commit(&stage)
    })();
    if let Err(error) = result {
        let mut recovery_needed = false;
        for (path, backup) in moved_logs {
            let parent = path.parent().unwrap();
            // The panel can recreate a log while the deletion is in progress.
            recovery_needed |= !fs::canonicalize(parent).is_ok_and(|resolved| resolved == parent)
                || crate::project_workspace::publish_new_file(&backup, path).is_err();
        }
        recovery_needed |= fs::symlink_metadata(project).is_ok() || fs::rename(&staged, project).is_err();
        if recovery_needed {
            return Err(deletion_recovery(&stage));
        }
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }
    // Leave the staged logs available if any detached project files cannot be removed.
    let cleanup_path = fs::remove_dir_all(&staged)
        .or_else(|error| if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error) })
        .and_then(|()| fs::remove_dir_all(&stage))
        .err()
        .map(|_| external_path(&stage).display().to_string());
    Ok(DeletedProject { cleanup_path })
}

#[tauri::command]
pub(crate) async fn delete_project(
    domain: String,
    custom_path: Option<String>,
    database: Option<ProjectDatabaseChoice>,
    base_dir: Option<String>,
    subdomain_revision: Option<String>,
) -> Result<DeletedProject, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::module_updates::mutation()?;
        let _project_guard = PROJECT_RENAME_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let registered = projects_from_api(&root);
        if let Some(revision) = subdomain_revision {
            let base = base_dir
                .filter(|_| database.is_none())
                .ok_or_else(|| CommandError::new("err.accessDenied"))?;
            return subdomain::remove(&root, &domain, &base, &registered, &revision);
        }
        delete_project_on_disk(&root, &domain, base_dir.as_deref(), database, &registered)
    })
    .await
    .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

// --- Domain renaming ---
// Keep this operation deliberately limited to one-domain home/<domain> projects:
// moving a shared directory would silently invalidate other domains and API paths.
static PROJECT_RENAME_LOCK: Mutex<()> = Mutex::new(());
static PROJECT_RENAME_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RenamedProject {
    domain: String,
    path: String,
}

fn rename_project_section(content: &str, domain: &str, new_domain: &str) -> Result<String, CommandError> {
    let sections = ini_sections(content);
    if sections.len() != 1 || !sections[0].0.eq_ignore_ascii_case(domain) {
        return Err(CommandError::new("err.projectRenameLayout"));
    }
    // Replace only the section name; preserve all values, comments, BOM and line endings.
    let mut updated = String::with_capacity(content.len() + new_domain.len());
    for line in content.split_inclusive('\n') {
        if is_section_header(line.trim_start_matches('\u{feff}').trim())
            .is_some_and(|section| section.eq_ignore_ascii_case(domain))
        {
            let start = line.find('[').unwrap() + 1;
            let end = line.rfind(']').unwrap();
            updated.push_str(&line[..start]);
            updated.push_str(new_domain);
            updated.push_str(&line[end..]);
        } else {
            updated.push_str(line);
        }
    }
    Ok(updated)
}

fn rename_project_directory(
    root: &Path,
    domain: &str,
    new_domain: &str,
    expected_path: &Path,
    registered: &[Project],
) -> Result<RenamedProject, CommandError> {
    let normalized = normalize_project_domain(new_domain)?;
    let new_domain = normalized.as_str();
    if !is_valid_domain(domain) || domain.eq_ignore_ascii_case(new_domain) {
        return Err(CommandError::new("err.invalidDomain"));
    }
    let home = fs::canonicalize(root.join("home"))?;
    let source = fs::canonicalize(home.join(domain))
        .map_err(|_| CommandError::new("err.projectNotFound").with("domain", domain))?;
    // The displayed API path must identify this exact directory; never move a different project
    // merely because its folder happens to match the selected domain.
    if !source.starts_with(&home)
        || source.parent() != Some(home.as_path())
        || !source.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(domain))
        || fs::canonicalize(expected_path)? != source
        || !source.is_dir()
        || shared_project_directory(&source, domain, registered)
    {
        return Err(CommandError::new("err.projectRenameLayout"));
    }
    if registered.iter().any(|project| project.domain.eq_ignore_ascii_case(new_domain)) {
        return Err(CommandError::new("err.projectExists").with("domain", new_domain));
    }
    let target = domains::check_target(&home, new_domain, Some(&source))?;
    let osp = fs::canonicalize(source.join(".osp"))?;
    let ini = fs::canonicalize(osp.join("project.ini"))?;
    if !osp.starts_with(&source)
        || osp != source.join(".osp")
        || !ini.starts_with(&osp)
        || ini != osp.join("project.ini")
    {
        return Err(CommandError::new("err.accessDenied"));
    }
    let original = fs::read_to_string(&ini)?;
    let updated = rename_project_section(&original, domain, new_domain)?;
    let id = format!(
        "{}-{}-{}",
        std::process::id(),
        crate::paths::unix_now(),
        PROJECT_RENAME_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    );
    let backup = osp.join(format!("project.ini.before-rename-{id}.bak"));
    let temporary = osp.join(format!("project.ini.rename-{id}.tmp"));
    // create_new prevents overwriting existing files or following a planted backup/temp link.
    let write_new = |path: &Path, content: &str| -> Result<(), CommandError> {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        Ok(())
    };
    let rollback_failed = |path: &Path| {
        CommandError::new("err.projectRenameRollbackFailed")
            .with("path", external_path(path).to_string_lossy().into_owned())
    };
    write_new(&backup, &original)?;
    write_new(&temporary, &updated)?;
    if let Err(error) = fs::rename(&temporary, &ini) {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    if let Err(error) = fs::rename(&source, &target) {
        // Restore the exact original file if Windows denies moving a directory with open handles.
        if fs::rename(&backup, &ini).is_err() {
            return Err(rollback_failed(&backup));
        }
        return Err(error.into());
    }
    // Clean up only after the move succeeds, preserving logs when the directory is locked.
    // If cleanup fails, restore the old project name and settings before reporting the error.
    if let Err(error) = remove_project_logs(root, domain) {
        if fs::rename(&target, &source).is_err() {
            return Err(rollback_failed(&target.join(".osp").join(backup.file_name().unwrap())));
        }
        if fs::rename(&backup, &ini).is_err() {
            return Err(rollback_failed(&backup));
        }
        return Err(error);
    }
    Ok(RenamedProject {
        domain: new_domain.into(),
        path: external_path(&target).to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub async fn rename_project(
    domain: String,
    new_domain: String,
    path: String,
    custom_path: Option<String>,
) -> Result<RenamedProject, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = PROJECT_RENAME_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let root = resolve_installation(custom_path.as_deref())?;
        let registered = projects_from_api(&root);
        rename_project_directory(&root, &domain, &new_domain, Path::new(&path), &registered)
    })
    .await
    .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

// --- Global project engine values (the panel's own Settings → Projects) ---
// Stored in system/program.dat (a JSON summary of the panel's settings) in the "projects" section.
// The panel caches this file. Changes from the add-ons page are made while it is stopped.

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GlobalProjectEngines {
    pub(crate) http_engine: String,
    pub(crate) php_engine: String,
    pub(crate) node_engine: String,
    web_defaults: BTreeMap<&'static str, String>,
}

#[tauri::command]
pub fn global_project_engines(custom_path: Option<String>) -> Result<GlobalProjectEngines, CommandError> {
    let root = resolve_installation(custom_path.as_deref())?;
    read_global_project_engines(&root)
}

pub(crate) fn read_global_project_engines(root: &Path) -> Result<GlobalProjectEngines, CommandError> {
    let root = fs::canonicalize(root)?;
    let system = crate::project_workspace::child(&root, "system")?;
    let dat = crate::project_workspace::child(&system, "program.dat")?;
    let text = fs::read_to_string(&dat)?;

    // The panel file starts with a UTF-8 BOM and contains raw control bytes —
    // parse_osp_json cleans up both.
    let json = parse_osp_json(&text).ok_or_else(|| CommandError::new("err.programDatCorrupt"))?;
    let projects = dat_field(&json, "projects")
        .and_then(dat_node_map)
        .ok_or_else(|| CommandError::new("err.programDatCorrupt"))?;

    let value = |key: &str| projects.get(key).map(|node| dat_string_value(node)).unwrap_or_default();
    Ok(GlobalProjectEngines {
        http_engine: value("http_engine"),
        php_engine: value("php_engine"),
        node_engine: value("node_engine"),
        web_defaults: ["tls_enabled", "http_port", "https_port", "base_url"]
            .into_iter()
            .map(|key| (key, value(key)))
            .collect(),
    })
}

// --- Autostart of modules per project settings (like the native panel) ---
// We read the home/<domain>/.osp/project.ini of every domain, collect the modules
// pinned there, and start the not-yet-running ones via osp.bat.
// Start only: the command never stops anything.

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutostartReport {
    // Modules pinned in the projects' project.ini.
    required: Vec<String>,
    // Started during this pass.
    started: Vec<String>,
    // Already running, no start was required.
    already_running: Vec<String>,
    // ini values for which no module was found in the panel.
    unmatched: Vec<String>,
}

// "PHP-8.2", "PHP_8.2", "php 8.2" — one name: separators and case are stripped.
fn normalize_module_name(value: &str) -> String {
    value.chars().filter(|c| !matches!(c, '_' | '-' | ' ')).flat_map(|c| c.to_lowercase()).collect()
}

fn collect_project_engines(root: &Path) -> Vec<String> {
    let mut engines: Vec<String> = Vec::new();
    let Ok(home) = fs::canonicalize(root.join("home")) else {
        return engines;
    };
    let Ok(entries) = fs::read_dir(&home) else {
        return engines;
    };

    for entry in entries.flatten() {
        // A domain is a directory in home/ with a valid name (the same check as for the ini).
        let Some(domain) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !entry.path().is_dir() || !is_valid_domain(&domain) {
            continue;
        }
        let Ok(content) = fs::read_to_string(entry.path().join(".osp").join("project.ini")) else {
            continue;
        };
        let Some(values) = find_project_section(&content, &domain) else {
            continue;
        };
        for key in ["http_engine", "php_engine", "node_engine"] {
            if let Some(value) = values.get(key) {
                if value != ENGINE_AUTO && !engines.iter().any(|e| e == value) {
                    engines.push(value.clone());
                }
            }
        }
    }
    engines
}

// Match a project.ini engine against the available modules supplied by the panel API:
// first the full name, then the prefix ("Apache" → "Apache_2.4"),
// finally the family "PHP-8.2" → "PHP_x".
fn find_module_for_engine<'a>(engine: &str, services: &'a [Service]) -> Option<&'a Service> {
    let target = normalize_module_name(engine);

    services
        .iter()
        .find(|s| normalize_module_name(&s.name) == target)
        .or_else(|| services.iter().find(|s| normalize_module_name(&s.name).starts_with(&target)))
        .or_else(|| {
            let family: String = target.chars().take_while(char::is_ascii_alphabetic).collect();
            if family.is_empty() || family == target {
                return None;
            }
            services.iter().find(|s| normalize_module_name(&s.name).starts_with(&family))
        })
}

#[tauri::command]
pub fn autostart_from_projects(custom_path: Option<String>) -> Result<AutostartReport, CommandError> {
    let _guard = crate::module_updates::mutation()?;
    let root = resolve_installation(custom_path.as_deref())?;
    let osp_bat = root.join("bin").join("osp.bat");
    if !osp_bat.exists() {
        return Err(CommandError::new("err.ospanelNotFound"));
    }

    let required = collect_project_engines(&root);
    if required.is_empty() {
        return Ok(AutostartReport {
            required,
            started: Vec::new(),
            already_running: Vec::new(),
            unmatched: Vec::new(),
        });
    }

    let services = modules_from_api(&root);

    let mut started = Vec::new();
    let mut already_running = Vec::new();
    let mut unmatched = Vec::new();
    for engine in &required {
        let Some(service) = find_module_for_engine(engine, &services) else {
            unmatched.push(engine.clone());
            continue;
        };
        if service.status == "running" {
            already_running.push(service.name.clone());
            continue;
        }
        let status = hidden_command(&osp_bat)
            .current_dir(root.join("bin"))
            .args(["on", &service.name])
            .status()
            .map_err(spawn_failed)?;
        if status.success() {
            started.push(service.name.clone());
        }
    }
    Ok(AutostartReport { required, started, already_running, unmatched })
}

// --- Creating a new project ---
// Publishes a complete bundled scaffold under home/<domain>. The default template
// keeps the original settings-only skeleton (BOM, alignment, CRLF).

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateProjectParams {
    domain: String,
    http_engine: Option<String>,
    php_engine: Option<String>,
    node_engine: Option<String>,
    template: Option<String>,
    example: Option<String>,
    backend_port: Option<u16>,
    language: Option<String>,
    database: Option<crate::project_database::Database>,
    approved_module_starts: Option<Vec<String>>,
    recovery: Option<String>,
    init_git: Option<bool>,
}

// The path is returned so the frontend can show the created project right away:
// the live panel API /getprojects scans home/ only at panel startup and does not
// see new domains created on disk (verified on 6.5.1).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreatedProject {
    domain: String,
    path: String,
    http: String,
    php: String,
    ssl: bool,
}

impl CreatedProject {
    pub(crate) fn from_settings(domain: String, path: &Path, http: &str, php: &str, ssl: bool) -> Self {
        // The panel displays an inherited engine as "-".
        let display = |value: &str| {
            if value.is_empty() || value == ENGINE_AUTO { "-".into() } else { value.into() }
        };
        Self {
            domain,
            path: path.to_string_lossy().into_owned(),
            http: display(http),
            php: display(php.strip_prefix("PHP-").unwrap_or(php)),
            ssl,
        }
    }
}

struct PendingProjectPublication {
    staging: PathBuf,
    project: CreatedProject,
}

static PENDING_PROJECT_PUBLICATIONS: Mutex<BTreeMap<String, PendingProjectPublication>> =
    Mutex::new(BTreeMap::new());

fn resume_project_publication(root: &Path, domain: &str, recovery: &str) -> Result<CreatedProject, CommandError> {
    let home = child(root, "home")?;
    let mut pending = PENDING_PROJECT_PUBLICATIONS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let entry = pending
        .get(recovery)
        .filter(|entry| entry.project.domain == domain && entry.staging.parent() == Some(&home))
        .ok_or_else(|| CommandError::new("err.projectWorkspaceInvalid"))?;
    domains::check_new_project(root, domain)?;
    crate::project_templates::publish_staged(&home, &entry.staging, domain)?;
    let entry = pending.remove(recovery).unwrap();
    let _ = fs::remove_dir(&entry.staging);
    Ok(entry.project)
}

// Runs before publication so a failure discards the staging tree and leaves no project.
fn init_git_repository(path: &Path) -> Result<(), CommandError> {
    let status = hidden_command("git")
        .args(["init", "--quiet"])
        .current_dir(external_path(path))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| CommandError::new("err.gitInitFailed"))?;
    if !status.success() {
        return Err(CommandError::new("err.gitInitFailed"));
    }
    Ok(())
}

fn publish_new_project(
    home: &Path,
    project: CreatedProject,
    directories: &[String],
    files: &[(String, String)],
    create_database: Option<(String, impl FnOnce() -> Result<(), CommandError>)>,
    init_git: bool,
) -> Result<CreatedProject, CommandError> {
    let staging = crate::project_templates::stage(home, &project.domain, directories, files, |_| Ok(()))?;
    if init_git {
        init_git_repository(&staging.path().join("project"))?;
    }
    let Some((name, create_database)) = create_database else {
        crate::project_templates::publish_staged(home, staging.path(), &project.domain)?;
        return Ok(project);
    };

    domains::check_new_project(home.parent().unwrap(), &project.domain)?;
    create_database()?;
    let Err(cause) = crate::project_templates::publish_staged(home, staging.path(), &project.domain) else {
        return Ok(project);
    };

    let staging = staging.keep();
    let recovery = staging.file_name().unwrap().to_string_lossy().into_owned();
    let path = external_path(&staging.join("project")).display().to_string();
    PENDING_PROJECT_PUBLICATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(recovery.clone(), PendingProjectPublication { staging, project });
    let mut error = CommandError::new("err.projectCreateRecovery");
    error.params = cause.params;
    Err(error.with("cause", cause.code).with("recovery", recovery).with("name", name).with("path", path))
}

#[tauri::command]
pub async fn create_project(
    params: CreateProjectParams,
    custom_path: Option<String>,
) -> Result<CreatedProject, CommandError> {
    tauri::async_runtime::spawn_blocking(move || create_project_on_disk(params, custom_path))
        .await
        .map_err(|_| CommandError::new("err.projectWorkspaceInvalid"))?
}

fn create_project_on_disk(
    params: CreateProjectParams,
    custom_path: Option<String>,
) -> Result<CreatedProject, CommandError> {
    create_project_with_modules(params, custom_path, |root| crate::panel_api::api_json(root, "/getmodules"))
}

fn create_project_with_modules(
    mut params: CreateProjectParams,
    custom_path: Option<String>,
    modules: impl FnOnce(&Path) -> Option<serde_json::Value>,
) -> Result<CreatedProject, CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let domain = normalize_project_domain(&params.domain)?;
    if let Some(recovery) = params.recovery.as_deref() {
        return resume_project_publication(&root, &domain, recovery);
    }
    domains::check_new_project(&root, &domain)?;
    let mut template = match params.template.as_deref() {
        Some(id) => crate::project_templates::template(id)?,
        None => crate::project_templates::default_template()?,
    };
    let example = match params.example.as_deref() {
        Some(id) => template.examples.iter().find(|example| example.id == id),
        None => template.examples.first(),
    };
    let example_database = example.and_then(|example| example.database.clone());
    let example_install = example.and_then(|example| Some((example.id.clone(), example.installer.clone()?)));
    template.starter.use_example(params.example.as_deref())?;
    if let Some(database) = example_database {
        template.starter.manifest.database = database;
    }
    if let Some((_, install)) = &example_install {
        template.starter.manifest.web_root = Some(crate::example_install::web_root(&install.web_root));
        template.starter.manifest.settings.extend(install.settings.clone());
        let settings = &mut template.starter.manifest.settings;
        if let Some(command) = settings.get("app_start_command").filter(|command| command.contains("{url}")) {
            let url = crate::composer_installer::site_url(&root, &domain, settings)?;
            let command = command.replace("{url}", &url);
            settings.insert("app_start_command".into(), command);
        }
    }
    if template.database.required {
        if params.database.is_none() && template.database.default_engine == "sqlite" {
            params.database = Some(crate::project_database::Database::sqlite("database"));
        }
        if params.database.as_ref().is_none_or(|db| db.engine == "none") {
            return Err(CommandError::new("err.projectDatabaseInvalid"));
        }
    }
    let options = scan_module_options(&root);
    let scaffold = template.install.is_none() && example_install.is_none();
    let approved_module_starts =
        params.approved_module_starts.as_deref().filter(|_| !template.inherit_engines && scaffold);
    let _guard = approved_module_starts.map(|_| crate::module_updates::mutation()).transpose()?;
    for addon in &template.required_addons {
        if !addon.available(&root) {
            return Err(CommandError::new("err.projectTemplateAddon").with("addon", addon.name()));
        }
    }
    let globals = global_project_engines(Some(root.to_string_lossy().into_owned())).ok();
    let choose = |input: Option<String>,
                  available: &[String],
                  global: &str,
                  required: bool,
                  key: &str|
     -> Result<String, CommandError> {
        let value = if template.inherit_engines {
            input.unwrap_or_else(|| ENGINE_AUTO.into())
        } else {
            match input.as_deref() {
                Some(value) if value != "auto" => value.into(),
                _ if required => if key == "http_engine" {
                    let preference = &template.http_preference;
                    crate::project_templates::preferred_http(preference, available, global)
                } else {
                    crate::project_templates::preferred(available, global)
                }
                .unwrap_or_default(),
                Some("auto") => ENGINE_AUTO.into(),
                _ => String::new(),
            }
        };
        if required && value.is_empty() {
            let module = match key {
                "php_engine" => "PHP",
                "node_engine" => "Node.js",
                _ => "HTTP",
            };
            return Err(CommandError::new("err.projectTemplateModule").with("module", module));
        }
        if !value.is_empty() {
            validate_engine_value(&options, key, &value)?;
        }
        Ok(value)
    };
    let http = choose(
        params.http_engine,
        &options.http_engines,
        globals.as_ref().map(|g| g.http_engine.as_str()).unwrap_or(""),
        !template.inherit_engines,
        "http_engine",
    )?;
    let install = template.install.as_ref();
    let php_engines: Vec<_> = options
        .php_engines
        .iter()
        .filter(|module| install.is_none_or(|install| install.supports_php(module)))
        .cloned()
        .collect();
    if let Some(install) = install {
        let requested = params.php_engine.as_deref().filter(|module| *module != ENGINE_AUTO);
        install
            .require_php(requested.or_else(|| php_engines.first().map(String::as_str)).unwrap_or_default())?;
    }
    let php = choose(
        params.php_engine,
        &php_engines,
        globals.as_ref().map(|g| g.php_engine.as_str()).unwrap_or(""),
        template.php,
        "php_engine",
    )?;
    let node_engines = if let Some(tools) = template.node_tools.as_ref() {
        let compatible: Vec<_> =
            options.node_engines.iter().filter(|engine| tools.version(engine).is_some()).cloned().collect();
        if compatible.is_empty()
            || params
                .node_engine
                .as_ref()
                .is_some_and(|engine| engine != "auto" && !compatible.contains(engine))
        {
            return Err(tools.runtime_required());
        }
        compatible
    } else {
        options.node_engines.clone()
    };
    let node = choose(
        params.node_engine,
        &node_engines,
        globals.as_ref().map(|g| g.node_engine.as_str()).unwrap_or(""),
        template.node,
        "node_engine",
    )?;
    let reservation = example_install
        .as_ref()
        .map(|_| std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)))
        .transpose()?;
    let port = reservation
        .as_ref()
        .map(|socket| socket.local_addr().map(|addr| addr.port()))
        .transpose()?
        .unwrap_or(params.backend_port.unwrap_or(3000));
    if template.node && port == 0 {
        return Err(CommandError::new("err.invalidSettingValue").with("value", "0"));
    }
    // Only starters whose configurations embed __PHP_PORT__ need the live module port.
    let needs_php_port = template.starter.assets.values().any(|content| content.contains("__PHP_PORT__"));
    let php_port = if template.php && needs_php_port {
        let snapshot = modules(&root).ok_or_else(|| CommandError::new("err.panelNotReady"))?;
        crate::project_templates::php_port(&snapshot, &php)?
    } else {
        0
    };
    let mut files = template.files(
        &domain,
        &http,
        &php,
        &node,
        port,
        php_port,
        params.language.as_deref().unwrap_or("en"),
        params
            .database
            .as_ref()
            .map(|db| db.engine.as_str())
            .filter(|engine| !matches!(*engine, "none" | "sqlite")),
    )?;
    if let Some((example, _)) = example_install {
        files.push(crate::example_install::marker(&template.id, &example)?);
    }
    if let Some(db) = &params.database {
        // Starters declare the database families they support; installers provision later.
        let families: Vec<&str> = template.database.engines.iter().map(String::as_str).collect();
        crate::project_database::validate(db, &families, &options.database_engines)?;
    }
    if let Some(approved) = approved_module_starts {
        let db = params.database.as_ref();
        let engines = crate::project_modules::required(&http, &php, db);
        crate::project_modules::ensure_ready(&root, &engines, db, approved)?;
    }
    let mut create_database = None;
    if let Some(mut db) = params.database {
        // Scaffolds provision their server database here. Installers provision it separately.
        if scaffold && !matches!(db.engine.as_str(), "none" | "sqlite") {
            let (metadata, create) = project_database::prepare_creation(&root, db)?;
            create_database = Some((metadata.name.clone(), create));
            db = metadata;
        }
        files.extend(crate::project_database::files(&db)?);
    }
    let home = crate::project_workspace::child(&root, "home")?;
    if !home.exists() {
        fs::create_dir(&home)?;
    }
    let home = crate::project_workspace::child(&root, "home")?;
    let project_path = external_path(&home.join(&domain));
    let project = CreatedProject::from_settings(
        domain,
        &project_path,
        &http,
        &php,
        crate::composer_installer::project_tls_enabled(
            &root,
            template.settings.get("tls_enabled").map(String::as_str),
        ),
    );
    publish_new_project(
        &home,
        project,
        &template.directories,
        &files,
        create_database,
        params.init_git.unwrap_or(false),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delete_project_fixture(
        domain: String,
        custom_path: Option<String>,
        database: Option<ProjectDatabaseChoice>,
    ) -> Result<DeletedProject, CommandError> {
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        delete_project_on_disk(&root, &domain, None, database, &[])
    }

    // Format and alignment are as in the panel's real home/<domain>/.osp/project.ini.
    const SAMPLE: &str = "\u{feff}[example.test]\r\n\r\nhttp_engine = Apache\r\nphp_engine  = PHP-8.2\r\nweb_root    = {base_dir}\\public\r\n";

    struct RenameFixture(PathBuf);

    impl RenameFixture {
        fn empty() -> Self {
            let root = std::env::temp_dir().join(format!(
                "osp-rename-test-{}-{}",
                std::process::id(),
                PROJECT_RENAME_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(root.join("home")).unwrap();
            crate::paths::write_test_cli(&root);
            Self(fs::canonicalize(root).unwrap())
        }

        fn new() -> Self {
            let fixture = Self::empty();
            fs::create_dir_all(fixture.0.join("home/example.test/.osp")).unwrap();
            fs::write(fixture.0.join("home/example.test/.osp/project.ini"), SAMPLE).unwrap();
            fs::write(fixture.0.join("home/example.test/index.php"), "<?php echo 'unchanged';").unwrap();
            fixture
        }

        fn rename(&self, new_domain: &str) -> Result<RenamedProject, CommandError> {
            rename_project_directory(
                &self.0,
                "example.test",
                new_domain,
                &self.0.join("home/example.test"),
                &[],
            )
        }

        fn logs(&self, names: &[&str]) {
            let directory = self.0.join("logs/domains");
            fs::create_dir_all(&directory).unwrap();
            for name in names {
                fs::write(directory.join(name), "log contents\n").unwrap();
            }
        }
    }

    impl Drop for RenameFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn global_project_settings_include_browser_defaults() {
        let fixture = RenameFixture::empty();
        let system = fixture.0.join("system");
        fs::create_dir_all(&system).unwrap();
        fs::write(
            system.join("program.dat"),
            r#"{"_children":[{"key":"projects","value":{"_children":[
                {"key":"http_engine","value":{"_value":"Nginx"}},
                {"key":"tls_enabled","value":{"_value":false}},
                {"key":"http_port","value":{"_value":8080}},
                {"key":"https_port","value":{"_value":8443}},
                {"key":"base_url","value":{"_value":"{host_scheme}://{host}{scheme_port}/admin"}}
            ]}}]}"#,
        )
        .unwrap();

        let globals = serde_json::to_value(read_global_project_engines(&fixture.0).unwrap()).unwrap();
        assert_eq!(globals["httpEngine"], "Nginx");
        assert_eq!(
            globals["webDefaults"],
            serde_json::json!({
                "tls_enabled": "off",
                "http_port": "8080",
                "https_port": "8443",
                "base_url": "{host_scheme}://{host}{scheme_port}/admin"
            })
        );
    }

    #[test]
    fn project_domains_are_normalized_and_validated_after_idna_conversion() {
        for (input, expected) in [
            (" Shop.TEST ", "shop.test"),
            ("my_app.test", "my_app.test"),
            ("café.test", "xn--caf-dma.test"),
            ("CAFE\u{0301}.TEST", "xn--caf-dma.test"),
            ("XN--CAF-DMA.TEST", "xn--caf-dma.test"),
            ("\u{0432}\u{0430}\u{043b}\u{044e}\u{0442}\u{0430}.test", "xn--80aae1b9a9d.test"),
            (
                "\u{0432}\u{0430}\u{043b}\u{044e}\u{0442}\u{0430}.\u{0440}\u{0444}.test",
                "xn--80aae1b9a9d.xn--p1ai.test",
            ),
            ("café\u{3002}test", "xn--caf-dma.test"),
            ("123", "123"),
        ] {
            assert_eq!(normalize_project_domain(input).unwrap(), expected);
        }
        let max_label = format!("{}.test", "a".repeat(63));
        assert_eq!(normalize_project_domain(&max_label).unwrap(), max_label);
        let long_domain = format!("{}.test", vec!["a".repeat(60); 4].join("."));
        assert_eq!(normalize_project_domain(&long_domain).unwrap(), long_domain);
        for invalid in [
            "",
            "   ",
            "../escape",
            "..\\escape",
            "bad/name.test",
            "https://café.test",
            "user@café.test",
            "café.test:80",
            "café.test?query",
            "café.test#fragment",
            "caf%65.test",
            "caf\té.test",
            "bad name.test",
            "café..test",
            ".café.test",
            "café.test.",
            "-bad.test",
            "bad-.test",
            "xn--.test",
            "xn--a.test",
            "CON.test",
            "lpt1.test",
            "bad\u{200d}.test",
            &format!("{}.test", "a".repeat(64)),
            &format!("{}.test", "é".repeat(58)),
            &format!("{}.test", vec!["a".repeat(63); 4].join(".")),
        ] {
            assert_eq!(
                normalize_project_domain(invalid).unwrap_err().code,
                "err.invalidDomain",
                "{invalid:?}"
            );
        }
    }

    #[test]
    fn node_versions_come_from_complete_nvm_installations_and_sort_numerically() {
        let fixture = RenameFixture::empty();
        fs::create_dir_all(fixture.0.join("modules/Node-99.0.0")).unwrap();
        fs::create_dir_all(fixture.0.join("addons/NVM")).unwrap();
        fs::write(fixture.0.join("addons/NVM/nvm.exe"), "").unwrap();
        for version in ["v24.9.0", "v24.10.0", "v22.0.0", "v1.2", "vlatest", "v1.2.3-extra"] {
            fs::create_dir(fixture.0.join("addons/NVM").join(version)).unwrap();
            fs::write(fixture.0.join("addons/NVM").join(version).join("node.exe"), "").unwrap();
        }
        fs::create_dir(fixture.0.join("addons/NVM/v25.0.0")).unwrap();
        let options = scan_module_options(&fixture.0);
        assert!(options.nvm_available);
        assert_eq!(options.node_engines, ["Node-22.0.0", "Node-24.9.0", "Node-24.10.0"]);
        fs::remove_file(fixture.0.join("addons/NVM/nvm.exe")).unwrap();
        let options = scan_module_options(&fixture.0);
        assert!(!options.nvm_available);
        assert!(options.node_engines.is_empty());
    }

    #[test]
    fn framework_creation_without_php_port_does_not_write_project_files() {
        let fixture = RenameFixture::empty();
        for module in ["Apache", "PHP-8.3"] {
            fs::create_dir_all(fixture.0.join("modules").join(module)).unwrap();
        }
        for id in ["laravel", "wordpress"] {
            for snapshot in [None, Some(serde_json::json!({"_children":[]}))] {
                let error = create_project_with_modules(
                    CreateProjectParams {
                        domain: format!("{id}.test"),
                        template: Some(id.into()),
                        ..Default::default()
                    },
                    Some(fixture.0.to_string_lossy().into_owned()),
                    |_| snapshot,
                )
                .unwrap_err();
                assert_eq!(error.code, "err.panelNotReady");
                assert_eq!(fs::read_dir(fixture.0.join("home")).unwrap().count(), 0);
            }
        }
    }

    #[test]
    fn project_creation_uses_the_installed_php_versions_allowed_by_the_starter() {
        let fixture = RenameFixture::empty();
        for module in ["Apache", "PHP-8.6"] {
            fs::create_dir_all(fixture.0.join("modules").join(module)).unwrap();
        }
        let create = |php: Option<&str>| {
            create_project_with_modules(
                CreateProjectParams {
                    domain: "example.test".into(),
                    template: Some("yii3".into()),
                    php_engine: php.map(str::to_owned),
                    ..Default::default()
                },
                Some(fixture.0.to_string_lossy().into_owned()),
                |_| {
                    Some(serde_json::json!({"_children":[
                        {"key":"PHP-8.4", "value":{"_children":[
                            {"key":"profiles", "value":{"_children":[
                                {"key":"default", "value":{"_children":[{"key":"port", "value":{"_value":9123}}]}}
                            ]}}
                        ]}}
                    ]}))
                },
            )
        };
        assert_eq!(create(None).unwrap_err().code, "err.projectTemplateModule");
        fs::create_dir_all(fixture.0.join("modules/PHP-8.4")).unwrap();
        assert_eq!(create(Some("PHP-8.6")).unwrap_err().code, "err.projectTemplateModule");
        assert_eq!(fs::read_dir(fixture.0.join("home")).unwrap().count(), 0);
        assert_eq!(create(None).unwrap().php, "8.4");
    }

    #[test]
    fn creates_template_settings_and_validates_requirements_before_writing() {
        let fixture = RenameFixture::empty();
        let custom = Some(fixture.0.to_string_lossy().into_owned());
        let create = |id: &str, port: Option<u16>| {
            create_project_with_modules(
                CreateProjectParams {
                    domain: format!("{id}.test"),
                    template: Some(id.into()),
                    backend_port: port,
                    ..Default::default()
                },
                custom.clone(),
                |_| {
                    Some(serde_json::json!({"_children": [{"key":"PHP-8.10", "value":{"_children":[
                        {"key":"profile", "value":{"_value":"development"}},
                        {"key":"profiles", "value":{"_children":[
                            {"key":"default", "value":{"_children":[{"key":"port", "value":{"_value":"9000"}}]}},
                            {"key":"development", "value":{"_children":[{"key":"port", "value":{"_value":"9123"}}]}}
                        ]}}
                    ]}}]}))
                },
            )
        };
        for (id, module) in [("static", "HTTP"), ("php", "HTTP"), ("node", "HTTP")] {
            let error = create(id, None).unwrap_err();
            assert_eq!(error.code, "err.projectTemplateModule");
            assert_eq!(error.params["module"], module);
        }
        fs::create_dir_all(fixture.0.join("modules/Apache")).unwrap();
        for (id, module) in [("php", "PHP"), ("laravel", "PHP"), ("wordpress", "PHP"), ("node", "Node.js")] {
            let error = create(id, None).unwrap_err();
            assert_eq!(error.code, "err.projectTemplateModule");
            assert_eq!(error.params["module"], module);
        }
        assert_eq!(create("unknown", None).unwrap_err().code, "err.projectTemplateInvalid");
        assert_eq!(fs::read_dir(fixture.0.join("home")).unwrap().count(), 0);
        for module in ["PHP-8.9", "PHP-8.10"] {
            fs::create_dir_all(fixture.0.join("modules").join(module)).unwrap();
        }
        fs::create_dir_all(fixture.0.join("addons/NVM/v24.0.0")).unwrap();
        fs::write(fixture.0.join("addons/NVM/nvm.exe"), "").unwrap();
        fs::write(fixture.0.join("addons/NVM/v24.0.0/node.exe"), "").unwrap();
        assert_eq!(create("node", Some(0)).unwrap_err().code, "err.invalidSettingValue");
        for id in ["static", "php", "laravel", "wordpress", "symfony", "node"] {
            let created = create(id, Some(4321)).unwrap();
            assert_eq!(created.http, "Apache");
            if matches!(id, "laravel" | "wordpress" | "symfony") {
                let config =
                    fs::read_to_string(Path::new(&created.path).join(format!(".osp/caddy/{id}.test.conf")))
                        .unwrap();
                assert!(config.contains("php_fastcgi {php_engine}:9123 {"));
            }
            let text = fs::read_to_string(Path::new(&created.path).join(".osp/project.ini")).unwrap();
            let sections = crate::project_workspace::parse(&text).unwrap();
            let values = &sections[&format!("{id}.test")];
            assert_eq!(values["http_engine"], "Apache");
            assert_eq!(
                values["php_engine"],
                if matches!(id, "php" | "laravel" | "wordpress" | "symfony") { "PHP-8.10" } else { "" }
            );
            assert_eq!(values["node_engine"], if id == "node" { "Node-24.0.0" } else { "" });
            assert_eq!(values["backend_enabled"], if id == "node" { "on" } else { "off" });
            assert!(!values["web_root"].is_empty());
        }
        assert_eq!(fs::read_dir(fixture.0.join("home")).unwrap().count(), 6);
    }

    #[test]
    fn application_templates_prefer_apache_but_preserve_explicit_http_choices_and_fallbacks() {
        let fixture = RenameFixture::empty();
        for module in ["Apache", "Nginx", "PHP-8.5"] {
            fs::create_dir_all(fixture.0.join("modules").join(module)).unwrap();
        }
        let custom = Some(fixture.0.to_string_lossy().into_owned());
        let create = |template: &str, variant: &str, http_engine: Option<&str>| {
            create_project_with_modules(
                CreateProjectParams {
                    domain: format!("{template}-{variant}.test"),
                    template: Some(template.into()),
                    http_engine: http_engine.map(str::to_string),
                    ..Default::default()
                },
                custom.clone(),
                |_| {
                    Some(serde_json::json!({"_children": [{"key":"PHP-8.5", "value":{"_children":[
                        {"key":"profile", "value":{"_value":"default"}},
                        {"key":"profiles", "value":{"_children":[
                            {"key":"default", "value":{"_children":[{"key":"port", "value":{"_value":"9123"}}]}}
                        ]}}
                    ]}}]}))
                },
            )
            .unwrap()
        };
        for template in ["wordpress", "laravel"] {
            for (variant, input, expected) in [
                ("default", None, "Apache"),
                ("auto", Some("auto"), "Apache"),
                ("manual", Some("Nginx"), "Nginx"),
            ] {
                let created = create(template, variant, input);
                assert_eq!(created.http, expected);
                let ini = fs::read_to_string(Path::new(&created.path).join(".osp/project.ini")).unwrap();
                assert_eq!(
                    crate::project_workspace::parse(&ini).unwrap()[&created.domain]["http_engine"],
                    expected
                );
            }
        }
        fs::remove_dir(fixture.0.join("modules/Apache")).unwrap();
        for template in ["wordpress", "laravel"] {
            assert_eq!(create(template, "fallback", None).http, "Nginx");
        }
    }

    #[test]
    fn creation_rejects_shared_sections_and_aliases_before_module_or_database_setup() {
        let fixture = RenameFixture::empty();
        let home = fixture.0.join("home");
        let shared = home.join("shared/.osp");
        fs::create_dir_all(&shared).unwrap();
        let ini = concat!(
            "\u{feff}[primary.test]\r\n[Shop.Test] ; shared domain\r\n",
            "Server_Aliases = STORE.test www.{host} café.test *.preview.test ; comment\r\n",
        );
        fs::write(shared.join("project.ini"), ini).unwrap();
        for module in ["Nginx", "PHP-8.4", "MySQL-8.4"] {
            fs::create_dir_all(fixture.0.join("modules").join(module)).unwrap();
        }
        for domain in ["SHOP.TEST", "store.test", "www.Shop.test", "xn--caf-dma.test", "api.preview.test"] {
            for approved_module_starts in [None, Some(vec!["PHP-8.4".into(), "MySQL-8.4".into()])] {
                let error = create_project_with_modules(
                    CreateProjectParams {
                        domain: domain.into(),
                        template: Some("bitrix".into()),
                        approved_module_starts,
                        database: Some(
                            serde_json::from_value(serde_json::json!({
                                "engine": "MySQL-8.4", "name": "example_db", "username": "example_user"
                            }))
                            .unwrap(),
                        ),
                        ..Default::default()
                    },
                    Some(fixture.0.to_string_lossy().into_owned()),
                    |_| panic!("unexpected module lookup for a taken domain"),
                )
                .unwrap_err();
                assert_eq!(error.code, "err.projectExists");
                assert_eq!(error.params["domain"], normalize_project_domain(domain).unwrap());
            }
        }
        assert_eq!(fs::read_to_string(shared.join("project.ini")).unwrap(), ini);
        assert_eq!(fs::read_dir(home).unwrap().count(), 1);
    }

    #[test]
    fn idn_projects_use_punycode_on_disk_and_reject_equivalent_duplicates() {
        for (input, duplicate, domain) in [
            (" CAFÉ.test ", "cafe\u{0301}.test", "xn--caf-dma.test"),
            ("xn--caf-dma.test", "café.test", "xn--caf-dma.test"),
            (
                "\u{0432}\u{0430}\u{043b}\u{044e}\u{0442}\u{0430}.\u{0440}\u{0444}.test",
                "XN--80AAE1B9A9D.XN--P1AI.TEST",
                "xn--80aae1b9a9d.xn--p1ai.test",
            ),
        ] {
            let fixture = RenameFixture::empty();
            let custom = Some(fixture.0.to_string_lossy().into_owned());
            let create = |name: &str| {
                create_project_on_disk(
                    CreateProjectParams {
                        domain: name.into(),
                        http_engine: None,
                        php_engine: None,
                        node_engine: None,
                        ..Default::default()
                    },
                    custom.clone(),
                )
            };
            let created = create(input).unwrap();
            assert_eq!(created.domain, domain);
            assert_eq!(fs::canonicalize(&created.path).unwrap(), fixture.0.join("home").join(domain));
            let ini = Path::new(&created.path).join(".osp/project.ini");
            let content = fs::read_to_string(&ini).unwrap();
            assert!(content.starts_with(&format!("\u{feff}[{domain}]\r\n\r\n")));
            assert_eq!(read_project_settings(domain.into(), custom.clone()).unwrap().domain, domain);
            let error = create(duplicate).unwrap_err();
            assert_eq!(error.code, "err.projectExists");
            assert_eq!(error.params["domain"], domain);
            assert_eq!(fs::read_to_string(ini).unwrap(), content);
            assert_eq!(fs::read_dir(fixture.0.join("home")).unwrap().count(), 1);
        }
    }

    #[test]
    fn creating_invalid_idns_leaves_no_project_files() {
        let fixture = RenameFixture::empty();
        for invalid in ["xn--.test", "café/escape.test", "caf\té.test"] {
            let error = create_project_on_disk(
                CreateProjectParams {
                    domain: invalid.into(),
                    http_engine: None,
                    php_engine: None,
                    node_engine: None,
                    ..Default::default()
                },
                Some(fixture.0.to_string_lossy().into_owned()),
            )
            .unwrap_err();
            assert_eq!(error.code, "err.invalidDomain");
            assert_eq!(fs::read_dir(fixture.0.join("home")).unwrap().count(), 0);
        }
    }

    #[test]
    fn renaming_to_an_idn_normalizes_the_folder_and_ini_section() {
        for input in [" café.test ", "XN--CAF-DMA.TEST"] {
            let fixture = RenameFixture::new();
            let renamed = fixture.rename(input).unwrap();
            assert_eq!(renamed.domain, "xn--caf-dma.test");
            assert_eq!(fs::canonicalize(&renamed.path).unwrap(), fixture.0.join("home/xn--caf-dma.test"));
            assert_eq!(
                fs::read_to_string(Path::new(&renamed.path).join(".osp/project.ini")).unwrap(),
                SAMPLE.replacen("[example.test]", "[xn--caf-dma.test]", 1),
            );
            assert!(!fixture.0.join("home/example.test").exists());
        }
        let fixture = RenameFixture::new();
        fs::create_dir(fixture.0.join("home/xn--caf-dma.test")).unwrap();
        assert_eq!(fixture.rename("café.test").unwrap_err().code, "err.projectExists");
    }

    #[test]
    fn generated_domains_work_through_the_project_lifecycle_in_a_fresh_installation() {
        for (index, (suffix, new_suffix)) in
            [("test", "example"), ("example", "test"), ("sub.test", "sub.example")].into_iter().enumerate()
        {
            let fixture = RenameFixture::empty();
            let custom = Some(fixture.0.to_string_lossy().into_owned());
            let sequence = PROJECT_RENAME_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let domain = format!("project-{sequence}-{index}.{suffix}");
            let new_domain = format!("renamed-{sequence}-{index}.{new_suffix}");
            fs::create_dir_all(fixture.0.join("modules/Apache")).unwrap();

            let created = create_project_on_disk(
                CreateProjectParams {
                    domain: domain.clone(),
                    http_engine: Some("Apache".into()),
                    php_engine: None,
                    node_engine: None,
                    ..Default::default()
                },
                custom.clone(),
            )
            .unwrap();
            assert_eq!(fs::canonicalize(&created.path).unwrap(), fixture.0.join("home").join(&domain));
            write_project_settings(
                domain.clone(),
                ProjectModuleOverride {
                    http_engine: "Apache".into(),
                    php_engine: ENGINE_AUTO.into(),
                    node_engine: ENGINE_AUTO.into(),
                    tls_enabled: "on".into(),
                },
                custom.clone(),
            )
            .unwrap();
            let backup =
                crate::backups::create_project_backup_at(domain.clone(), custom.clone(), &[]).unwrap();
            assert_eq!(serde_json::to_value(backup).unwrap()["subject"], domain);

            let old_log = format!("{domain}_access.log");
            fixture.logs(&[old_log.as_str()]);
            let renamed =
                rename_project_directory(&fixture.0, &domain, &new_domain, Path::new(&created.path), &[])
                    .unwrap();
            assert_eq!(renamed.domain, new_domain);
            assert_eq!(fs::canonicalize(renamed.path).unwrap(), fixture.0.join("home").join(&new_domain));
            assert!(!fixture.0.join("home").join(&domain).exists());
            assert!(!fixture.0.join("logs/domains").join(old_log).exists());
            let settings = read_project_settings(new_domain.clone(), custom.clone()).unwrap();
            assert_eq!(settings.domain, new_domain);
            assert_eq!(settings.http_engine, "Apache");
            assert_eq!(settings.tls_enabled, "on");

            let new_log = format!("{new_domain}_error.log");
            fixture.logs(&[new_log.as_str()]);
            delete_project_fixture(new_domain.clone(), custom, None).unwrap();
            assert!(!fixture.0.join("home").join(new_domain).exists());
            assert!(!fixture.0.join("logs/domains").join(new_log).exists());
        }
    }

    #[test]
    fn rename_moves_project_and_changes_only_domain_header_with_original_backup() {
        let fixture = RenameFixture::new();
        let renamed = fixture.rename("renamed.test").unwrap();
        let target = fixture.0.join("home/renamed.test");
        assert_eq!(renamed.domain, "renamed.test");
        assert_eq!(fs::canonicalize(renamed.path).unwrap(), target);
        assert!(!fixture.0.join("home/example.test").exists());
        assert_eq!(
            fs::read_to_string(target.join(".osp/project.ini")).unwrap(),
            SAMPLE.replacen("[example.test]", "[renamed.test]", 1)
        );
        assert_eq!(fs::read_to_string(target.join("index.php")).unwrap(), "<?php echo 'unchanged';");
        let backups: Vec<_> = fs::read_dir(target.join(".osp"))
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".bak"))
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(fs::read_to_string(backups[0].path()).unwrap(), SAMPLE);
    }

    #[test]
    fn project_operations_remove_only_the_selected_domains_logs() {
        let removed = [
            "EXAMPLE.TEST_access.LOG",
            "example.test_error.log",
            "example.test_caddy.log",
            "example.test_404.log",
            "example.test_error.log.1",
            "example.test_caddy-2026-11-05T00-00-00.000.log.gz",
        ];
        let kept = [
            "other.test_error.log",
            "example.test.extra.test_access.log",
            "prefix-example.test_error.log",
            "example.test_extra_error.log",
            "renamed.test_access.log",
            "example.test_error.txt",
        ];
        for rename in [false, true] {
            let fixture = RenameFixture::new();
            fixture.logs(&removed);
            fixture.logs(&kept);
            let nested = fixture.0.join("logs/domains/example.test_archive.log/nested.log");
            fs::create_dir_all(nested.parent().unwrap()).unwrap();
            fs::write(&nested, "keep nested log").unwrap();
            let module_log = fixture.0.join("logs/example.test_error.log");
            fs::write(&module_log, "keep module log").unwrap();
            if rename {
                fixture.rename("renamed.test").unwrap();
                assert!(fixture.0.join("home/renamed.test/.osp/project.ini").is_file());
            } else {
                delete_project_fixture(
                    "example.test".into(),
                    Some(fixture.0.to_string_lossy().into_owned()),
                    None,
                )
                .unwrap();
            }
            assert!(!fixture.0.join("home/example.test").exists());
            for name in removed {
                assert!(!fixture.0.join("logs/domains").join(name).exists(), "{name}");
            }
            for name in kept {
                assert_eq!(
                    fs::read_to_string(fixture.0.join("logs/domains").join(name)).unwrap(),
                    "log contents\n",
                    "{name}"
                );
            }
            assert_eq!(fs::read_to_string(&module_log).unwrap(), "keep module log");
            assert_eq!(fs::read_to_string(&nested).unwrap(), "keep nested log");
        }
    }

    #[test]
    fn project_operations_accept_missing_log_directories() {
        for rename in [false, true] {
            for logs_exist in [false, true] {
                let fixture = RenameFixture::new();
                if logs_exist {
                    fs::create_dir(fixture.0.join("logs")).unwrap();
                }
                if rename {
                    fixture.rename("new.test").unwrap();
                } else {
                    delete_project_fixture(
                        "example.test".into(),
                        Some(fixture.0.to_string_lossy().into_owned()),
                        None,
                    )
                    .unwrap();
                }
                assert!(!fixture.0.join("home/example.test").exists());
            }
        }
    }

    #[test]
    fn log_cleanup_handles_domains_with_underscores() {
        let fixture = RenameFixture::new();
        fixture.logs(&["my_site.test_error.log", "my_site.test_extra_error.log"]);
        remove_project_logs(&fixture.0, "MY_SITE.test").unwrap();
        assert!(!fixture.0.join("logs/domains/my_site.test_error.log").exists());
        assert!(fixture.0.join("logs/domains/my_site.test_extra_error.log").is_file());
    }

    #[test]
    #[cfg(windows)]
    fn locked_logs_prevent_project_deletion_and_renaming() {
        use std::os::windows::fs::OpenOptionsExt;
        for rename in [false, true] {
            let fixture = RenameFixture::new();
            fixture.logs(&["example.test_access.log"]);
            let log = fixture.0.join("logs/domains/example.test_access.log");
            let _handle = fs::OpenOptions::new().read(true).share_mode(3).open(&log).unwrap();
            let result = if rename {
                fixture.rename("new.test").map(|_| ())
            } else {
                delete_project_fixture(
                    "example.test".into(),
                    Some(fixture.0.to_string_lossy().into_owned()),
                    None,
                )
                .map(|_| ())
            };
            assert_eq!(result.unwrap_err().code, "err.ioFailed");
            assert_eq!(
                fs::read_to_string(fixture.0.join("home/example.test/.osp/project.ini")).unwrap(),
                SAMPLE
            );
            assert!(!fixture.0.join("home/new.test").exists());
            assert_eq!(fs::read_to_string(log).unwrap(), "log contents\n");
        }
    }

    #[test]
    #[cfg(windows)]
    fn project_operations_reject_redirected_log_directories() {
        for rename in [false, true] {
            for component in ["logs", "logs/domains"] {
                let fixture = RenameFixture::new();
                let external = RenameFixture::new();
                external.logs(&["example.test_access.log"]);
                let link = fixture.0.join(component);
                fs::create_dir_all(link.parent().unwrap()).unwrap();
                let output = hidden_command("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(&link)
                    .arg(external.0.join(component))
                    .output()
                    .unwrap();
                assert!(output.status.success());
                let result = if rename {
                    fixture.rename("new.test").map(|_| ())
                } else {
                    delete_project_fixture(
                        "example.test".into(),
                        Some(fixture.0.to_string_lossy().into_owned()),
                        None,
                    )
                    .map(|_| ())
                };
                fs::remove_dir(&link).unwrap();
                assert_eq!(result.unwrap_err().code, "err.accessDenied");
                assert!(fixture.0.join("home/example.test/.osp/project.ini").is_file());
                assert_eq!(
                    fs::read_to_string(external.0.join("logs/domains/example.test_access.log")).unwrap(),
                    "log contents\n"
                );
            }
        }
    }

    #[test]
    fn rename_preserves_formatting_and_rejects_ambiguous_domain_sections() {
        let content =
            "\u{feff}; comment\n  [EXAMPLE.TEST]  \nphp_engine = PHP-8.3\n; example.test is not replaced";
        assert_eq!(
            rename_project_section(content, "example.test", "new.test").unwrap(),
            content.replacen("[EXAMPLE.TEST]", "[new.test]", 1)
        );
        for invalid in
            ["[example.test]\n[second.test]\n", "[other.test]\n", "[example.test]\n[EXAMPLE.TEST]\n", ""]
        {
            assert_eq!(
                rename_project_section(invalid, "example.test", "new.test").unwrap_err().code,
                "err.projectRenameLayout"
            );
        }
    }

    #[test]
    fn rename_rejects_conflicts_invalid_names_and_wrong_paths_without_changes() {
        let fixture = RenameFixture::new();
        fixture.logs(&["example.test_access.log"]);
        for invalid in
            ["../escape", "..\\escape", "EXAMPLE.TEST", "new.test.", "-bad.test", "con.test", "bad..test", ""]
        {
            assert_eq!(fixture.rename(invalid).unwrap_err().code, "err.invalidDomain");
        }
        fs::create_dir(fixture.0.join("home/taken.test")).unwrap();
        assert_eq!(fixture.rename("taken.test").unwrap_err().code, "err.projectExists");
        fs::create_dir_all(fixture.0.join("home/another/.osp")).unwrap();
        fs::write(
            fixture.0.join("home/another/.osp/project.ini"),
            "[pending.test]\nserver_aliases = alt.{host}\n",
        )
        .unwrap();
        assert_eq!(fixture.rename("pending.test").unwrap_err().code, "err.projectExists");
        assert_eq!(fixture.rename("alt.pending.test").unwrap_err().code, "err.projectExists");
        let wrong = rename_project_directory(
            &fixture.0,
            "example.test",
            "new.test",
            &fixture.0.join("home/another"),
            &[],
        )
        .unwrap_err();
        assert_eq!(wrong.code, "err.projectRenameLayout");
        let registered = Project {
            domain: "api.test".into(),
            path: fixture.0.join("home/example.test").to_string_lossy().into_owned(),
            php: "8.2".into(),
            r#type: "Apache".into(),
            ssl: true,
            tls: "on".into(),
        };
        assert_eq!(
            rename_project_directory(
                &fixture.0,
                "example.test",
                "new.test",
                &fixture.0.join("home/example.test"),
                &[registered]
            )
            .unwrap_err()
            .code,
            "err.projectRenameLayout"
        );
        fs::write(fixture.0.join("home/example.test/.osp/project.ini"), "[example.test]\n[shared.test]\n")
            .unwrap();
        assert_eq!(fixture.rename("new.test").unwrap_err().code, "err.projectRenameLayout");
        assert!(!fixture.0.join("home/new.test").exists());
        assert!(fixture.0.join("logs/domains/example.test_access.log").is_file());
    }

    #[test]
    #[cfg(windows)]
    fn rename_restores_original_ini_when_directory_is_locked() {
        use std::os::windows::fs::OpenOptionsExt;
        let fixture = RenameFixture::new();
        fixture.logs(&["example.test_access.log"]);
        // FILE_FLAG_BACKUP_SEMANTICS opens the directory itself; omitting FILE_SHARE_DELETE
        // reproduces an editor/server preventing Windows from moving that directory.
        let _handle = fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x02000000)
            .share_mode(3)
            .open(fixture.0.join("home/example.test"))
            .unwrap();
        assert_eq!(fixture.rename("new.test").unwrap_err().code, "err.ioFailed");
        assert_eq!(fs::read_to_string(fixture.0.join("home/example.test/.osp/project.ini")).unwrap(), SAMPLE);
        assert!(!fixture.0.join("home/new.test").exists());
        assert_eq!(
            fs::read_to_string(fixture.0.join("logs/domains/example.test_access.log")).unwrap(),
            "log contents\n"
        );
    }

    #[test]
    #[cfg(windows)]
    fn rename_rejects_junctions_outside_home_and_redirected_settings() {
        let fixture = RenameFixture::new();
        let external = RenameFixture::new();
        let link = fixture.0.join("home/escape.test");
        let output = hidden_command("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(external.0.join("home/example.test"))
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            rename_project_directory(&fixture.0, "escape.test", "new.test", &link, &[]).unwrap_err().code,
            "err.projectRenameLayout"
        );
        fs::remove_dir(&link).unwrap();
        let osp = fixture.0.join("home/example.test/.osp");
        fs::remove_file(osp.join("project.ini")).unwrap();
        fs::remove_dir(&osp).unwrap();
        let output = hidden_command("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&osp)
            .arg(external.0.join("home/example.test/.osp"))
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(fixture.rename("new.test").unwrap_err().code, "err.accessDenied");
        fs::remove_dir(&osp).unwrap();
        assert_eq!(
            fs::read_to_string(external.0.join("home/example.test/.osp/project.ini")).unwrap(),
            SAMPLE
        );
    }

    #[test]
    fn replaces_value_preserving_line_formatting() {
        let (next, changed) = ini_set_value(SAMPLE, "example.test", "php_engine", "PHP-8.4", true);
        assert!(changed);
        assert!(next.contains("php_engine  = PHP-8.4"));
        assert!(next.contains("http_engine = Apache"));
        assert!(next.contains("web_root    = {base_dir}\\public"));
        assert!(next.starts_with('\u{feff}'));
        assert!(next.contains("\r\n"));
    }

    #[test]
    fn keeps_file_untouched_when_value_is_the_same() {
        let (next, changed) = ini_set_value(SAMPLE, "example.test", "php_engine", "PHP-8.2", true);
        assert!(!changed);
        assert_eq!(next, SAMPLE);
    }

    #[test]
    fn inserts_missing_key_into_existing_section() {
        let (next, changed) = ini_set_value(SAMPLE, "example.test", "node_engine", "Node-22.11.0", true);
        assert!(changed);
        assert!(next.contains("node_engine       = Node-22.11.0"));
        assert!(next.contains("web_root    = {base_dir}\\public\r\n"));
    }

    #[test]
    fn skips_missing_key_when_insert_not_allowed() {
        let (next, changed) = ini_set_value(SAMPLE, "example.test", "node_engine", ENGINE_AUTO, false);
        assert!(!changed);
        assert_eq!(next, SAMPLE);
    }

    #[test]
    fn appends_new_section_for_unknown_domain() {
        let (next, changed) = ini_set_value(SAMPLE, "other.test", "php_engine", "PHP-8.3", true);
        assert!(changed);
        assert!(next.contains("[other.test]"));
        assert!(next.contains("php_engine        = PHP-8.3"));
    }

    #[test]
    fn reads_section_values_case_insensitively() {
        let values = find_project_section(SAMPLE, "EXAMPLE.TEST").expect("section must be found");
        assert_eq!(values.get("http_engine").map(String::as_str), Some("Apache"));
        assert_eq!(values.get("php_engine").map(String::as_str), Some("PHP-8.2"));
        assert!(!values.contains_key("node_engine"));
    }

    // A full write→read cycle on a temporary "OSPanel root": the file is created,
    // read back, and writing the same values again does not change it.
    #[test]
    fn write_read_roundtrip_on_temporary_install() {
        let root = std::env::temp_dir().join(format!("osp-ui-test-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        let home = root.join("home").join("fixture.test");
        let modules = root.join("modules");
        fs::create_dir_all(&home).unwrap();
        for module in ["Apache", "Nginx", "PHP-8.2", "PHP-8.4"] {
            fs::create_dir_all(modules.join(module)).unwrap();
        }
        let custom = Some(root.to_string_lossy().into_owned());

        let settings = write_project_settings(
            "fixture.test".into(),
            ProjectModuleOverride {
                http_engine: "Apache".into(),
                php_engine: "PHP-8.4".into(),
                node_engine: ENGINE_AUTO.into(),
                tls_enabled: "on".into(),
            },
            custom.clone(),
        )
        .unwrap();
        assert!(settings.file_exists);

        let content =
            fs::read_to_string(root.join("home").join("fixture.test").join(".osp").join("project.ini"))
                .unwrap();
        assert!(content.starts_with("\u{feff}[fixture.test]"));
        assert!(content.contains("http_engine"));
        assert!(content.contains("php_engine        = PHP-8.4"));
        // For a new file all three keys are written explicitly, like in the panel's skeleton, including "= auto".
        assert!(content.contains("node_engine       = auto"));
        assert!(content.contains("tls_enabled       = on"));

        let reread = read_project_settings("fixture.test".into(), custom.clone()).unwrap();
        assert_eq!(reread.http_engine, "Apache");
        assert_eq!(reread.php_engine, "PHP-8.4");
        assert_eq!(reread.node_engine, ENGINE_AUTO);
        assert_eq!(reread.tls_enabled, "on");

        let options = project_module_options(custom.clone()).unwrap();
        assert_eq!(options.http_engines, vec!["Apache", "Nginx"]);
        assert_eq!(options.php_engines, vec!["PHP-8.2", "PHP-8.4"]);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn write_rejects_module_missing_from_installation() {
        let root = std::env::temp_dir().join(format!("osp-ui-test-miss-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        fs::create_dir_all(root.join("home").join("fixture.test")).unwrap();
        let error = write_project_settings(
            "fixture.test".into(),
            ProjectModuleOverride {
                http_engine: ENGINE_AUTO.into(),
                php_engine: "PHP-9.9".into(),
                node_engine: ENGINE_AUTO.into(),
                tls_enabled: ENGINE_AUTO.into(),
            },
            Some(root.to_string_lossy().into_owned()),
        )
        .unwrap_err();
        assert_eq!(error.code, "err.invalidSettingValue");
        fs::remove_dir_all(&root).unwrap();
    }

    // The TLS toggle writes tls_enabled on/off into project.ini and rejects junk values.
    #[test]
    fn tls_toggle_writes_and_validates() {
        let root = std::env::temp_dir().join(format!("osp-ui-test-tls-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        let home = root.join("home").join("fixture.test");
        let modules = root.join("modules");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(modules.join("Apache")).unwrap();
        let custom = Some(root.to_string_lossy().into_owned());

        // Turning TLS off writes an explicit tls_enabled = off.
        write_project_settings(
            "fixture.test".into(),
            ProjectModuleOverride {
                http_engine: ENGINE_AUTO.into(),
                php_engine: ENGINE_AUTO.into(),
                node_engine: ENGINE_AUTO.into(),
                tls_enabled: "off".into(),
            },
            custom.clone(),
        )
        .unwrap();
        let reread = read_project_settings("fixture.test".into(), custom.clone()).unwrap();
        assert_eq!(reread.tls_enabled, "off");

        // A value outside auto/on/off is rejected before anything is written.
        let error = write_project_settings(
            "fixture.test".into(),
            ProjectModuleOverride {
                http_engine: ENGINE_AUTO.into(),
                php_engine: ENGINE_AUTO.into(),
                node_engine: ENGINE_AUTO.into(),
                tls_enabled: "yes".into(),
            },
            custom.clone(),
        )
        .unwrap_err();
        assert_eq!(error.code, "err.invalidSettingValue");

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn creates_runtime_starters_only_with_configured_addons() {
        let fixture = RenameFixture::empty();
        let root = &fixture.0;
        let custom = Some(external_path(root).to_string_lossy().into_owned());
        let create = |starter: &str, domain: &str| {
            create_project_on_disk(
                CreateProjectParams {
                    template: Some(starter.into()),
                    domain: domain.into(),
                    ..Default::default()
                },
                custom.clone(),
            )
        };
        for (starter, addon) in [("go", "Go"), ("rust", "Rust"), ("python", "Python")] {
            let directory = root.join("addons").join(addon).join("ospanel_data");
            fs::create_dir_all(&directory).unwrap();
            fs::write(directory.join("addon.ini"), "[main]\nenabled = on\n[environment]\n").unwrap();
            assert_eq!(create(starter, "missing.test").unwrap_err().code, "err.projectTemplateAddon");
        }
        assert!(!root.join("home/missing.test").exists());
        assert!(project_module_options(custom.clone()).unwrap().runtime_addons.is_empty());

        let go = root.join("system-go");
        for dir in ["bin", "src", "pkg"] {
            fs::create_dir_all(go.join(dir)).unwrap();
        }
        for file in ["bin/go.exe", "bin/gofmt.exe"] {
            fs::write(go.join(file), "").unwrap();
        }
        fs::write(go.join("VERSION"), "go1.27.0\n").unwrap();
        let go_path = external_path(&go);
        let go_metadata = root.join("addons/Go/ospanel_data/addon.ini");
        fs::write(
            &go_metadata,
            format!(
                "; OSP Control: system SDK\n[main]\nenabled = on\n[environment]\nGOROOT = {}\nPATH = {};%PATH%\n",
                go_path.display(),
                go_path.join("bin").display()
            ),
        )
        .unwrap();

        let rust = root.join("addons/Rust");
        let rust_bin = rust.join("cargo/bin");
        let compiler_bin = rust.join("rustup/toolchains/stable-x86_64-pc-windows-msvc/bin");
        fs::create_dir_all(&rust_bin).unwrap();
        fs::create_dir_all(&compiler_bin).unwrap();
        for exe in ["cargo.exe", "rustc.exe"] {
            fs::write(rust_bin.join(exe), "").unwrap();
            fs::write(compiler_bin.join(exe), "").unwrap();
        }
        fs::write(rust_bin.join("rustup.exe"), "").unwrap();

        assert_eq!(
            project_module_options(custom.clone()).unwrap().runtime_addons,
            [RuntimeAddon::Go, RuntimeAddon::Rust]
        );
        for (starter, domain, addon, file) in
            [("go", "go.test", "Go", "go.mod"), ("rust", "rust.test", "Rust", "Cargo.toml")]
        {
            let created = create(starter, domain).unwrap();
            let path = Path::new(&created.path);
            let ini = fs::read_to_string(path.join(".osp/project.ini")).unwrap();
            assert_eq!(find_project_section(&ini, domain).unwrap()["environment"], addon);
            assert!(path.join(file).is_file());
            assert!(crate::example_install::view(path).is_none());
            assert!(project_database::read(path).unwrap().is_none());

            let domain = format!("{starter}-install.test");
            let created = create_project_on_disk(
                CreateProjectParams {
                    domain: domain.clone(),
                    template: Some(starter.into()),
                    example: Some("laravel".into()),
                    ..Default::default()
                },
                custom.clone(),
            )
            .unwrap();
            let path = Path::new(&created.path);
            let settings = crate::project_workspace::sections_at(path).unwrap().remove(&domain).unwrap();
            assert_eq!(settings["environment"], addon);
            assert_eq!(settings["backend_enabled"], "on");
            assert_eq!(settings["backend_ip"], "127.0.0.1");
            let port = settings["backend_port"].parse::<u16>().unwrap();
            assert_ne!(port, 0);
            assert_eq!(settings["web_root"], "{base_dir}\\application\\public");
            assert_eq!(
                crate::example_install::health_check(path, &domain).unwrap(),
                Some((port, "/up".into()))
            );
            assert!(path.join(".gitignore").is_file());
            assert!(!path.join(file).exists());
            assert!(crate::example_install::view(path).is_some());
            assert_eq!(project_database::read(path).unwrap().unwrap().engine, "sqlite");
        }

        fs::create_dir_all(root.join("modules/PostgreSQL-17")).unwrap();
        let server_example = |engine| {
            create_project_on_disk(
                CreateProjectParams {
                    domain: "server-example.test".into(),
                    template: Some("go".into()),
                    example: Some("laravel".into()),
                    database: Some(
                        serde_json::from_value(serde_json::json!({
                            "engine": engine,
                            "name": "example_db",
                            "username": "example_user",
                        }))
                        .unwrap(),
                    ),
                    ..Default::default()
                },
                custom.clone(),
            )
        };
        assert_eq!(server_example("MySQL-8.4").unwrap_err().code, "err.projectDatabaseInvalid");
        let created = server_example("PostgreSQL-17").unwrap();
        let path = Path::new(&created.path);
        assert_eq!(project_database::read(path).unwrap().unwrap().engine, "PostgreSQL-17");
        let settings = crate::project_workspace::sections_at(path).unwrap();
        assert_eq!(settings["server-example.test"]["environment"], "Go PostgreSQL-17");

        fs::remove_file(go.join("bin/go.exe")).unwrap();
        assert_eq!(create("go", "stale.test").unwrap_err().code, "err.projectTemplateAddon");
        assert!(!root.join("home/stale.test").exists());
    }

    #[test]
    fn creates_python_examples_and_resolves_the_project_interpreter() {
        let fixture = RenameFixture::empty();
        let root = &fixture.0;
        let addon = root.join("addons/Python");
        fs::create_dir_all(addon.join("ospanel_data")).unwrap();
        fs::create_dir_all(addon.join("versions/3.14.7")).unwrap();
        fs::write(addon.join("versions/3.14.7/python.exe"), "").unwrap();
        fs::write(
            addon.join("ospanel_data/addon.ini"),
            concat!(
                "; OSP Control: portable Python\n[main]\nenabled = on\nversion = 3.14.7\n",
                "[environment]\nPATH = {root_dir}\\addons\\{addon_name}\\versions\\3.14.7;%PATH%\n",
            ),
        )
        .unwrap();
        let custom = Some(external_path(root).to_string_lossy().into_owned());
        assert_eq!(project_module_options(custom.clone()).unwrap().runtime_addons, [RuntimeAddon::Python]);

        for (example, web_root, entry) in [
            ("app", None, "main.py"),
            ("zensical", Some("{base_dir}\\application\\site"), "serve"),
        ] {
            let domain = format!("{example}.test");
            let created = create_project_on_disk(
                CreateProjectParams {
                    domain: domain.clone(),
                    template: Some("python".into()),
                    example: Some(example.into()),
                    language: Some("ru".into()),
                    ..Default::default()
                },
                custom.clone(),
            )
            .unwrap();
            let project = Path::new(&created.path);
            let settings = crate::project_workspace::sections_at(project).unwrap().remove(&domain).unwrap();
            assert_eq!(settings["environment"], "Python");
            assert!(project_database::read(project).unwrap().is_none());
            let Some(web_root) = web_root else {
                assert!(fs::read_to_string(project.join(entry)).unwrap().contains("Привет из Python!"));
                assert!(crate::example_install::view(project).is_none());
                continue;
            };
            let readme = fs::read_to_string(project.join("README.md")).unwrap();
            assert!(readme.contains("Откройте настройки проекта"));
            assert!(!project.join("main.py").exists());
            assert_eq!(settings["web_root"], web_root);
            let port = settings["backend_port"].parse::<u16>().unwrap();
            assert_ne!(port, 0);
            assert_eq!(
                crate::example_install::health_check(project, &domain).unwrap(),
                Some((port, "/".into()))
            );
            assert!(crate::example_install::application_command(root, project, &domain).unwrap().is_err());

            fs::create_dir(project.join("application")).unwrap();
            fs::create_dir_all(project.join(".venv/Scripts")).unwrap();
            let program = "zensical.exe";
            fs::write(project.join(".venv/Scripts").join(program), "").unwrap();
            let command = crate::example_install::application_command(root, project, &domain).unwrap().unwrap();
            assert_eq!(
                Path::new(command.get_program()),
                project.join(".venv").join("Scripts").join(program)
            );
            assert_eq!(command.get_current_dir(), Some(project.join("application").as_path()));
            let args: Vec<_> = command.get_args().map(|arg| arg.to_string_lossy()).collect();
            assert!(args.iter().any(|arg| arg == entry));
            assert!(args.iter().any(|arg| arg.ends_with(&port.to_string())));
            assert!(args.iter().any(|arg| arg == "https://zensical.test"));
            assert!(settings["app_start_command"].contains("https://zensical.test"));
        }
    }

    // Creating a project: directory structure, ini format, duplicates and junk engines.
    #[test]
    fn create_project_builds_structure_and_validates() {
        let root = std::env::temp_dir().join(format!("osp-ui-test-create-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        let modules = root.join("modules");
        fs::create_dir_all(&modules).unwrap();
        for module in ["Apache", "PHP-8.3"] {
            fs::create_dir_all(modules.join(module)).unwrap();
        }
        let custom = Some(root.to_string_lossy().into_owned());

        let created = create_project_on_disk(
            CreateProjectParams {
                domain: "new.test".into(),
                http_engine: Some("Apache".into()),
                php_engine: None,
                node_engine: None,
                ..Default::default()
            },
            custom.clone(),
        )
        .unwrap();
        assert_eq!(created.domain, "new.test");
        assert!(created.path.ends_with("home\\new.test"));
        assert_eq!(created.http, "Apache");
        assert_eq!(created.php, "-");
        assert!(created.ssl);

        let ini = root.join("home").join("new.test").join(".osp").join("project.ini");
        let content = fs::read_to_string(&ini).unwrap();
        assert!(content.starts_with("\u{feff}[new.test]\r\n\r\n"));
        assert!(content.contains("http_engine       = Apache\r\n"));
        assert!(content.contains("php_engine        = auto\r\n"));
        assert!(content.contains("node_engine       = auto\r\n"));

        // A duplicate is an err.projectExists error.
        let duplicate = create_project_on_disk(
            CreateProjectParams {
                domain: "new.test".into(),
                http_engine: None,
                php_engine: None,
                node_engine: None,
                ..Default::default()
            },
            custom.clone(),
        )
        .unwrap_err();
        assert_eq!(duplicate.code, "err.projectExists");

        // An invalid engine errors before directories are created (no garbage in home/).
        let bad_domain = "rejected.test";
        let bad_engine = create_project_on_disk(
            CreateProjectParams {
                domain: bad_domain.into(),
                http_engine: None,
                php_engine: Some("PHP-9.9".into()),
                node_engine: None,
                ..Default::default()
            },
            custom.clone(),
        )
        .unwrap_err();
        assert_eq!(bad_engine.code, "err.invalidSettingValue");
        assert!(!root.join("home").join(bad_domain).exists());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stages_files_before_creating_a_database_and_cleans_up_if_creation_fails() {
        let fixture = RenameFixture::empty();
        let home = fixture.0.join("home");
        let target = home.join("example.test");
        let project = || CreatedProject::from_settings("example.test".into(), &target, "", "", false);
        let ini = (".osp/project.ini".into(), SAMPLE.into());
        let error = publish_new_project(
            &home,
            project(),
            &[],
            &[ini.clone(), ini.clone()],
            Some(("example_db".into(), || panic!("database creation before staging finished"))),
            false,
        )
        .unwrap_err();
        assert_eq!(error.code, "err.ioFailed");
        assert_eq!(fs::read_dir(&home).unwrap().count(), 0);

        let error = publish_new_project(
            &home,
            project(),
            &[],
            &[ini],
            Some(("example_db".into(), || {
                let staging = fs::read_dir(&home)?.next().unwrap()?.path();
                assert_eq!(fs::read_to_string(staging.join("project/.osp/project.ini"))?, SAMPLE);
                assert!(!target.exists());
                Err(CommandError::new("err.projectDatabaseExists"))
            })),
            false,
        )
        .unwrap_err();
        assert_eq!(error.code, "err.projectDatabaseExists");
        assert_eq!(fs::read_dir(&home).unwrap().count(), 0);
    }

    #[test]
    fn initializes_a_git_repository_only_when_requested() {
        let git_available = hidden_command("git")
            .arg("--version")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !git_available {
            return;
        }
        let fixture = RenameFixture::empty();
        let home = fixture.0.join("home");
        let file = ("index.html".into(), "<p>example</p>".into());
        let target = home.join("example.test");
        let project = CreatedProject::from_settings("example.test".into(), &target, "", "", false);
        let no_database = || None::<(String, fn() -> Result<(), CommandError>)>;
        publish_new_project(&home, project, &[], &[file.clone()], no_database(), true).unwrap();
        assert!(target.join(".git").is_dir());
        assert_eq!(fs::read_to_string(target.join("index.html")).unwrap(), "<p>example</p>");

        let other = home.join("other.test");
        let project = CreatedProject::from_settings("other.test".into(), &other, "", "", false);
        publish_new_project(&home, project, &[], &[file], no_database(), false).unwrap();
        assert!(!other.join(".git").exists());
    }

    #[test]
    fn resumes_publication_without_recreating_the_database_or_overwriting_a_project() {
        let fixture = RenameFixture::empty();
        let root = &fixture.0;
        let home = root.join("home");
        let target = home.join("example.test");
        let files = [
            (".osp/project.ini".into(), SAMPLE.into()),
            (
                ".osp/database.json".into(),
                r#"{"engine":"MySQL-8.4","name":"example_db","username":"example_user","created":true,"profile":"default"}"#
                    .into(),
            ),
        ];
        let error = publish_new_project(
            &home,
            CreatedProject::from_settings("example.test".into(), &target, "Apache", "PHP-8.2", false),
            &[],
            &files,
            Some(("example_db".into(), || {
                fs::create_dir(&target)?;
                fs::write(target.join("keep.txt"), "existing project")?;
                Ok(())
            })),
            false,
        )
        .unwrap_err();
        assert_eq!(error.code, "err.projectCreateRecovery");
        assert_eq!(error.params["cause"], "err.projectExists");
        assert_eq!(error.params["name"], "example_db");
        let recovery = &error.params["recovery"];
        let staged = Path::new(&error.params["path"]);
        assert_eq!(fs::read_to_string(staged.join(".osp/project.ini")).unwrap(), SAMPLE);
        assert_eq!(
            resume_project_publication(root, "example.test", recovery).unwrap_err().code,
            "err.projectExists"
        );
        assert_eq!(fs::read_to_string(target.join("keep.txt")).unwrap(), "existing project");
        assert!(staged.is_dir());
        assert!(resume_project_publication(root, "other.test", recovery).is_err());
        let other_installation = RenameFixture::empty();
        assert!(resume_project_publication(&other_installation.0, "example.test", recovery).is_err());

        fs::rename(&target, home.join("other.test")).unwrap();
        let created = resume_project_publication(root, "example.test", recovery).unwrap();
        assert_eq!(created.domain, "example.test");
        assert_eq!(created.php, "8.2");
        let path = Path::new(&created.path);
        assert_eq!(fs::read_to_string(path.join(".osp/project.ini")).unwrap(), SAMPLE);
        let db = project_database::server_for_deletion(path).unwrap().unwrap();
        assert_eq!(db.deletion_target(root).profile.as_deref(), Some("default"));
        assert!(!staged.parent().unwrap().exists());
        assert!(resume_project_publication(root, "example.test", recovery).is_err());
    }

    #[test]
    fn deletion_rechecks_domain_sections_after_confirmation_before_any_cleanup() {
        let fixture = RenameFixture::new();
        fixture.logs(&["example.test_access.log"]);
        let project = fixture.0.join("home/example.test");
        let path = project.to_str();
        let registered = crate::offline::scan_projects(&fixture.0);
        let metadata = r#"{"engine":"MySQL-8.4","name":"example_db","username":"demo","created":true,"profile":"default"}"#;
        fs::write(project.join(".osp/database.json"), metadata).unwrap();
        let preview = project_to_delete(&fixture.0, "example.test", path, &registered).unwrap();
        let target =
            project_database::server_for_deletion(&preview).unwrap().unwrap().deletion_target(&fixture.0);

        let shared = format!("{SAMPLE}\r\n[api.example.test] ; another domain\r\n");
        let ini = project.join(".osp/project.ini");
        fs::write(&ini, &shared).unwrap();
        let error = delete_project_on_disk(
            &fixture.0,
            "example.test",
            path,
            Some(ProjectDatabaseChoice { target, remove: true }),
            &registered,
        )
        .unwrap_err();
        assert_eq!(error.code, "err.projectDeleteLayout");
        assert_eq!(error.params["domain"], "example.test");
        assert_eq!(fs::read_to_string(ini).unwrap(), shared);
        assert_eq!(fs::read_to_string(project.join(".osp/database.json")).unwrap(), metadata);
        assert_eq!(fs::read_to_string(project.join("index.php")).unwrap(), "<?php echo 'unchanged';");
        assert_eq!(
            fs::read_to_string(fixture.0.join("logs/domains/example.test_access.log")).unwrap(),
            "log contents\n"
        );
    }

    #[test]
    fn deletion_rejects_shared_or_mismatched_sections_offline() {
        let fixture = RenameFixture::new();
        let project = fixture.0.join("home/example.test");
        let ini = project.join(".osp/project.ini");
        for content in ["[example.test]\n[api.example.test]\n", "[other.test]\n", ""] {
            fs::write(&ini, content).unwrap();
            let preview = project_to_delete(&fixture.0, "example.test", project.to_str(), &[]).unwrap_err();
            assert_eq!(preview.code, "err.projectDeleteLayout");
            let error = delete_project_on_disk(&fixture.0, "example.test", None, None, &[]).unwrap_err();
            assert_eq!(error.code, "err.projectDeleteLayout");
            assert_eq!(fs::read_to_string(&ini).unwrap(), content);
        }
    }

    #[test]
    fn deletion_rejects_another_registered_domain_using_the_same_directory() {
        let fixture = RenameFixture::new();
        let project = fixture.0.join("home/example.test");
        let mut registered = crate::offline::scan_projects(&fixture.0);
        registered[0].domain = "EXAMPLE.TEST".into();
        project_to_delete(&fixture.0, "example.test", project.to_str(), &registered).unwrap();

        registered.push(Project {
            domain: "api.example.test".into(),
            path: external_path(&project).join(".osp").join("..").to_string_lossy().into_owned(),
            ..registered[0].clone()
        });
        let error = delete_project_on_disk(&fixture.0, "example.test", project.to_str(), None, &registered)
            .unwrap_err();
        assert_eq!(error.code, "err.projectDeleteLayout");
        assert_eq!(fs::read_to_string(project.join(".osp/project.ini")).unwrap(), SAMPLE);
    }

    #[test]
    fn deletion_checks_offline_base_dirs_even_for_projects_without_an_ini() {
        let fixture = RenameFixture::new();
        let project = fixture.0.join("home/standalone.test");
        fs::create_dir(&project).unwrap();
        let ini = fixture.0.join("home/example.test/.osp/project.ini");
        fs::write(&ini, format!("{SAMPLE}base_dir = {}\r\n", project.display())).unwrap();
        let error =
            delete_project_on_disk(&fixture.0, "standalone.test", project.to_str(), None, &[]).unwrap_err();
        assert_eq!(error.code, "err.projectDeleteLayout");
        assert!(project.is_dir());

        fs::write(&ini, SAMPLE).unwrap();
        delete_project_on_disk(&fixture.0, "standalone.test", project.to_str(), None, &[]).unwrap();
        assert!(!project.exists());
        assert_eq!(fs::read_to_string(ini).unwrap(), SAMPLE);
    }

    // Project deletion: the directory is wiped, a repeated call and a path escape are errors.
    #[test]
    fn delete_project_removes_directory_and_validates() {
        let root = std::env::temp_dir().join(format!("osp-ui-test-del-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        let project = root.join("home").join("gone.test");
        fs::create_dir_all(project.join(".osp")).unwrap();
        fs::write(project.join(".osp").join("project.ini"), "\u{feff}[gone.test]\r\n").unwrap();
        let custom = Some(root.to_string_lossy().into_owned());

        delete_project_fixture("gone.test".into(), custom.clone(), None).unwrap();
        assert!(!project.exists());

        let missing = delete_project_fixture("gone.test".into(), custom.clone(), None).unwrap_err();
        assert_eq!(missing.code, "err.projectNotFound");

        fs::create_dir_all(root.join("logs/domains")).unwrap();
        fs::write(root.join("logs/domains/gone.test_error.log"), "keep orphan log").unwrap();
        let missing = delete_project_fixture("gone.test".into(), custom.clone(), None).unwrap_err();
        assert_eq!(missing.code, "err.projectNotFound");
        assert!(root.join("logs/domains/gone.test_error.log").is_file());

        let traversal = delete_project_fixture("..\\evil".into(), custom, None).unwrap_err();
        assert_eq!(traversal.code, "err.invalidDomain");

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn deleting_project_removes_its_sqlite_files_without_a_database_choice() {
        for metadata in [None, Some(r#"{"engine":"sqlite","name":"database"}"#)] {
            let fixture = RenameFixture::new();
            let project = fixture.0.join("home/example.test");
            if let Some(metadata) = metadata {
                fs::write(project.join(".osp/database.json"), metadata).unwrap();
            }
            fs::create_dir(project.join("database")).unwrap();
            fs::write(project.join("database/database.sqlite"), "sqlite fixture").unwrap();
            fs::write(project.join("database/database.sqlite-wal"), "wal fixture").unwrap();

            assert!(project_database::server_for_deletion(&project).unwrap().is_none());
            let result = delete_project_on_disk(&fixture.0, "example.test", None, None, &[]).unwrap();

            assert!(!project.exists());
            assert!(result.cleanup_path.is_none());
            assert!(!fixture.0.join("backups").exists());
        }
    }

    #[test]
    #[cfg(windows)]
    fn failed_project_directory_deletion_preserves_logs() {
        use std::os::windows::fs::OpenOptionsExt;

        let fixture = RenameFixture::new();
        let project = fixture.0.join("home/example.test");
        let names = ["example.test_access.log", "example.test_error.log.1"];
        fixture.logs(&names);
        let _handle =
            fs::OpenOptions::new().read(true).share_mode(3).open(project.join("index.php")).unwrap();

        let error = delete_project_on_disk(&fixture.0, "example.test", None, None, &[]).unwrap_err();

        assert_eq!(error.code, "err.ioFailed");
        for name in names {
            assert_eq!(
                fs::read_to_string(fixture.0.join("logs/domains").join(name)).unwrap(),
                "log contents\n"
            );
        }
    }

    #[test]
    fn failed_server_database_deletion_restores_the_project_and_logs() {
        let fixture = RenameFixture::new();
        let project = fixture.0.join("home/example.test");
        let names = ["example.test_access.log", "example.test_error.log.1"];
        fixture.logs(&names);
        fs::write(
            project.join(".osp/database.json"),
            r#"{"engine":"MySQL-8.4","name":"example_db","username":"demo","created":true,"profile":"default"}"#,
        ).unwrap();
        let target =
            project_database::server_for_deletion(&project).unwrap().unwrap().deletion_target(&fixture.0);
        let changed = delete_project_on_disk(&fixture.0, "example.test", None, None, &[]).unwrap_err();
        assert_eq!(changed.code, "err.projectDeleteDatabaseChanged");

        let error = delete_project_on_disk(
            &fixture.0,
            "example.test",
            None,
            Some(ProjectDatabaseChoice { target, remove: true }),
            &[],
        )
        .unwrap_err();
        assert_eq!(error.code, "err.projectDatabaseDropStopped");
        assert!(project.join(".osp/project.ini").is_file());
        assert!(project.join(".osp/database.json").is_file());
        for name in names {
            assert_eq!(
                fs::read_to_string(fixture.0.join("logs/domains").join(name)).unwrap(),
                "log contents\n"
            );
        }

        let target =
            project_database::server_for_deletion(&project).unwrap().unwrap().deletion_target(&fixture.0);
        delete_project_on_disk(
            &fixture.0,
            "example.test",
            None,
            Some(ProjectDatabaseChoice { target, remove: false }),
            &[],
        )
        .unwrap();
        assert!(!project.exists());
        for name in names {
            assert!(!fixture.0.join("logs/domains").join(name).exists());
        }
    }

    #[test]
    fn deletion_rollback_preserves_a_recreated_log_and_its_original() {
        let fixture = RenameFixture::new();
        fixture.logs(&["example.test_access.log", "example.test_error.log"]);
        let project = fixture.0.join("home/example.test");
        let logs = fixture.0.join("logs/domains");
        let access = logs.join("example.test_access.log");
        let other = logs.join("example.test_error.log");

        let error = with_detached_directory(&fixture.0, &project, &[access.clone(), other.clone()], |_| {
            fs::write(&access, "new log\n")?;
            Err(CommandError::new("err.ioFailed"))
        })
        .unwrap_err();

        assert_eq!(error.code, "err.projectDeleteRecovery");
        assert!(project.join(".osp/project.ini").is_file());
        assert_eq!(fs::read_to_string(access).unwrap(), "new log\n");
        assert_eq!(fs::read_to_string(other).unwrap(), "log contents\n");
        let recovery = Path::new(&error.params["path"]);
        assert_eq!(
            fs::read_to_string(recovery.join("logs/example.test_access.log")).unwrap(),
            "log contents\n"
        );
    }
}
