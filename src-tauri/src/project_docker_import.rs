//! Convert the local web application described by Compose into an OSPanel project.

mod php;
mod recipe;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::ipc::Channel;

use crate::{
    composer_installer::{self, Codes},
    error::CommandError,
    node_package_manager::{self, PackageManager, Runner},
    paths::{external_path, normalize_project_domain, resolve_installation},
    project_templates::{preferred, publish},
    project_workspace::child,
    projects::{CreatedProject, read_global_project_engines, scan_module_options},
};

const MAX_CONFIG: u64 = 2 * 1024 * 1024;
const COPY_BUFFER: usize = 128 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);
const AUTO: &str = "auto";
const DEPENDENCY_CODES: Codes = Codes {
    install: "err.dockerImportDependencies",
    timeout: "err.dockerImportDependencyTimeout",
    environment: "err.installEnvironment",
    conflict: "err.projectWorkspaceConflict",
    not_prepared: "err.projectWorkspaceInvalid",
    recovery: "err.projectWorkspaceInvalid",
};

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Preparing,
    Copying,
    Publishing,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    phase: Phase,
    bytes: u64,
    total: Option<u64>,
}

#[derive(PartialEq)]
enum ImportState {
    Idle,
    Running,
    Cancelled,
    Publishing,
}

static IMPORT_STATE: Mutex<ImportState> = Mutex::new(ImportState::Idle);

struct ActiveImport;
impl ActiveImport {
    fn begin() -> Result<Self, CommandError> {
        let mut state = IMPORT_STATE.lock().unwrap_or_else(|error| error.into_inner());
        if *state != ImportState::Idle {
            return Err(CommandError::new("err.dockerImportBusy"));
        }
        *state = ImportState::Running;
        Ok(Self)
    }

    fn check(&self, phase: Phase) -> Result<(), CommandError> {
        let mut state = IMPORT_STATE.lock().unwrap_or_else(|error| error.into_inner());
        if *state == ImportState::Cancelled {
            return Err(CommandError::new("err.dockerImportCancelled"));
        }
        if phase == Phase::Publishing {
            *state = ImportState::Publishing;
        }
        Ok(())
    }
}

impl Drop for ActiveImport {
    fn drop(&mut self) {
        *IMPORT_STATE.lock().unwrap_or_else(|error| error.into_inner()) = ImportState::Idle;
    }
}

#[tauri::command]
pub(crate) async fn cancel_docker_import() -> bool {
    let mut state = IMPORT_STATE.lock().unwrap_or_else(|error| error.into_inner());
    if *state != ImportState::Running {
        return false;
    }
    *state = ImportState::Cancelled;
    true
}

#[derive(Deserialize)]
struct Compose {
    name: Option<String>,
    services: BTreeMap<String, Service>,
    configs: Option<BTreeMap<String, Value>>,
    secrets: Option<BTreeMap<String, Value>>,
}

