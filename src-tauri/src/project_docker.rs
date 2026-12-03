//! Compose export for OSPanel projects with static files, PHP-FPM or a Node.js backend.
use crate::{
    db::ini_first_value,
    error::CommandError,
    offline::read_module_metadata,
    panel_api::{Service, api_json, dat_field, dat_string_value, services_from_json},
    paths::{external_path, is_valid_module_name, normalize_project_domain, resolve_installation},
    project_database,
    project_diagnostics::{expand, field, globals, project_node},
    project_workspace::{MAX_FILE, base, child, read, sections_at},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::{ErrorKind, Write},
    net::IpAddr,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Source {
    #[default]
    Applied,
    Saved,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Options {
    source: Source,
    database: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Module {
    name: String,
    image: String,
    profile: Option<String>,
    exact_version: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Database {
    module: Module,
    name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    revision: String,
    source: Source,
    has_applied: bool,
    web_root: Option<String>,
    project_root: String,
    aliases: Vec<String>,
    https_port: Option<u16>,
    web_server: Module,
    php: Option<Module>,
    php_extensions: Vec<String>,
    node: Option<node::Node>,
    database: Option<Database>,
    database_choices: Vec<String>,
    output: String,
    warnings: Vec<CommandError>,
    files: BTreeMap<&'static str, String>,
}

const SETTINGS: &[&str] = &[
    "http_engine",
    "php_engine",
    "node_engine",
    "project_root",
    "web_root",
    "server_aliases",
    "https_port",
    "tls_enabled",
    "bind_ip",
    "backend_enabled",
    "backend_ip",
    "backend_port",
    "app_start_command",
    "environment",
];

fn error(code: &str) -> CommandError {
    CommandError::new(code)
}

fn clean(value: &str) -> Option<&str> {
    let value = value.trim().trim_matches('"').trim();
    (!value.is_empty() && !value.eq_ignore_ascii_case("auto")).then_some(value)
}

fn saved_value(
    settings: Option<&BTreeMap<String, String>>,
    defaults: Option<&Value>,
    key: &str,
) -> Option<String> {
    settings
        .and_then(|settings| settings.get(key))
        .and_then(|value| clean(value))
        .map(str::to_owned)
        .or_else(|| clean(&field(defaults, key)).map(str::to_owned))
}

fn relative_dir(dir: &Path, value: &str, allow_missing: bool) -> Result<(String, bool), CommandError> {
    let invalid = || error("err.dockerExportPath");
    let value = value.replace(['\\', '/'], std::path::MAIN_SEPARATOR_STR);
    let value = Path::new(&value);
    let path = if value.is_absolute() { value.to_path_buf() } else { dir.join(value) };
    let mut ancestor = path.as_path();
    let mut missing = Vec::new();
    let existing = loop {
        match fs::canonicalize(ancestor) {
            Ok(path) if path.is_dir() => break path,
            Err(cause)
                if allow_missing
                    && cause.kind() == ErrorKind::NotFound
                    && ancestor
                        .symlink_metadata()
                        .is_err_and(|cause| cause.kind() == ErrorKind::NotFound) =>
            {
                // Retain only ordinary path components and check the canonical ancestor below.
                missing.push(ancestor.file_name().ok_or_else(invalid)?);
                ancestor = ancestor.parent().ok_or_else(invalid)?;
            }
            _ => return Err(invalid()),
        }
    };
    let mut relative = existing.strip_prefix(dir).map_err(|_| invalid())?.to_path_buf();
    relative.extend(missing.iter().rev());
    let text = relative.to_str().ok_or_else(invalid)?.replace('\\', "/");
    if text.contains(['$', '"']) || text.chars().any(char::is_control) {
        return Err(invalid());
    }
    Ok((if text.is_empty() { ".".into() } else { text }, missing.is_empty()))
}

fn module_family(name: &str, family: &str) -> bool {
    is_valid_module_name(name)
        && (name.eq_ignore_ascii_case(family)
            || name.split_once('-').is_some_and(|(prefix, _)| prefix.eq_ignore_ascii_case(family)))
}

fn database_family(name: &str) -> Option<&'static str> {
    [("MySQL", "mysql"), ("MariaDB", "mariadb")]
        .into_iter()
        .find_map(|(family, image)| module_family(name, family).then_some(image))
}

fn disk_profile(root: &Path, name: &str) -> Result<Option<String>, CommandError> {
    let config = child(&child(root, "config")?, name)?;
    let settings = read(&child(&config, "module.ini")?)?;
    let profile = settings
        .as_deref()
        .and_then(|text| ini_first_value(text, "profile"))
        .filter(|name| is_valid_module_name(name));
    let profile = profile.as_deref().unwrap_or("default");
    let profile =
        if child(&child(&config, profile)?, "settings.ini")?.is_file() { profile } else { "default" };
    Ok(child(&child(&config, profile)?, "settings.ini")?.is_file().then(|| profile.to_string()))
}

fn numeric_version(value: &str) -> Option<&str> {
    let version = value.trim().split_whitespace().next()?;
    let parts: Vec<_> = version.split('.').collect();
    ((2..=3).contains(&parts.len())
        && parts.iter().all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())))
    .then_some(version)
}

fn image(
    root: &Path,
    live: &[Service],
    name: &str,
    repository: &str,
    suffix: &str,
    applied: bool,
    default_tag: Option<&str>,
) -> Result<Module, CommandError> {
    let service = live.iter().find(|service| service.name.eq_ignore_ascii_case(name));
    let module_dir = child(&child(root, "modules")?, name)?;
    let disk = read_module_metadata(&module_dir);
    let disk_version =
        disk.as_ref().and_then(|metadata| metadata.version.as_deref()).and_then(numeric_version);
    let live_version = service.and_then(|service| numeric_version(&service.version));
    let version = (if applied { live_version.or(disk_version) } else { disk_version.or(live_version) })
        .or_else(|| name.split_once('-').and_then(|(_, version)| numeric_version(version)));
    let exact_version = version.is_some_and(|version| version.split('.').count() == 3);
    let tag = version.or(default_tag).ok_or_else(|| error("err.dockerExportVersion").with("module", name))?;
    Ok(Module {
        name: name.into(),
        image: format!("{repository}:{tag}{suffix}"),
        profile: if applied {
            service
                .and_then(|service| service.profile.clone())
                .filter(|profile| is_valid_module_name(profile))
        } else {
            None
        }
        .or(disk_profile(root, name)?),
        exact_version,
    })
}

fn profile_template(root: &Path, module: &Module, filename: &str) -> Result<Option<String>, CommandError> {
    let config = child(&child(root, "config")?, &module.name)?;
    let profile = child(&config, module.profile.as_deref().unwrap_or("default"))?;
    read(&child(&child(&profile, "templates")?, filename)?)
}

const PHP_INI: &[&str] = &[
    "date.timezone",
    "display_errors",
    "error_reporting",
    "max_execution_time",
    "max_input_time",
    "max_input_vars",
    "memory_limit",
    "post_max_size",
    "short_open_tag",
    "upload_max_filesize",
];

fn php_extension_name(value: &str) -> Option<String> {
    let value = value.trim_start();
    let library = match value.chars().next()? {
        quote @ ('"' | '\'') => value[1..].split_once(quote)?.0,
        _ => value.split(';').next()?.trim_end(),
    };
    let file = library.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    let name = file.strip_prefix("php_").unwrap_or(&file);
    let name = name.strip_suffix(".dll").or_else(|| name.strip_suffix(".so")).unwrap_or(name);
    (!name.is_empty() && !name.contains(['$', '{', '}']) && !name.chars().any(char::is_control))
        .then(|| name.to_string())
}

fn php_config(template: &str, warnings: &mut Vec<CommandError>) -> (Vec<String>, String) {
    let mut extensions = BTreeSet::new();
    let mut unresolved = false;
    let mut ini = BTreeMap::new();
    for line in template.trim_start_matches('\u{feff}').lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        if matches!(key.as_str(), "extension" | "zend_extension") {
            if let Some(name) = php_extension_name(value) {
                extensions.insert(name);
            } else {
                unresolved = true;
            }
        } else if PHP_INI.contains(&key.as_str()) {
            let value = value.split(';').next().unwrap_or_default().trim().trim_matches(['"', '\'']);
            if !value.is_empty()
                && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_/-+ ~&|()".contains(&byte))
            {
                ini.insert(key, value.to_string());
            }
        }
    }
    if unresolved {
        warnings.push(error("dockerExport.phpExtensionUnresolved"));
    }
    if !extensions.is_empty() {
        warnings.push(error("dockerExport.phpExtensions"));
    }
    let ini = ini.into_iter().map(|(key, value)| format!("{key} = {value}\n")).collect::<String>();
    (extensions.into_iter().collect(), ini)
}

