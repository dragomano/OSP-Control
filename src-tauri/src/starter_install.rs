//! Manifest-driven one-click installers and their OSPanel prerequisites.
use crate::{
    composer_installer::{self, Codes, Installed, Progress, Snapshot},
    error::CommandError,
    node_package_manager::{self, PackageManager, Runner},
    paths::{external_path, hidden_command, is_valid_module_name, resolve_installation},
    project_database::Database,
    project_modules,
    project_starters::{
        self, ComposerProjectVariant, Document, InstallArchive, InstallConfig, NodeScaffold,
        NodeScaffoldTemplate,
    },
    project_workspace::{base, child, manifest_directory, parse, sections_at},
    starter_setup,
};
use reqwest::{
    StatusCode,
    blocking::{Client, Response},
    header,
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{Manager, ipc::Channel};

pub(crate) const CODES: Codes = Codes {
    install: "err.installFailed",
    timeout: "err.installTimeout",
    environment: "err.installEnvironment",
    conflict: "err.installConflict",
    not_prepared: "err.installNotPrepared",
    recovery: "err.installRecovery",
};

pub(crate) fn state(dir: &Path, id: &str) -> Option<String> {
    crate::project_starter_locale::state(dir, id)
}

fn error(code: &str) -> CommandError {
    CommandError::new(code)
}

fn install_of(doc: &Document) -> Result<&InstallConfig, CommandError> {
    doc.manifest.install.as_ref().ok_or_else(|| error("err.installNotPrepared"))
}

fn project_variant<'a>(
    install: &'a InstallConfig,
    selection: Option<&str>,
) -> Result<Option<&'a ComposerProjectVariant>, CommandError> {
    let Some(selection) = selection else { return Ok(None) };
    install
        .project_variants
        .as_ref()
        .and_then(|variants| variants.items.iter().find(|item| item.selection() == selection))
        .map(Some)
        .ok_or_else(|| error("err.installProjectVariant"))
}

fn starter_modules(
    root: &Path,
    domain: &str,
    base_dir: &str,
    doc: &Document,
) -> Result<(String, String, Option<Database>), CommandError> {
    let domain = crate::paths::normalize_project_domain(domain)?;
    let dir = base(root, &domain, base_dir)?;
    if state(&dir, &doc.manifest.id).as_deref() != Some("pending") {
        return Err(error("err.installNotPrepared"));
    }
    let mut sections = crate::project_workspace::sections_at(&dir)?;
    let mut values = sections.remove(&domain).ok_or_else(|| error("err.installNotPrepared"))?;
    let http = match values.remove("http_engine").as_deref() {
        None | Some("" | "auto") => crate::projects::read_global_project_engines(root)?.http_engine,
        Some(engine) => engine.into(),
    };
    let php = values.remove("php_engine").unwrap_or_default();
    install_of(doc)?.require_php(&php)?;
    crate::projects::validate_starter_engines(root, &http, &php)?;
    Ok((http, php, crate::project_database::read(&dir)?))
}

#[tauri::command(async)]
pub(crate) fn project_starter_module_statuses(
    starter_id: String,
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
) -> Result<BTreeMap<String, String>, CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let doc = project_starters::load(&starter_id)?;
    if install_of(&doc)?.node_scaffold.is_some() {
        base(&root, &domain, &base_dir)?;
        return Ok(BTreeMap::new());
    }
    let (http, php, db) = starter_modules(&root, &domain, &base_dir, &doc)?;
    Ok(project_modules::statuses(&root, &project_modules::required(&http, &php, db.as_ref())))
}

// A preparation may only contain the configuration, the starter directories, the
// starter readme, the placeholder page and the keep-files declared by the manifest.
fn prepared(
    root: &Path,
    domain: &str,
    base_dir: &str,
    doc: &Document,
) -> Result<(PathBuf, String, Snapshot), CommandError> {
    let install = install_of(doc)?;
    let dir = base(root, domain, base_dir)?;
    if state(&dir, &doc.manifest.id).as_deref() != Some("pending") {
        return Err(error("err.installNotPrepared"));
    }
    let files = composer_installer::snapshot(&dir)?;
    let application_dir = doc.manifest.application_dir().ok_or_else(project_starters::invalid)?;
    let web_dir = doc.manifest.install_web_path().ok_or_else(project_starters::invalid)?;
    let placeholder_path = install.placeholder(&web_dir);
    let mut allowed: Vec<String> = doc.manifest.directories.clone();
    allowed.push(".osp".into());
    if let Some(readme) = doc.manifest.readme_path.as_deref().filter(|path| !path.contains('/')) {
        allowed.push(readme.into());
    }
    // Root-level keep-files (a .gitignore, for example) are part of the scaffold.
    for kept in &install.keep {
        if !kept.contains('/') {
            allowed.push(kept.into());
        }
    }
    let nested_conflict = !application_dir.is_empty() && {
        let prefix = format!("{application_dir}/");
        let allowed_inside: Vec<&str> = doc
            .manifest
            .directories
            .iter()
            .filter_map(|item| item.strip_prefix(&prefix))
            .filter_map(|item| item.split('/').next())
            .collect();
        fs::read_dir(chain_dir(&dir, &application_dir)?)?.any(|entry| {
            entry
                .map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    !allowed_inside.iter().any(|item| *item == name.as_str())
                })
                .unwrap_or(true)
        })
    };
    if nested_conflict
        || fs::read_dir(&dir)?.any(|entry| {
            entry
                .map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    !allowed.iter().any(|item| item == &name)
                })
                .unwrap_or(true)
        })
        || files
        .keys()
        .filter(|path| path.starts_with(&web_dir) && path.as_path() != Path::new(&web_dir))
        .any(|path| {
            path != Path::new(&placeholder_path) && !install.keep.iter().any(|kept| Path::new(kept) == path)
        })
    {
        return Err(error("err.installConflict"));
    }
    let placeholder = files
        .get(Path::new(&placeholder_path))
        .and_then(Option::as_deref)
        .ok_or_else(|| error("err.installConflict"))?;
    if !crate::project_starter_locale::matches_placeholder(&dir, &doc.manifest.id, placeholder) {
        return Err(error("err.installConflict"));
    }
    let ini = files
        .get(Path::new(".osp/project.ini"))
        .and_then(Option::as_deref)
        .ok_or_else(|| error("err.installNotPrepared"))?;
    let ini = std::str::from_utf8(ini).map_err(|_| error("err.installNotPrepared"))?;
    let sections = parse(ini)?;
    let values = sections.get(domain).ok_or_else(|| error("err.installNotPrepared"))?;
    let expected_root = format!("{{base_dir}}\\{}", web_dir.replace('/', "\\"));
    let expected_project = if application_dir.is_empty() {
        "{base_dir}".to_string()
    } else {
        format!("{{base_dir}}\\{}", application_dir.replace('/', "\\"))
    };
    if sections.values().any(|values| {
        values.get("project_root").is_none_or(|root| root != &expected_project)
            || values.get("web_root").is_none_or(|root| root.replace('/', "\\") != expected_root)
    }) {
        return Err(error("err.installDirectories"));
    }
    if install.node_scaffold.is_some() {
        let tools = doc.manifest.node_tools.as_ref().ok_or_else(project_starters::invalid)?;
        let engine = crate::node_package_manager::effective_engine(root, &dir, domain)?;
        if tools.version(&engine).is_none() {
            return Err(tools.runtime_required());
        }
        return Ok((dir, engine, files));
    }
    let php = values.get("php_engine").cloned().unwrap_or_default();
    if !php.starts_with("PHP-") || !is_valid_module_name(&php) {
        return Err(error("err.installEnvironment"));
    }
    install.require_php(&php)?;
    Ok((dir, php, files))
}

// The composer payload must contain the files and package name the manifest declares.
fn payload(stage: &Path, doc: &Document) -> Result<PathBuf, CommandError> {
    let install = install_of(doc)?;
    let application = child(stage, "application")?;
    crate::update_files::safe_tree(&application)?;
    for path in &install.payload.files {
        let mut current = application.clone();
        for part in path.split('/') {
            current = child(&current, part)?;
        }
        // The missing path is reported so a layout change in the upstream package
        // can be diagnosed without the (already deleted) staging directory.
        if !current.is_file() {
            return Err(error("err.installPayloadFile").with("path", path.clone()));
        }
    }
    // The package name identifies a downloaded archive. A composer create-project
    // installs exactly the requested package, and upstream projects are free to
    // publish a different name inside composer.json, so checking it there would
    // reject complete applications.
    if let (Some(name), Some(_)) = (&install.payload.composer_name, &install.archive) {
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(application.join("composer.json"))?)
                .map_err(|_| error("err.installPayloadFile").with("path", "composer.json"))?;
        if json["name"] != *name {
            return Err(error("err.installPayloadName")
                .with("name", name.clone())
                .with("actual", json["name"].as_str().unwrap_or_default()));
        }
    }
    if child(&application, ".osp")?.exists() {
        return Err(error("err.installPayload"));
    }
    let application_dir = doc.manifest.application_dir().ok_or_else(project_starters::invalid)?;
    if application_dir.is_empty() {
        return Ok(application);
    }
    // Publish a project wrapper containing the application at its declared nested root.
    // OSPanel metadata stays at the project root and is copied there by the publisher.
    let published = child(stage, "published")?;
    fs::create_dir(&published)?;
    let destination = chain_dir(&published, &application_dir)?;
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&application, &destination)?;
    Ok(published)
}

// Resolve the application inside a staged or published project wrapper.
fn application_root(published: &Path, doc: &Document) -> Result<PathBuf, CommandError> {
    let directory = doc.manifest.application_dir().ok_or_else(project_starters::invalid)?;
    chain_dir(published, &directory)
}