#[derive(Deserialize)]
struct Service {
    image: Option<String>,
    build: Option<Build>,
    working_dir: Option<String>,
    extends: Option<Value>,
    command: Option<Value>,
    env_file: Option<Value>,
    #[serde(default)]
    volumes: Vec<Volume>,
    #[serde(default)]
    ports: Vec<Value>,
    #[serde(default)]
    expose: Vec<Value>,
    environment: Option<Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Build {
    Path(String),
    Options { context: Option<String>, dockerfile: Option<String>, target: Option<String> },
}

impl Build {
    fn paths(&self) -> (&str, &str, Option<&str>) {
        match self {
            Self::Path(context) => (context, "Dockerfile", None),
            Self::Options { context, dockerfile, target } => (
                context.as_deref().unwrap_or("."),
                dockerfile.as_deref().unwrap_or("Dockerfile"),
                target.as_deref(),
            ),
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Volume {
    Short(String),
    Long { r#type: String, source: Option<String>, target: String },
}

impl Volume {
    fn bind(&self) -> Option<(&str, &str)> {
        match self {
            Self::Short(value) => {
                let value = value.trim();
                let (source, suffix) = value.split_at(value.rfind(":/")?);
                let target = suffix[1..].split(':').next()?;
                if source == "."
                    || source == ".."
                    || ["./", "../", ".\\", "..\\"].iter().any(|prefix| source.starts_with(prefix))
                    || Path::new(source).is_absolute()
                {
                    Some((source, target))
                } else {
                    None
                }
            }
            Self::Long { r#type, source: Some(source), target } if r#type == "bind" => Some((source, target)),
            _ => None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    revision: String,
    domain: Option<String>,
    source: Option<String>,
    database_engine: Option<String>,
    web_root: String,
    http_engine: String,
    php_engine: String,
    php_unavailable: bool,
    node_engine: String,
    backend_port: Option<u16>,
    start_command: Option<String>,
}

struct Plan {
    preview: Preview,
    source: Option<PathBuf>,
    dependency_roots: BTreeSet<PathBuf>,
    excluded_paths: BTreeSet<PathBuf>,
}

fn invalid() -> CommandError {
    CommandError::new("err.dockerImportFormat")
}

fn read_config(path: &str) -> Result<(PathBuf, String), CommandError> {
    let unreadable = |_| CommandError::new("err.dockerImportFile");
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(CommandError::new("err.dockerImportFile"));
    }
    let path = fs::canonicalize(path).map_err(unreadable)?;
    let file = fs::File::open(&path).map_err(unreadable)?;
    if !file.metadata().map_err(unreadable)?.is_file() {
        return Err(CommandError::new("err.dockerImportFile"));
    }
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG + 1).read_to_end(&mut bytes).map_err(unreadable)?;
    if bytes.len() as u64 > MAX_CONFIG {
        return Err(invalid());
    }
    let text = String::from_utf8(bytes).map_err(|_| invalid())?;
    Ok((path, text))
}

fn local_path(base: &Path, boundary: &Path, value: &str) -> Option<PathBuf> {
    if value.is_empty() || value.contains(['$', '\r', '\n', '\0']) {
        return None;
    }
    // Reject paths outside the source tree before touching the filesystem. Build
    // contexts and bind mount sources can point to drives or network shares.
    let path = external_path(&external_path(base).join(value));
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir if !normalized.pop() => return None,
            Component::ParentDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }
    let mut remaining = normalized.components();
    for expected in external_path(boundary).components() {
        let actual = remaining.next()?;
        #[cfg(windows)]
        if !actual.as_os_str().eq_ignore_ascii_case(expected.as_os_str()) {
            return None;
        }
        #[cfg(not(windows))]
        if actual != expected {
            return None;
        }
    }
    let mut path = boundary.to_path_buf();
    for component in remaining {
        let Component::Normal(name) = component else { return None };
        path = child(&path, name.to_str()?).ok()?;
    }
    path.starts_with(boundary).then_some(path)
}

fn local_dir(base: &Path, boundary: &Path, value: &str) -> Option<PathBuf> {
    local_path(base, boundary, value).filter(|path| path.is_dir())
}

fn application_children(dir: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    fs::read_dir(dir).ok().into_iter().flatten().filter_map(move |entry| {
        let entry = entry.ok()?;
        if !entry.file_type().ok()?.is_dir() {
            return None;
        }
        let name = entry.file_name();
        let name = name.to_str()?;
        if matches!(
            name.to_ascii_lowercase().as_str(),
            ".git" | ".osp" | ".osp-docker" | "node_modules" | "vendor"
        ) {
            return None;
        }
        child(dir, name).ok().filter(|path| path.is_dir())
    })
}

fn web_entry(dir: &Path) -> bool {
    ["index.php", "index.html", "index.htm"]
        .into_iter()
        .any(|name| child(dir, name).is_ok_and(|path| path.is_file()))
}

fn application_marker(dir: &Path) -> bool {
    web_entry(dir)
        || ["composer.json", "package.json", "deno.json", "deno.jsonc"]
            .into_iter()
            .any(|name| child(dir, name).is_ok_and(|path| path.is_file()))
}

fn has_application(dir: &Path) -> bool {
    application_marker(dir) || application_children(dir).any(|path| application_marker(&path))
}

fn has_site_files(dir: &Path) -> bool {
    has_application(dir)
        || fs::read_dir(dir).ok().into_iter().flatten().filter_map(Result::ok).any(|entry| {
            entry.file_type().is_ok_and(|kind| kind.is_file())
                && entry.path().extension().and_then(|ext| ext.to_str()).is_some_and(|ext| {
                    ["php", "html", "htm"].iter().any(|kind| ext.eq_ignore_ascii_case(kind))
                })
        })
}

fn env_paths(value: &Value) -> Vec<&str> {
    let values = value.as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(value));
    values.iter().filter_map(|value| value.as_str().or_else(|| value["path"].as_str())).collect()
}

fn node_start_command(dir: &Path, command: Option<&Value>) -> Option<String> {
    let words: Vec<&str> = match command {
        None => Vec::new(),
        Some(Value::String(command)) => command.split_whitespace().collect(),
        Some(Value::Array(words)) => words.iter().map(Value::as_str).collect::<Option<_>>()?,
        _ => return None,
    };
    let (manager, script) = node_package_manager::project_script(dir, &words)?;
    let action = if manager == PackageManager::Deno { "task" } else { "run" };
    Some(format!("{} {action} {script}", manager.name()))
}

fn local_web_root(dir: &Path) -> Option<PathBuf> {
    if let Some(public) = local_dir(dir, dir, "public")
        && web_entry(&public)
    {
        return Some(public);
    }
    if web_entry(dir) {
        return Some(dir.to_path_buf());
    }
    let mut candidates = application_children(dir).filter(|path| web_entry(path));
    let first = candidates.next()?;
    candidates.next().is_none().then_some(first)
}

fn compose_file(path: &Path) -> bool {
    if !path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("yaml") || ext.eq_ignore_ascii_case("yml"))
    {
        return false;
    }
    read_config(path.to_str().unwrap_or_default()).ok().is_some_and(|(_, text)| {
        serde_saphyr::from_str::<Compose>(text.trim_start_matches('\u{feff}')).is_ok_and(|compose| {
            compose.services.values().any(|service| {
                service.image.is_some() || service.build.is_some() || service.extends.is_some()
            })
        })
    })
}

fn image_parts(image: &str) -> (&str, &str) {
    let image = image.split('@').next().unwrap_or_default();
    let image = image.rsplit('/').next().unwrap_or_default();
    image.split_once(':').unwrap_or((image, ""))
}

fn runtime_engine(modules: &[String], family: &str, tags: &BTreeSet<String>) -> String {
    let Some(tag) = tags.iter().next().filter(|_| tags.len() == 1) else { return AUTO.into() };
    let version = tag.split('-').next().unwrap_or_default().split('.').take(2).collect::<Vec<_>>();
    if version[0].is_empty() || version.iter().any(|part| !part.bytes().all(|b| b.is_ascii_digit())) {
        return AUTO.into();
    }
    let branch = format!("{family}-{}", version.join("."));
    let matching: Vec<_> = modules
        .iter()
        .filter(|module| {
            *module == &branch || module.strip_prefix(&branch).is_some_and(|v| v.starts_with('.'))
        })
        .cloned()
        .collect();
    preferred(&matching, "").unwrap_or_else(|| AUTO.into())
}

fn container_port(value: &Value) -> Option<u16> {
    let port = match value {
        Value::Object(options) => {
            if options.get("protocol").and_then(Value::as_str).is_some_and(|value| value != "tcp") {
                return None;
            }
            options.get("target")?.as_u64()?.try_into().ok()
        }
        Value::Number(number) => number.as_u64()?.try_into().ok(),
        Value::String(value) => {
            let (value, protocol) = value.split_once('/').unwrap_or((value, "tcp"));
            if protocol != "tcp" {
                return None;
            }
            value.rsplit(':').next()?.parse().ok()
        }
        _ => None,
    };
    port.filter(|port| *port > 0)
}

fn one_root(paths: &BTreeSet<PathBuf>) -> Result<Option<&Path>, CommandError> {
    let Some(first) = paths.first() else { return Ok(None) };
    if paths.iter().any(|path| !path.starts_with(first)) {
        return Err(CommandError::new("err.dockerImportSources"));
    }
    Ok(Some(first))
}

fn inspect(root: &Path, path: &str, source_directory: Option<&str>) -> Result<Plan, CommandError> {
    let (config, text) = read_config(path)?;
    let compose: Compose =
        serde_saphyr::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| invalid())?;
    if compose.services.is_empty() {
        return Err(invalid());
    }
    let base = config.parent().ok_or_else(invalid)?;
    // Exported bundles are two levels below their application and bind back into it.
    let boundary = base
        .parent()
        .filter(|path| path.file_name().is_some_and(|name| name == ".osp-docker"))
        .and_then(Path::parent)
        .unwrap_or(base);
    let mut web_engines = BTreeSet::new();
    let mut php_tags = BTreeSet::new();
    let mut node_tags = BTreeSet::new();
    let mut node_ports = BTreeSet::new();
    let mut node_services = 0;
    let mut node_command = None;
    let mut runtime_dirs = BTreeSet::new();
    let mut web_dirs = BTreeSet::new();
    let mut contexts = BTreeSet::new();
    let mut application_dirs = BTreeSet::new();
    let mut excluded_paths = BTreeSet::from([config.clone()]);
    let mut recipe_directories = BTreeSet::new();
    let mut database_images = BTreeSet::new();
    let mut recipe_digest = Sha256::new();
    let manual_source = source_directory
        .map(|dir| {
            let path = Path::new(dir);
            if !path.is_absolute() {
                return Err(CommandError::new("err.dockerImportSourceFolder"));
            }
            let path =
                fs::canonicalize(path).map_err(|_| CommandError::new("err.dockerImportSourceFolder"))?;
            if path.parent().is_none() || !has_site_files(&path) {
                return Err(CommandError::new("err.dockerImportSourceFolder"));
            }
            Ok(path)
        })
        .transpose()?;
    for spec in compose.configs.iter().chain(&compose.secrets).flat_map(BTreeMap::values) {
        if let Some(path) = spec["file"].as_str().and_then(|value| local_path(base, boundary, value)) {
            excluded_paths.insert(path);
        }
    }

    for service in compose.services.values() {
        if let Some(env_file) = &service.env_file {
            excluded_paths
                .extend(env_paths(env_file).into_iter().filter_map(|path| local_path(base, boundary, path)));
        }
        let recipe = service.build.as_ref().and_then(|build| {
            let (context, filename, target) = build.paths();
            let context = local_dir(base, boundary, context)?;
            if has_application(&context) {
                contexts.insert(context.clone());
            }
            let file = local_path(&context, boundary, filename)?;
            let text = recipe::read(&file)?;
            recipe_digest.update(Sha256::digest(&text));
            recipe_directories.insert(context.clone());
            recipe_directories.extend(file.parent().map(Path::to_path_buf));
            excluded_paths.insert(file);
            let recipe = recipe::target(&text, target)?;
            for (relative, location) in &recipe.copies {
                // Local COPY inputs can supply the application even when the
                // working directory or document root has a custom name.
                let app_target = recipe.workdir.as_deref().is_none_or(|workdir| {
                    Path::new(location).is_relative() || Path::new(location).starts_with(workdir)
                });
                if app_target
                    && let Some(path) = local_dir(&context, boundary, relative)
                    && has_site_files(&path)
                {
                    application_dirs.insert(path);
                }
            }
            Some(recipe)
        });
        let image = recipe
            .as_ref()
            .map(|recipe| recipe.image.as_str())
            .or(service.image.as_deref())
            .unwrap_or_default();
        let (image, tag) = image_parts(image);
        match image {
            "nginx" | "nginx-unprivileged" => {
                web_engines.insert("Nginx");
            }
            "httpd" => {
                web_engines.insert("Apache");
            }
            "caddy" => {
                web_engines.insert("Caddy");
            }
            "php" => {
                php_tags.insert(tag.to_owned());
                if tag.split('-').any(|part| part == "apache") {
                    web_engines.insert("Apache");
                }
            }
            "node" => {
                node_tags.insert(tag.to_owned());
                node_services += 1;
                node_command = service.command.as_ref();
                let mut ports: BTreeSet<_> =
                    service.ports.iter().chain(&service.expose).filter_map(container_port).collect();
                if ports.is_empty() {
                    // An internal-only Node service may declare its listener through PORT.
                    match &service.environment {
                        Some(Value::Object(values)) => ports.extend(values.get("PORT").and_then(|value| {
                            let port = match value {
                                Value::Number(number) => number.as_u64()?.try_into().ok(),
                                Value::String(value) => value.parse::<u16>().ok(),
                                _ => None,
                            };
                            port.filter(|port| *port > 0)
                        })),
                        Some(Value::Array(values)) => ports.extend(values.iter().filter_map(|value| {
                            value
                                .as_str()?
                                .strip_prefix("PORT=")?
                                .parse::<u16>()
                                .ok()
                                .filter(|port| *port > 0)
                        })),
                        _ => {}
                    }
                }
                node_ports.extend(ports);
            }
            "mysql" | "mariadb" | "postgres" => {
                database_images.insert((image.to_owned(), tag.to_owned()));
            }
            _ => {}
        }
        for (source, target) in service.volumes.iter().filter_map(Volume::bind) {
            let target = target.trim_end_matches('/');
            let web = match image {
                "nginx" | "nginx-unprivileged" => target == "/usr/share/nginx/html",
                "httpd" => target == "/usr/local/apache2/htdocs",
                "caddy" => matches!(target, "/srv" | "/usr/share/caddy"),
                "php" => tag.split('-').any(|part| part == "apache") && target == "/var/www/html",
                _ => false,
            } || (matches!(image, "nginx" | "nginx-unprivileged" | "httpd" | "caddy")
                && (target == "/app" || target.starts_with("/app/")));
            let working_dir = service
                .working_dir
                .as_deref()
                .or_else(|| recipe.as_ref().and_then(|recipe| recipe.workdir.as_deref()))
                .map(Path::new);
            let working_path = working_dir.and_then(|dir| dir.strip_prefix(target).ok());
            let application = matches!(target, "/app" | "/var/www" | "/var/www/html" | "/usr/src/app")
                || working_path.is_some();
            let Some(path) = local_path(base, boundary, source) else { continue };
            if (web || application) && path.is_dir() && has_site_files(&path) {
                if web {
                    web_dirs.insert(path.clone());
                }
                if application {
                    let app = working_path
                        .and_then(Path::to_str)
                        .and_then(|relative| local_dir(&path, &path, relative))
                        .unwrap_or_else(|| path.clone());
                    application_dirs.insert(app);
                }
                if application && matches!(image, "php" | "node") {
                    runtime_dirs.insert(path);
                }
            } else if target.starts_with("/etc/")
                || target.starts_with("/var/lib/")
                || matches!((image, target), ("redis", "/data") | ("mongo", "/data/db"))
            {
                excluded_paths.insert(path);
            }
        }
    }

    let (source, web) = if let Some(source) = manual_source.as_deref() {
        let contained: BTreeSet<_> = web_dirs.iter().filter(|dir| dir.starts_with(source)).cloned().collect();
        let web = one_root(&contained).ok().flatten().map(Path::to_path_buf);
        (Some(source), web)
    } else {
        let web = one_root(&web_dirs)?;
        let enclosing_context = web.and_then(|web| contexts.iter().find(|context| web.starts_with(context)));
        let source = match one_root(&runtime_dirs)? {
            Some(source) => Some(source),
            None => one_root(&application_dirs)?.or(enclosing_context.map(PathBuf::as_path)).or(web),
        };
        let source = if let Some(source) = source { Some(source) } else { one_root(&contexts)? };
        if let (Some(source), Some(web)) = (source, web)
            && !web.starts_with(source)
        {
            return Err(CommandError::new("err.dockerImportSources"));
        }
        (source, web.map(Path::to_path_buf))
    };
    excluded_paths.extend(recipe_directories.into_iter().filter(|dir| {
        dir != boundary
            && source.is_none_or(|source| !source.starts_with(dir))
            && !application_dirs.iter().chain(&web_dirs).any(|app| app.starts_with(dir))
            && !has_application(dir)
    }));
    let web_root = if let Some(source) = source {
        let web = web.or_else(|| local_web_root(source));
        match web.as_deref().map(|path| path.strip_prefix(source).expect("contained document root")) {
            Some(relative) if relative.as_os_str().is_empty() => ".".into(),
            Some(relative) => {
                let relative = relative.to_str().ok_or_else(invalid)?.replace('\\', "/");
                if !crate::project_starters::relative(&relative) {
                    return Err(invalid());
                }
                relative
            }
            None if node_services > 0 && php_tags.is_empty() => "public".into(),
            None => ".".into(),
        }
    } else {
        String::new()
    };
    let mut dependency_roots = BTreeSet::from([PathBuf::new()]);
    if let Some(source) = source {
        dependency_roots.extend(
            application_dirs.iter().filter_map(|dir| dir.strip_prefix(source).ok()).map(Path::to_path_buf),
        );
        if web_root != "." {
            dependency_roots.extend(Path::new(&web_root).ancestors().map(Path::to_path_buf));
        }
    }
    let manifest_dirs: Vec<_> = source.map_or_else(Vec::new, |source| {
        dependency_roots
            .iter()
            .filter_map(|relative| {
                let value = relative.to_str()?;
                local_dir(source, source, if value.is_empty() { "." } else { value })
            })
            .collect()
    });
    let composer = php::Requirements::read(manifest_dirs.iter().map(PathBuf::as_path));
    let modules = scan_module_options(root);
    let database_engine =
        database_images.first().filter(|_| database_images.len() == 1).and_then(|(image, tag)| {
            let family = match image.as_str() {
                "mysql" => "MySQL",
                "mariadb" => "MariaDB",
                _ => "PostgreSQL",
            };
            let prefix = format!("{family}-");
            let available: Vec<_> = crate::project_database::engines(root)
                .into_iter()
                .filter(|engine| engine.starts_with(&prefix))
                .collect();
            let exact = runtime_engine(&available, family, &BTreeSet::from([tag.clone()]));
            if exact == AUTO { preferred(&available, "") } else { Some(exact) }
        });
    let compatible: Vec<_> =
        modules.php_engines.into_iter().filter(|engine| composer.accepts(root, engine)).collect();
    let mut php_engine = runtime_engine(&compatible, "PHP", &php_tags);
    if php_engine == AUTO && !composer.is_empty() && !compatible.is_empty() {
        let global =
            read_global_project_engines(root).map(|settings| settings.php_engine).unwrap_or_default();
        php_engine = preferred(&compatible, &global).unwrap_or_else(|| AUTO.into());
    }
    let http_engine = web_engines
        .first()
        .filter(|engine| web_engines.len() == 1 && modules.http_engines.iter().any(|name| name == **engine))
        .copied()
        .unwrap_or(AUTO)
        .into();
    let backend_port = (node_services == 1 && php_tags.is_empty() && node_ports.len() == 1)
        .then(|| node_ports.first().copied())
        .flatten();
    let start_command =
        backend_port.and_then(|_| source.and_then(|dir| node_start_command(dir, node_command)));
    let domain = compose
        .name
        .as_deref()
        .or_else(|| boundary.file_name().and_then(|name| name.to_str()))
        .map(|name| name.replace('_', "-"))
        .and_then(|name| {
            normalize_project_domain(&name).ok().and_then(|domain| {
                if domain.contains('.') {
                    Some(domain)
                } else {
                    normalize_project_domain(&format!("{domain}.test")).ok()
                }
            })
        });
    let mut preview = Preview {
        revision: String::new(),
        domain,
        source: source.map(|path| external_path(path).to_string_lossy().into_owned()),
        database_engine,
        web_root,
        http_engine,
        php_engine,
        php_unavailable: !composer.is_empty() && compatible.is_empty(),
        node_engine: runtime_engine(&modules.node_engines, "Node", &node_tags),
        backend_port,
        start_command,
    };
    let mut digest = Sha256::new();
    digest.update(Sha256::digest(text));
    digest.update(recipe_digest.finalize());
    digest.update(serde_json::to_vec(&preview).map_err(|_| invalid())?);
    preview.revision = format!("{:x}", digest.finalize());
    Ok(Plan { preview, source: source.map(Path::to_path_buf), dependency_roots, excluded_paths })
}

struct SourceEntry {
    relative: PathBuf,
    directory: bool,
}

struct SourceTree {
    entries: Vec<SourceEntry>,
    bytes: u64,
    dependency_roots: BTreeSet<PathBuf>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportedProject {
    #[serde(flatten)]
    created: CreatedProject,
    dependency_directories: Vec<String>,
    start_command: Option<String>,
    has_package_json: bool,
}

fn scan_source(
    source: &Path,
    excluded_paths: &BTreeSet<PathBuf>,
    mut check: impl FnMut() -> Result<(), CommandError>,
) -> Result<SourceTree, CommandError> {
    let mut tree =
        SourceTree { entries: Vec::new(), bytes: 0, dependency_roots: BTreeSet::from([PathBuf::new()]) };
    let mut pending = vec![source.to_path_buf()];
    while let Some(from) = pending.pop() {
        check()?;
        if fs::canonicalize(&from)? != from {
            return Err(CommandError::new("err.accessDenied"));
        }
        for entry in fs::read_dir(&from)? {
            check()?;
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_str().ok_or_else(invalid)?;
            let lower = name.to_ascii_lowercase();
            if matches!(lower.as_str(), ".osp" | ".osp-docker" | ".git" | ".env")
                || (lower.starts_with(".env.") && lower != ".env.example")
            {
                continue;
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    continue;
                }
            }
            if !meta.is_dir() && !meta.is_file() {
                continue;
            }
            if meta.is_dir() && matches!(lower.as_str(), "vendor" | "node_modules") {
                let relative =
                    from.strip_prefix(source).map_err(|_| CommandError::new("err.accessDenied"))?;
                tree.dependency_roots.insert(relative.to_path_buf());
                continue;
            }
            let input = child(&from, name)?;
            let relative = input.strip_prefix(source).map_err(|_| CommandError::new("err.accessDenied"))?;
            if excluded_paths.contains(&input)
                || (meta.is_file()
                    && (lower == "dockerfile"
                        || lower.starts_with("dockerfile.")
                        || lower.ends_with(".dockerfile")
                        || lower.ends_with(".dockerignore")))
                || (meta.is_file() && from == source && compose_file(&input))
            {
                continue;
            }
            tree.entries.push(SourceEntry { relative: relative.into(), directory: meta.is_dir() });
            if meta.is_dir() {
                pending.push(input);
            } else {
                tree.bytes = tree.bytes.saturating_add(meta.len());
            }
        }
    }
    Ok(tree)
}

fn copy_source(
    source: &Path,
    stage: &Path,
    entries: &[SourceEntry],
    progress: &mut Progress,
    step: &mut impl FnMut(Progress) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let mut buffer = vec![0; COPY_BUFFER];
    for entry in entries {
        step(*progress)?;
        let output = stage.join(&entry.relative);
        if entry.directory {
            fs::create_dir(output)?;
            continue;
        }
        let path = source.join(&entry.relative);
        let input = child(
            path.parent().ok_or_else(invalid)?,
            path.file_name().and_then(|name| name.to_str()).ok_or_else(invalid)?,
        )?;
        if path != input {
            return Err(CommandError::new("err.accessDenied"));
        }
        let mut input = fs::File::open(input)?;
        let mut output = fs::OpenOptions::new().write(true).create_new(true).open(output)?;
        loop {
            let len = input.read(&mut buffer)?;
            if len == 0 {
                break;
            }
            output.write_all(&buffer[..len])?;
            progress.bytes += len as u64;
            step(*progress)?;
        }
    }
    Ok(())
}

fn import(
    root: &Path,
    config_path: &str,
    domain: &str,
    revision: &str,
    source_directory: Option<&str>,
    mut step: impl FnMut(Progress) -> Result<(), CommandError>,
) -> Result<ImportedProject, CommandError> {
    let domain = normalize_project_domain(domain)?;
    let Plan { preview, source, dependency_roots, excluded_paths } =
        inspect(root, config_path, source_directory)?;
    if revision != preview.revision {
        return Err(CommandError::new("err.dockerImportChanged"));
    }
    let source = source.ok_or_else(|| CommandError::new("err.dockerImportSourceFolder"))?;
    crate::project_workspace::domains::check_new_project(root, &domain)?;
    let home = child(root, "home")?;
    if home.starts_with(&source) {
        return Err(CommandError::new("err.dockerImportSources"));
    }
    if !home.exists() {
        fs::create_dir(&home)?;
    }
    let home = child(root, "home")?;
    let Preview {
        web_root,
        http_engine,
        php_engine,
        node_engine,
        backend_port,
        start_command,
        database_engine,
        ..
    } = preview;
    let root_setting = if web_root == "." {
        "{base_dir}".into()
    } else {
        format!("{{base_dir}}\\{}", web_root.replace('/', "\\"))
    };
    let mut ini = format!(
        "\u{feff}[{domain}]\r\n\r\nhttp_engine       = {http_engine}\r\nphp_engine        = {php_engine}\r\nnode_engine       = {node_engine}\r\nproject_root      = {{base_dir}}\r\nweb_root          = {root_setting}\r\n"
    );
    if let Some(port) = backend_port {
        ini.push_str(&format!(
            "backend_enabled   = on\r\nbackend_ip        = 127.0.0.1\r\nbackend_port      = {port}\r\n"
        ));
    }
    if let Some(command) = &start_command {
        ini.push_str(&format!("app_start_command = {command}\r\n"));
    }
    if let Some(database) = database_engine {
        ini.push_str(&format!("environment       = {database}\r\n"));
    }
    let directories = if web_root == "." { vec![] } else { vec![web_root.clone()] };
    let mut dependency_directories = Vec::new();
    let project = publish(&home, &domain, &directories, &[(".osp/project.ini".into(), ini)], |stage| {
        let preparing = Progress { phase: Phase::Preparing, bytes: 0, total: None };
        let mut tree = scan_source(&source, &excluded_paths, || step(preparing))?;
        let mut progress = Progress { phase: Phase::Copying, bytes: 0, total: Some(tree.bytes) };
        step(progress)?;
        copy_source(&source, stage, &tree.entries, &mut progress, &mut step)?;
        tree.dependency_roots.extend(dependency_roots);
        dependency_directories = tree
            .dependency_roots
            .into_iter()
            .filter(|dir| {
                ["composer.json", "package.json", "deno.json", "deno.jsonc"]
                    .iter()
                    .any(|manifest| stage.join(dir).join(manifest).is_file())
            })
            .filter_map(|dir| {
                if dir.as_os_str().is_empty() {
                    Some(".".into())
                } else {
                    let relative = dir.to_str()?.replace('\\', "/");
                    crate::project_starters::relative(&relative).then_some(relative)
                }
            })
            .collect();
        step(Progress { phase: Phase::Publishing, ..progress })
    })?;
    Ok(ImportedProject {
        has_package_json: child(&project, "package.json").is_ok_and(|path| path.is_file()),
        created: CreatedProject::from_settings(
            domain,
            &project,
            &http_engine,
            &php_engine,
            crate::composer_installer::project_tls_enabled(root, None),
        ),
        dependency_directories,
        start_command,
    })
}

#[tauri::command]
pub(crate) async fn preview_docker_import(
    path: String,
    custom_path: Option<String>,
    source_directory: Option<String>,
) -> Result<Preview, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        inspect(&root, &path, source_directory.as_deref()).map(|plan| plan.preview)
    })
    .await
    .map_err(|_| invalid())?
}