fn port(value: &str) -> Result<u16, CommandError> {
    value.parse::<u16>().ok().filter(|port| *port != 0).ok_or_else(|| error("err.dockerExportPort"))
}

fn plan(
    root: &Path,
    domain: &str,
    base_dir: &str,
    options: &Options,
    projects: Option<&Value>,
    modules: &[Service],
) -> Result<(Preview, PathBuf), CommandError> {
    let domain = normalize_project_domain(domain)?;
    let dir = base(root, &domain, base_dir)?;
    let sections = sections_at(&dir)?;
    let settings = sections.get(&domain);
    let global = globals(root);
    let defaults = global.as_ref().and_then(|node| dat_field(node, "projects"));
    let live = project_node(projects, &domain);
    let applied = matches!(options.source, Source::Applied) && live.is_some();
    let value = |key: &str, fallback: &str| {
        let live_value = || {
            live.and_then(|node| dat_field(node, key))
                .filter(|node| node.get("_value").is_some_and(|value| !value.is_null()))
                .map(dat_string_value)
                .filter(|value| !value.trim().eq_ignore_ascii_case("auto"))
                .filter(|value| {
                    !value.trim().is_empty()
                        || matches!(
                            key,
                            "php_engine"
                                | "node_engine"
                                | "server_aliases"
                                | "environment"
                                | "app_start_command"
                                | "backend_ip"
                        )
                })
        };
        applied
            .then(live_value)
            .flatten()
            .or_else(|| saved_value(settings, defaults, key))
            .unwrap_or_else(|| fallback.into())
    };
    let http = value("http_engine", "");
    let php_engine = value("php_engine", "");
    let node_engine = value("node_engine", "");
    let http = http.trim();
    let php_engine = php_engine.trim();
    let node_engine = node_engine.trim();
    let proxy = value("backend_enabled", "off").eq_ignore_ascii_case("on");
    let engine = web::Engine::detect(http).ok_or_else(|| error("err.dockerExportStack"))?;
    let config = engine.config();
    if proxy && !module_family(&node_engine, "Node") {
        return Err(error("err.dockerExportProxy"));
    }
    let web_server = image(root, modules, http, config.repository, "", applied, Some(config.default_tag))?;
    let php = if proxy || php_engine.is_empty() || php_engine == "-" || php_engine.eq_ignore_ascii_case("off")
    {
        None
    } else if module_family(php_engine, "PHP") {
        Some(image(root, modules, php_engine, "php", "-fpm", applied, None)?)
    } else {
        return Err(error("err.dockerExportPhpEngine"));
    };
    let https_port =
        (value("tls_enabled", "on") == "on").then(|| port(&value("https_port", "443"))).transpose()?;
    let disk_root = |key: &str, fallback: &str, project_root: &str| {
        let setting = value(key, fallback);
        expand(&setting, root, &dir, &domain, project_root).ok_or_else(|| error("err.dockerExportPath"))
    };
    let project_path = disk_root("project_root", "{base_dir}", "{base_dir}")?;
    let (project_root, _) = relative_dir(&dir, &project_path, false)?;
    let (web_root, web_root_exists) = if proxy {
        (None, false)
    } else {
        let (root, exists) =
            relative_dir(&dir, &disk_root("web_root", "{project_root}", &project_path)?, php.is_none())?;
        (Some(root), exists)
    };

    let mut warnings = vec![error("dockerExport.ports"), error("dockerExport.dns").with("domain", &domain)];
    if live.is_none() {
        warnings.push(error("dockerExport.offline"));
    } else {
        let changed: Vec<_> = SETTINGS
            .iter()
            .filter(|key| {
                let Some(stored) = saved_value(settings, defaults, key) else { return false };
                let Some(current) = live.and_then(|node| dat_field(node, key)).map(dat_string_value) else {
                    return false;
                };
                let stored = expand(&stored, root, &dir, &domain, &project_path).unwrap_or(stored);
                if **key == "app_start_command" {
                    stored != current
                } else {
                    !stored.replace('\\', "/").eq_ignore_ascii_case(&current.replace('\\', "/"))
                }
            })
            .copied()
            .collect();
        if !changed.is_empty() {
            warnings.push(error("dockerExport.pending").with("fields", changed.join(", ")));
        }
    }
    if https_port.is_some() {
        warnings.push(error("dockerExport.tls"));
    }
    if web_root.as_ref().is_some_and(|web_root| web_root == &project_root || web_root == ".") {
        warnings.push(error("dockerExport.publicRoot"));
    }
    let mut aliases = BTreeSet::new();
    let mut invalid_alias = false;
    for alias in value("server_aliases", "www.{host}").split_whitespace() {
        let alias = alias.replace("{host}", &domain);
        let (prefix, host) = alias.strip_prefix("*.").map_or(("", alias.as_str()), |host| ("*.", host));
        let parsed = if prefix.is_empty() && host.parse::<IpAddr>().is_ok_and(|address| address.is_ipv4()) {
            Ok(host.into())
        } else {
            normalize_project_domain(host)
        };
        if let Ok(host) = parsed {
            if host != domain || !prefix.is_empty() {
                aliases.insert(format!("{prefix}{host}"));
            }
        } else {
            invalid_alias = true;
        }
    }
    if invalid_alias {
        warnings.push(error("dockerExport.alias"));
    }
    let aliases: Vec<_> = aliases.into_iter().collect();

    let osp = child(&dir, ".osp")?;
    let environment = value("environment", "");
    let output = format!(".osp-docker/{domain}");
    let destination = child(&child(&dir, ".osp-docker")?, &domain)?;
    if !web_server.exact_version {
        warnings.push(error("dockerExport.version").with("image", &web_server.image));
    }
    let snippet = read(&child(&child(&osp, config.snippets)?, &format!("{domain}.conf"))?)?;
    if snippet.as_ref().is_some_and(|snippet| !snippet.trim().is_empty()) {
        warnings.push(
            error("dockerExport.webRules")
                .with("source", format!(".osp/{}/{domain}.conf", config.snippets))
                .with("target", config.file),
        );
    }
    let mut preview = Preview {
        revision: String::new(),
        source: if applied { Source::Applied } else { Source::Saved },
        has_applied: live.is_some(),
        web_root,
        project_root,
        aliases,
        https_port,
        web_server,
        php,
        php_extensions: Vec::new(),
        node: None,
        database: None,
        database_choices: Vec::new(),
        output,
        warnings,
        files: BTreeMap::new(),
    };
    if proxy {
        let backend_ip = value("backend_ip", "");
        if !node::local_backend(&backend_ip) {
            return Err(error("err.dockerExportNodeBackend"));
        }
        if !environment.trim().is_empty() || module_family(php_engine, "PHP") {
            preview.warnings.push(error("dockerExport.modules"));
        }
        let backend_port = port(&value("backend_port", "3000"))?;
        let command = value("app_start_command", "");
        node::prepare(&dir, &domain, engine, node_engine, backend_port, &command, &mut preview)?;
    } else if preview.php.is_some() {
        prepare_php(
            root,
            &dir,
            options,
            modules,
            applied,
            &environment,
            node_engine,
            snippet.as_deref(),
            &domain,
            engine,
            &mut preview,
        )?;
    } else if let Some(web_root) = &preview.web_root {
        let index_exists = web_root_exists
            && ["index.html", "index.htm"].iter().any(|file| dir.join(web_root).join(file).is_file());
        if !index_exists {
            preview.warnings.push(error("dockerExport.staticIndex").with("root", web_root));
        }
        if !environment.trim().is_empty() {
            preview.warnings.push(error("dockerExport.modules"));
        }
        preview.files = render::files(&domain, engine, &preview, web_root, "", false);
    }
    if child(&osp, "env.ini")?.is_file()
        || child(&dir, ".env")?.is_file()
        || child(&osp, "tasks.ini")?.is_file()
    {
        preview.warnings.push(error("dockerExport.environment"));
    }
    let encoded = serde_json::to_vec(&preview).map_err(|_| error("err.dockerExportFailed"))?;
    preview.revision = format!("{:x}", Sha256::digest(encoded));
    Ok((preview, destination))
}