// Renders a configuration template: escaped database values plus raw hex salts.
fn render_config(
    template: &str,
    escaped: &[(&'static str, String)],
    randoms: &[(String, String)],
) -> Result<String, CommandError> {
    let mut text = String::new();
    let mut remaining = template;
    while let Some((before, after)) = remaining.split_once('{') {
        text.push_str(before);
        let length = after.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count();
        if length > 0 && after.as_bytes().get(length) == Some(&b'}') {
            let key = &after[..length];
            let value = escaped
                .iter()
                .map(|(key, value)| (*key, value))
                .chain(randoms.iter().map(|(key, value)| (key.as_str(), value)))
                .find_map(|(name, value)| (name == key).then_some(value))
                .ok_or_else(|| error("err.installPayload"))?;
            text.push_str(value);
            remaining = &after[length + 1..];
        } else {
            text.push('{');
            remaining = after;
        }
    }
    text.push_str(remaining);
    Ok(text)
}

// Environment entries can be skipped when a database value is unavailable.
fn expand(template: &str, values: &[(&'static str, String)]) -> Option<String> {
    let mut result = template.to_string();
    for (key, value) in values {
        result = result.replace(&format!("{{{key}}}"), value);
    }
    (!result.contains('{')
        || values.iter().any(|(key, value)| !value.is_empty() && template.contains(&format!("{{{key}}}"))))
    .then_some(result)
}

// Percent-encoding for values embedded in a connection URL.
fn url_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

// SQLite connection values for a file at <project>/<dir>/<name>.
fn sqlite_values(project: &Path, dir: &str, name: &str) -> Vec<(&'static str, String)> {
    let path = external_path(&project.join(dir).join(name)).to_string_lossy().replace('\\', "/");
    vec![("sqliteFile", path.clone()), ("dbUrl", format!("sqlite:///{path}"))]
}

// Engine-appropriate connection values. The SQLite file is created inside the
// staging application; `project` is the location the published .env refers to.
fn connection_values(
    connection: &crate::project_database::Connection,
    application: &Path,
    project: &Path,
    install: &InstallConfig,
) -> Result<Vec<(&'static str, String)>, CommandError> {
    let db = &connection.db;
    let mut values = vec![
        ("dbHost", connection.host.clone()),
        ("dbPort", connection.port.to_string()),
        ("dbName", db.name.clone()),
        ("dbUsername", db.username.clone()),
        ("dbPassword", db.password.clone()),
        ("dbConnection", if db.engine.starts_with("PostgreSQL-") { "pgsql".into() } else { "mysql".into() }),
    ];
    if db.engine == "sqlite" {
        let dir = install.sqlite_dir.as_deref().unwrap_or("var");
        let name = format!("{}.sqlite", db.name);
        create_sqlite_file(application, dir, &db.name)?;
        values.extend(sqlite_values(project, dir, &name));
    } else if db.engine.starts_with("PostgreSQL-") {
        values.push((
            "dbUrl",
            format!(
                "postgresql://{}:{}@{}:{}/{}",
                url_encode(&db.username),
                url_encode(&db.password),
                connection.host,
                connection.port,
                url_encode(&db.name)
            ),
        ));
    } else {
        values.push((
            "dbUrl",
            format!(
                "mysql://{}:{}@{}:{}/{}",
                url_encode(&db.username),
                url_encode(&db.password),
                connection.host,
                connection.port,
                url_encode(&db.name)
            ),
        ));
    }
    Ok(values)
}

pub(crate) fn chain_dir(base: &Path, relative: &str) -> Result<PathBuf, CommandError> {
    let mut current = base.to_path_buf();
    // Empty segments arise from an empty relative path or double slashes;
    // child(parent, "") would validate parent against itself and fail.
    for part in relative.split('/').filter(|part| !part.is_empty()) {
        current = child(&current, part)?;
    }
    Ok(current)
}

pub(crate) fn create_sqlite_file(application: &Path, dir: &str, name: &str) -> Result<String, CommandError> {
    let name = format!("{name}.sqlite");
    let path = child(&chain_dir(application, dir)?, &name)?;
    fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    Ok(format!("{dir}/{name}"))
}

fn configure_files(
    application: &Path,
    doc: &Document,
    install: &InstallConfig,
    connection: &crate::project_database::Connection,
    values: &[(&'static str, String)],
) -> Result<(), CommandError> {
    let host_port = if connection.host.contains(':') {
        format!("[{}]:{}", connection.host, connection.port)
    } else {
        format!("{}:{}", connection.host, connection.port)
    };
    let driver = if connection.db.engine.starts_with("PostgreSQL-") {
        "postgresql"
    } else if connection.db.engine == "sqlite" {
        "sqlite"
    } else {
        "mysql"
    };
    let escaped: Vec<_> = values
        .iter()
        .map(|(key, value)| (*key, crate::project_database::php_string(value)))
        .chain([
            ("dbHostPort", crate::project_database::php_string(&host_port)),
            ("dbModule", crate::project_database::php_string(&connection.db.engine)),
            ("dbDriver", crate::project_database::php_string(driver)),
            ("dbPortNumber", connection.port.to_string()),
        ])
        .collect();
    let randoms: Vec<_> = install
        .random_hex
        .iter()
        .map(|(name, bytes)| Ok((name.clone(), hex(&random_bytes(*bytes)?))))
        .collect::<Result<_, CommandError>>()?;
    for file in &install.config_files {
        let template = doc.assets.get(&file.template).ok_or_else(|| error("err.installPayload"))?;
        let text = render_config(template, &escaped, &randoms)?;
        let target = chain_dir(application, &file.to)?;
        let mut output = fs::OpenOptions::new().write(true).create_new(true).open(target)?;
        output.write_all(text.as_bytes())?;
        output.sync_all()?;
    }
    for patch in &install.config_patches {
        let asset = doc.assets.get(&patch.template).ok_or_else(|| error("err.installPayload"))?;
        let replacements: BTreeMap<String, String> =
            serde_json::from_str(asset).map_err(|_| error("err.installPayload"))?;
        let target = chain_dir(application, &patch.to)?;
        let mut text = crate::project_workspace::read(&target)?.ok_or_else(|| error("err.installPayload"))?;
        let crlf = text.contains("\r\n");
        for (search, template) in replacements {
            let search = if crlf { search.replace('\n', "\r\n") } else { search };
            let mut matches = text.match_indices(&search);
            let (start, _) = matches.next().ok_or_else(|| error("err.installPayload"))?;
            if matches.next().is_some() {
                return Err(error("err.installPayload"));
            }
            let replacement = render_config(&template, &escaped, &randoms)?;
            let replacement = if crlf { replacement.replace('\n', "\r\n") } else { replacement };
            text.replace_range(start..start + search.len(), &replacement);
        }
        fs::write(target, text)?;
    }
    Ok(())
}

// Configure the staged application before it is published.
fn setup(
    root: &Path,
    project: &Path,
    domain: &str,
    application: &Path,
    php: &str,
    doc: &Document,
    channel: &Channel<Progress>,
) -> Result<(), CommandError> {
    setup_with_console(root, project, domain, application, doc, channel, |steps| {
        let module = child(&child(root, "modules")?, php)?;
        let executable = child(&module, "php.exe")?;
        let ini = child(&module, "php.ini")?;
        for args in steps {
            let mut command = hidden_command(external_path(&executable));
            command
                .current_dir(external_path(application))
                .arg("-c")
                .arg(external_path(&ini))
                .args(args)
                .env("PHPRC", external_path(&ini));
            composer_installer::run(&CODES, &mut command, channel)?;
        }
        Ok(())
    })
}

fn setup_with_console(
    root: &Path,
    project: &Path,
    domain: &str,
    application: &Path,
    doc: &Document,
    channel: &Channel<Progress>,
    mut run_console: impl FnMut(&[Vec<String>]) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let install = install_of(doc)?;
    composer_installer::progress(channel, "database", String::new());
    let stage = application.parent().ok_or_else(|| error("err.installPayload"))?;
    let osp = child(project, ".osp")?;
    let metadata = child(&osp, "database.json").is_ok_and(|path| path.exists());
    let mut connection = crate::project_database::provision(root, project, stage)?;
    // A scaffold without database metadata may fall back to a default SQLite file.
    if connection.is_none() && !metadata && install.sqlite_fallback {
        connection = Some(crate::project_database::Connection {
            db: serde_json::from_str(r#"{"engine":"sqlite","name":"database"}"#)
                .map_err(|_| error("err.installFailed"))?,
            host: String::new(),
            port: 0,
        });
    }
    let mut values: Vec<(&'static str, String)> =
        vec![("url", composer_installer::application_url(&CODES, root, project, domain)?)];
    if let Some(connection) = &connection {
        values.extend(connection_values(connection, application, project, install)?);
    }
    let source = install.env_source.as_deref().unwrap_or(".env");
    let source_path = child(application, source).map_err(|_| error("err.installPayload"))?;
    // Keep an existing environment file (for example .env.example renamed by the
    // starter), but do not create an empty .env for starters with no env config.
    let had_env_source = fs::read_to_string(&source_path).is_ok();
    let mut env =
        if had_env_source { fs::read_to_string(&source_path).unwrap_or_default() } else { String::new() };
    let apply = |env: &mut String, map: &BTreeMap<String, String>, values: &[(&'static str, String)]| {
        for (key, template) in map {
            if let Some(value) = expand(template, values) {
                *env = crate::project_database::env_set(env, key, &value);
            }
        }
    };
    apply(&mut env, &install.env, &values);
    if let Some(connection) = &connection {
        if connection.db.engine == "sqlite" {
            apply(&mut env, &install.env_sqlite, &values);
        } else {
            apply(&mut env, &install.env_server, &values);
        }
    }
    // Console commands execute before publication, so SQLite must point to the
    // existing staged file, not the still-unpublished project database.
    let mut console_env = env.clone();
    if let Some(connection) = &connection {
        if connection.db.engine == "sqlite" {
            let mut staged_values = values.clone();
            for (key, value) in sqlite_values(
                application,
                install.sqlite_dir.as_deref().unwrap_or("var"),
                &format!("{}.sqlite", connection.db.name),
            ) {
                if let Some((_, current)) = staged_values.iter_mut().find(|(name, _)| *name == key) {
                    *current = value;
                }
            }
            apply(&mut console_env, &install.env, &staged_values);
            apply(&mut console_env, &install.env_sqlite, &staged_values);
        }
    }
    // Write .env only when the starter actually configures environment variables
    // or an environment file already existed; otherwise no .env is created.
    let write_env = had_env_source || !console_env.trim().is_empty();
    if write_env {
        fs::write(child(application, ".env")?, &console_env)?;
    }
    if let Some(connection) = &connection {
        if !install.config_files.is_empty() || !install.config_patches.is_empty() {
            composer_installer::progress(channel, "configuring", String::new());
            configure_files(application, doc, install, connection, &values)?;
        }
    }
    if !install.console.is_empty() {
        composer_installer::progress(channel, "configuring", String::new());
        run_console(&install.console)?;
    }
    if connection.is_some() {
        run_console(&install.console_with_db)?;
    }
    // Preserve values written by console commands and replace staged SQLite paths
    // only in the environment variables managed by the manifest.
    if write_env {
        if let Some(connection) = &connection {
            if connection.db.engine == "sqlite" {
                let mut published_env = fs::read_to_string(child(application, ".env")?)?;
                apply(&mut published_env, &install.env, &values);
                apply(&mut published_env, &install.env_sqlite, &values);
                fs::write(child(application, ".env")?, published_env)?;
            }
        }
    }
    keep_scaffold_files(application, project, &install.keep)
}

// Keep-files carry scaffold routing and similar assets into the application.
fn keep_scaffold_files(application: &Path, project: &Path, keep: &[String]) -> Result<(), CommandError> {
    for relative in keep {
        let Ok(content) = fs::read(chain_dir(project, relative)?) else { continue };
        let mut target = application.to_path_buf();
        for part in relative.split('/') {
            target = match child(&target, part) {
                Ok(path) => path,
                Err(_) => {
                    fs::create_dir(&target)?;
                    child(&target, part)?
                }
            };
        }
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(target)?;
        file.write_all(&content)?;
    }
    Ok(())
}

// The composer runner declared by the manifest: create-project, then the extra runs.
fn run_composer(
    root: &Path,
    php: &str,
    stage: &Path,
    install: &InstallConfig,
    variant: Option<&ComposerProjectVariant>,
    channel: &Channel<Progress>,
) -> Result<(), CommandError> {
    composer_installer::progress(channel, "installing", String::new());
    let package = variant.map(ComposerProjectVariant::selection);
    let mut command = composer_installer::composer_command(
        &CODES,
        root,
        php,
        stage,
        package.as_deref().unwrap_or(&install.create_project),
        install.scripts,
    )
    .map_err(|e| error("err.installEnvironment").with("detail", e.code))?;
    if variant.is_some() {
        // Some project templates only publish development branches on Packagist.
        command.arg("--stability=dev");
    }
    composer_installer::run(&CODES, &mut command, channel)?;
    let application = child(stage, "application")?;
    for args in &install.then {
        let borrowed: Vec<&str> = args.iter().map(String::as_str).collect();
        let mut require = composer_installer::composer_in_project(&CODES, root, php, &application, &borrowed)
            .map_err(|e| error("err.installEnvironment").with("detail", e.code))?;
        composer_installer::run(&CODES, &mut require, channel)?;
    }
    Ok(())
}

// --- The archive engine: download, verify, extract and move ---

// Pre-scan: every entry must live inside the declared directory and the
// uncompressed size stays within the manifest cap.
fn validate_zip(archive: &Path, from_dir: &str, max_bytes: u64) -> Result<(), CommandError> {
    let mut zip = zip::ZipArchive::new(fs::File::open(archive)?).map_err(|_| error("err.installArchive"))?;
    let mut total = 0u64;
    for index in 0..zip.len() {
        let entry = zip.by_index(index).map_err(|_| error("err.installArchive"))?;
        // An empty from_dir means the archive's files live at its root (no
        // wrapper directory, for example a nightly build package).
        if !from_dir.is_empty() && !entry.name().starts_with(&format!("{from_dir}/")) {
            return Err(error("err.installArchive"));
        }
        total = total.checked_add(entry.size()).ok_or_else(|| error("err.installArchive"))?;
        if total > max_bytes {
            return Err(error("err.installArchive"));
        }
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_bytes(count: u32) -> Result<Vec<u8>, CommandError> {
    let mut bytes = vec![0; count as usize];
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom};
        BCryptGenRandom(None, &mut bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
            .ok()
            .map_err(|_| error("err.installFailed"))?;
    }
    #[cfg(not(windows))]
    fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn network(e: impl std::fmt::Debug) -> CommandError {
    let _ = e;
    error("err.installDownload")
}

// HTTPS-only downloads with a bounded redirect chain: the URLs come from a
// local starter manifest, so the trust anchor is the manifest author.
fn https_client() -> Result<reqwest::blocking::Client, CommandError> {
    reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(300))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || attempt.url().scheme() != "https" {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| error("err.installDownload"))
}

fn fetch_small(client: &reqwest::blocking::Client, url: &str, max: u64) -> Result<Vec<u8>, CommandError> {
    let response = client.get(url).send().and_then(|r| r.error_for_status()).map_err(network)?;
    let mut result = Vec::new();
    response.take(max + 1).read_to_end(&mut result).map_err(network)?;
    if result.len() as u64 > max {
        return Err(error("err.installDownload"));
    }
    Ok(result)
}

// Walks a JSON catalog by a declared key path ("offers" -> [0] -> "current").
fn version_path(json: &serde_json::Value, path: &[String]) -> Result<String, CommandError> {
    let mut node = json;
    for key in path {
        node = match key.parse::<usize>() {
            Ok(index) => node.get(index),
            Err(_) => node.get(key),
        }
        .ok_or_else(|| error("err.installDownload"))?;
    }
    let version = node.as_str().ok_or_else(|| error("err.installDownload"))?;
    if version.len() > 24
        || !(2..=3).contains(&version.split('.').count())
        || version.split('.').any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(error("err.installDownload"));
    }
    Ok(version.to_owned())
}

fn digest_hex(path: &Path, algorithm: &str) -> Result<String, CommandError> {
    let bytes = fs::read(path)?;
    match algorithm {
        // 40-hex checksums ride on the platform SHA-1; 64-hex on the SHA-2 crate.
        "sha1" => {
            #[cfg(windows)]
            {
                use windows::Win32::Security::Cryptography::{BCRYPT_SHA1_ALG_HANDLE, BCryptHash};
                let mut digest = [0; 20];
                unsafe {
                    BCryptHash(BCRYPT_SHA1_ALG_HANDLE, None, &bytes, &mut digest)
                        .ok()
                        .map_err(|_| error("err.installChecksum"))?;
                }
                Ok(hex(&digest))
            }
            #[cfg(not(windows))]
            {
                let _ = bytes;
                Err(error("err.installChecksum"))
            }
        }
        _ => {
            let mut hasher = Sha256::new();
            hasher.update(&bytes);
            Ok(hex(&hasher.finalize()))
        }
    }
}

const UNVALIDATED_ARCHIVE_TTL: Duration = Duration::from_secs(24 * 3600);

#[derive(serde::Deserialize, serde::Serialize)]
struct ArchiveReceipt {
    resolved_url_hash: String,
    etag: Option<String>,
    last_modified: Option<String>,
    revalidate: bool,
}

impl ArchiveReceipt {
    fn from_response(url: &str, response: &Response) -> Option<Self> {
        let headers = response.headers();
        let cache_control = |directive: &str| {
            headers
                .get_all(header::CACHE_CONTROL)
                .iter()
                .filter_map(|value| value.to_str().ok())
                .flat_map(|value| value.split(','))
                .any(|value| {
                    value.split('=').next().unwrap_or_default().trim().eq_ignore_ascii_case(directive)
                })
        };
        if cache_control("no-store") {
            return None;
        }
        let validator = |name| {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .filter(|value| !value.is_empty() && value.len() <= 1024)
                .map(str::to_owned)
        };
        Some(Self {
            resolved_url_hash: hex(&Sha256::digest(url)),
            etag: validator(header::ETAG),
            last_modified: validator(header::LAST_MODIFIED),
            revalidate: cache_control("no-cache") || cache_control("must-revalidate"),
        })
    }
}

struct ArchiveCache {
    zip: PathBuf,
    receipt: PathBuf,
    partial: PathBuf,
}

impl ArchiveCache {
    fn new(base: &Path, source_url: &str) -> Result<Self, CommandError> {
        fs::create_dir_all(base)?;
        let dir = composer_installer::ensure_dir(&fs::canonicalize(base)?, "starter-archives")?;
        // Keep one archive per source, even when a release catalog changes the resolved URL.
        let key = hex(&Sha256::digest(source_url));
        Ok(Self {
            zip: child(&dir, &format!("{key}.zip"))?,
            receipt: child(&dir, &format!("{key}.json"))?,
            partial: child(&dir, &format!("{key}.part"))?,
        })
    }

    fn lookup(&self, url: &str, max_bytes: u64) -> Option<(ArchiveReceipt, bool)> {
        let zip = fs::metadata(&self.zip).ok()?;
        if !zip.is_file() || zip.len() > max_bytes || !self.receipt.is_file() {
            return None;
        }
        let receipt: ArchiveReceipt =
            serde_json::from_reader(fs::File::open(&self.receipt).ok()?.take(8192)).ok()?;
        if receipt.resolved_url_hash != hex(&Sha256::digest(url)) {
            return None;
        }
        let fresh = zip
            .modified()
            .and_then(|time| time.elapsed().map_err(std::io::Error::other))
            .is_ok_and(|age| age < UNVALIDATED_ARCHIVE_TTL);
        Some((receipt, fresh))
    }

    fn invalidate(&self) -> std::io::Result<()> {
        match fs::remove_file(&self.receipt) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    fn store(&self, source: &Path, receipt: &ArchiveReceipt) -> Result<(), CommandError> {
        let _ = fs::remove_file(&self.partial);
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&self.partial)?;
        let result = (|| {
            std::io::copy(&mut fs::File::open(source)?, &mut file)?;
            file.sync_all()?;
            drop(file);
            // A failure between replacing the ZIP and recording its validators is a cache miss.
            self.invalidate()?;
            fs::rename(&self.partial, &self.zip)?;
            let file = fs::OpenOptions::new().write(true).create_new(true).open(&self.receipt)?;
            serde_json::to_writer(file, receipt).map_err(network)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&self.partial);
        }
        result
    }
}

fn fetch_checksum(client: &Client, url: &str) -> Result<(String, &'static str), CommandError> {
    let raw = String::from_utf8(fetch_small(client, url, 512)?).map_err(network)?;
    let raw = raw.trim();
    let algorithm = match raw.len() {
        40 => "sha1",
        64 => "sha256",
        _ => return Err(error("err.installChecksum")),
    };
    if !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(error("err.installChecksum"));
    }
    Ok((raw.to_ascii_lowercase(), algorithm))
}

fn verify_checksum(path: &Path, expected: Option<&(String, &str)>) -> Result<(), CommandError> {
    if let Some((expected, algorithm)) = expected {
        if !digest_hex(path, algorithm)?.eq_ignore_ascii_case(expected) {
            return Err(error("err.installChecksum"));
        }
    }
    Ok(())
}

fn download_archive(
    mut response: Response,
    path: &Path,
    max_bytes: u64,
    channel: &Channel<Progress>,
) -> Result<(), CommandError> {
    if response.status() != StatusCode::OK {
        return Err(error("err.installDownload"));
    }
    if response.content_length().is_some_and(|n| n > max_bytes) {
        return Err(error("err.installArchive"));
    }
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    let mut downloaded = 0u64;
    let mut buffer = [0; 65536];
    loop {
        let count = response.read(&mut buffer).map_err(network)?;
        if count == 0 {
            break;
        }
        downloaded += count as u64;
        if downloaded > max_bytes {
            return Err(error("err.installArchive"));
        }
        file.write_all(&buffer[..count])?;
        let _ = channel.send(Progress {
            phase: "downloading",
            output: String::new(),
            downloaded: Some(downloaded),
            total: response.content_length(),
        });
    }
    file.sync_all()?;
    Ok(())
}

fn extract_archive(
    path: &Path,
    unpacked: &Path,
    archive: &InstallArchive,
    channel: &Channel<Progress>,
) -> Result<PathBuf, CommandError> {
    composer_installer::progress(channel, "extracting", String::new());
    validate_zip(path, &archive.extract.from_dir, archive.max_archive_bytes.saturating_mul(3))?;
    // Bundled Composer dependencies can exceed the module extractor's 10,000-entry cap.
    crate::update_files::extract_selected(path, unpacked, 20_000, 800_000_000, |_| true)
        .map_err(|_| error("err.installArchive"))?;
    let source = chain_dir(unpacked, &archive.extract.from_dir)?;
    for path in &archive.extract.required_files {
        if !chain_dir(&source, path)?.is_file() {
            return Err(error("err.installArchive"));
        }
    }
    if child(&source, ".osp")?.exists() {
        return Err(error("err.installArchive"));
    }
    Ok(source)
}

fn place_archive(stage: &Path, source: &Path, archive: &InstallArchive) -> Result<(), CommandError> {
    if archive.extract.to == "." {
        fs::rename(source, child(stage, "application")?)?;
        return Ok(());
    }
    let application = composer_installer::ensure_dir(stage, "application")?;
    let parts: Vec<&str> = archive.extract.to.split('/').collect();
    let mut target = application.clone();
    for part in &parts[..parts.len() - 1] {
        target = composer_installer::ensure_dir(&target, part)?;
    }
    let destination = child(&target, parts[parts.len() - 1])?;
    fs::rename(source, &destination)?;
    Ok(())
}

fn run_archive(
    stage: &Path,
    doc: &Document,
    php: &str,
    client: &Client,
    cache_root: Option<&Path>,
    channel: &Channel<Progress>,
) -> Result<(), CommandError> {
    let install = install_of(doc)?;
    let archive = install.archive.as_ref().ok_or_else(|| error("err.installNotPrepared"))?;
    install.require_php(php)?;
    composer_installer::progress(channel, "downloading", String::new());
    let version = php.strip_prefix("PHP-").unwrap_or_default();
    let source_url = archive.url.replace("{phpVersion}", version);
    let mut url = source_url.clone();
    let mut checksum_url = archive.checksum_url.clone();
    if let Some(release) = &archive.release {
        let catalog = fetch_small(client, &release.url, 1_048_576)?;
        let json: serde_json::Value =
            serde_json::from_slice(&catalog).map_err(|_| error("err.installDownload"))?;
        let version = version_path(&json, &release.path)?;
        url = url.replace("{version}", &version);
        checksum_url = checksum_url.map(|url| url.replace("{version}", &version));
    }
    let expected = match archive.sha256.as_ref().or_else(|| archive.sha256_by_php_version.get(version)) {
        Some(digest) => Some((digest.clone(), "sha256")),
        None => checksum_url.as_deref().map(|url| fetch_checksum(client, url)).transpose()?,
    };
    let cache = cache_root.and_then(|base| ArchiveCache::new(base, &source_url).ok());
    let mut download = None;
    if let Some(cache) = &cache
        && let Some((receipt, fresh)) = cache.lookup(&url, archive.max_archive_bytes)
    {
        let mut reuse = expected.is_some();
        if !reuse {
            if receipt.etag.is_some() || receipt.last_modified.is_some() {
                let mut request = client.get(&url);
                if let Some(etag) = receipt.etag {
                    request = request.header(header::IF_NONE_MATCH, etag);
                }
                if let Some(last_modified) = receipt.last_modified {
                    request = request.header(header::IF_MODIFIED_SINCE, last_modified);
                }
                let response = request.send().map_err(network)?;
                reuse = response.status() == StatusCode::NOT_MODIFIED;
                if !reuse {
                    download = Some(response);
                }
            } else {
                reuse = fresh && !receipt.revalidate;
            }
        }
        if reuse {
            let source = verify_checksum(&cache.zip, expected.as_ref()).and_then(|()| {
                let unpacked = child(stage, "unpacked-cache")?;
                extract_archive(&cache.zip, &unpacked, archive, channel)
            });
            if let Ok(source) = source {
                return place_archive(stage, &source, archive);
            }
            let _ = cache.invalidate();
            composer_installer::progress(channel, "downloading", String::new());
        }
    }
    let response = match download {
        Some(response) => response,
        None => client.get(&url).send().map_err(network)?,
    };
    let receipt = ArchiveReceipt::from_response(&url, &response);
    let archive_path = child(stage, "package-archive")?;
    download_archive(response, &archive_path, archive.max_archive_bytes, channel)?;
    verify_checksum(&archive_path, expected.as_ref())?;
    let source = extract_archive(&archive_path, &child(stage, "unpacked")?, archive, channel)?;
    place_archive(stage, &source, archive)?;
    if let Some(cache) = cache {
        if let Some(receipt) = receipt {
            let _ = cache.store(&archive_path, &receipt);
        } else {
            let _ = cache.invalidate();
        }
    }
    Ok(())
}

fn scaffold_template<'a>(
    scaffold: &'a NodeScaffold,
    selection: Option<&str>,
) -> Result<&'a NodeScaffoldTemplate, CommandError> {
    match selection {
        None => scaffold.templates.first(),
        Some(id) => scaffold.templates.iter().find(|item| item.id == id),
    }
    .ok_or_else(|| error("err.installProjectVariant"))
}

fn custom_scaffold_preset(value: &str) -> Option<String> {
    if value.len() > 256 {
        return None;
    }
    if project_starters::valid_id(value) {
        return Some(value.into());
    }
    let value = value.strip_prefix("https://github.com/").unwrap_or(value);
    let (repository, reference) =
        value.split_once('#').map_or((value, None), |(repo, name)| (repo, Some(name)));
    let (owner, repository) = repository.split_once('/')?;
    let repository = repository.strip_suffix(".git").unwrap_or(repository);
    let valid_part = |part: &str, extra: &[u8]| {
        part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || extra.contains(&byte))
            && !part.contains("..")
            && !part.ends_with('.')
    };
    if !valid_part(owner, b"-")
        || !valid_part(repository, b"-_.")
        || reference.is_some_and(|name| !name.split('/').all(|part| valid_part(part, b"-_.")))
    {
        return None;
    }
    Some(match reference {
        Some(name) => format!("{owner}/{repository}#{name}"),
        None => format!("{owner}/{repository}"),
    })
}

fn scaffold_preset<'a>(
    scaffold: &'a NodeScaffold,
    selection: Option<&str>,
) -> Result<(Option<&'a NodeScaffoldTemplate>, String), CommandError> {
    if let Some(value) = selection.and_then(|selection| selection.strip_prefix("custom:")) {
        let preset = scaffold
            .custom_template
            .as_ref()
            .and_then(|_| custom_scaffold_preset(value))
            .ok_or_else(|| error("err.installProjectVariant"))?;
        return Ok((None, preset));
    }
    let template = scaffold_template(scaffold, selection)?;
    Ok((Some(template), template.preset.clone()))
}

fn scaffold_options_command(
    scaffold: &NodeScaffold,
    selected: &[String],
) -> Result<Option<String>, CommandError> {
    if selected.is_empty() {
        return Ok(None);
    }
    let options = scaffold.options.as_ref().ok_or_else(|| error("err.installProjectVariant"))?;
    if selected.len() > options.items.len() {
        return Err(error("err.installProjectVariant"));
    }
    let items: Vec<_> = options
        .items
        .iter()
        .filter(|item| selected.contains(&item.id))
        .map(|item| item.id.as_str())
        .collect();
    if items.len() != selected.len() {
        return Err(error("err.installProjectVariant"));
    }
    Ok(Some(
        options
            .command
            .iter()
            .map(String::as_str)
            .chain(items)
            .chain(options.flags.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" "),
    ))
}

fn configure_scaffold(
    application: &Path,
    doc: &Document,
    domain: &str,
    template: Option<&NodeScaffoldTemplate>,
) -> Result<(), CommandError> {
    let path = child(application, "package.json")?;
    let mut package = crate::project_tasks::node_package(application)
        .and_then(|value| value.as_object().cloned())
        .ok_or_else(|| CommandError::new("err.installPayloadFile").with("path", "package.json"))?;
    package.insert("name".into(), domain.into());
    let json = serde_json::to_string_pretty(&package).map_err(|_| error("err.installPayload"))?;
    fs::write(path, format!("{json}\n"))?;
    for (destination, asset) in template.into_iter().flat_map(|template| &template.files) {
        let (parent, name) = destination.rsplit_once('/').unwrap_or(("", destination));
        let mut dir = application.to_path_buf();
        for component in parent.split('/').filter(|part| !part.is_empty()) {
            dir = composer_installer::ensure_dir(&dir, component)?;
        }
        fs::write(child(&dir, name)?, doc.assets.get(asset).ok_or_else(project_starters::invalid)?)?;
    }
    Ok(())
}

fn configure_pnpm_builds(
    application: &Path,
    install: &InstallConfig,
    manager: PackageManager,
) -> Result<(), CommandError> {
    if manager != PackageManager::Pnpm || install.pnpm_allowed_builds.is_empty() {
        return Ok(());
    }
    let workspace = child(application, "pnpm-workspace.yaml")?;
    let mut output = match fs::OpenOptions::new().write(true).create_new(true).open(workspace) {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let mut yaml = String::from("allowBuilds:\n");
    for package in install.pnpm_allowed_builds.iter().collect::<std::collections::BTreeSet<_>>() {
        yaml.push_str(&format!("  {package:?}: true\n"));
    }
    output.write_all(yaml.as_bytes())?;
    Ok(())
}

fn run_scaffold_options(
    application: &Path,
    runner: &Runner,
    command: String,
    progress: &Channel<Progress>,
) -> Result<(), CommandError> {
    const SCRIPT: &str = "osp-starter-options";
    let path = child(application, "package.json")?;
    let read_package = || {
        crate::project_tasks::node_package(application)
            .ok_or_else(|| CommandError::new("err.installPayloadFile").with("path", "package.json"))
    };
    let write_package = |package: &serde_json::Value| -> Result<(), CommandError> {
        let json = serde_json::to_string_pretty(package).map_err(|_| error("err.installPayload"))?;
        Ok(fs::write(&path, format!("{json}\n"))?)
    };
    let mut package = read_package()?;
    let scripts = package["scripts"].as_object_mut().ok_or_else(|| error("err.installPayload"))?;
    let original = scripts.insert(SCRIPT.into(), command.into());
    write_package(&package)?;
    // Run through the project manager to resolve local binaries, including Yarn Plug'n'Play.
    composer_installer::run_phase(
        &CODES,
        &mut runner.script_command(application, false, &[], SCRIPT)?,
        progress,
        "installing",
    )?;
    // Read the manifest again because the command may have added dependencies or scripts.
    let mut package = read_package()?;
    let scripts = package["scripts"].as_object_mut().ok_or_else(|| error("err.installPayload"))?;
    if let Some(original) = original {
        scripts.insert(SCRIPT.into(), original);
    } else {
        scripts.remove(SCRIPT);
    }
    write_package(&package)
}

fn install_node_scaffold(
    root: &Path,
    domain: &str,
    base_dir: &str,
    doc: &Document,
    scaffold: &NodeScaffold,
    selection: Option<&str>,
    options: &[String],
    progress: &Channel<Progress>,
) -> Result<Installed, CommandError> {
    let (template, preset) = scaffold_preset(scaffold, selection)?;
    let options_command = scaffold_options_command(scaffold, options)?;
    let domain = crate::paths::normalize_project_domain(domain)?;
    let dir = base(root, &domain, base_dir)?;
    let settings = sections_at(&dir)?;
    let package_dir = manifest_directory(root, &dir, settings.get(&domain), "package.json");
    let manager = node_package_manager::project_manager(&dir, package_dir.as_deref().unwrap_or(&dir))?;
    let install = install_of(doc)?;
    let script = install.node_build_script.as_deref().ok_or_else(project_starters::invalid)?;
    composer_installer::progress(progress, "preparing", String::new());
    composer_installer::install_application(
        &doc.manifest.id,
        &CODES,
        root,
        &domain,
        base_dir,
        |root, domain, base_dir| prepared(root, domain, base_dir, doc),
        |stage| payload(stage, doc),
        |stage, engine| {
            let runner = Runner::resolve(root, engine, manager)?;
            let args = manager.scaffold_args(
                &scaffold.initializer,
                "application",
                &preset,
                scaffold.initializer_flags.as_deref(),
            );
            let mut command = runner.command(stage, false, &[])?;
            if manager == PackageManager::Yarn && runner.yarn_classic(stage)? {
                // Yarn Classic executes the initializer from its global bin directory.
                command
                    .env("YARN_PREFIX", external_path(&child(stage, "yarn-prefix")?))
                    .env("YARN_GLOBAL_FOLDER", external_path(&child(stage, "yarn-global")?));
            }
            composer_installer::run(&CODES, command.args(args), progress)
        },
        || composer_installer::progress(progress, "publishing", String::new()),
        |application, _, _| {
            configure_scaffold(application, doc, &domain, template)?;
            Ok(false)
        },
        |application, engine| {
            let manager = node_package_manager::project_manager(&dir, application)?;
            configure_pnpm_builds(application, install, manager)?;
            let runner = Runner::resolve(root, engine, manager)?;
            let mut command = runner.command(application, false, &[])?;
            let packages = template.map(|template| template.packages.as_slice()).unwrap_or_default();
            if packages.is_empty() {
                command.args(runner.install_args());
            } else {
                command.args(manager.add_args(packages));
            }
            composer_installer::run_phase(&CODES, &mut command, progress, "frontend")?;
            if let Some(command) = options_command {
                run_scaffold_options(application, &runner, command, progress)?;
            }
            composer_installer::run_phase(
                &CODES,
                &mut runner.script_command(application, false, &[], script)?,
                progress,
                "frontend",
            )?;
            let index = child(&child(application, &scaffold.output_dir)?, "index.html")?;
            if !index.is_file() {
                return Err(CommandError::new("err.installPayloadFile")
                    .with("path", format!("{}/index.html", scaffold.output_dir)));
            }
            runner.remember_dependencies(application)
        },
    )
}

#[tauri::command]
pub(crate) async fn install_project_starter(
    app: tauri::AppHandle,
    starter_id: String,
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
    on_progress: Channel<Progress>,
    approved_module_starts: Option<Vec<String>>,
    setup_inputs: Option<starter_setup::Inputs>,
    variant: Option<String>,
    language: Option<String>,
    scaffold_options: Option<Vec<String>>,
) -> Result<Installed, CommandError> {
    let cache_root = app.path().app_cache_dir().ok();
    let language = language.filter(|code| crate::paths::is_valid_lang(code));
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::module_updates::mutation()?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let doc = project_starters::load(&starter_id)?;
        let install = install_of(&doc)?;
        if let Some(scaffold) = &install.node_scaffold {
            return install_node_scaffold(
                &root,
                &domain,
                &base_dir,
                &doc,
                scaffold,
                variant.as_deref(),
                scaffold_options.as_deref().unwrap_or_default(),
                &on_progress,
            );
        }
        let variant = project_variant(install, variant.as_deref())?;
        let dir = base(&root, &domain, &base_dir)?;
        let frontend = if let Some(script) = &install.node_build_script
            && let Some(manager) = crate::node_package_manager::preference(&dir)?
        {
            let engine = crate::node_package_manager::effective_engine(&root, &dir, &domain)?;
            if engine.is_empty() || engine == "auto" {
                None
            } else {
                Some((script, manager, Runner::resolve(&root, &engine, manager)?))
            }
        } else {
            None
        };
        composer_installer::progress(&on_progress, "preparing", String::new());
        composer_installer::install_application(
            &doc.manifest.id,
            &CODES,
            &root,
            &domain,
            &base_dir,
            |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
            |stage| payload(stage, &doc),
            |stage, php| {
                let (http, selected_php, db) = starter_modules(&root, &domain, &base_dir, &doc)?;
                if php != selected_php {
                    return Err(error("err.installConflict"));
                }
                starter_setup::validate(install.setup.as_ref(), db.as_ref(), setup_inputs.as_ref())?;
                let approved = approved_module_starts.as_deref().unwrap_or_default();
                if !approved.is_empty() {
                    composer_installer::progress(&on_progress, "startingModules", String::new());
                }
                project_modules::ensure_ready(
                    &root,
                    &project_modules::required(&http, php, db.as_ref()),
                    db.as_ref(),
                    approved,
                )?;
                composer_installer::progress(&on_progress, "preparing", String::new());
                if install.archive.is_some() {
                    run_archive(stage, &doc, php, &https_client()?, cache_root.as_deref(), &on_progress)
                } else {
                    run_composer(&root, php, stage, install, variant, &on_progress)
                }
            },
            || composer_installer::progress(&on_progress, "publishing", String::new()),
            |published, php, dir| {
                let application = application_root(published, &doc)?;
                match (install.setup.as_ref(), setup_inputs.as_ref()) {
                    (Some(spec), Some(inputs)) => {
                        keep_scaffold_files(&application, dir, &install.keep)?;
                        starter_setup::configure(
                            &root,
                            dir,
                            &domain,
                            &application,
                            php,
                            &doc,
                            spec,
                            install.sqlite_dir.as_deref().unwrap_or("var"),
                            language.as_deref().unwrap_or("en"),
                            inputs,
                            &on_progress,
                        )
                    }
                    _ => setup(&root, dir, &domain, &application, php, &doc, &on_progress).map(|()| false),
                }
            },
            |published, php| {
                let application = application_root(published, &doc)?;
                if let Some((script, manager, runner)) = frontend
                    && let Some(package) = crate::project_tasks::node_package(&application)
                {
                    configure_pnpm_builds(&application, install, manager)?;
                    let module = child(&child(&root, "modules")?, php)?;
                    let ini = external_path(&child(&module, "php.ini")?);
                    let paths = std::slice::from_ref(&module);
                    composer_installer::run_phase(
                        &CODES,
                        runner
                            .command(&application, false, paths)?
                            .env("PHPRC", &ini)
                            .args(runner.install_args()),
                        &on_progress,
                        "frontend",
                    )?;
                    if package["scripts"][script.as_str()].is_string() {
                        composer_installer::run_phase(
                            &CODES,
                            runner.script_command(&application, false, paths, script)?.env("PHPRC", &ini),
                            &on_progress,
                            "frontend",
                        )?;
                    }
                    runner.remember_dependencies(&application)?;
                }
                Ok(())
            },
        )
    })
    .await
    .map_err(|_| error("err.installFailed"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_starters::Manifest;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture {
        root: PathBuf,
        project: PathBuf,
    }
    impl Fixture {
        // A real scaffold of the given starter inside a throwaway installation.
        fn new(id: &str, language: &str) -> Self {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let root = std::env::temp_dir().join(format!("osp-{id}-test-{}-{nonce}", std::process::id()));
            fs::create_dir_all(root.join("home")).unwrap();
            let root = fs::canonicalize(root).unwrap();
            let template = crate::project_templates::template(id).unwrap();
            let files =
                template.files("site.test", "Nginx", "PHP-8.3", "", 3000, 9123, language, None).unwrap();
            let project = template.create(&root.join("home"), "site.test", &files).unwrap();
            Self { root, project }
        }
        fn install(
            &self,
            doc: &Document,
            runner: impl FnOnce(&Path, &str) -> Result<(), CommandError>,
        ) -> Result<Installed, CommandError> {
            composer_installer::install_application(
                &doc.manifest.id,
                &CODES,
                &self.root,
                "site.test",
                self.project.to_str().unwrap(),
                |root, domain, base_dir| prepared(root, domain, base_dir, doc),
                |stage| payload(stage, doc),
                runner,
                || {},
                |_, _, _| Ok(false),
                |_, _| Ok(()),
            )
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn laravel_document() -> Document {
        crate::project_starters::load("laravel").unwrap()
    }

    #[test]
    fn resolves_only_declared_node_options_for_a_synthetic_starter() {
        let mut doc = project_starters::load("astro").unwrap();
        doc.manifest.id = "example-static-site".into();
        project_starters::validate(&doc).unwrap();
        let scaffold = install_of(&doc).unwrap().node_scaffold.as_ref().unwrap();
        let (_, preset) = scaffold_preset(scaffold, Some("blog")).unwrap();
        assert_eq!(preset, "blog");
        let (template, preset) = scaffold_preset(
            scaffold,
            Some("custom:https://github.com/example-org/example-theme.git#release/next"),
        )
        .unwrap();
        assert!(template.is_none());
        assert_eq!(preset, "example-org/example-theme#release/next");
        for invalid in [
            "custom:",
            "custom:--template",
            "custom:https://example.test/owner/theme",
            "custom:owner/theme#./branch",
            "custom:owner/theme/../",
            "custom:owner/theme&echo",
        ] {
            assert!(scaffold_preset(scaffold, Some(invalid)).is_err(), "{invalid}");
        }
        let selected = ["mdx".into(), "react".into()];
        assert_eq!(
            scaffold_options_command(scaffold, &selected).unwrap().as_deref(),
            Some("astro add react mdx --yes")
        );
        assert_eq!(scaffold_options_command(scaffold, &[]).unwrap(), None);
        assert!(scaffold_options_command(scaffold, &["--force".into()]).is_err());
        assert!(scaffold_options_command(scaffold, &["react".into(), "react".into()]).is_err());
        let args = PackageManager::Npm.scaffold_args(
            &scaffold.initializer,
            "application",
            &scaffold.templates[0].preset,
            scaffold.initializer_flags.as_deref(),
        );
        assert_eq!(
            args,
            [
                "create",
                "--yes",
                "astro@latest",
                "application",
                "--",
                "--template",
                "minimal",
                "--yes",
                "--no-install",
                "--no-git",
                "--no-ai",
            ]
        );
        let node = doc.manifest.node_tools.as_ref().unwrap();
        for engine in ["Node-22.23.3", "Node-22.23", "Node-23.1.0", "Node-25.0.0"] {
            assert!(node.version(engine).is_none(), "{engine}");
        }
        for engine in ["Node-22.23.4", "Node-24.0.0"] {
            assert!(node.version(engine).is_some(), "{engine}");
        }
        let mut no_custom = scaffold.clone();
        no_custom.custom_template = None;
        assert!(scaffold_preset(&no_custom, Some("custom:example-org/example-theme")).is_err());
    }

    #[test]
    fn publishes_the_selected_node_template_for_a_synthetic_starter() {
        let mut doc = project_starters::load("vite").unwrap();
        doc.manifest.id = "example-ui".into();
        project_starters::validate(&doc).unwrap();
        let template = crate::project_templates::Template { starter: doc };
        let doc = &template.starter;
        let install = install_of(doc).unwrap();
        let scaffold = install.node_scaffold.as_ref().unwrap();
        let alpine = scaffold_template(scaffold, Some("alpine")).unwrap();
        assert_eq!(alpine.preset, "vanilla");
        assert_eq!(alpine.packages, ["alpinejs"]);
        assert!(scaffold_template(scaffold, Some("--overwrite")).is_err());
        let root = Fixture::new("vite", "en");
        let files = template.files("ui.test", "Nginx", "", "Node-24.0.0", 3000, 0, "en", None).unwrap();
        let project = template.create(&root.root.join("home"), "ui.test", &files).unwrap();
        let base_dir = project.to_str().unwrap();
        let pending = prepared(&root.root, "ui.test", base_dir, doc).unwrap();
        assert_eq!(pending.1, "Node-24.0.0");
        assert!(pending.2.contains_key(Path::new("dist/index.html")));
        composer_installer::install_application(
            &doc.manifest.id,
            &CODES,
            &root.root,
            "ui.test",
            base_dir,
            |root, domain, base_dir| prepared(root, domain, base_dir, doc),
            |stage| payload(stage, doc),
            |stage, _| {
                let application = composer_installer::ensure_dir(stage, "application")?;
                fs::write(application.join("index.html"), "<main>Example</main>")?;
                fs::write(application.join("package.json"), r#"{"name":"application"}"#)?;
                Ok(())
            },
            || {},
            |application, _, _| {
                configure_scaffold(application, doc, "ui.test", Some(alpine))?;
                Ok(false)
            },
            |application, _| {
                assert_eq!(application, fs::canonicalize(&project)?);
                fs::create_dir(application.join("dist"))?;
                fs::write(application.join("dist/index.html"), "<main>Built example</main>")?;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(state(&project, "example-ui").as_deref(), Some("installed"));
        assert!(fs::read_to_string(project.join("index.html")).unwrap().contains("x-data"));
        assert!(fs::read_to_string(project.join("src/main.js")).unwrap().contains("Alpine.start()"));
        assert_eq!(crate::project_tasks::node_package(&project).unwrap()["name"], "ui.test");
    }

    #[test]
    fn resolves_only_declared_composer_variants_for_a_synthetic_starter() {
        let mut doc = laravel_document();
        doc.manifest.id = "example-framework".into();
        let install = doc.manifest.install.as_mut().unwrap();
        let variants = install.project_variants.as_mut().unwrap();
        variants.items.truncate(1);
        variants.items[0].package = "example/kit".into();
        variants.items[0].version = Some("dev-example".into());
        variants.items[0].repository = Some("https://example.test/projects/kit".into());
        project_starters::validate(&doc).unwrap();

        let install = install_of(&doc).unwrap();
        assert!(project_variant(install, None).unwrap().is_none());
        assert_eq!(install.create_project, "laravel/laravel");
        let selected = project_variant(install, Some("example/kit:dev-example")).unwrap().unwrap();
        assert_eq!(selected.selection(), "example/kit:dev-example");
        for value in ["example/kit", "example/removed-kit", "--no-plugins"] {
            assert_eq!(project_variant(install, Some(value)).unwrap_err().code, "err.installProjectVariant");
        }

        let variants = doc.manifest.install.as_mut().unwrap().project_variants.as_mut().unwrap();
        variants.items[0].package = "--no-plugins".into();
        assert!(project_starters::validate(&doc).is_err());
    }

    // A synthetic composer result matching the Laravel manifest payload.
    fn laravel_application(stage: &Path, php: &str) -> Result<(), CommandError> {
        assert_eq!(php, "PHP-8.3");
        for directory in
            ["application/public", "application/vendor", "application/app/Http", "application/database"]
        {
            fs::create_dir_all(stage.join(directory))?;
        }
        for path in ["artisan", ".env.example", "vendor/autoload.php", "app/Http/Controller.php", "README.md"]
        {
            fs::write(stage.join("application").join(path), "synthetic application")?;
        }
        fs::write(stage.join("application/public/index.php"), "<?php // installed application")?;
        fs::write(stage.join("application/composer.json"), r#"{"name":"laravel/laravel"}"#)?;
        Ok(())
    }

    #[test]
    fn nested_project_root_publishes_composer_payload_under_application() {
        let mut doc = project_starters::load("hyde").unwrap();
        doc.manifest.id = "example-nested-site".into();
        project_starters::validate(&doc).unwrap();
        let template = crate::project_templates::Template { starter: doc.clone() };
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let workspace = std::env::temp_dir().join(format!("osp-nested-site-{}-{nonce}", std::process::id()));
        fs::create_dir_all(workspace.join("home")).unwrap();
        let root = fs::canonicalize(workspace).unwrap();
        let home = root.join("home");
        let files = template.files("site.test", "Nginx", "PHP-8.3", "", 3000, 9123, "en", None).unwrap();
        let paths: Vec<_> = files.iter().map(|(path, _)| path.as_str()).collect();
        assert!(paths.contains(&"application/public/index.php"));
        assert!(!paths.contains(&"public/index.php"));
        let project = template.create(&home, "site.test", &files).unwrap();
        fs::write(project.join("application/extra.txt"), "user file").unwrap();
        assert_eq!(
            prepared(&root, "site.test", project.to_str().unwrap(), &doc).unwrap_err().code,
            "err.installConflict"
        );
        fs::remove_file(project.join("application/extra.txt")).unwrap();
        composer_installer::install_application(
            &doc.manifest.id,
            &CODES,
            &root,
            "site.test",
            project.to_str().unwrap(),
            |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
            |stage| payload(stage, &doc),
            |stage, php| {
                assert_eq!(php, "PHP-8.3");
                let app = stage.join("application");
                for path in &install_of(&doc).unwrap().payload.files {
                    let path = app.join(path);
                    fs::create_dir_all(path.parent().unwrap()).unwrap();
                    fs::write(path, "synthetic application").unwrap();
                }
                fs::create_dir_all(app.join("public")).unwrap();
                fs::write(app.join(".env.example"), "SITE_URL=\n").unwrap();
                Ok(())
            },
            || {},
            |published, _, _| {
                let app = application_root(published, &doc)?;
                assert_eq!(app, published.join("application"));
                assert!(!published.join("hyde").exists());
                fs::write(app.join(".env"), "SITE_URL=https://site.test\r\n")?;
                fs::write(app.join("public/index.html"), "<main>built</main>")?;
                Ok(false)
            },
            |published, _| {
                assert_eq!(state(published, &doc.manifest.id).as_deref(), Some("installed"));
                assert!(published.join(".osp/project.ini").is_file());
                assert!(published.join(".osp/hyde-readme.md").is_file());
                assert!(published.join("application/vendor/autoload.php").is_file());
                assert!(published.join("application/public/index.html").is_file());
                assert_eq!(
                    fs::read_to_string(published.join("application/.env")).unwrap(),
                    "SITE_URL=https://site.test\r\n"
                );
                assert!(!published.join("hyde").is_file());
                assert!(!published.join("vendor").exists());
                assert!(!published.join("public").exists());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(state(&project, &doc.manifest.id).as_deref(), Some("installed"));
        assert!(project.join("application/public/index.html").is_file());
        assert!(!project.join("public").exists());
        assert!(!project.join("vendor").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn successful_install_keeps_configuration_and_exact_original_backup() {
        let f = Fixture::new("laravel", "en");
        let doc = laravel_document();
        let before = composer_installer::snapshot(&fs::canonicalize(&f.project).unwrap()).unwrap();
        let result = f.install(&doc, laravel_application).unwrap();
        assert!(f.project.join("app/Http/Controller.php").is_file());
        assert!(!f.project.join("app/app").exists());
        assert_eq!(fs::read_to_string(f.project.join("README.md")).unwrap(), "synthetic application");
        assert_eq!(state(&f.project, "laravel").as_deref(), Some("installed"));
        assert_eq!(
            composer_installer::snapshot(&fs::canonicalize(&result.backup_path).unwrap()).unwrap(),
            before
        );
        assert!(f.install(&doc, laravel_application).is_err());
        assert_eq!(fs::read_dir(f.root.join("temp")).unwrap().count(), 0);
    }

    #[test]
    fn composer_package_name_is_verified_only_for_archive_payloads() {
        let f = Fixture::new("laravel", "en");
        let mut doc = laravel_document();
        doc.manifest.install.as_mut().unwrap().payload.composer_name = Some("laravel/framework".into());
        // The synthetic application declares laravel/laravel; a create-project run
        // already installs the requested package, so the rename must not fail it.
        f.install(&doc, laravel_application).unwrap();
        assert!(f.project.join("artisan").is_file());
    }

    #[test]
    fn failed_composer_or_incomplete_payload_leaves_original_files() {
        let doc = laravel_document();
        for incomplete in [false, true] {
            let f = Fixture::new("laravel", "en");
            let before = composer_installer::snapshot(&fs::canonicalize(&f.project).unwrap()).unwrap();
            let error = f
                .install(&doc, |stage, _| {
                    fs::create_dir(stage.join("application"))?;
                    fs::write(stage.join("application/partial.txt"), "partial")?;
                    if incomplete { Ok(()) } else { Err(error("err.installFailed")) }
                })
                .unwrap_err();
            assert_eq!(error.code, if incomplete { "err.installPayloadFile" } else { "err.installFailed" });
            if incomplete {
                // The first payload file of the Laravel manifest is the missing one.
                assert_eq!(error.params.get("path").map(String::as_str), Some("artisan"));
            }
            assert_eq!(composer_installer::snapshot(&fs::canonicalize(&f.project).unwrap()).unwrap(), before);
            assert_eq!(state(&f.project, "laravel").as_deref(), Some("pending"));
            assert!(!f.root.join("backups").exists());
        }
    }

    #[test]
    fn extra_files_and_edited_placeholder_prevent_installation_before_the_runner() {
        let doc = laravel_document();
        for path in ["public/keep.txt", "public/index.php", "composer.json", "var/cache"] {
            let f = Fixture::new("laravel", "en");
            fs::create_dir_all(f.project.join(path).parent().unwrap()).unwrap();
            fs::write(f.project.join(path), "user content").unwrap();
            let before = composer_installer::snapshot(&fs::canonicalize(&f.project).unwrap()).unwrap();
            let error = f.install(&doc, |_, _| panic!("must not start Composer")).unwrap_err();
            assert_eq!(error.code, "err.installConflict");
            assert_eq!(composer_installer::snapshot(&fs::canonicalize(&f.project).unwrap()).unwrap(), before);
            assert!(!f.root.join("temp").exists());
        }
    }

    #[test]
    fn setup_applies_env_maps_sqlite_file_and_keep_files() {
        let f = Fixture::new("symfony", "en");
        let doc = crate::project_starters::load("symfony").unwrap();
        let app = f.root.join("staged-application");
        for directory in ["public", "var"] {
            fs::create_dir_all(app.join(directory)).unwrap();
        }
        fs::write(app.join(".env"), "# comment\n").unwrap();
        fs::write(f.project.join(".osp/database.json"), r#"{"engine":"sqlite","name":"site_db"}"#).unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        setup(&f.root, &f.project, "site.test", &app, "PHP-8.3", &doc, &channel).unwrap();
        let env = fs::read_to_string(app.join(".env")).unwrap();
        assert!(env.contains("DATABASE_URL=\"sqlite:///"));
        assert!(env.contains("/var/site_db.sqlite\""));
        assert!(app.join("var/site_db.sqlite").is_file());
        // The keep-file of the scaffold is carried into the staged application.
        assert_eq!(
            fs::read_to_string(app.join("public/.htaccess")).unwrap(),
            fs::read_to_string(f.project.join("public/.htaccess")).unwrap()
        );
    }

    #[test]
    fn sqlite_console_setup_uses_existing_staged_database_and_publishes_final_paths() {
        for (id, metadata) in [("laravel", true), ("laravel", false), ("symfony", true)] {
            let f = Fixture::new(id, "en");
            let doc = crate::project_starters::load(id).unwrap();
            let install = install_of(&doc).unwrap();
            let sqlite_dir = install.sqlite_dir.as_deref().unwrap_or("var");
            let name = if metadata { "site_db.sqlite" } else { "database.sqlite" };
            if metadata {
                fs::write(f.project.join(".osp/database.json"), r#"{"engine":"sqlite","name":"site_db"}"#)
                    .unwrap();
            }
            let mut console_calls = 0;
            composer_installer::install_application(
                id,
                &CODES,
                &f.root,
                "site.test",
                f.project.to_str().unwrap(),
                |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
                |stage| payload(stage, &doc),
                |stage, _| {
                    let app = stage.join("application");
                    for relative in &install.payload.files {
                        let path = app.join(relative);
                        fs::create_dir_all(path.parent().unwrap())?;
                        fs::write(path, "synthetic application")?;
                    }
                    fs::create_dir_all(app.join(sqlite_dir))?;
                    fs::write(app.join(install.env_source.as_deref().unwrap_or(".env")), "APP_ENV=dev\n")?;
                    fs::write(
                        app.join("composer.json"),
                        serde_json::json!({
                            "name": install.payload.composer_name
                        })
                        .to_string(),
                    )?;
                    Ok(())
                },
                || {},
                |app, _, project| {
                    let channel = Channel::<Progress>::new(|_| Ok(()));
                    setup_with_console(&f.root, project, "site.test", app, &doc, &channel, |_| {
                        console_calls += 1;
                        let env = fs::read_to_string(app.join(".env"))?;
                        let staged_values = sqlite_values(app, sqlite_dir, name);
                        let staged_path = &staged_values[0].1;
                        let expected = if id == "laravel" {
                            format!("DB_DATABASE=\"{staged_path}\"")
                        } else {
                            format!("DATABASE_URL=\"sqlite:///{staged_path}\"")
                        };
                        assert!(env.contains(&expected));
                        assert!(Path::new(staged_path).is_file());
                        assert!(!project.join(sqlite_dir).join(name).exists());
                        // Simulate migrations and key generation without requiring PHP.
                        fs::write(app.join(sqlite_dir).join(name), "synthetic migration result")?;
                        fs::write(app.join(".env"), format!("{env}\nAPP_KEY=synthetic-key\n"))?;
                        Ok(())
                    })
                    .map(|()| false)
                },
                |_, _| Ok(()),
            )
            .unwrap();
            assert!(console_calls > 0);
            let env = fs::read_to_string(f.project.join(".env")).unwrap();
            let final_values = sqlite_values(&f.project, sqlite_dir, name);
            assert!(env.contains(&final_values[0].1));
            assert!(!env.contains("osp-control-"));
            assert!(env.contains("APP_KEY=synthetic-key"));
            assert_eq!(
                fs::read_to_string(f.project.join(sqlite_dir).join(name)).unwrap(),
                "synthetic migration result"
            );
            assert_eq!(state(&f.project, id).as_deref(), Some("installed"));
        }
    }

    #[test]
    fn installs_codeigniter_with_the_project_url_and_upstream_rewrites() {
        let id = "codeigniter";
        let f = Fixture::new(id, "en");
        let doc = project_starters::load(id).unwrap();
        let path = f.project.join(".osp/project.ini");
        let config = fs::read_to_string(&path).unwrap();
        fs::write(path, format!("{config}\r\ntls_enabled = on\r\nhttps_port = 8443\r\n")).unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        composer_installer::install_application(
            id,
            &CODES,
            &f.root,
            "site.test",
            f.project.to_str().unwrap(),
            |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
            |stage| payload(stage, &doc),
            |stage, _| {
                let app = stage.join("application");
                for name in ["public/index.php", "app/Config/Paths.php", "spark", "vendor/autoload.php"] {
                    let path = app.join(name);
                    fs::create_dir_all(path.parent().unwrap())?;
                    fs::write(path, "synthetic application")?;
                }
                fs::write(app.join("env"), "# CI_ENVIRONMENT = production\n")?;
                fs::write(app.join("public/.htaccess"), "RewriteRule ^ index.php [L]\n")?;
                Ok(())
            },
            || {},
            |application, php, project| {
                setup(&f.root, project, "site.test", application, php, &doc, &channel).map(|()| false)
            },
            |_, _| Ok(()),
        )
        .unwrap();
        assert_eq!(state(&f.project, id).as_deref(), Some("installed"));
        assert_eq!(
            fs::read_to_string(f.project.join(".env")).unwrap(),
            "# CI_ENVIRONMENT = production\napp.baseURL=\"https://site.test:8443/\"\napp.indexPage=\"\"\n"
        );
        assert_eq!(
            fs::read_to_string(f.project.join("public/.htaccess")).unwrap(),
            "RewriteRule ^ index.php [L]\n"
        );
    }

    #[test]
    fn installs_cakephp_into_webroot_with_the_installed_skeleton_layout() {
        let id = "cakephp";
        let f = Fixture::new(id, "en");
        let doc = project_starters::load(id).unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        composer_installer::install_application(
            id,
            &CODES,
            &f.root,
            "site.test",
            f.project.to_str().unwrap(),
            |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
            |stage| payload(stage, &doc),
            |stage, php| {
                assert_eq!(php, "PHP-8.3");
                let app = stage.join("application");
                for path in &install_of(&doc).unwrap().payload.files {
                    let path = app.join(path);
                    fs::create_dir_all(path.parent().unwrap())?;
                    fs::write(path, "synthetic application")?;
                }
                fs::create_dir_all(app.join("tmp/cache"))?;
                fs::write(app.join("config/app_local.php"), "<?php // synthetic local config\n")?;
                Ok(())
            },
            || {},
            |application, php, project| {
                setup(&f.root, project, "site.test", application, php, &doc, &channel).map(|()| false)
            },
            |_, _| Ok(()),
        )
        .unwrap();
        assert_eq!(state(&f.project, id).as_deref(), Some("installed"));
        assert!(f.project.join("webroot/index.php").is_file());
        assert!(f.project.join("config/app_local.php").is_file());
        assert!(f.project.join(".osp/project.ini").is_file());
        assert!(!f.project.join("public").exists());
    }

    #[test]
    fn cakephp_database_patch_builds_the_connection_dsn() {
        let f = Fixture::new("cakephp", "en");
        let doc = project_starters::load("cakephp").unwrap();
        let install = install_of(&doc).unwrap();
        let application = f.root.join("staged-application");
        fs::create_dir_all(application.join("config")).unwrap();
        fs::write(
            application.join("config/app_local.php"),
            "<?php\n'url' => env('DATABASE_URL', null),\n",
        )
        .unwrap();
        let db = serde_json::from_str(
            r#"{"engine":"PostgreSQL-17","name":"cake_db","username":"cake_user","password":"p@ss"}"#,
        )
        .unwrap();
        let connection = crate::project_database::Connection {
            db,
            host: "127.0.0.1".into(),
            port: 5432,
        };
        let values = connection_values(&connection, &application, &f.project, install).unwrap();
        configure_files(&application, &doc, install, &connection, &values).unwrap();
        let text = fs::read_to_string(application.join("config/app_local.php")).unwrap();
        assert!(text.contains("'url' => 'postgresql' === 'sqlite'"));
        assert!(text.contains("'postgres' : 'mysql'"));
        assert!(text.contains("rawurlencode('cake_user')"));
        assert!(text.contains("rawurlencode('p@ss')"));
        assert!(text.contains("'127.0.0.1:5432'"));
        assert!(text.contains("rawurlencode('cake_db')"));
    }

    #[test]
    fn setup_without_database_preserves_environment_defaults_and_routing() {
        for (id, source) in [("symfony", ".env"), ("yii3", ".env.example")] {
            let f = Fixture::new(id, "en");
            let doc = project_starters::load(id).unwrap();
            let app = f.root.join("staged-application");
            fs::create_dir_all(app.join("public")).unwrap();
            let defaults = "APP_ENV=dev\n";
            fs::write(app.join(source), defaults).unwrap();
            let channel = Channel::<Progress>::new(|_| Ok(()));
            setup(&f.root, &f.project, "site.test", &app, "PHP-8.3", &doc, &channel).unwrap();
            assert_eq!(fs::read_to_string(app.join(".env")).unwrap(), defaults);
            assert_eq!(
                fs::read(app.join("public/.htaccess")).unwrap(),
                fs::read(f.project.join("public/.htaccess")).unwrap()
            );
        }
    }

    #[test]
    fn laravel_env_maps_are_resolved_for_sqlite_and_server_connections() {
        // The SQLite branch of the env maps with no console steps: a synthetic
        // document keeps the unit test free of a real PHP module.
        let f = Fixture::new("symfony", "en");
        let mut manifest: Manifest = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "id": "envtest", "name": "Env", "httpPreference": "any",
            "php": true, "node": false, "installer": null, "readmePath": null,
            "database": {"enabled": true, "engines": ["sqlite"], "defaultEngine": "sqlite"},
            "projectRoot": "{base_dir}", "webRoot": "{base_dir}\\public",
            "settings": {}, "directories": [],
            "install": {
                "title": "Install", "button": "Install", "createProject": "vendor/pkg",
                "payload": {"composerName": "vendor/pkg", "files": ["public/index.php"]},
                "envSource": ".env.example",
                "env": {"APP_URL": "{url}"},
                "envSqlite": {"DB_CONNECTION": "sqlite", "DB_DATABASE": "{sqliteFile}"},
                "envServer": {"DB_HOST": "{dbHost}"},
                "sqliteDir": "database", "sqliteFallback": true
            }
        }))
        .unwrap();
        manifest.id = "envtest".into();
        let assets = BTreeMap::from([("files/public/index.php".to_string(), "<?php echo 1;".to_string())]);
        let doc = Document { manifest, assets, revision: None, builtin: false };
        project_starters::validate(&doc).unwrap();
        let app = f.root.join("staged-application");
        fs::create_dir_all(app.join("database")).unwrap();
        fs::write(app.join(".env.example"), "APP_NAME=Test\n").unwrap();
        fs::write(f.project.join(".osp/database.json"), br#"{"engine":"sqlite","name":"app_db"}"#).unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        setup(&f.root, &f.project, "site.test", &app, "PHP-8.3", &doc, &channel).unwrap();
        let env = fs::read_to_string(app.join(".env")).unwrap();
        assert!(env.contains("APP_URL="));
        assert!(env.contains("DB_CONNECTION=\"sqlite\""));
        assert!(env.contains("DB_DATABASE="));
        assert!(app.join("database/app_db.sqlite").is_file());
    }

    #[test]
    fn connection_values_escape_credentials_and_point_to_the_provisioned_server() {
        let f = Fixture::new("symfony", "en");
        let install = crate::project_starters::load("symfony").unwrap().manifest.install.unwrap();
        let connection = |engine: &str| crate::project_database::Connection {
            db: serde_json::from_str(&format!(
                r#"{{"engine":"{engine}","name":"app db","username":"us er","password":"p@ss:word"}}"#
            ))
            .unwrap(),
            host: "127.0.0.1".into(),
            port: 3307,
        };
        let find_url = |values: Vec<(&'static str, String)>| {
            values.into_iter().find(|(key, _)| *key == "dbUrl").unwrap().1
        };
        let url =
            find_url(connection_values(&connection("MySQL-8.4"), &f.project, &f.project, &install).unwrap());
        assert_eq!(url, "mysql://us%20er:p%40ss%3Aword@127.0.0.1:3307/app%20db");
        let url = find_url(
            connection_values(&connection("PostgreSQL-17"), &f.project, &f.project, &install).unwrap(),
        );
        assert_eq!(url, "postgresql://us%20er:p%40ss%3Aword@127.0.0.1:3307/app%20db");
        let sqlite = crate::project_database::Connection {
            db: serde_json::from_str(r#"{"engine":"sqlite","name":"app_db"}"#).unwrap(),
            host: String::new(),
            port: 0,
        };
        let url = find_url(connection_values(&sqlite, &f.project, &f.project, &install).unwrap());
        assert!(url.starts_with("sqlite:///") && url.ends_with("/var/app_db.sqlite"));
        assert!(f.project.join("var/app_db.sqlite").is_file());
    }

    #[test]
    fn wordpress_publication_preserves_configuration_rules_and_original_backup() {
        let f = Fixture::new("wordpress", "en");
        let doc = crate::project_starters::load("wordpress").unwrap();
        fs::write(f.project.join(".osp/menu.ini"), "custom menu").unwrap();
        let before = composer_installer::snapshot(&fs::canonicalize(&f.project).unwrap()).unwrap();
        let result = f
            .install(&doc, |stage, _| {
                let app = composer_installer::ensure_dir(stage, "application")?;
                let public = composer_installer::ensure_dir(&app, "public")?;
                fs::write(public.join("index.php"), "wordpress")?;
                fs::write(public.join("readme.html"), "upstream documentation")?;
                Ok(())
            })
            .unwrap();
        assert_eq!(fs::read_to_string(f.project.join(".osp/menu.ini")).unwrap(), "custom menu");
        assert_eq!(
            fs::read_to_string(f.project.join("public/readme.html")).unwrap(),
            "upstream documentation"
        );
        assert_eq!(state(&f.project, "wordpress").as_deref(), Some("installed"));
        assert_eq!(
            composer_installer::snapshot(&fs::canonicalize(&result.backup_path).unwrap()).unwrap(),
            before
        );
        assert!(f.install(&doc, |_, _| panic!("must not start twice")).is_err());
    }

    #[test]
    fn archive_zip_must_live_inside_the_declared_directory_and_size_cap() {
        let root = std::env::temp_dir().join(format!("osp-zip-test-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let make = |names: &[&str]| {
            let path = root.join(format!("a-{}.zip", names.len()));
            let file = fs::File::create(&path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            for name in names {
                zip.start_file(name.to_string(), zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut zip, b"payload bytes").unwrap();
            }
            zip.finish().unwrap();
            path
        };
        let ok = make(&["wordpress/index.php", "wordpress/wp-includes/version.php"]);
        assert!(validate_zip(&ok, "wordpress", 1_000_000).is_ok());
        // An archive whose files sit at its root (no wrapper directory) is valid.
        let root_level = make(&["index.php", "install.php"]);
        assert!(validate_zip(&root_level, "", 1_000_000).is_ok());
        let outside = make(&["wordpress/index.php", "other/index.php"]);
        assert_eq!(validate_zip(&outside, "wordpress", 1_000_000).unwrap_err().code, "err.installArchive");
        let oversized = make(&["wordpress/big.bin"]);
        assert_eq!(validate_zip(&oversized, "wordpress", 4).unwrap_err().code, "err.installArchive");
        fs::remove_dir_all(&root).unwrap();
    }

    fn smf_zip(index: &str) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for name in ["index.php", "install.php", "Settings.php", "SSI.php"] {
            zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(index.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn archive_server(
        responses: Vec<(&'static str, u16, &'static str, Vec<u8>)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::{
            io::{BufRead, BufReader},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (path, status, headers, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = String::new();
                let mut reader = BufReader::new(&stream);
                loop {
                    let mut line = String::new();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    request.push_str(&line);
                }
                assert!(request.starts_with(&format!("GET {path} HTTP/1.1\r\n")), "{request}");
                write!(
                    stream,
                    "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n",
                    body.len()
                )
                .unwrap();
                stream.write_all(&body).unwrap();
                requests.push(request.to_ascii_lowercase());
            }
            requests
        });
        (base, server)
    }

    fn staged_smf(f: &Fixture, doc: &Document, stage_name: &str) -> String {
        let stage = composer_installer::ensure_dir(&f.root, stage_name).unwrap();
        let client = Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        run_archive(&stage, doc, "PHP-8.3", &client, Some(&f.root), &channel).unwrap();
        fs::read_to_string(stage.join("application/public/index.php")).unwrap()
    }

    #[test]
    fn flarum_verifies_the_matching_archive_and_installs_at_the_project_root() {
        let f = Fixture::new("flarum", "en");
        let mut doc = project_starters::load("flarum").unwrap();
        let archive = doc.manifest.install.as_mut().unwrap().archive.as_mut().unwrap();
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for path in &archive.extract.required_files {
            zip.start_file(path, zip::write::SimpleFileOptions::default()).unwrap();
            let contents = match path.as_str() {
                "composer.json" => r#"{"name":"flarum/flarum"}"#,
                "public/index.php" => "<?php require '../site.php';",
                _ => "",
            };
            zip.write_all(contents.as_bytes()).unwrap();
        }
        let bytes = zip.finish().unwrap().into_inner();
        let digest = hex(&Sha256::digest(&bytes));
        let (base, server) = archive_server(vec![
            ("/php8.3.zip", 200, "", b"wrong archive".to_vec()),
            ("/php8.3.zip", 200, "", bytes),
        ]);
        archive.url = format!("{base}/php{{phpVersion}}.zip");
        archive.sha256_by_php_version.insert("8.3".into(), digest);
        let client = Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        let install = || f.install(&doc, |stage, php| run_archive(stage, &doc, php, &client, None, &channel));
        let stage = composer_installer::ensure_dir(&f.root, "unsupported-php").unwrap();
        let error = run_archive(&stage, &doc, "PHP-8.2", &client, None, &channel).unwrap_err();
        assert_eq!(error.code, "err.projectTemplateModule");

        assert_eq!(install().unwrap_err().code, "err.installChecksum");
        assert_eq!(state(&f.project, "flarum").as_deref(), Some("pending"));

        install().unwrap();
        server.join().unwrap();
        assert!(f.project.join("site.php").is_file());
        assert!(f.project.join("vendor/autoload.php").is_file());
        assert!(f.project.join("public/.htaccess").is_file());
        assert!(f.project.join(".osp/flarum-readme.md").is_file());
        assert_eq!(state(&f.project, "flarum").as_deref(), Some("installed"));
    }

    #[test]
    #[ignore = "Requires the official PHP 8.5 Flarum ZIP and a PHP 8.5 runtime with php.ini"]
    fn flarum_configures_the_saved_sqlite_database_with_inherited_https() {
        let zip = PathBuf::from(std::env::var_os("OSP_CONTROL_FLARUM_ARCHIVE").unwrap());
        let php = PathBuf::from(std::env::var_os("OSP_CONTROL_FLARUM_PHP").unwrap());
        let f = Fixture::new("flarum", "en");
        let mut doc = project_starters::load("flarum").unwrap();
        doc.manifest.id = "example-forum".into();
        fs::rename(f.project.join(".osp/flarum.json"), f.project.join(".osp/example-forum.json")).unwrap();
        project_starters::validate(&doc).unwrap();
        let ini = f.project.join(".osp/project.ini");
        fs::write(&ini, fs::read_to_string(&ini).unwrap().replace("PHP-8.3", "PHP-8.5")).unwrap();
        let module = f.root.join("modules/PHP-8.5");
        fs::create_dir_all(&module).unwrap();
        for entry in fs::read_dir(&php).unwrap() {
            let path = entry.unwrap().path();
            if path.is_file() {
                fs::copy(&path, module.join(path.file_name().unwrap())).unwrap();
            }
        }
        fs::create_dir(f.root.join("system")).unwrap();
        fs::write(f.root.join("system/program.dat"), r#"{"_children":[{"key":"projects","value":{"_children":[{"key":"tls_enabled","value":{"_value":true}},{"key":"https_port","value":{"_value":8443}}]}}]}"#).unwrap();
        let db: Database =
            serde_json::from_value(serde_json::json!({ "engine": "sqlite", "name": "forum" })).unwrap();
        for (file, content) in crate::project_database::files(&db).unwrap() {
            fs::write(f.project.join(file), content).unwrap();
        }
        let forum = serde_json::from_value(serde_json::json!({
            "title": "Example Forum",
            "username": "example_admin",
            "email": "forum@example.test",
            "password": "Sample-password-9",
        }))
        .unwrap();
        let install = doc.manifest.install.as_ref().unwrap();
        let archive = install.archive.as_ref().unwrap();
        starter_setup::validate(install.setup.as_ref(), Some(&db), Some(&forum)).unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        composer_installer::install_application(
            &doc.manifest.id,
            &CODES,
            &f.root,
            "site.test",
            f.project.to_str().unwrap(),
            |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
            |stage| payload(stage, &doc),
            |stage, _| {
                let source = extract_archive(&zip, &child(stage, "unpacked")?, archive, &channel)?;
                place_archive(stage, &source, archive)
            },
            || {},
            |application, php, dir| {
                starter_setup::configure(
                    &f.root,
                    dir,
                    "site.test",
                    application,
                    php,
                    &doc,
                    install.setup.as_ref().unwrap(),
                    install.sqlite_dir.as_deref().unwrap(),
                    "en",
                    &forum,
                    &channel,
                )
            },
            |_, _| Ok(()),
        )
        .unwrap();
        let config = fs::read_to_string(f.project.join("config.php")).unwrap();
        assert!(config.contains("'url' => 'https://site.test:8443'"));
        assert!(config.contains("'database' => 'storage/forum.sqlite'"));
        assert!(fs::metadata(f.project.join("storage/forum.sqlite")).unwrap().len() > 0);
        assert!(!f.project.join("setup-request.json").exists());
        assert_eq!(state(&f.project, &doc.manifest.id).as_deref(), Some("installed"));
    }

    #[test]
    fn publishes_a_pinned_archive_only_after_verifying_its_digest() {
        let f = Fixture::new("joomla", "en");
        let mut doc = project_starters::load("joomla").unwrap();
        doc.manifest.id = "example-cms".into();
        fs::rename(f.project.join(".osp/joomla.json"), f.project.join(".osp/example-cms.json")).unwrap();

        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let archive = doc.manifest.install.as_mut().unwrap().archive.as_mut().unwrap();
        for name in &archive.extract.required_files {
            zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(b"CMS package fixture").unwrap();
        }
        let bytes = zip.finish().unwrap().into_inner();
        archive.sha256 = Some(hex(&Sha256::digest(&bytes)));
        project_starters::validate(&doc).unwrap();

        let (base, server) = archive_server(vec![
            ("/cms.zip", 200, "", b"wrong archive".to_vec()),
            ("/cms.zip", 200, "", bytes),
        ]);
        doc.manifest.install.as_mut().unwrap().archive.as_mut().unwrap().url = format!("{base}/cms.zip");
        let client = Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        let stage = composer_installer::ensure_dir(&f.root, "unsupported-php").unwrap();
        let error = run_archive(&stage, &doc, "PHP-8.2", &client, None, &channel).unwrap_err();
        assert_eq!(error.code, "err.projectTemplateModule");
        assert_eq!(error.params["module"], "PHP-8.3+");

        let project_ini = fs::read(f.project.join(".osp/project.ini")).unwrap();
        let install = || {
            composer_installer::install_application(
                &doc.manifest.id,
                &CODES,
                &f.root,
                "site.test",
                f.project.to_str().unwrap(),
                |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
                |stage| payload(stage, &doc),
                |stage, php| run_archive(stage, &doc, php, &client, None, &channel),
                || {},
                |application, php, project| {
                    setup(&f.root, project, "site.test", application, php, &doc, &channel).map(|()| false)
                },
                |_, _| Ok(()),
            )
        };
        assert_eq!(install().unwrap_err().code, "err.installChecksum");
        assert_eq!(state(&f.project, "example-cms").as_deref(), Some("pending"));
        assert!(!f.project.join("public/installation/index.php").exists());

        install().unwrap();
        server.join().unwrap();
        assert_eq!(state(&f.project, "example-cms").as_deref(), Some("installed"));
        assert!(f.project.join("public/installation/index.php").is_file());
        assert!(f.project.join(".osp/joomla-readme.md").is_file());
        assert_eq!(fs::read(f.project.join(".osp/project.ini")).unwrap(), project_ini);
        assert!(
            fs::read_to_string(f.project.join(".gitignore")).unwrap().contains("/public/configuration.php")
        );
    }

    #[test]
    fn nightly_cache_revalidates_recovers_from_corruption_and_replaces_the_archive() {
        let (base, server) = archive_server(vec![
            ("/nightly.zip", 200, "ETag: \"first\"\r\n", smf_zip("first")),
            ("/nightly.zip", 304, "", Vec::new()),
            ("/nightly.zip", 304, "", Vec::new()),
            ("/nightly.zip", 200, "ETag: \"second\"\r\n", smf_zip("second")),
            ("/nightly.zip", 200, "ETag: \"third\"\r\n", smf_zip("third")),
            ("/nightly.zip", 304, "", Vec::new()),
        ]);
        let f = Fixture::new("smf", "en");
        let mut doc = project_starters::load("smf").unwrap();
        let url = format!("{base}/nightly.zip");
        doc.manifest.install.as_mut().unwrap().archive.as_mut().unwrap().url = url.clone();
        assert_eq!(staged_smf(&f, &doc, "first"), "first");
        assert_eq!(staged_smf(&f, &doc, "cached"), "first");

        let cache = ArchiveCache::new(&f.root, &url).unwrap();
        fs::write(&cache.zip, b"damaged archive").unwrap();
        assert_eq!(staged_smf(&f, &doc, "recovered"), "second");
        assert_eq!(staged_smf(&f, &doc, "updated"), "third");
        assert_eq!(staged_smf(&f, &doc, "updated-cache"), "third");
        let requests = server.join().unwrap();
        for (request, etag) in
            requests.iter().zip([None, Some("first"), Some("first"), None, Some("second"), Some("third")])
        {
            let validator = request.lines().find(|line| line.starts_with("if-none-match:"));
            let expected = etag.map(|etag| format!("if-none-match: \"{etag}\""));
            assert_eq!(validator, expected.as_deref());
        }
    }

    #[test]
    fn archive_without_validators_expires_after_the_freshness_window() {
        let (base, server) = archive_server(vec![
            ("/nightly.zip", 200, "", smf_zip("first")),
            ("/nightly.zip", 200, "", smf_zip("second")),
        ]);
        let f = Fixture::new("smf", "en");
        let mut doc = project_starters::load("smf").unwrap();
        let url = format!("{base}/nightly.zip");
        doc.manifest.install.as_mut().unwrap().archive.as_mut().unwrap().url = url.clone();
        assert_eq!(staged_smf(&f, &doc, "first"), "first");
        assert_eq!(staged_smf(&f, &doc, "cached"), "first");

        let cache = ArchiveCache::new(&f.root, &url).unwrap();
        let stale = SystemTime::now() - UNVALIDATED_ARCHIVE_TTL - Duration::from_secs(1);
        fs::OpenOptions::new().write(true).open(&cache.zip).unwrap().set_modified(stale).unwrap();
        assert_eq!(staged_smf(&f, &doc, "expired-cache"), "second");
        server.join().unwrap();
    }

    #[test]
    fn versioned_archive_reuses_verified_bytes_and_refreshes_for_a_new_release() {
        let first = smf_zip("first");
        let second = smf_zip("second");
        let first_checksum = hex(&Sha256::digest(&first)).into_bytes();
        let second_checksum = hex(&Sha256::digest(&second)).into_bytes();
        let (base, server) = archive_server(vec![
            ("/catalog", 200, "", br#"{"version":"1.0"}"#.to_vec()),
            ("/1.0.sha256", 200, "", first_checksum.clone()),
            ("/1.0.zip", 200, "", first),
            ("/catalog", 200, "", br#"{"version":"1.0"}"#.to_vec()),
            ("/1.0.sha256", 200, "", first_checksum),
            ("/catalog", 200, "", br#"{"version":"1.1"}"#.to_vec()),
            ("/1.1.sha256", 200, "", second_checksum),
            ("/1.1.zip", 200, "", second),
        ]);
        let f = Fixture::new("smf", "en");
        let mut doc = project_starters::load("smf").unwrap();
        let archive = doc.manifest.install.as_mut().unwrap().archive.as_mut().unwrap();
        archive.url = format!("{base}/{{version}}.zip");
        archive.checksum_url = Some(format!("{base}/{{version}}.sha256"));
        archive.release = Some(project_starters::InstallRelease {
            url: format!("{base}/catalog"),
            path: vec!["version".into()],
        });
        assert_eq!(staged_smf(&f, &doc, "first"), "first");
        assert_eq!(staged_smf(&f, &doc, "cached"), "first");
        assert_eq!(staged_smf(&f, &doc, "updated"), "second");
        server.join().unwrap();
        assert_eq!(fs::read_dir(f.root.join("starter-archives")).unwrap().count(), 2);
    }

    #[test]
    fn config_templates_escape_values_and_substitute_random_salts() {
        let template = "define('DB_NAME', {dbName});\ndefine('AUTH_KEY', '{authKey}');\n";
        let escaped = vec![("dbName", crate::project_database::php_string("it's'))))"))];
        let randoms = vec![("authKey".to_string(), "a".repeat(64))];
        let text = render_config(template, &escaped, &randoms).unwrap();
        assert!(text.contains(r"define('DB_NAME', 'it\'s\'))))');"), "{text}");
        assert!(text.contains(&format!("define('AUTH_KEY', '{}');", "a".repeat(64))));
    }

    #[test]
    fn unresolved_placeholders_are_detected_without_touching_php_braces() {
        assert!(render_config("define('X', {missing});", &[], &[]).is_err());
        assert!(render_config("{a_b123}", &[], &[]).is_err());
        let template = "if ($enabled) { run({dbName}, {$var}); }";
        let escaped = [("dbName", "'{a_b123}'".to_string())];
        assert_eq!(
            render_config(template, &escaped, &[]).unwrap(),
            "if ($enabled) { run('{a_b123}', {$var}); }"
        );
    }

    #[test]
    fn pnpm_build_permissions_are_package_owned_and_preserve_existing_workspace() {
        let f = Fixture::new("laravel", "en");
        let mut doc =
            project_starters::defaults().unwrap().into_iter().find(|doc| doc.manifest.id == "laravel").unwrap();
        doc.manifest.id = "example-framework".into();
        doc.manifest.install.as_mut().unwrap().pnpm_allowed_builds =
            vec!["example-native".into(), "@example/browser".into()];
        project_starters::validate(&doc).unwrap();
        let install = install_of(&doc).unwrap();
        let workspace = f.project.join("pnpm-workspace.yaml");
        configure_pnpm_builds(&f.project, install, PackageManager::Npm).unwrap();
        assert!(!workspace.exists());
        configure_pnpm_builds(&f.project, install, PackageManager::Pnpm).unwrap();
        assert_eq!(
            fs::read_to_string(&workspace).unwrap(),
            "allowBuilds:\n  \"@example/browser\": true\n  \"example-native\": true\n"
        );
        let existing = "allowBuilds:\n  example-native: false\n";
        fs::write(&workspace, existing).unwrap();
        configure_pnpm_builds(&f.project, install, PackageManager::Pnpm).unwrap();
        assert_eq!(fs::read_to_string(&workspace).unwrap(), existing);
    }

    #[test]
    fn config_patches_work_for_a_custom_starter_and_require_unique_matches() {
        let f = Fixture::new("smf", "en");
        let mut doc =
            project_starters::defaults().unwrap().into_iter().find(|doc| doc.manifest.id == "smf").unwrap();
        doc.manifest.id = "custom-db-example".into();
        let install = doc.manifest.install.as_mut().unwrap();
        install.config_patches = serde_json::from_value(serde_json::json!([
            {"template": "connection.json", "to": "public/connection.php"}
        ]))
        .unwrap();
        doc.assets.insert(
            "connection.json".into(),
            serde_json::json!({"$port = 0;\n$name = '';": "$port = {dbPortNumber};\n$name = {dbName};"})
                .to_string(),
        );
        project_starters::validate(&doc).unwrap();
        let install = install_of(&doc).unwrap();
        let db = serde_json::from_str(
            r#"{"engine":"MariaDB-11.8","name":"forum_data","username":"example_user"}"#,
        )
        .unwrap();
        let connection = crate::project_database::Connection { db, host: "127.0.1.20".into(), port: 3307 };
        let values = connection_values(&connection, &f.project, &f.project, install).unwrap();
        let file = f.project.join("public/connection.php");
        fs::write(&file, "<?php\r\n$port = 0;\r\n$name = '';\r\n").unwrap();
        configure_files(&f.project, &doc, install, &connection, &values).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "<?php\r\n$port = 3307;\r\n$name = 'forum_data';\r\n");
        for original in ["<?php\n", "<?php\n$port = 0;\n$name = '';\n$port = 0;\n$name = '';\n"] {
            fs::write(&file, original).unwrap();
            let result = configure_files(&f.project, &doc, install, &connection, &values);
            assert_eq!(result.unwrap_err().code, "err.installPayload");
            assert_eq!(fs::read_to_string(&file).unwrap(), original);
        }
    }

    #[test]
    fn smf_nightly_archive_installs_after_root_level_extraction() {
        // Network is disabled in unit tests; feed the real nightly archive from disk.
        let Some(zip_env) = std::env::var_os("OSP_CONTROL_SMF_NIGHTLY_ZIP") else {
            eprintln!("skipped: OSP_CONTROL_SMF_NIGHTLY_ZIP not set");
            return;
        };
        let zip_path = PathBuf::from(zip_env);
        assert!(zip_path.is_file(), "nightly zip missing: {zip_path:?}");
        let root = std::env::temp_dir().join(format!(
            "osp-smf-root-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let stage = root.join("stage");
        fs::create_dir_all(&stage).unwrap();
        let archive_path = child(&stage, "package-archive").unwrap();
        fs::copy(&zip_path, &archive_path).unwrap();
        validate_zip(&archive_path, "", 52_428_800).unwrap();
        let unpacked = child(&stage, "unpacked").unwrap();
        crate::update_files::extract(&archive_path, &unpacked).unwrap();
        for required in ["index.php", "install.php", "Settings.php", "SSI.php"] {
            assert!(child(&unpacked, required).unwrap().is_file(), "missing required file {required}");
        }
        let application = composer_installer::ensure_dir(&stage, "application").unwrap();
        let dest = child(&application, "public").unwrap();
        fs::rename(&unpacked, &dest).unwrap();
        // This is exactly what payload() runs on the staged application tree.
        crate::update_files::safe_tree(&application).unwrap();
        let doc =
            project_starters::defaults().unwrap().into_iter().find(|doc| doc.manifest.id == "smf").unwrap();
        let install = install_of(&doc).unwrap();
        let settings_path = dest.join("Settings.php");
        let installer_path = dest.join("install.php");
        let original_settings = fs::read(&settings_path).unwrap();
        let original_installer = fs::read(&installer_path).unwrap();
        for (engine, driver, port) in [("MariaDB-11.8", "mysql", 3307), ("PostgreSQL-17", "postgresql", 5433)]
        {
            let db = serde_json::from_value(serde_json::json!({
                "engine": engine,
                "name": "forum_data",
                "username": "sample'{label}",
                "password": "sample_password"
            }))
            .unwrap();
            let connection = crate::project_database::Connection { db, host: "127.0.1.20".into(), port };
            let mut values = connection_values(&connection, &application, &root, install).unwrap();
            values.push(("url", "http://site.test:8080".into()));
            fs::write(&settings_path, &original_settings).unwrap();
            fs::write(&installer_path, &original_installer).unwrap();
            configure_files(&application, &doc, install, &connection, &values).unwrap();
            let settings = fs::read_to_string(&settings_path).unwrap();
            assert!(settings.contains(&format!("$db_server = '{engine}';")));
            assert!(settings.contains("$db_name = 'forum_data';"));
            assert!(settings.contains(&format!("$db_type = '{driver}';")));
            assert!(settings.contains(&format!("$db_port = {port};")));
            assert!(settings.contains(r"$db_user = 'sample\'{label}';"));
            let installer = fs::read_to_string(&installer_path).unwrap();
            assert!(installer.contains(&format!("$incontext['db']['server'] = '{engine}';")));
            assert!(installer.contains("$incontext['db']['name'] = 'forum_data';"));
            assert!(installer.contains(&format!("$incontext['db']['type'] = '{driver}';")));
            assert!(installer.contains(&format!("$incontext['db']['port'] = {port};")));
            assert!(installer.contains("name=\"osp_db_token\""));
            assert!(installer.contains("'/.osp/database.json'"));
            assert!(installer.contains("'db_passwd' => $ospPassword,"));
            assert!(!installer.contains("sample_password") && !settings.contains("sample_password"));
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn smf_nightly_archive_production_path_with_real_setup() {
        let Some(zip_env) = std::env::var_os("OSP_CONTROL_SMF_NIGHTLY_ZIP") else {
            eprintln!("skipped: OSP_CONTROL_SMF_NIGHTLY_ZIP not set");
            return;
        };
        let zip_path = PathBuf::from(zip_env);
        let f = Fixture::new("smf", "en");
        let doc = crate::project_starters::load("smf").unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        composer_installer::install_application(
            &doc.manifest.id,
            &CODES,
            &f.root,
            "site.test",
            f.project.to_str().unwrap(),
            |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
            |stage| payload(stage, &doc),
            |stage, _| {
                let archive_path = child(stage, "package-archive")?;
                fs::copy(&zip_path, &archive_path)?;
                validate_zip(&archive_path, "", 52_428_800)?;
                let unpacked = child(stage, "unpacked")?;
                crate::update_files::extract(&archive_path, &unpacked)?;
                let application = composer_installer::ensure_dir(stage, "application")?;
                fs::rename(&unpacked, child(&application, "public")?)?;
                Ok(())
            },
            || {},
            |application, php, dir| {
                setup(&f.root, dir, "site.test", application, php, &doc, &channel).map(|()| false)
            },
            |_, _| Ok(()),
        )
        .unwrap_or_else(|e| panic!("production install failed: {e:?}"));
        assert_eq!(state(&f.project, "smf").as_deref(), Some("installed"));
        assert!(f.project.join("public/Settings.php").is_file());
        // SMF configures no environment variables, so no .env must be created.
        assert!(!f.project.join(".env").exists());
    }

    #[test]
    #[ignore]
    fn smf_nightly_live_full_install_matches_production() {
        // Runs the real run_archive with an actual HTTP download (network), so the
        // exact production code path is exercised end to end.
        if std::env::var_os("OSP_CONTROL_SMF_LIVE").is_none() {
            eprintln!("skipped: OSP_CONTROL_SMF_LIVE not set");
            return;
        }
        let f = Fixture::new("smf", "en");
        let doc = crate::project_starters::load("smf").unwrap();
        let channel = Channel::<Progress>::new(|_| Ok(()));
        composer_installer::install_application(
            &doc.manifest.id,
            &CODES,
            &f.root,
            "site.test",
            f.project.to_str().unwrap(),
            |root, domain, base_dir| prepared(root, domain, base_dir, &doc),
            |stage| payload(stage, &doc),
            |stage, php| run_archive(stage, &doc, php, &https_client()?, Some(&f.root), &channel),
            || {},
            |application, php, dir| {
                setup(&f.root, dir, "site.test", application, php, &doc, &channel).map(|()| false)
            },
            |_, _| Ok(()),
        )
        .unwrap_or_else(|e| panic!("live SMF install failed: {e:?}"));
        assert_eq!(state(&f.project, "smf").as_deref(), Some("installed"));
        assert!(f.project.join("public/Settings.php").is_file());
    }

    #[test]
    fn chain_dir_with_an_empty_relative_path_returns_the_base() {
        let root = std::env::temp_dir().join(format!(
            "osp-chain-dir-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let root = fs::canonicalize(&root).unwrap();
        assert_eq!(chain_dir(&root, "").unwrap(), root);
        assert_eq!(chain_dir(&root, "a/b").unwrap(), root.join("a").join("b"));
        assert_eq!(chain_dir(&root, "a//b").unwrap(), root.join("a").join("b"));
        fs::remove_dir_all(&root).unwrap();
    }
}