#[tauri::command]
pub(crate) async fn import_docker_project(
    path: String,
    domain: String,
    revision: String,
    custom_path: Option<String>,
    source_directory: Option<String>,
    on_progress: Channel<Progress>,
) -> Result<ImportedProject, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let active = ActiveImport::begin()?;
        let mut last_update: Option<(Phase, Instant)> = None;
        let mut step = |progress: Progress| {
            active.check(progress.phase)?;
            let now = Instant::now();
            if last_update.is_none_or(|(phase, time)| {
                phase != progress.phase || now.duration_since(time) >= PROGRESS_INTERVAL
            }) {
                last_update = Some((progress.phase, now));
                let _ = on_progress.send(progress);
            }
            Ok(())
        };
        step(Progress { phase: Phase::Preparing, bytes: 0, total: None })?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        import(&root, &path, &domain, &revision, source_directory.as_deref(), step)
    })
    .await
    .map_err(|_| invalid())?
}

fn dependency_commands(
    root: &Path,
    domain: &str,
    directories: Vec<String>,
) -> Result<Vec<std::process::Command>, CommandError> {
    let domain = normalize_project_domain(domain)?;
    let project = child(&child(root, "home")?, &domain)?;
    let settings = crate::project_workspace::sections_at(&project)?;
    let values = settings.get(&domain).ok_or_else(|| CommandError::new("err.projectWorkspaceInvalid"))?;
    let options = scan_module_options(root);
    let globals = read_global_project_engines(root).ok();
    let selected_engine = |key: &str, global: &str, installed: &[String], name: &str| {
        let selected = match values.get(key).filter(|engine| !matches!(engine.as_str(), "" | AUTO)) {
            Some(engine) => installed.contains(engine).then(|| engine.clone()),
            None => preferred(installed, global),
        };
        selected.ok_or_else(|| CommandError::new("err.projectTemplateModule").with("module", name))
    };
    let mut commands = Vec::new();
    for relative in BTreeSet::from_iter(directories) {
        let mut dir = project.clone();
        if relative != "." {
            if !crate::project_starters::relative(&relative) {
                return Err(CommandError::new("err.accessDenied"));
            }
            for name in relative.split('/') {
                dir = child(&dir, name)?;
            }
        }
        if !dir.is_dir() || !dir.starts_with(&project) {
            return Err(CommandError::new("err.accessDenied"));
        }
        if child(&dir, "composer.json")?.is_file() {
            let global = globals.as_ref().map(|settings| settings.php_engine.as_str()).unwrap_or_default();
            let php = selected_engine("php_engine", global, &options.php_engines, "PHP")?;
            if !php::Requirements::read([dir.as_path()]).accepts(root, &php) {
                return Err(CommandError::new("err.dockerImportPhpIncompatible").with("module", &php));
            }
            commands.push(composer_installer::composer_in_project(
                &DEPENDENCY_CODES,
                root,
                &php,
                &dir,
                &["install", "--no-interaction", "--prefer-dist", "--no-progress"],
            )?);
        }
        if let Some(manager) = node_package_manager::for_dependencies(&dir)? {
            let global = globals.as_ref().map(|settings| settings.node_engine.as_str()).unwrap_or_default();
            let node = selected_engine("node_engine", global, &options.node_engines, "Node.js")?;
            let runner = Runner::resolve(root, &node, manager)?;
            let mut command = runner.command(&dir, false, &[])?;
            if manager == PackageManager::Npm && node_package_manager::has_lockfile(&dir, manager)? {
                command.args(["ci", "--include=dev", "--no-audit", "--no-fund"]);
            } else {
                command.args(runner.install_args());
            }
            commands.push(command);
        }
    }
    if commands.is_empty() {
        return Err(CommandError::new("err.projectWorkspaceInvalid"));
    }
    Ok(commands)
}

