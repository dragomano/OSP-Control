//! Project-scoped configuration files with optimistic concurrency and exact backups.

pub(crate) mod domains;
pub(crate) mod php_logs;

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;

use crate::{
    error::CommandError,
    panel_api::dat_field,
    paths::{external_path, normalize_project_domain, resolve_installation},
    project_diagnostics::{expand, field, globals},
};

pub(crate) const MAX_FILE: u64 = 1_048_576;
static SAVE_LOCK: Mutex<()> = Mutex::new(());
type Sections = BTreeMap<String, BTreeMap<String, String>>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectWorkspace {
    base_dir: String,
    content: Option<String>,
    files: Vec<String>,
    php_files: BTreeMap<String, Vec<String>>,
    application_files: Vec<String>,
    readme: Option<String>,
    installers: BTreeMap<String, String>,
    example_installer: Option<crate::example_install::View>,
    database: Option<WorkspaceDatabase>,
    site_url: Option<String>,
    node_starter_id: Option<String>,
    node_package_manager: Option<crate::node_package_manager::PackageManager>,
    has_package_json: bool,
    has_composer_json: bool,
    node_scripts: Vec<String>,
    node_default_package_manager: Option<crate::node_package_manager::PackageManager>,
}

#[derive(Debug, Serialize)]
struct WorkspaceDatabase {
    engine: String,
    name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectFileSave {
    content: String,
    backup_path: Option<String>,
}

fn invalid() -> CommandError {
    CommandError::new("err.projectWorkspaceInvalid")
}
fn conflict() -> CommandError {
    CommandError::new("err.projectWorkspaceConflict")
}

// Validate each existing component, including Windows junctions, before following it.
pub(crate) fn child(parent: &Path, name: &str) -> Result<PathBuf, CommandError> {
    let path = parent.join(name);
    if let Ok(meta) = fs::symlink_metadata(&path) {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(CommandError::new("err.accessDenied"));
            }
        }
        if meta.file_type().is_symlink() {
            return Err(CommandError::new("err.accessDenied"));
        }
        let canonical = fs::canonicalize(&path)?;
        if canonical.parent() != Some(fs::canonicalize(parent)?.as_path()) {
            return Err(CommandError::new("err.accessDenied"));
        }
        return Ok(canonical);
    }
    Ok(path)
}