#[allow(clippy::too_many_arguments)]
fn prepare_php(
    root: &Path,
    dir: &Path,
    options: &Options,
    modules: &[Service],
    applied: bool,
    environment: &str,
    node_engine: &str,
    snippet: Option<&str>,
    domain: &str,
    engine: web::Engine,
    preview: &mut Preview,
) -> Result<(), CommandError> {
    let php = preview.php.as_ref().ok_or_else(|| error("err.dockerExportStack"))?;
    let warnings = &mut preview.warnings;
    let metadata = match project_database::read(dir) {
        Ok(metadata) => metadata,
        Err(_) => {
            warnings.push(error("dockerExport.databaseMetadata"));
            None
        }
    };
    let dependencies: BTreeSet<_> =
        environment.split_whitespace().filter(|name| database_family(name).is_some()).collect();
    let preferred = if let Some(database) = &metadata {
        database_family(&database.engine).map(|_| database.engine.as_str())
    } else if dependencies.len() == 1 {
        dependencies.first().copied()
    } else {
        None
    };
    let database_choices: BTreeSet<_> = project_database::engines(root)
        .into_iter()
        .chain(modules.iter().map(|service| service.name.clone()))
        .chain(dependencies.iter().map(|name| name.to_string()))
        .chain(preferred.map(str::to_owned))
        .filter(|name| database_family(name).is_some())
        .collect();
    let selected = match options.database.as_deref() {
        Some("") => None,
        Some(name) if database_choices.contains(name) => Some(name),
        Some(_) => return Err(error("err.dockerExportDatabase")),
        None => preferred,
    };
    let database = selected
        .map(|selected| {
            let family = database_family(selected).ok_or_else(|| error("err.dockerExportDatabase"))?;
            Ok::<_, CommandError>(Database {
                module: image(root, modules, selected, family, "", applied, None)?,
                name: metadata
                    .as_ref()
                    .filter(|database| database.engine.eq_ignore_ascii_case(selected))
                    .map(|database| database.name.clone()),
            })
        })
        .transpose()?;
    if dependencies.len() > 1
        || preferred.is_some_and(|preferred| {
            !dependencies.is_empty() && !dependencies.iter().any(|name| name.eq_ignore_ascii_case(preferred))
        })
    {
        warnings.push(error("dockerExport.databaseChoice"));
    }
    if database.is_some() {
        warnings.push(error("dockerExport.databaseSetup"));
    } else if metadata.as_ref().is_some_and(|database| database.engine == "sqlite") {
        warnings.push(error("dockerExport.sqlite"));
    } else if !database_choices.is_empty()
        || metadata.as_ref().is_some_and(|database| database.engine != "none")
    {
        warnings.push(error("dockerExport.databaseMissing"));
    }
    if environment.split_whitespace().any(|name| database_family(name).is_none())
        || clean(node_engine).is_some_and(|name| name != "off")
    {
        warnings.push(error("dockerExport.modules"));
    }
    for module in std::iter::once(php).chain(database.iter().map(|database| &database.module)) {
        if !module.exact_version {
            warnings.push(error("dockerExport.version").with("image", &module.image));
        }
    }
    let front_controller = snippet.is_some_and(|snippet| {
        snippet.lines().any(|line| {
            let line = line.split('#').next().unwrap_or_default();
            let parts: Vec<_> = line.split_whitespace().collect();
            matches!(
                parts.as_slice(),
                ["include", "snippets/fallback_redirect.conf;"]
                    | [
                        "try_files",
                        "$uri",
                        "$uri/",
                        "/index.php?$query_string;" | "/index.php?$args;" | "/index.php$is_args$args;"
                    ]
            )
        })
    });
    let php_template = profile_template(root, php, "php.ini")?;
    warnings.push(error("dockerExport.profiles"));
    let (php_extensions, ini) = php_config(php_template.as_deref().unwrap_or(""), warnings);
    preview.php_extensions = php_extensions;
    preview.database = database;
    preview.database_choices = database_choices.into_iter().collect();
    let web_root = preview.web_root.as_deref().ok_or_else(|| error("err.dockerExportStack"))?;
    preview.files = render::files(domain, engine, preview, web_root, &ini, front_controller);
    Ok(())
}