#[tauri::command]
pub(crate) async fn restore_docker_dependencies(
    domain: String,
    directories: Vec<String>,
    custom_path: Option<String>,
    on_progress: Channel<composer_installer::Progress>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let active = ActiveImport::begin()?;
        active.check(Phase::Publishing)?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        for mut command in dependency_commands(&root, &domain, directories)? {
            composer_installer::run(&DEPENDENCY_CODES, &mut command, &on_progress)?;
        }
        Ok(())
    })
    .await
    .map_err(|_| CommandError::new("err.dockerImportDependencies").with("detail", ""))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn inspect(root: &Path, path: &str) -> Result<Plan, CommandError> {
        super::inspect(root, path, None)
    }

    fn import(
        root: &Path,
        path: &str,
        domain: &str,
        revision: &str,
        step: impl FnMut(Progress) -> Result<(), CommandError>,
    ) -> Result<ImportedProject, CommandError> {
        super::import(root, path, domain, revision, None, step)
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("osp-compose-test-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(fs::canonicalize(path).unwrap())
        }

        fn file(&self, path: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, content).unwrap();
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn imports_renamed_export_with_a_php_project_and_separate_web_root() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.0.join("modules/Nginx")).unwrap();
        fs::create_dir_all(fixture.0.join("modules/PHP-8.4")).unwrap();
        let config = fixture.file(
            "source/.osp-docker/site.test/development",
            r#"
name: sample_app
x-php: &php
  image: docker.io/library/php:8.4.16-fpm
services:
  app:
    <<: *php
    volumes: ["../..:/app"]
  web:
    image: nginx:alpine
    volumes:
      - type: bind
        source: ../../public
        target: /app/public
        read_only: true
  db:
    image: mariadb:11
    volumes: ["storage:/var/lib/mysql"]
volumes:
  storage:
"#,
        );
        fixture.file("source/public/index.php", "<?php echo 'hello';");
        fixture.file("source/public/asset.bin", [0, 1, 255]);
        fixture.file("source/app.php", "<?php");
        fixture.file("source/.osp/tasks.ini", "[task]");
        fixture.file("source/.env", "APP_MODE=test");
        let config = config.to_str().unwrap();
        let plan = inspect(&fixture.0, config).unwrap();
        assert_eq!(plan.preview.domain.as_deref(), Some("sample-app.test"));
        assert_eq!(plan.preview.http_engine, "Nginx");
        assert_eq!(plan.preview.php_engine, "PHP-8.4");
        assert_eq!(plan.preview.web_root, "public");
        let created = import(&fixture.0, config, "Example.TEST", &plan.preview.revision, |_| Ok(())).unwrap();
        let project = fixture.0.join("home/example.test");
        assert_eq!(
            serde_json::to_value(created).unwrap()["path"],
            external_path(&project).to_string_lossy().as_ref()
        );
        let ini = fs::read_to_string(project.join(".osp/project.ini")).unwrap();
        assert!(ini.contains("[example.test]"));
        assert!(ini.contains("php_engine        = PHP-8.4\r\n"));
        assert!(ini.contains("web_root          = {base_dir}\\public\r\n"));
        assert!(project.join("app.php").is_file());
        assert_eq!(fs::read(project.join("public/asset.bin")).unwrap(), [0, 1, 255]);
        assert!(!project.join(".env").exists());
        assert!(!project.join(".osp/tasks.ini").exists());
        assert!(!project.join(".osp-docker").exists());
        assert_eq!(
            import(&fixture.0, config, "example.test", &plan.preview.revision, |_| Ok(())).unwrap_err().code,
            "err.projectExists",
        );
    }

    #[test]
    fn imports_a_local_build_context_and_uses_the_node_container_port() {
        let fixture = Fixture::new();
        fixture.file("addons/NVM/nvm.exe", "");
        let node = fixture.file("addons/NVM/v24.0.0/node.exe", "");
        let npm = fixture.file("addons/NVM/v24.0.0/node_modules/npm/bin/npm-cli.js", "");
        fixture.file("source/app/package.json", r#"{"scripts":{"serve":"node server.js"}}"#);
        let config = fixture.file(
            "source/local.yml",
            r#"
services:
  app:
    image: node:24-alpine
    build:
      context: ./app
    ports:
      - "127.0.0.1:${HOST_PORT:-8080}:3000"
      - target: 3000
        published: "8081"
      - "5000:5000/udp"
    command: ["npm", "run", "serve"]
"#,
        );
        let config = config.to_str().unwrap();
        let preview = inspect(&fixture.0, config).unwrap().preview;
        assert_eq!(preview.backend_port, Some(3000));
        assert_eq!(preview.start_command.as_deref(), Some("npm run serve"));
        let imported = import(&fixture.0, config, "app.test", &preview.revision, |_| Ok(())).unwrap();
        assert_eq!(imported.start_command.as_deref(), Some("npm run serve"));
        let project = fixture.0.join("home/app.test");
        assert!(project.join("package.json").is_file());
        let ini_path = project.join(".osp/project.ini");
        let ini = fs::read_to_string(&ini_path).unwrap();
        assert!(ini.contains("backend_port      = 3000\r\n"));
        assert!(ini.contains("app_start_command = npm run serve\r\n"));
        let launch =
            crate::project_application::application_command(&fixture.0, &project, "app.test").unwrap();
        assert_eq!(launch.get_program(), external_path(&node).as_os_str());
        assert_eq!(launch.get_current_dir(), Some(external_path(&project).as_path()));
        assert_eq!(
            launch.get_args().collect::<Vec<_>>(),
            [external_path(&npm).as_os_str(), "run".as_ref(), "serve".as_ref()]
        );
        assert!(launch.get_envs().any(|(key, value)| key == "PORT" && value == Some("3000".as_ref())));
        fs::write(&ini_path, ini.replace("npm run serve", "npm run serve unexpected")).unwrap();
        assert_eq!(
            crate::project_application::application_command(&fixture.0, &project, "app.test")
                .unwrap_err()
                .code,
            "err.projectApplicationUnavailable"
        );
        fs::write(
            config,
            "services: { app: { image: node:24, build: ./app, environment: { PORT: '4100' } } }",
        )
        .unwrap();
        assert_eq!(inspect(&fixture.0, config).unwrap().preview.backend_port, Some(4100));
    }

    #[test]
    fn validates_format_and_excludes_bind_paths_outside_the_source_tree() {
        let fixture = Fixture::new();
        fixture.file("elsewhere/index.html", "outside");
        let config = fixture.file("source/settings.txt", "services: [invalid]\n");
        let path = config.to_str().unwrap();
        assert_eq!(inspect(&fixture.0, path).err().unwrap().code, "err.dockerImportFormat");
        fs::write(&config, "services: { db: { image: redis:alpine } }").unwrap();
        assert!(inspect(&fixture.0, path).unwrap().preview.source.is_none());
        fs::write(
            &config,
            "services: { web: { image: nginx, volumes: ['../elsewhere:/usr/share/nginx/html'] } }",
        )
        .unwrap();
        let preview = inspect(&fixture.0, path).unwrap().preview;
        assert!(preview.source.is_none());
        fs::write(&config, "services: { web: { image: nginx:alpine } }").unwrap();
        assert_eq!(
            import(&fixture.0, path, "app.test", &preview.revision, |_| Ok(())).unwrap_err().code,
            "err.dockerImportChanged",
        );
        assert!(!fixture.0.join("home/app.test").exists());
    }

    #[test]
    fn skips_dependencies_and_preserves_the_original_config_and_its_timestamps() {
        let fixture = Fixture::new();
        let contents = r#"
services:
  app:
    build: { context: '.', dockerfile: operations/setup.recipe }
    env_file: ops.runtime
    volumes:
      - ./settings/http.conf:/etc/apache2/conf-enabled/settings.conf:ro
      - ./public/index.php:/var/www/html/index.php:ro
  database:
    image: mariadb:11.4
    volumes: [./database-files:/var/lib/mysql]
secrets:
  app_secret: { file: ./settings/secret.txt }
"#;
        let config = fixture.file("source/compose.yaml", contents);
        fixture.file("source/operations/setup.recipe", "FROM php:8.4-apache\nCOPY . /var/www/html");
        fixture.file("source/operations/setup.sh", "");
        fixture.file("source/settings/http.conf", "");
        fixture.file("source/settings/secret.txt", "");
        fixture.file("source/settings/defaults.yaml", "services: { example: { enabled: true } }");
        fixture.file("source/database-files/table.data", "");
        fixture.file("source/ops.runtime", "MODE=sample");
        fixture.file("source/alternate.yaml", "services: { web: { image: 'nginx:stable' } }");
        fixture.file("source/vendor/autoload.php", "<?php");
        fixture.file("source/public/index.php", "<?php");
        fixture.file("source/subapp/node_modules/example/index.js", "export {};");
        fixture.file("source/composer.lock", "{}");
        fixture.file("source/composer.json", "{}");
        fixture.file("source/subapp/package.json", "{}");
        let before = fs::metadata(&config).unwrap();
        let path = config.to_str().unwrap();
        let preview = inspect(&fixture.0, path).unwrap().preview;

        let created = import(&fixture.0, path, "app.test", &preview.revision, |_| Ok(())).unwrap();
        assert_eq!(created.dependency_directories, [".", "subapp"]);

        let after = fs::metadata(&config).unwrap();
        assert_eq!(before.created().ok(), after.created().ok());
        assert_eq!(before.modified().unwrap(), after.modified().unwrap());
        assert_eq!(fs::read_to_string(&config).unwrap(), contents);
        let project = fixture.0.join("home/app.test");
        assert!(project.join("composer.lock").is_file());
        assert!(project.join("public/index.php").is_file());
        assert!(project.join("settings/defaults.yaml").is_file());
        for path in [
            "compose.yaml",
            "alternate.yaml",
            "operations",
            "settings/http.conf",
            "settings/secret.txt",
            "database-files",
            "ops.runtime",
            "vendor",
            "subapp/node_modules",
        ] {
            assert!(!project.join(path).exists(), "unexpected import of {path}");
        }
    }

    #[test]
    fn restores_from_manifests_in_the_imported_project_directories() {
        let fixture = Fixture::new();
        fixture.file("modules/PHP-8.4/php.exe", "");
        fixture.file("modules/PHP-8.4/php.ini", "");
        fixture.file("config/PHP-8.4/module.ini", "[main]\nprofile=default");
        fixture.file("data/PHP-8.4/default/composer/composer.phar", "");
        fixture.file("addons/NVM/nvm.exe", "");
        fixture.file("addons/NVM/v24.0.0/node.exe", "");
        fixture.file("addons/NVM/v24.0.0/node_modules/npm/bin/npm-cli.js", "");
        fixture.file(
            "home/app.test/.osp/project.ini",
            "[app.test]\nphp_engine=PHP-8.4\nnode_engine=Node-24.0.0\n",
        );
        fixture.file("home/app.test/composer.json", "{}");
        fixture.file("home/app.test/ui/package.json", "{}");
        fixture.file("home/app.test/ui/package-lock.json", "{}");

        let commands = dependency_commands(&fixture.0, "app.test", vec![".".into(), "ui".into()]).unwrap();
        assert_eq!(commands.len(), 2);
        let home = external_path(&fixture.0).join("home/app.test");
        assert_eq!(commands[0].get_current_dir(), Some(home.as_path()));
        assert!(commands[0].get_args().any(|arg| arg == "install"));
        assert_eq!(commands[1].get_current_dir(), Some(home.join("ui").as_path()));
        assert!(commands[1].get_args().any(|arg| arg == "ci"));
        assert_eq!(
            dependency_commands(&fixture.0, "app.test", vec!["../external".into()]).unwrap_err().code,
            "err.accessDenied"
        );
    }

    #[test]
    fn a_custom_build_uses_the_php_constraint_from_its_mounted_application() {
        let fixture = Fixture::new();
        fixture.file("modules/PHP-8.2/ospanel_data/module.ini", "[main]\nversion = 8.2.36\n");
        fixture.file("modules/PHP-8.5/ospanel_data/module.ini", "[main]\nversion = 8.5.13\n");
        let config = fixture.file(
            "source/compose.yaml",
            r#"
services:
  app:
    build: .
    working_dir: /var/www/html
    volumes: ["./application:/var/www/html"]
"#,
        );
        fixture.file("source/application/composer.json", r#"{"require":{"php":"~8.2.0"}}"#);
        fixture.file(
            "source/application/composer.lock",
            r#"{"packages":[{"require":{"php":">=8.2.10 <8.3"},"require-dev":{"php":"~8.5.0"}}]}"#,
        );
        let path = config.to_str().unwrap();
        let preview = inspect(&fixture.0, path).unwrap().preview;
        assert_eq!(preview.php_engine, "PHP-8.2");
        assert!(!preview.php_unavailable);

        let project = import(&fixture.0, path, "app.test", &preview.revision, |_| Ok(())).unwrap();
        assert_eq!(project.dependency_directories, ["."]);
        let ini_path = fixture.0.join("home/app.test/.osp/project.ini");
        let ini = fs::read_to_string(&ini_path).unwrap();
        assert!(ini.contains("php_engine        = PHP-8.2\r\n"));
        fs::write(ini_path, ini.replace("PHP-8.2", "PHP-8.5")).unwrap();
        let error = dependency_commands(&fixture.0, "app.test", project.dependency_directories).unwrap_err();
        assert_eq!(error.code, "err.dockerImportPhpIncompatible");

        fixture.file("source/application/composer.json", r#"{"require":{"php":"^8.2"}}"#);
        let preview = inspect(&fixture.0, path).unwrap().preview;
        assert_eq!(preview.php_engine, "PHP-8.2");
        fixture.file("modules/PHP-8.2/ospanel_data/module.ini", "[main]\nversion = 8.2.9\n");
        let preview = inspect(&fixture.0, path).unwrap().preview;
        assert_eq!(preview.php_engine, "auto");
        assert!(preview.php_unavailable);
    }

    #[test]
    fn import_checks_project_names_before_copying_and_again_before_publication() {
        let fixture = Fixture::new();
        let config = fixture.file("source/compose.yaml", "services: { app: { build: '.' } }\n");
        fixture.file("source/public/index.html", "<main>Example</main>");
        let ini = fixture.file("home/shared/.osp/project.ini", "[owner.test]\nserver_aliases = app.test\n");
        let path = config.to_str().unwrap();
        let preview = inspect(&fixture.0, path).unwrap().preview;
        let error = import(&fixture.0, path, "APP.test", &preview.revision, |_| panic!("unexpected copy"))
            .unwrap_err();
        assert_eq!(error.code, "err.projectExists");

        fs::write(&ini, "[owner.test]\n").unwrap();
        let error = import(&fixture.0, path, "app.test", &preview.revision, |progress| {
            if progress.phase == Phase::Publishing {
                fs::write(&ini, "[owner.test]\n[app.test]\n")?;
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error.code, "err.projectExists");
        assert_eq!(fs::read_dir(fixture.0.join("home")).unwrap().count(), 1);
        assert_eq!(fs::read_to_string(ini).unwrap(), "[owner.test]\n[app.test]\n");
    }

    #[test]
    fn cancellation_during_copy_removes_the_staging_tree_and_allows_retrying() {
        let fixture = Fixture::new();
        let config = fixture.file("source/compose.yaml", "services: { app: { build: '.' } }\n");
        fixture.file("source/public/asset.bin", vec![42; COPY_BUFFER * 3]);
        fixture.file("source/public/index.html", "<main>Example</main>");
        let path = config.to_str().unwrap();
        let preview = inspect(&fixture.0, path).unwrap().preview;
        let home = fixture.0.join("home");
        let error = import(&fixture.0, path, "app.test", &preview.revision, |progress| {
            if progress.phase == Phase::Copying && progress.bytes >= COPY_BUFFER as u64 {
                return Err(CommandError::new("err.dockerImportCancelled"));
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error.code, "err.dockerImportCancelled");
        assert_eq!(fs::read_dir(&home).unwrap().count(), 0);

        import(&fixture.0, path, "app.test", &preview.revision, |_| Ok(())).unwrap();
        assert_eq!(
            fs::metadata(home.join("app.test/public/asset.bin")).unwrap().len(),
            (COPY_BUFFER * 3) as u64
        );
    }

    #[test]
    fn builds_a_native_site_from_a_local_copy_instruction_and_filters_container_assets() {
        let fixture = Fixture::new();
        fs::create_dir(fixture.0.join("modules")).unwrap();
        fs::create_dir(fixture.0.join("modules/Nginx")).unwrap();
        fs::create_dir(fixture.0.join("modules/MariaDB-11.4")).unwrap();
        let config = fixture.file(
            "inputs/custom-stack.conf",
            r#"
services:
  front:
    build:
      context: .
      dockerfile: operations/static.recipe
      target: published
    env_file: [ops.settings]
  database:
    image: mariadb:11.4
    volumes: ["./state-storage:/var/lib/mysql"]
configs:
  proxy:
    file: ./proxy-config.example
"#,
        );
        fixture.file(
            "inputs/operations/static.recipe",
            r#"
FROM scratch AS development
FROM nginx:alpine AS published
WORKDIR /srv/site
COPY --chown=1000:1000 ["./packages/site files", "/srv/site"]
"#,
        );
        fixture.file("inputs/packages/site files/welcome/index.html", "<main>Example</main>");
        fixture.file("inputs/packages/site files/another-stack.yaml", "services: {front: {image: nginx}}");
        fixture.file("inputs/packages/site files/settings.yaml", "services: {app: {arguments: []}}");
        fixture.file("inputs/packages/site files/local.Dockerfile", "FROM scratch");
        fixture.file("inputs/packages/site files/.dockerignore", "*.log");
        fixture.file("inputs/ops.settings", "SETTING=synthetic");
        fixture.file("inputs/proxy-config.example", "configuration");
        fixture.file("inputs/state-storage/example.dat", "database data");

        let path = config.to_str().unwrap();
        let preview = inspect(&fixture.0, path).unwrap().preview;
        assert_eq!(preview.web_root, "welcome");
        assert_eq!(preview.http_engine, "Nginx");
        assert_eq!(preview.database_engine.as_deref(), Some("MariaDB-11.4"));
        import(&fixture.0, path, "site.test", &preview.revision, |_| Ok(())).unwrap();
        let project = fixture.0.join("home/site.test");
        assert_eq!(fs::read_to_string(project.join("welcome/index.html")).unwrap(), "<main>Example</main>");
        assert!(project.join("settings.yaml").is_file());
        for excluded in [
            "another-stack.yaml",
            "local.Dockerfile",
            ".dockerignore",
            "state-storage",
            "operations",
            "ops.settings",
        ] {
            assert!(!project.join(excluded).exists(), "{excluded}");
        }
        let settings = fs::read_to_string(project.join(".osp/project.ini")).unwrap();
        assert!(settings.contains("web_root          = {base_dir}\\welcome"));
        assert!(settings.contains("environment       = MariaDB-11.4"));
    }

    #[test]
    fn a_named_volume_requires_local_application_files_and_accepts_an_explicit_source() {
        let fixture = Fixture::new();
        let config = fixture.file("input/portable.yml", "services: { web: { image: httpd, volumes: ['website:/usr/local/apache2/htdocs'] } }\nvolumes: { website: {} }");
        let path = config.to_str().unwrap();
        let preview = inspect(&fixture.0, path).unwrap().preview;
        assert!(preview.source.is_none());
        assert_eq!(
            import(&fixture.0, path, "app.test", &preview.revision, |_| Ok(())).unwrap_err().code,
            "err.dockerImportSourceFolder"
        );
        assert!(!fixture.0.join("home").exists());
        fixture.file("separate checkout/landing.htm", "<p>Example</p>");
        let source = fixture.0.join("separate checkout");
        let source = source.to_str().unwrap();
        let preview = super::inspect(&fixture.0, path, Some(source)).unwrap().preview;
        super::import(&fixture.0, path, "app.test", &preview.revision, Some(source), |_| Ok(())).unwrap();
        assert!(fixture.0.join("home/app.test/landing.htm").is_file());
    }

    #[test]
    #[ignore = "Requires OSP_CONTROL_COMPOSE_IMPORT_TEST_FILE pointing to a local Compose fixture"]
    fn imports_external_compose_fixture_into_an_isolated_home() {
        let config =
            fs::canonicalize(std::env::var_os("OSP_CONTROL_COMPOSE_IMPORT_TEST_FILE").unwrap()).unwrap();
        let before = fs::metadata(&config).unwrap();
        let contents = fs::read(&config).unwrap();
        let fixture = Fixture::new();
        let path = config.to_str().unwrap();
        if let Some(panel) = std::env::var_os("OSP_CONTROL_COMPOSE_IMPORT_TEST_PANEL") {
            let panel = fs::canonicalize(panel).unwrap();
            let preview = inspect(&panel, path).unwrap_or_else(|error| panic!("{}", error.code)).preview;
            let expected = std::env::var("OSP_CONTROL_COMPOSE_IMPORT_TEST_PHP").unwrap();
            assert_eq!(preview.php_engine, expected);
            assert!(!preview.php_unavailable);
            println!("Selected PHP module with the installed module catalog: {}", preview.php_engine);
        }
        let plan = inspect(&fixture.0, path).unwrap_or_else(|error| panic!("{}", error.code));
        let mut published = None;
        let created = import(&fixture.0, path, "imported.test", &plan.preview.revision, |progress| {
            if progress.phase == Phase::Publishing {
                published = Some(progress.bytes);
            }
            Ok(())
        })
        .unwrap_or_else(|error| panic!("{}", error.code));

        assert!(fixture.0.join("home/imported.test/.osp/project.ini").is_file());
        assert!(published.is_some());
        assert_eq!(fs::read(&config).unwrap(), contents);
        let after = fs::metadata(&config).unwrap();
        assert_eq!(before.created().ok(), after.created().ok());
        assert_eq!(before.modified().ok(), after.modified().ok());
        println!(
            "Copied bytes: {}, local sources: {}, dependency directories: {}",
            published.unwrap(),
            plan.source.is_some(),
            created.dependency_directories.len(),
        );
    }
}