pub(crate) fn read(path: &Path) -> Result<Option<String>, CommandError> {
    match fs::metadata(path) {
        Ok(meta) if !meta.is_file() || meta.len() > MAX_FILE => Err(invalid()),
        Ok(_) => Ok(Some(fs::read_to_string(path)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn name(value: &str) -> Result<String, CommandError> {
    let domain = normalize_project_domain(value)?;
    if domain == "auto" || domain == "localhost" {
        return Err(invalid());
    }
    Ok(domain)
}

fn value_text(value: &str) -> &str {
    let mut quote = None;
    let mut previous = None;
    for (index, ch) in value.char_indices() {
        if matches!(ch, '\'' | '"') && previous != Some('\\') {
            quote = if quote == Some(ch) { None } else { quote.or(Some(ch)) };
        }
        if quote.is_none() && matches!(ch, ';' | '#') && previous.is_none_or(char::is_whitespace) {
            return value[..index].trim();
        }
        previous = Some(ch);
    }
    value.trim()
}

pub(crate) fn parse(content: &str) -> Result<Sections, CommandError> {
    let mut sections = Sections::new();
    let mut current = None;
    for line in content.trim_start_matches('\u{feff}').lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with([';', '#']) {
            continue;
        }
        if line.starts_with('[') {
            let end = line.find(']').ok_or_else(invalid)?;
            let suffix = line[end + 1..].trim();
            if !suffix.is_empty() && !suffix.starts_with([';', '#']) {
                return Err(invalid());
            }
            let section = name(line[1..end].trim())?;
            if sections.insert(section.clone(), BTreeMap::new()).is_some() {
                return Err(invalid());
            }
            current = Some(section);
        } else {
            let (key, value) = line.split_once('=').ok_or_else(invalid)?;
            let key = key.trim().to_ascii_lowercase();
            if key.is_empty() || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
                return Err(invalid());
            }
            let section = sections.get_mut(current.as_ref().ok_or_else(invalid)?).ok_or_else(invalid)?;
            if section.insert(key, value_text(value).into()).is_some() {
                return Err(invalid());
            }
        }
    }
    if sections.len() > 128 {
        return Err(invalid());
    }
    Ok(sections)
}

pub(crate) fn base(root: &Path, domain: &str, base_dir: &str) -> Result<PathBuf, CommandError> {
    let domain = name(domain)?;
    let dir = home_project_dir(root, base_dir)?;
    if let Some(sections) = sections_if_present(&dir)? {
        if !sections.contains_key(&domain) {
            return Err(invalid());
        }
    } else {
        let folder = dir.file_name().and_then(|s| s.to_str()).ok_or_else(invalid)?;
        if name(folder)? != domain {
            return Err(invalid());
        }
    }
    Ok(dir)
}

pub(crate) fn home_project_dir(root: &Path, base_dir: &str) -> Result<PathBuf, CommandError> {
    let home = child(root, "home")?;
    let expected = fs::canonicalize(base_dir)?;
    // Projects may share a folder, but configuration is always owned by one direct home child.
    if expected.parent() != Some(home.as_path()) {
        return Err(CommandError::new("err.accessDenied"));
    }
    let folder = expected.file_name().and_then(|s| s.to_str()).ok_or_else(invalid)?;
    let dir = child(&home, folder)?;
    if dir != expected || !dir.is_dir() {
        return Err(CommandError::new("err.accessDenied"));
    }
    Ok(dir)
}

pub(crate) fn sections_at(dir: &Path) -> Result<Sections, CommandError> {
    Ok(sections_if_present(dir)?.unwrap_or_default())
}

pub(crate) fn sections_if_present(dir: &Path) -> Result<Option<Sections>, CommandError> {
    let osp = child(dir, ".osp")?;
    let ini = if osp.exists() { child(&osp, "project.ini")? } else { osp.join("project.ini") };
    read(&ini)?.map(|c| parse(&c)).transpose()
}

fn configuration_directories(dir: &Path) -> Result<BTreeSet<String>, CommandError> {
    let mut directories = BTreeSet::from([String::new(), "public".into()]);
    for values in sections_at(dir)?.values() {
        for key in ["project_root", "web_root"] {
            let Some(value) = values.get(key) else { continue };
            let value = value.replace('\\', "/");
            let relative = if value == "{base_dir}" {
                ""
            } else if let Some(relative) = value.strip_prefix("{base_dir}/") {
                relative.trim_end_matches('/')
            } else {
                continue;
            };
            if relative.is_empty()
                || relative.split('/').all(|part| {
                    !part.is_empty() && part != "." && part != ".." && !part.contains([':', '{', '}'])
                })
            {
                directories.insert(relative.into());
            }
        }
    }
    Ok(directories)
}

fn is_public_directory(dir: &Path, path: &Path) -> bool {
    path.strip_prefix(dir).is_ok_and(|relative| {
        !relative.components().next().is_some_and(|part| part.as_os_str().eq_ignore_ascii_case(".osp"))
    })
}

fn php_roots(root: &Path, dir: &Path, domain: &str, sections: &Sections) -> BTreeMap<String, PathBuf> {
    let global = globals(root);
    let defaults = global.as_ref().and_then(|json| dat_field(json, "projects"));
    let empty = BTreeMap::new();
    let domains = sections.iter().map(|(domain, settings)| (domain.as_str(), settings));
    let implicit_domain = std::iter::once((domain, &empty)).filter(|_| sections.is_empty());
    domains
        .chain(implicit_domain)
        .filter_map(|(domain, settings)| {
            let is_set = |value: &str| !value.is_empty() && !value.eq_ignore_ascii_case("auto");
            let setting = |key, fallback: &str| {
                let default = field(defaults, key);
                settings
                    .get(key)
                    .filter(|value| is_set(value))
                    .cloned()
                    .unwrap_or_else(|| if is_set(&default) { default } else { fallback.into() })
            };
            let project = expand(&setting("project_root", "{base_dir}"), root, dir, domain, "{base_dir}");
            let web = setting("web_root", "{project_root}");
            let project = project.as_deref().or_else(|| (!web.contains("{project_root}")).then_some(""))?;
            let expanded = expand(&web, root, dir, domain, project)?;
            let path = configured_directory(dir, dir, &expanded)?;
            (path.is_dir() && is_public_directory(dir, &path)).then(|| (domain.to_owned(), path))
        })
        .collect()
}

fn php_files(dir: &Path, web: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let mut directories = vec![web.to_path_buf()];
    while let Some(directory) = directories.pop() {
        if child(&directory, ".user.ini")
            .is_ok_and(|path| path.is_file() || (directory == web && !path.exists()))
        {
            let relative = directory.strip_prefix(dir).expect("public directories are within the project");
            files.push(configuration_file(&relative.to_string_lossy().replace('\\', "/"), ".user.ini"));
        }
        let Ok(entries) = fs::read_dir(&directory) else { continue };
        directories.extend(entries.flatten().filter_map(|entry| {
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let path = child(&directory, entry.file_name().to_str()?).ok()?;
            is_public_directory(dir, &path).then_some(path)
        }));
    }
    files.sort_unstable_by(|a, b| a.matches('/').count().cmp(&b.matches('/').count()).then_with(|| a.cmp(b)));
    files
}

fn php_file_path(root: &Path, dir: &Path, domain: &str, directory: &str) -> Result<PathBuf, CommandError> {
    let denied = || CommandError::new("err.accessDenied");
    if directory.contains('\\')
        || (!directory.is_empty()
            && directory
                .split('/')
                .any(|part| matches!(part, "" | "." | "..") || part.contains([':', '{', '}'])))
    {
        return Err(denied());
    }
    let path = application_path(dir, directory)?;
    if !path.is_dir() || !is_public_directory(dir, &path) {
        return Err(denied());
    }
    let file = child(&path, ".user.ini")?;
    let roots = php_roots(root, dir, &name(domain)?, &sections_at(dir)?);
    if roots.values().any(|web| path.starts_with(web) && (file.is_file() || (&path == web && !file.exists())))
    {
        Ok(file)
    } else {
        Err(denied())
    }
}

fn configuration_file(directory: &str, file: &str) -> String {
    if directory.is_empty() { file.into() } else { format!("{directory}/{file}") }
}

fn is_environment_file(filename: &str) -> bool {
    filename == ".env"
        || filename.strip_prefix(".env.").is_some_and(|suffix| {
            let environment = suffix.strip_suffix(".local").unwrap_or(suffix);
            !environment.is_empty()
                && environment.chars().all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-'))
        })
}

// Include the conventional environment files and any paths declared by a starter.
fn application_file_names() -> BTreeSet<String> {
    let mut names = BTreeSet::from([".env".into(), ".env.example".into()]);
    for doc in crate::project_starters::available_documents() {
        names.extend(doc.manifest.application_files);
    }
    names
}

// Candidate project readme paths: the conventional README.md plus each starter's
// declared readmePath, so a new starter's readme needs no engine changes either.
fn readme_candidates() -> BTreeSet<String> {
    let mut candidates = BTreeSet::new();
    candidates.insert("README.md".into());
    for doc in crate::project_starters::available_documents() {
        if let Some(readme) = doc.manifest.readme_path {
            candidates.insert(readme);
        }
    }
    candidates
}

fn application_paths(dir: &Path, directories: &BTreeSet<String>) -> BTreeSet<String> {
    let names = application_file_names();
    let mut paths: BTreeSet<_> = directories
        .iter()
        .flat_map(|directory| names.iter().map(move |file| configuration_file(directory, file)))
        .collect();
    if let Some((_, tools)) = crate::project_tasks::node_tools_for_project(dir) {
        paths.extend(tools.config_files);
    }
    paths
}

fn application_file_order(file: &str) -> (&str, u8, &str) {
    let (directory, filename) = file.rsplit_once('/').unwrap_or(("", file));
    let priority = match filename {
        ".env" => 0,
        ".env.example" => 1,
        ".env.local" => 2,
        _ => 3,
    };
    (directory, priority, filename)
}

fn existing_application_files(dir: &Path, directories: &BTreeSet<String>) -> Vec<String> {
    let mut candidates = application_paths(dir, directories);
    for directory in directories {
        let Ok(path) = application_path(dir, directory) else { continue };
        let Ok(entries) = fs::read_dir(path) else { continue };
        candidates.extend(entries.flatten().filter_map(|entry| {
            let filename = entry.file_name().into_string().ok()?;
            is_environment_file(&filename).then(|| configuration_file(directory, &filename))
        }));
    }
    let mut files: Vec<_> = candidates
        .into_iter()
        .filter(|file| {
            file.rsplit('/').next() != Some(".htaccess")
                && application_path(dir, file).is_ok_and(|path| path.is_file())
        })
        .collect();
    files.sort_unstable_by(|a, b| application_file_order(a).cmp(&application_file_order(b)));
    files
}

fn application_path(dir: &Path, file: &str) -> Result<PathBuf, CommandError> {
    let mut path = dir.to_path_buf();
    if file.is_empty() {
        return Ok(path);
    }
    for part in file.split('/') {
        path = child(&path, part)?;
    }
    Ok(path)
}

pub(crate) fn configured_directory(base: &Path, project: &Path, value: &str) -> Option<PathBuf> {
    let value = value.replace('\\', "/");
    for (variable, directory) in [("{base_dir}", base), ("{project_root}", project)] {
        if value == variable {
            return Some(directory.to_path_buf());
        }
        if let Some(relative) = value.strip_prefix(variable).and_then(|rest| rest.strip_prefix('/')) {
            return local_directory(directory, Path::new(relative));
        }
    }
    let path = Path::new(&value);
    if path.is_absolute() {
        let canonical_base = external_path(base);
        let mut components = path.components();
        for expected in canonical_base.components() {
            let actual = components.next()?;
            if !actual.as_os_str().eq_ignore_ascii_case(expected.as_os_str()) {
                return None;
            }
        }
        return local_directory(base, components.as_path());
    }
    local_directory(base, path)
}

fn local_directory(base: &Path, relative: &Path) -> Option<PathBuf> {
    let mut directory = base.to_path_buf();
    for part in relative.components() {
        let Component::Normal(part) = part else { return None };
        let part = part.to_str().filter(|part| !part.contains([':', '{', '}']))?;
        directory = child(&directory, part).ok()?;
    }
    Some(directory)
}

pub(crate) fn manifest_directory(
    root: &Path,
    base: &Path,
    settings: Option<&BTreeMap<String, String>>,
    filename: &str,
) -> Option<PathBuf> {
    let defaults = child(root, "system")
        .and_then(|system| child(&system, "program.dat"))
        .ok()
        .and_then(|file| read(&file).ok().flatten())
        .and_then(|data| crate::panel_api::parse_osp_json(&data));
    let setting = |key| {
        settings
            .and_then(|settings| settings.get(key))
            .filter(|value| !matches!(value.as_str(), "" | "auto"))
            .cloned()
            .or_else(|| {
                let defaults = crate::panel_api::dat_field(defaults.as_ref()?, "projects")?;
                let value = crate::panel_api::dat_string_value(crate::panel_api::dat_field(defaults, key)?);
                (!matches!(value.as_str(), "" | "auto")).then_some(value)
            })
            .map(|value| value.replace("{root_dir}", &external_path(root).to_string_lossy()))
    };
    let has_manifest = |dir: &Path| child(dir, filename).is_ok_and(|path| path.is_file());
    let project = setting("project_root").and_then(|value| configured_directory(base, base, &value));
    if let Some(dir) = project.as_ref().filter(|dir| has_manifest(dir)) {
        return Some(dir.clone());
    }
    if has_manifest(base) {
        return Some(base.to_path_buf());
    }
    let web = setting("web_root")
        .and_then(|value| configured_directory(base, project.as_deref().unwrap_or(base), &value));
    if let Some(dir) = web
        .as_deref()
        .into_iter()
        .flat_map(Path::ancestors)
        .take_while(|dir| *dir != base)
        .find(|dir| has_manifest(dir))
    {
        return Some(dir.to_path_buf());
    }
    // A single immediate application folder is also common with a separate .osp folder.
    // Do not pick a manifest from dependencies or guess among sibling applications.
    let mut candidates = fs::read_dir(project.as_deref().filter(|dir| dir.is_dir()).unwrap_or(base))
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            if name.starts_with('.')
                || ["node_modules", "vendor", "build", "dist"]
                    .iter()
                    .any(|skip| name.eq_ignore_ascii_case(skip))
                || !entry.file_type().ok()?.is_dir()
            {
                return None;
            }
            child(entry.path().parent()?, name).ok().filter(|dir| has_manifest(dir))
        });
    let only = candidates.next()?;
    candidates.next().is_none().then_some(only)
}