mod node;
mod render;
mod web;

#[cfg(test)]
mod tests;

fn prepare(
    custom_path: Option<&str>,
    domain: &str,
    base_dir: &str,
    options: &Options,
) -> Result<(Preview, PathBuf), CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path)?)?;
    let projects = api_json(&root, "/getprojects");
    let modules = api_json(&root, "/getmodules").as_ref().map(services_from_json).unwrap_or_default();
    plan(&root, domain, base_dir, options, projects.as_ref(), &modules)
}

fn save(
    mut preview: Preview,
    destination: &Path,
    expected_revision: &str,
    edits: BTreeMap<String, String>,
) -> Result<String, CommandError> {
    if preview.revision != expected_revision {
        return Err(error("err.dockerExportChanged"));
    }
    for (filename, content) in edits {
        let original =
            preview.files.get_mut(filename.as_str()).ok_or_else(|| error("err.dockerExportFileUnknown"))?;
        if content.len() as u64 > MAX_FILE || content.contains('\0') {
            return Err(error("err.dockerExportFileEdit").with("file", filename));
        }
        *original = content;
    }
    let parent = destination.parent().ok_or_else(|| error("err.dockerExportFailed"))?;
    match fs::create_dir(parent) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let dir = parent.parent().ok_or_else(|| error("err.dockerExportFailed"))?;
    let parent = child(dir, ".osp-docker")?;
    let domain = destination
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| error("err.dockerExportFailed"))?;
    let destination = parent.join(domain);
    match fs::create_dir(&destination) {
        Ok(()) => {}
        Err(cause) if cause.kind() == ErrorKind::AlreadyExists => {
            return Err(error("err.dockerExportExists").with("path", preview.output));
        }
        Err(cause) => return Err(cause.into()),
    }
    let mut written = Vec::new();
    let result = (|| -> Result<(), CommandError> {
        for (filename, content) in preview.files {
            let path = child(&destination, filename)?;
            let mut file = OpenOptions::new().write(true).create_new(true).open(&path)?;
            written.push(path);
            file.write_all(content.as_bytes())?;
        }
        Ok(())
    })();
    if let Err(cause) = result {
        for file in written {
            let _ = fs::remove_file(file);
        }
        let _ = fs::remove_dir(&destination);
        return Err(cause);
    }
    Ok(external_path(&destination).to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) async fn preview_project_docker(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
    options: Options,
) -> Result<Preview, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        prepare(custom_path.as_deref(), &domain, &base_dir, &options).map(|(preview, _)| preview)
    })
    .await
    .map_err(|_| error("err.dockerExportFailed"))?
}

#[tauri::command]
pub(crate) async fn export_project_docker(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
    options: Options,
    revision: String,
    edits: Option<BTreeMap<String, String>>,
) -> Result<String, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (preview, destination) = prepare(custom_path.as_deref(), &domain, &base_dir, &options)?;
        save(preview, &destination, &revision, edits.unwrap_or_default())
    })
    .await
    .map_err(|_| error("err.dockerExportFailed"))?
}