fn file_path(
    root: &Path,
    dir: &Path,
    domain: &str,
    file: &str,
    create: bool,
) -> Result<PathBuf, CommandError> {
    let (directory, filename) = file.rsplit_once('/').unwrap_or(("", file));
    if filename == ".user.ini" {
        if file.starts_with('/') {
            return Err(CommandError::new("err.accessDenied"));
        }
        return php_file_path(root, dir, domain, directory);
    }
    let directories = configuration_directories(dir)?;
    let managed_directory = !file.starts_with('/') && directories.contains(directory);
    if filename == ".htaccess" {
        if !managed_directory {
            return Err(CommandError::new("err.accessDenied"));
        }
        let path = application_path(dir, file)?;
        return if path.is_file() { Ok(path) } else { Err(conflict()) };
    }
    let environment_file = is_environment_file(filename);
    if (environment_file && managed_directory) || application_paths(dir, &directories).contains(file) {
        let path = application_path(dir, file)?;
        if (create || (environment_file && filename != ".env")) && !path.is_file() {
            // A missing .env can be created next to its template. Other files must exist.
            if filename != ".env" || !child(path.parent().ok_or_else(invalid)?, ".env.example")?.is_file() {
                return Err(conflict());
            }
        }
        return Ok(path);
    }
    let fixed = ["project.ini", "env.ini", "menu.ini", "tasks.ini"];
    let mut osp = child(dir, ".osp")?;
    if !osp.exists() && create {
        fs::create_dir(&osp)?;
        osp = child(dir, ".osp")?;
    }
    if fixed.contains(&file) {
        return if osp.exists() { child(&osp, file) } else { Ok(osp.join(file)) };
    }
    let parts: Vec<_> = file.split('/').collect();
    if parts.len() != 2 || !["apache", "nginx", "caddy"].contains(&parts[0]) {
        return Err(CommandError::new("err.accessDenied"));
    }
    let target = parts[1].strip_suffix(".conf").ok_or_else(invalid)?;
    if name(target)? != target || (target != name(domain)? && !sections_at(dir)?.contains_key(target)) {
        return Err(invalid());
    }
    let mut parent = child(&osp, parts[0])?;
    if !parent.exists() && create {
        fs::create_dir(&parent)?;
        parent = child(&osp, parts[0])?;
    }
    if parent.exists() { child(&parent, parts[1]) } else { Ok(parent.join(parts[1])) }
}

fn workspace(root: &Path, domain: &str, base_dir: &str) -> Result<ProjectWorkspace, CommandError> {
    let dir = base(root, domain, base_dir)?;
    let domain = name(domain)?;
    let content = read(&file_path(root, &dir, &domain, "project.ini", false)?)?;
    let sections = content.as_ref().map(|c| parse(c)).transpose()?.unwrap_or_default();
    let mut domains: Vec<_> = sections.keys().cloned().collect();
    if domains.is_empty() {
        domains.push(domain.clone());
    }
    let mut files = vec!["project.ini".into(), "env.ini".into(), "menu.ini".into(), "tasks.ini".into()];
    let mut php_by_root = BTreeMap::new();
    let php_files: BTreeMap<_, _> = php_roots(root, &dir, &domain, &sections)
        .into_iter()
        .map(|(domain, web)| {
            let files = php_by_root.entry(web.clone()).or_insert_with(|| php_files(&dir, &web));
            (domain, files.clone())
        })
        .collect();
    files.extend(php_files.get(&domain).into_iter().flatten().cloned());
    let directories = configuration_directories(&dir)?;
    files.extend(
        directories
            .iter()
            .map(|directory| configuration_file(directory, ".htaccess"))
            .filter(|file| application_path(&dir, file).is_ok_and(|path| path.is_file())),
    );
    for domain in domains {
        for engine in ["nginx", "apache", "caddy"] {
            files.push(format!("{engine}/{domain}.conf"));
        }
    }
    let application = existing_application_files(&dir, &directories);
    files.extend(application.iter().cloned());
    // Installers are declared by starter packages; markers hold their readiness.
    let mut has_setup = false;
    let installers = crate::project_starters::available_documents()
        .filter_map(|document| {
            let install = document.manifest.install?;
            let state = crate::starter_install::state(&dir, &document.manifest.id)?;
            has_setup |= install.setup.is_some();
            Some((document.manifest.id, state))
        })
        .collect();
    let example_installer = crate::example_install::view(&dir);
    let database = (has_setup || example_installer.is_some())
        .then(|| crate::project_database::read(&dir).ok().flatten())
        .flatten()
        .filter(|database| database.engine != "none")
        .map(|database| WorkspaceDatabase { engine: database.engine, name: database.name });
    let settings = sections.get(&domain);
    let node_dir = manifest_directory(root, &dir, settings, "package.json");
    let site_url = sections
        .get(&domain)
        .and_then(|values| crate::composer_installer::site_url(root, &domain, values).ok());
    Ok(ProjectWorkspace {
        base_dir: external_path(&dir).to_string_lossy().into_owned(),
        content,
        files,
        php_files,
        application_files: application,
        readme: readme_candidates()
            .into_iter()
            .find(|file| application_path(&dir, file).is_ok_and(|path| path.is_file())),
        installers,
        example_installer,
        database,
        site_url,
        node_starter_id: node_dir
            .as_deref()
            .and_then(crate::project_tasks::node_tools_for_project)
            .map(|(id, _)| id),
        node_package_manager: crate::node_package_manager::preference(&dir).ok().flatten(),
        has_package_json: node_dir.is_some(),
        has_composer_json: manifest_directory(root, &dir, settings, "composer.json").is_some(),
        node_scripts: node_dir
            .as_deref()
            .map(crate::node_package_manager::project_scripts)
            .unwrap_or_default(),
        node_default_package_manager: node_dir
            .as_deref()
            .and_then(|dir| crate::node_package_manager::for_dependencies(dir).ok().flatten()),
    })
}

fn validate(root: &Path, dir: &Path, old: &str, next: &str) -> Result<(), CommandError> {
    use domains::aliases;

    let before = parse(old)?;
    let after = parse(next)?;
    if after.is_empty() {
        return Err(invalid());
    }
    let mut added = BTreeSet::new();
    let mut node_engines = None;
    for (domain, fields) in &after {
        if !before.contains_key(domain) {
            added.insert(domain.clone());
        }
        let old_fields = before.get(domain);
        for (key, value) in fields {
            if old_fields.and_then(|f| f.get(key)) == Some(value) {
                continue;
            }
            if value.chars().any(|c| c.is_control()) {
                return Err(invalid());
            }
            match key.as_str() {
                "http_port" | "https_port" | "backend_port" if !value.is_empty() && value != "auto" => {
                    if value.parse::<u16>().ok().filter(|p| *p > 0).is_none() {
                        return Err(invalid());
                    }
                }
                "tls_enabled" | "project_enabled" | "primary_domain" | "backend_enabled"
                | "http2_enabled" => {
                    if !["", "auto", "on", "off"].contains(&value.as_str()) {
                        return Err(invalid());
                    }
                }
                "node_engine" if !value.is_empty() && value != "auto" => {
                    let installed = node_engines.get_or_insert_with(|| crate::projects::node_options(root).1);
                    if !installed.contains(value) {
                        return Err(invalid());
                    }
                }
                "http_engine" | "php_engine" if !value.is_empty() && value != "auto" => {
                    let category_matches = match key.as_str() {
                        "http_engine" => ["Apache", "Nginx", "Caddy"].contains(&value.as_str()),
                        "php_engine" => value.starts_with("PHP-"),
                        _ => false,
                    };
                    if !category_matches
                        || !crate::paths::is_valid_module_name(value)
                        || !root.join("modules").join(value).is_dir()
                    {
                        return Err(invalid());
                    }
                }
                "server_aliases" => {
                    let previous = old_fields.map(|f| aliases(domain, f)).unwrap_or_default();
                    for alias in aliases(domain, fields) {
                        let plain = alias.strip_prefix("*.").unwrap_or(&alias);
                        if plain.parse::<std::net::IpAddr>().is_err() && name(plain).is_err() {
                            return Err(invalid());
                        }
                        if !previous.contains(&alias) {
                            added.insert(alias);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    if !added.is_empty() {
        let home = child(root, "home")?;
        domains::check_disk(&home, Some(dir), &added)?;
    }
    let mut owned = BTreeSet::new();
    for (domain, fields) in &after {
        if !owned.insert(domain.clone()) {
            return Err(invalid());
        }
        for alias in aliases(domain, fields) {
            if !owned.insert(alias) {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

fn ensure_dir(parent: &Path, name: &str) -> Result<PathBuf, CommandError> {
    let path = child(parent, name)?;
    if !path.exists() {
        fs::create_dir(&path)?;
    }
    let path = child(parent, name)?;
    if !path.is_dir() {
        return Err(CommandError::new("err.accessDenied"));
    }
    Ok(path)
}

// Publish without replacing a file created by another process.
pub(crate) fn publish_new_file(source: &Path, target: &Path) -> Result<(), CommandError> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            Win32::{
                Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS},
                Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW},
            },
            core::{HRESULT, PCWSTR},
        };
        let source: Vec<_> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let target: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe { MoveFileExW(PCWSTR(source.as_ptr()), PCWSTR(target.as_ptr()), MOVEFILE_WRITE_THROUGH) }
            .map_err(|error| {
                if [ERROR_FILE_EXISTS, ERROR_ALREADY_EXISTS]
                    .iter()
                    .any(|code| error.code() == HRESULT::from_win32(code.0))
                {
                    conflict()
                } else {
                    CommandError::new("err.ioFailed").with("detail", error.to_string())
                }
            })?;
    }
    #[cfg(not(windows))]
    fs::hard_link(source, target).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists { conflict() } else { error.into() }
    })?;
    Ok(())
}

pub(crate) fn save(
    root: &Path,
    domain: &str,
    base_dir: &str,
    file: &str,
    original: Option<&str>,
    content: &str,
) -> Result<ProjectFileSave, CommandError> {
    let _lock = SAVE_LOCK.lock().map_err(|_| conflict())?;
    let filename = file.rsplit('/').next().unwrap_or(file);
    if filename == ".env.example" {
        return Err(CommandError::new("err.accessDenied"));
    }
    let creating_env = filename == ".env" && original.is_none();
    if content.len() as u64 > MAX_FILE || content.contains('\0') {
        return Err(invalid());
    }
    let dir = base(root, domain, base_dir)?;
    let path = file_path(root, &dir, domain, file, false)?;
    if read(&path)?.as_deref() != original {
        return Err(conflict());
    }
    if original == Some(content) {
        return Ok(ProjectFileSave { content: content.into(), backup_path: None });
    }
    let mut next = if creating_env { content.into() } else { content.replace("\r\n", "\n") };
    if original.is_some_and(|s| s.contains("\r\n")) {
        next = next.replace('\n', "\r\n");
    }
    if original.is_some_and(|s| s.starts_with('\u{feff}')) && !next.starts_with('\u{feff}') {
        next.insert(0, '\u{feff}');
    }
    if next.len() as u64 > MAX_FILE {
        return Err(invalid());
    }
    if file == "project.ini" {
        validate(root, &dir, original.unwrap_or(""), &next)?;
        if !parse(&next)?.contains_key(&name(domain)?) {
            return Err(invalid());
        }
    }
    if original == Some(next.as_str()) {
        return Ok(ProjectFileSave { content: next, backup_path: None });
    }
    let path = file_path(root, &dir, domain, file, true)?;
    let stamp = format!(
        "{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos()
    );
    let backups = ensure_dir(&ensure_dir(&ensure_dir(root, "backups")?, "project-settings")?, &stamp)?;
    let backup = if let Some(original) = original {
        let backup = backups.join("original.bak");
        let mut out = fs::OpenOptions::new().write(true).create_new(true).open(&backup)?;
        out.write_all(original.as_bytes())?;
        out.sync_all()?;
        Some(external_path(&backup).to_string_lossy().into_owned())
    } else {
        None
    };
    fs::write(backups.join("source.txt"), format!("{}\n{file}\n", external_path(&dir).display()))?;
    let temporary = path.parent().ok_or_else(invalid)?.join(format!(".project-settings-{stamp}.tmp"));
    let result = (|| -> Result<(), CommandError> {
        let mut out = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        out.write_all(next.as_bytes())?;
        out.sync_all()?;
        drop(out);
        if base(root, domain, base_dir)? != dir
            || file_path(root, &dir, domain, file, false)? != path
            || read(&path)?.as_deref() != original
        {
            return Err(conflict());
        }
        if creating_env {
            publish_new_file(&temporary, &path)?;
        } else {
            fs::rename(&temporary, &path)?;
        }
        Ok(())
    })();
    if result.is_err() || (creating_env && cfg!(not(windows))) {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    Ok(ProjectFileSave { content: next, backup_path: backup })
}

#[tauri::command]
pub fn read_project_workspace(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
) -> Result<ProjectWorkspace, CommandError> {
    workspace(&fs::canonicalize(resolve_installation(custom_path.as_deref())?)?, &domain, &base_dir)
}

fn project_menu_document(content: Option<&str>) -> Result<crate::menu::MenuDocument, CommandError> {
    let mut document = crate::menu::document(content.unwrap_or(""))?;
    // A missing file and an externally created empty file must have different revisions.
    document.revision =
        format!("{}:{}", if content.is_some() { "file" } else { "missing" }, document.revision);
    Ok(document)
}

fn read_menu(root: &Path, domain: &str, base_dir: &str) -> Result<crate::menu::MenuDocument, CommandError> {
    let dir = base(root, domain, base_dir)?;
    project_menu_document(read(&file_path(root, &dir, domain, "menu.ini", false)?)?.as_deref())
}

fn write_menu(
    root: &Path,
    domain: &str,
    base_dir: &str,
    items: &[crate::menu::MenuItem],
    expected_revision: &str,
) -> Result<crate::menu::MenuSaveResult, CommandError> {
    let dir = base(root, domain, base_dir)?;
    let original = read(&file_path(root, &dir, domain, "menu.ini", false)?)?;
    if project_menu_document(original.as_deref())?.revision != expected_revision {
        return Err(conflict());
    }
    let content = crate::menu::render(original.as_deref().unwrap_or(""), items)?;
    let saved = save(root, domain, base_dir, "menu.ini", original.as_deref(), &content)?;
    Ok(crate::menu::MenuSaveResult {
        document: project_menu_document(Some(&saved.content))?,
        backup_path: saved.backup_path,
    })
}

#[tauri::command]
pub fn read_project_menu(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
) -> Result<crate::menu::MenuDocument, CommandError> {
    read_menu(&fs::canonicalize(resolve_installation(custom_path.as_deref())?)?, &domain, &base_dir)
}

#[tauri::command]
pub fn write_project_menu(
    domain: String,
    base_dir: String,
    items: Vec<crate::menu::MenuItem>,
    expected_revision: String,
    custom_path: Option<String>,
) -> Result<crate::menu::MenuSaveResult, CommandError> {
    write_menu(
        &fs::canonicalize(resolve_installation(custom_path.as_deref())?)?,
        &domain,
        &base_dir,
        &items,
        &expected_revision,
    )
}

#[tauri::command]
pub fn read_project_file(
    domain: String,
    base_dir: String,
    file: String,
    custom_path: Option<String>,
) -> Result<Option<String>, CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    read(&file_path(&root, &base(&root, &domain, &base_dir)?, &domain, &file, false)?)
}

#[tauri::command]
pub fn save_project_file(
    domain: String,
    base_dir: String,
    file: String,
    original: Option<String>,
    content: String,
    custom_path: Option<String>,
) -> Result<ProjectFileSave, CommandError> {
    save(
        &fs::canonicalize(resolve_installation(custom_path.as_deref())?)?,
        &domain,
        &base_dir,
        &file,
        original.as_deref(),
        &content,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "osp-workspace-{}-{}",
                std::process::id(),
                SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
            ));
            fs::create_dir_all(root.join("home/shared/.osp")).unwrap();
            fs::create_dir_all(root.join("modules/Nginx")).unwrap();
            fs::write(root.join("home/shared/.osp/project.ini"), "\u{feff}; Keep\r\n[shop.test]\r\nhttp_engine = Nginx\r\nweb_root = {base_dir}\\public\r\n\r\n[api.shop.test]\r\nweb_root = {base_dir}\\api\r\n").unwrap();
            Self(fs::canonicalize(root).unwrap())
        }
        fn dir(&self) -> String {
            self.0.join("home/shared").to_string_lossy().into_owned()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    #[ignore = "Requires OSP_CONTROL_PROJECT_SAMPLE; reads the installed sample without writing"]
    fn installed_project_sample_is_readable() {
        let sample = PathBuf::from(std::env::var("OSP_CONTROL_PROJECT_SAMPLE").unwrap());
        let sample = fs::canonicalize(sample).unwrap();
        let root = sample.parent().unwrap().parent().unwrap();
        let content = fs::read_to_string(sample.join(".osp/project.ini")).unwrap();
        let domains = parse(&content).unwrap();
        assert!(domains.len() > 1);
        let original_menu = fs::read_to_string(sample.join(".osp/menu.ini")).unwrap();
        for domain in domains.keys() {
            let doc = workspace(root, domain, sample.to_str().unwrap()).unwrap();
            assert!(doc.files.contains(&format!("caddy/{domain}.conf")));
            assert!(doc.files.contains(&format!("nginx/{domain}.conf")));
            assert!(doc.files.contains(&format!("apache/{domain}.conf")));
            let menu = read_menu(root, domain, sample.to_str().unwrap()).unwrap();
            assert!(!menu.items.is_empty());
            assert_eq!(crate::menu::render(&original_menu, &menu.items).unwrap(), original_menu);
        }
    }
    #[test]
    fn shared_domains_use_the_base_directory_and_all_three_config_languages() {
        let f = Fixture::new();
        let doc = workspace(&f.0, "api.shop.test", &f.dir()).unwrap();
        assert!(doc.files.contains(&"caddy/api.shop.test.conf".into()));
        assert!(doc.files.contains(&"nginx/shop.test.conf".into()));
        assert!(base(&f.0, "unknown.test", &f.dir()).is_err());
        assert!(base(&f.0, "shop.test", f.0.to_str().unwrap()).is_err());
        assert!(
            file_path(&f.0, &PathBuf::from(f.dir()), "shop.test", "../../system/program.dat", false).is_err()
        );
        assert!(
            file_path(&f.0, &PathBuf::from(f.dir()), "shop.test", "nginx/unknown.test.conf", false).is_err()
        );
    }

    #[test]
    fn reads_package_and_composer_manifests_from_configured_application_directories() {
        let f = Fixture::new();
        let dir = fs::canonicalize(f.dir()).unwrap();
        fs::create_dir_all(dir.join("checkout/client")).unwrap();
        fs::create_dir_all(dir.join("checkout/site/public")).unwrap();
        fs::create_dir_all(dir.join("vendor/example")).unwrap();
        fs::write(
            dir.join(".osp/project.ini"),
            "[shop.test]\nproject_root={base_dir}\\checkout\\client\nweb_root={base_dir}\\checkout\\site\\public\n[api.shop.test]\n",
        )
        .unwrap();
        fs::write(
            dir.join("checkout/client/package.json"),
            r#"{"scripts":{"build":"node build.js","lint":"node lint.js"}}"#,
        )
        .unwrap();
        fs::write(dir.join("checkout/site/composer.json"), "{}").unwrap();
        fs::write(dir.join("vendor/example/composer.json"), "{}").unwrap();

        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert!(doc.has_composer_json);
        assert!(doc.has_package_json);
        assert_eq!(doc.node_scripts, ["build", "lint"]);
        let other = workspace(&f.0, "api.shop.test", &f.dir()).unwrap();
        assert!(!other.has_composer_json);
        assert!(!other.has_package_json);
    }

    #[test]
    fn overview_readme_requires_an_existing_file_and_prefers_starter_instructions() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        assert!(workspace(&f.0, "shop.test", &f.dir()).unwrap().readme.is_none());
        fs::create_dir(dir.join("README.md")).unwrap();
        assert!(workspace(&f.0, "shop.test", &f.dir()).unwrap().readme.is_none());
        fs::remove_dir(dir.join("README.md")).unwrap();
        fs::write(dir.join("README.md"), "# Project").unwrap();
        assert_eq!(workspace(&f.0, "shop.test", &f.dir()).unwrap().readme.as_deref(), Some("README.md"));
        for file in [".osp/laravel-readme.md", ".osp/wordpress-readme.md"] {
            fs::write(dir.join(file), "# Starter instructions").unwrap();
            assert_eq!(workspace(&f.0, "shop.test", &f.dir()).unwrap().readme.as_deref(), Some(file));
            assert!(file_path(&f.0, &dir, "shop.test", file, true).is_err());
            fs::remove_file(dir.join(file)).unwrap();
        }
        fs::remove_file(dir.join("README.md")).unwrap();
        assert!(workspace(&f.0, "shop.test", &f.dir()).unwrap().readme.is_none());
    }

    #[test]
    fn application_configuration_is_discovered_backed_up_and_checked_for_conflicts() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        fs::create_dir_all(dir.join("public")).unwrap();
        fs::create_dir_all(dir.join("api")).unwrap();
        for file in [".env", "public/wp-config.php", "api/.env", "public/Settings.php"] {
            fs::write(dir.join(file), "original\r\n").unwrap();
        }
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        for file in [".env", "public/wp-config.php", "api/.env", "public/Settings.php"] {
            assert!(doc.files.contains(&file.into()));
            let result = save(&f.0, "shop.test", &f.dir(), file, Some("original\r\n"), "updated\n").unwrap();
            assert_eq!(fs::read_to_string(dir.join(file)).unwrap(), "updated\r\n");
            assert_eq!(fs::read_to_string(result.backup_path.unwrap()).unwrap(), "original\r\n");
            assert_eq!(
                save(&f.0, "shop.test", &f.dir(), file, Some("original\r\n"), "stale\n").unwrap_err().code,
                "err.projectWorkspaceConflict"
            );
        }
        assert!(!doc.files.contains(&"wp-config.php".into()));
        assert!(save(&f.0, "shop.test", &f.dir(), "wp-config.php", None, "new").is_err());
        for file in ["../.env", "public/../.env", "other/.env", "public/index.php"] {
            assert!(file_path(&f.0, &dir, "shop.test", file, false).is_err());
        }
    }

    #[test]
    fn vitepress_config_is_listed_and_saved_with_an_exact_backup() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        let config = ".vitepress/config.ts";
        let original = "export default { outDir: 'public' };\r\n";
        let edited = "export default { outDir: 'public', title: 'Example' };\n";
        fs::create_dir(dir.join(".vitepress")).unwrap();
        fs::write(dir.join(config), original).unwrap();
        fs::write(dir.join(".vitepress/internal.ts"), "export {};\n").unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"devDependencies":{"vitepress":"2.0.0-alpha.21"},"scripts":{"build":"vitepress build","dev":"vitepress dev"}}"#,
        )
        .unwrap();
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert_eq!(doc.application_files, [config]);
        assert_eq!(
            read(&file_path(&f.0, &dir, "shop.test", config, false).unwrap()).unwrap().as_deref(),
            Some(original)
        );
        let result = save(&f.0, "shop.test", &f.dir(), config, Some(original), edited).unwrap();
        assert_eq!(fs::read_to_string(dir.join(config)).unwrap(), edited.replace('\n', "\r\n"));
        assert_eq!(fs::read_to_string(result.backup_path.unwrap()).unwrap(), original);
        assert!(file_path(&f.0, &dir, "shop.test", ".vitepress/internal.ts", false).is_err());
    }

    #[test]
    fn application_files_follow_configured_roots_inside_the_project_only() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        fs::create_dir_all(dir.join("application/www")).unwrap();
        fs::write(
            dir.join(".osp/project.ini"),
            "[shop.test]\nproject_root = {base_dir}\\application\nweb_root = {base_dir}\\application\\www\n",
        )
        .unwrap();
        fs::write(dir.join("application/.env"), "APP_ENV=local\n").unwrap();
        fs::write(dir.join("application/www/wp-config.php"), "<?php\n").unwrap();
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert!(doc.files.contains(&"application/.env".into()));
        assert!(doc.files.contains(&"application/www/wp-config.php".into()));
        fs::write(dir.join(".osp/project.ini"), "[shop.test]\nweb_root = {base_dir}\\..\\outside\n").unwrap();
        assert!(file_path(&f.0, &dir, "shop.test", "../outside/wp-config.php", false).is_err());
    }

    #[test]
    fn environment_variants_are_discovered_and_saved_in_configured_directories() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        fs::create_dir(dir.join("api")).unwrap();
        fs::create_dir(dir.join("other")).unwrap();
        fs::create_dir(dir.join(".env.prod")).unwrap();
        let managed = [
            ".env",
            ".env.example",
            ".env.local",
            ".env.dev",
            ".env.dev.local",
            ".env.preview_2",
            "api/.env.staging",
            "api/.env.staging.local",
        ];
        let unmanaged = [".env.local.php", ".env.dev.bak", "other/.env.dev"];
        for file in managed.iter().chain(&unmanaged) {
            fs::write(dir.join(file), "APP_DEBUG=0\n").unwrap();
        }
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert_eq!(doc.application_files, managed);
        for file in doc.application_files {
            let path = file_path(&f.0, &dir, "shop.test", &file, false).unwrap();
            assert_eq!(read(&path).unwrap().as_deref(), Some("APP_DEBUG=0\n"));
        }
        for file in unmanaged.into_iter().chain(["/.env.dev", "api/../.env.dev", "api/.env.staging:stream"]) {
            assert!(file_path(&f.0, &dir, "shop.test", file, false).is_err());
        }
        let edited = save(
            &f.0,
            "shop.test",
            &f.dir(),
            "api/.env.staging.local",
            Some("APP_DEBUG=0\n"),
            "APP_DEBUG=1\n",
        )
        .unwrap();
        assert_eq!(fs::read_to_string(dir.join("api/.env.staging.local")).unwrap(), edited.content);
        assert_eq!(fs::read_to_string(edited.backup_path.unwrap()).unwrap(), "APP_DEBUG=0\n");
        assert!(save(&f.0, "shop.test", &f.dir(), ".env.test", None, "APP_DEBUG=1\n").is_err());
    }

    #[test]
    fn environment_example_is_read_only_and_allows_creating_only_its_sibling() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        fs::create_dir(dir.join("api")).unwrap();
        let template = "\u{feff}APP_ENV=local\r\n";
        fs::write(dir.join("api/.env.example"), template).unwrap();
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert_eq!(doc.application_files, ["api/.env.example"]);
        let example = file_path(&f.0, &dir, "shop.test", "api/.env.example", false).unwrap();
        assert_eq!(read(&example).unwrap().as_deref(), Some(template));
        assert!(file_path(&f.0, &dir, "shop.test", "../api/.env.example", false).is_err());
        assert!(save(&f.0, "shop.test", &f.dir(), "api/.env.example", Some(template), "").is_err());
        assert!(save(&f.0, "shop.test", &f.dir(), ".env", None, template).is_err());
        let created = save(&f.0, "shop.test", &f.dir(), "api/.env", None, template).unwrap();
        assert!(created.backup_path.is_none());
        assert_eq!(fs::read_to_string(dir.join("api/.env")).unwrap(), template);
        assert_eq!(
            workspace(&f.0, "shop.test", &f.dir()).unwrap().application_files,
            ["api/.env", "api/.env.example"]
        );
        assert_eq!(
            save(&f.0, "shop.test", &f.dir(), "api/.env", None, "APP_ENV=other\n").unwrap_err().code,
            "err.projectWorkspaceConflict"
        );
        let temporary = dir.join("api/.env.tmp");
        fs::write(&temporary, "APP_ENV=other\n").unwrap();
        assert_eq!(
            publish_new_file(&temporary, &dir.join("api/.env")).unwrap_err().code,
            "err.projectWorkspaceConflict"
        );
        assert_eq!(fs::read_to_string(dir.join("api/.env")).unwrap(), template);
    }

    #[test]
    fn htaccess_is_discovered_in_project_directories_and_requires_an_existing_file() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        for directory in ["public", "api", "other"] {
            fs::create_dir(dir.join(directory)).unwrap();
        }
        for file in [".htaccess", "public/.htaccess", "other/.htaccess"] {
            fs::write(dir.join(file), "DirectoryIndex index.html\n").unwrap();
        }
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert!(doc.files.contains(&".htaccess".into()));
        assert!(doc.files.contains(&"public/.htaccess".into()));
        assert!(doc.application_files.is_empty());
        assert!(!doc.files.contains(&"api/.htaccess".into()));
        assert!(!doc.files.contains(&"other/.htaccess".into()));
        for invalid in ["/.htaccess", "public/../.htaccess", "other/.htaccess"] {
            assert!(file_path(&f.0, &dir, "shop.test", invalid, false).is_err());
        }
        assert!(
            save(&f.0, "shop.test", &f.dir(), "api/.htaccess", None, "DirectoryIndex index.php\n").is_err()
        );
        let saved = save(
            &f.0,
            "shop.test",
            &f.dir(),
            "public/.htaccess",
            Some("DirectoryIndex index.html\n"),
            "DirectoryIndex index.php\n",
        )
        .unwrap();
        assert_eq!(fs::read_to_string(dir.join("public/.htaccess")).unwrap(), saved.content);
        assert_eq!(fs::read_to_string(saved.backup_path.unwrap()).unwrap(), "DirectoryIndex index.html\n");
    }

    #[test]
    fn php_settings_are_created_only_on_save_with_backups_and_conflict_detection() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        fs::create_dir_all(dir.join("public")).unwrap();
        fs::create_dir_all(dir.join("api")).unwrap();
        fs::write(dir.join(".user.ini"), "memory_limit=64M\n").unwrap();
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert_eq!(doc.php_files["shop.test"], ["public/.user.ini"]);
        assert_eq!(doc.php_files["api.shop.test"], ["api/.user.ini"]);
        assert!(!doc.files.contains(&".user.ini".into()));
        for file in ["public/.user.ini", "api/.user.ini"] {
            let path = file_path(&f.0, &dir, "shop.test", file, false).unwrap();
            assert_eq!(read(&path).unwrap(), None);
            assert!(!path.exists());
            let first = save(&f.0, "shop.test", &f.dir(), file, None, "memory_limit=256M\n").unwrap();
            assert!(first.backup_path.is_none());
            assert_eq!(read(&path).unwrap().as_deref(), Some("memory_limit=256M\n"));
            assert!(save(&f.0, "shop.test", &f.dir(), file, None, "stale").is_err());
            let updated =
                save(&f.0, "api.shop.test", &f.dir(), file, Some(&first.content), "memory_limit=512M\n")
                    .unwrap();
            assert_eq!(fs::read_to_string(updated.backup_path.unwrap()).unwrap(), first.content);
        }
        assert!(!dir.join(".osp/.user.ini").exists());
        for file in [
            ".user.ini",
            "/.user.ini",
            "../.user.ini",
            "public/../.user.ini",
            "other/.user.ini",
            ".osp/.user.ini",
            "public/.USER.INI",
        ] {
            assert!(file_path(&f.0, &dir, "shop.test", file, true).is_err());
        }
        assert_eq!(fs::read_to_string(dir.join(".user.ini")).unwrap(), "memory_limit=64M\n");
    }

    #[test]
    fn php_settings_follow_existing_configured_roots_only() {
        let f = Fixture::new();
        let dir = PathBuf::from(f.dir());
        fs::create_dir_all(dir.join("app/www/assets/images")).unwrap();
        fs::create_dir_all(dir.join("app/www/empty")).unwrap();
        fs::create_dir_all(dir.join("public")).unwrap();
        for file in ["app/.user.ini", "app/www/assets/images/.user.ini", "public/.user.ini", ".osp/.user.ini"]
        {
            fs::write(dir.join(file), "memory_limit=64M\n").unwrap();
        }
        fs::write(dir.join(".osp/project.ini"), "[shop.test]\nproject_root={base_dir}/app\nweb_root=\"{project_root}\\www\"\n[api.shop.test]\nweb_root={base_dir}/missing\n").unwrap();
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert_eq!(doc.php_files["shop.test"], ["app/www/.user.ini", "app/www/assets/images/.user.ini"]);
        assert!(!doc.php_files.contains_key("api.shop.test"));
        let nested = "app/www/assets/images/.user.ini";
        let previous = read(&file_path(&f.0, &dir, "shop.test", nested, false).unwrap()).unwrap();
        assert!(
            save(&f.0, "shop.test", &f.dir(), nested, previous.as_deref(), "memory_limit=128M\n").is_ok()
        );
        for file in ["app/.user.ini", "public/.user.ini", "missing/.user.ini", "app/www/empty/.user.ini"] {
            assert!(file_path(&f.0, &dir, "shop.test", file, false).is_err());
        }
        fs::write(dir.join(".osp/project.ini"), "[shop.test]\nweb_root={base_dir}/../outside\n").unwrap();
        assert!(workspace(&f.0, "shop.test", &f.dir()).unwrap().php_files.is_empty());
        assert!(file_path(&f.0, &dir, "shop.test", "../outside/.user.ini", false).is_err());
        fs::write(dir.join(".osp/project.ini"), "[shop.test]\nweb_root={base_dir}\n").unwrap();
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        assert_eq!(doc.php_files["shop.test"], [".user.ini", "app/.user.ini", "public/.user.ini", nested]);
        assert!(file_path(&f.0, &dir, "shop.test", ".osp/.user.ini", false).is_err());
    }

    #[test]
    fn exact_backup_conflict_detection_and_new_file_creation() {
        let f = Fixture::new();
        let doc = workspace(&f.0, "shop.test", &f.dir()).unwrap();
        let old = doc.content.unwrap();
        let next = old.replace("web_root = {base_dir}\\public", "web_root = {base_dir}\\www");
        let result = save(&f.0, "shop.test", &f.dir(), "project.ini", Some(&old), &next).unwrap();
        assert_eq!(fs::read_to_string(result.backup_path.unwrap()).unwrap(), old);
        assert!(result.content.starts_with('\u{feff}'));
        assert!(result.content.contains("[api.shop.test]\r\nweb_root = {base_dir}\\api"));
        assert_eq!(
            save(&f.0, "shop.test", &f.dir(), "project.ini", Some(&old), &next).unwrap_err().code,
            "err.projectWorkspaceConflict"
        );
        assert!(
            save(&f.0, "shop.test", &f.dir(), "caddy/shop.test.conf", None, "file_server\n")
                .unwrap()
                .backup_path
                .is_none()
        );
        assert!(save(&f.0, "shop.test", &f.dir(), "caddy/shop.test.conf", None, "changed").is_err());
    }

    #[test]
    fn saves_node_engine_only_if_listed_in_the_nvm_inventory() {
        let f = Fixture::new();
        let nvm = f.0.join("addons/NVM");
        fs::create_dir_all(nvm.join("v24.10.0")).unwrap();
        fs::write(nvm.join("nvm.exe"), "").unwrap();
        fs::write(nvm.join("v24.10.0/node.exe"), "").unwrap();
        fs::create_dir(nvm.join("v25.0.0")).unwrap();
        fs::create_dir(f.0.join("modules/Node-22.0.0")).unwrap();

        let old = workspace(&f.0, "shop.test", &f.dir()).unwrap().content.unwrap();
        let with_engine = |engine| {
            old.replace("[shop.test]", &format!("[shop.test]\r\nnode_engine = {engine}"))
        };
        let options = crate::projects::scan_module_options(&f.0);
        assert_eq!(options.node_engines, ["Node-24.10.0"]);
        for unavailable in ["Node-22.0.0", "Node-25.0.0"] {
            let next = with_engine(unavailable);
            let error = save(&f.0, "shop.test", &f.dir(), "project.ini", Some(&old), &next).unwrap_err();
            assert_eq!(error.code, "err.projectWorkspaceInvalid");
        }

        let next = with_engine(&options.node_engines[0]);
        let result = save(&f.0, "shop.test", &f.dir(), "project.ini", Some(&old), &next).unwrap();
        assert_eq!(fs::read_to_string(result.backup_path.unwrap()).unwrap(), old);
        assert_eq!(workspace(&f.0, "shop.test", &f.dir()).unwrap().content.unwrap(), next);
    }

    #[test]
    fn rejects_duplicate_domains_invalid_ports_and_cross_project_aliases() {
        let f = Fixture::new();
        let old = workspace(&f.0, "shop.test", &f.dir()).unwrap().content.unwrap();
        fs::create_dir_all(f.0.join("home/other/.osp")).unwrap();
        fs::write(f.0.join("home/other/.osp/project.ini"), "[taken.test]\n").unwrap();
        for suffix in ["\n[SHOP.TEST]\n", "\nbackend_port = 70000\n", "\nserver_aliases = taken.test\n"] {
            assert!(
                save(&f.0, "shop.test", &f.dir(), "project.ini", Some(&old), &format!("{old}{suffix}"))
                    .is_err()
            );
            assert_eq!(
                workspace(&f.0, "shop.test", &f.dir()).unwrap().content.as_deref(),
                Some(old.as_str())
            );
        }
    }
    #[test]
    fn project_menu_uses_shared_codec_and_leaves_global_menu_and_settings_untouched() {
        let f = Fixture::new();
        let original = "\u{feff}; Project menu\r\n[shop.test-action]\r\n\r\ncaption  = {lang_project_action}\r\ncategory = projects\\shop.test\r\ncommand  = cmd.exe /c \"echo {host} & echo {base_dir}\"\r\nfuture_key = retain\r\n";
        let path = f.0.join("home/shared/.osp/menu.ini");
        fs::write(&path, original).unwrap();
        fs::create_dir_all(f.0.join("system")).unwrap();
        fs::write(f.0.join("system/menu.dat"), "global menu sentinel").unwrap();
        let project_ini = workspace(&f.0, "shop.test", &f.dir()).unwrap().content;
        let mut doc = read_menu(&f.0, "shop.test", &f.dir()).unwrap();
        doc.items[0].fields.insert("caption".into(), "Project action".into());
        let result = write_menu(&f.0, "shop.test", &f.dir(), &doc.items, &doc.revision).unwrap();
        assert_eq!(fs::read_to_string(result.backup_path.unwrap()).unwrap(), original);
        let changed = fs::read_to_string(&path).unwrap();
        assert_eq!(changed, original.replace("{lang_project_action}", "Project action"));
        assert_eq!(fs::read_to_string(f.0.join("system/menu.dat")).unwrap(), "global menu sentinel");
        assert_eq!(workspace(&f.0, "api.shop.test", &f.dir()).unwrap().content, project_ini);
        assert_eq!(read_menu(&f.0, "api.shop.test", &f.dir()).unwrap().revision, result.document.revision);
        assert_eq!(
            write_menu(&f.0, "shop.test", &f.dir(), &doc.items, &doc.revision).unwrap_err().code,
            "err.projectWorkspaceConflict"
        );
    }
    #[test]
    fn project_menu_creation_rejects_external_empty_creation_and_unsafe_source_paths() {
        let f = Fixture::new();
        let path = f.0.join("home/shared/.osp/menu.ini");
        let missing = read_menu(&f.0, "shop.test", &f.dir()).unwrap();
        assert!(!path.exists());
        fs::write(&path, "").unwrap();
        assert_eq!(
            write_menu(&f.0, "shop.test", &f.dir(), &[], &missing.revision).unwrap_err().code,
            "err.projectWorkspaceConflict"
        );
        fs::remove_file(&path).unwrap();
        let item = crate::menu::MenuItem {
            id: "project_shop_action".into(),
            fields: BTreeMap::from([
                ("caption".into(), "Open tools".into()),
                ("category".into(), "projects\\shop.test".into()),
                ("command".into(), "echo {project_root}".into()),
            ]),
        };
        let saved = write_menu(&f.0, "shop.test", &f.dir(), &[item.clone()], &missing.revision).unwrap();
        assert!(saved.backup_path.is_none());
        assert_eq!(saved.document.items.len(), 1);
        let mut invalid = item;
        invalid.fields.insert("caption".into(), "unsafe\n[injected]".into());
        let previous = fs::read(&path).unwrap();
        assert_eq!(
            write_menu(&f.0, "shop.test", &f.dir(), &[invalid], &saved.document.revision).unwrap_err().code,
            "err.menuInvalid"
        );
        assert_eq!(fs::read(&path).unwrap(), previous);
        assert!(read_menu(&f.0, "unknown.test", &f.dir()).is_err());
        assert!(read_menu(&f.0, "shop.test", f.0.to_str().unwrap()).is_err());
    }
    #[cfg(windows)]
    #[test]
    fn redirected_configuration_directory_is_rejected() {
        use std::os::windows::fs::symlink_dir;
        let f = Fixture::new();
        let outside = f.0.join("outside");
        fs::create_dir(&outside).unwrap();
        let link = f.0.join("home/shared/.osp/nginx");
        if symlink_dir(&outside, &link).is_err() {
            return;
        }
        assert!(save(&f.0, "shop.test", &f.dir(), "nginx/shop.test.conf", None, "test").is_err());
        assert!(!outside.join("shop.test.conf").exists());
        fs::remove_dir(link).unwrap();
    }
}
