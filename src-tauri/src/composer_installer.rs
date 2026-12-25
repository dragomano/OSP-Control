//! Shared machinery for application installers and staged file publication.
//! Each installer provides its own error codes, preparation checks, payload
//! validation and post-install setup; the orchestration below is generic.
use crate::{
    error::{CommandError, spawn_failed},
    paths::{external_path, hidden_command, is_valid_module_name},
    project_workspace::{child, parse},
};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::ipc::Channel;

fn error(code: &str) -> CommandError {
    CommandError::new(code)
}

pub(crate) type Snapshot = BTreeMap<PathBuf, Option<Vec<u8>>>;

// Error codes used by the installation runner.
#[derive(Clone, Copy)]
pub(crate) struct Codes {
    pub(crate) install: &'static str,
    pub(crate) timeout: &'static str,
    pub(crate) environment: &'static str,
    pub(crate) conflict: &'static str,
    pub(crate) not_prepared: &'static str,
    pub(crate) recovery: &'static str,
}

#[derive(Clone, Serialize)]
pub(crate) struct Progress {
    pub(crate) phase: &'static str,
    pub(crate) output: String,
    pub(crate) downloaded: Option<u64>,
    pub(crate) total: Option<u64>,
}
pub(crate) fn progress(channel: &Channel<Progress>, phase: &'static str, output: String) {
    let _ = channel.send(Progress { phase, output, downloaded: None, total: None });
}
fn kill_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    if let Some(windows) = std::env::var_os("SystemRoot") {
        let _ = hidden_command(PathBuf::from(windows).join("System32/taskkill.exe"))
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .output();
    }
    let _ = child.kill();
    let _ = child.wait();
}
pub(crate) fn run(
    codes: &Codes,
    command: &mut Command,
    channel: &Channel<Progress>,
) -> Result<(), CommandError> {
    run_phase(codes, command, channel, "installing")
}

pub(crate) fn run_phase(
    codes: &Codes,
    command: &mut Command,
    channel: &Channel<Progress>,
    phase: &'static str,
) -> Result<(), CommandError> {
    progress(channel, phase, String::new());
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(spawn_failed)?;
    fn pump(mut stream: impl Read, channel: Channel<Progress>, phase: &'static str) -> Vec<u8> {
        let mut tail = Vec::new();
        let mut buffer = [0; 4096];
        while let Ok(count) = stream.read(&mut buffer) {
            if count == 0 {
                break;
            }
            tail.extend_from_slice(&buffer[..count]);
            if tail.len() > 12000 {
                tail.drain(..tail.len() - 12000);
            }
            progress(&channel, phase, String::from_utf8_lossy(&buffer[..count]).into_owned());
        }
        tail
    }
    let stdout = child.stdout.take().ok_or_else(|| CommandError::new(codes.install))?;
    let stderr = child.stderr.take().ok_or_else(|| CommandError::new(codes.install))?;
    let out_channel = channel.clone();
    let err_channel = channel.clone();
    let stdout = std::thread::spawn(move || pump(stdout, out_channel, phase));
    let stderr = std::thread::spawn(move || pump(stderr, err_channel, phase));
    let deadline = Instant::now() + Duration::from_secs(900);
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Err(error) => {
                kill_tree(&mut child);
                break Err(error.into());
            }
            _ if Instant::now() >= deadline => {
                kill_tree(&mut child);
                break Err(CommandError::new(codes.timeout));
            }
            _ => std::thread::sleep(Duration::from_millis(100)),
        }
    };
    let _ = stdout.join();
    let details = stderr.join().unwrap_or_default();
    if !result?.success() {
        return Err(CommandError::new(codes.install).with(
            "detail",
            String::from_utf8_lossy(&details)
                .chars()
                .rev()
                .take(2000)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<String>(),
        ));
    }
    Ok(())
}

pub(crate) fn ensure_dir(parent: &Path, name: &str) -> Result<PathBuf, CommandError> {
    let path = child(parent, name)?;
    if !path.exists() {
        fs::create_dir(&path)?;
    }
    let path = child(parent, name)?;
    if !path.is_dir() {
        return Err(error("err.accessDenied"));
    }
    Ok(path)
}
pub(crate) fn snapshot(dir: &Path) -> Result<Snapshot, CommandError> {
    fn walk(
        root: &Path,
        dir: &Path,
        result: &mut Snapshot,
        remaining: &mut u64,
        depth: usize,
    ) -> Result<(), CommandError> {
        if depth > 32 || result.len() > 4096 {
            return Err(error("err.installConflict"));
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = child(dir, &entry.file_name().to_string_lossy())?;
            if !path.starts_with(root) {
                return Err(error("err.accessDenied"));
            }
            let relative = path.strip_prefix(root).map_err(|_| error("err.accessDenied"))?.to_path_buf();
            if path.is_dir() {
                result.insert(relative, None);
                walk(root, &path, result, remaining, depth + 1)?;
            } else if path.is_file() {
                let mut bytes = Vec::new();
                fs::File::open(&path)?.take(*remaining + 1).read_to_end(&mut bytes)?;
                if bytes.len() as u64 > *remaining {
                    return Err(error("err.installConflict"));
                }
                *remaining -= bytes.len() as u64;
                result.insert(relative, Some(bytes));
            } else {
                return Err(error("err.accessDenied"));
            }
        }
        Ok(())
    }
    let mut result = Snapshot::new();
    walk(dir, dir, &mut result, &mut (64 * 1024 * 1024), 0)?;
    Ok(result)
}
// The composer command of the panel's PHP module: the module's own php.ini,
// its active Composer profile home and the CA bundle from the panel data.
pub(crate) fn composer_command(
    codes: &Codes,
    root: &Path,
    php: &str,
    stage: &Path,
    package: &str,
    scripts: bool,
) -> Result<Command, CommandError> {
    let module = child(&child(root, "modules")?, php)?;
    let executable = child(&module, "php.exe")?;
    let ini = child(&module, "php.ini")?;
    let config = child(&child(&child(root, "config")?, php)?, "module.ini")?;
    let config = parse(&fs::read_to_string(config)?)?;
    let profile =
        config.get("main").and_then(|values| values.get("profile")).map(String::as_str).unwrap_or("default");
    if !is_valid_module_name(profile) {
        return Err(CommandError::new(codes.environment));
    }
    let data = child(&child(root, "data")?, php)?;
    let composer_home = child(&child(&data, profile)?, "composer")?;
    let composer = child(&composer_home, "composer.phar")?;
    if !executable.is_file() || !ini.is_file() || !composer.is_file() {
        return Err(CommandError::new(codes.environment));
    }
    let mut paths = vec![
        external_path(&module),
        external_path(&child(root, "bin")?),
        external_path(&composer_home.join("vendor/bin")),
    ];
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path));
    }
    let mut command = hidden_command(external_path(&executable));
    command
        .current_dir(external_path(stage))
        .args(["-d", "output_buffering=0", "-c"])
        .arg(external_path(&ini))
        .arg(external_path(&composer))
        .args([
            "create-project",
            package,
            "application",
            "--prefer-dist",
            "--no-interaction",
            "--no-progress",
            "--remove-vcs",
        ]);
    // The starter declares whether Composer scripts must run during extraction.
    if !scripts {
        command.arg("--no-scripts");
    }
    command
        .env("PHPRC", external_path(&module))
        .env("COMPOSER_HOME", external_path(&composer_home))
        .env("COMPOSER_NO_INTERACTION", "1")
        .env("COMPOSER_PROCESS_TIMEOUT", "600")
        .env("PATH", std::env::join_paths(paths).map_err(|_| CommandError::new(codes.environment))?);
    for key in ["COMPOSER", "COMPOSER_VENDOR_DIR", "COMPOSER_BIN_DIR", "COMPOSER_ROOT_VERSION"] {
        command.env_remove(key);
    }
    let ssl = child(&child(root, "data")?, "ssl")?;
    let ca = child(&ssl, "cacert.pem")?;
    if ca.is_file() {
        command.env("COMPOSER_CAFILE", external_path(&ca)).env("CURL_CA_BUNDLE", external_path(&ca));
    }
    Ok(command)
}

// Run a Composer operation inside an existing application.
pub(crate) fn composer_in_project(
    codes: &Codes,
    root: &Path,
    php: &str,
    application: &Path,
    args: &[&str],
) -> Result<Command, CommandError> {
    let module = child(&child(root, "modules")?, php)?;
    let executable = child(&module, "php.exe")?;
    let ini = child(&module, "php.ini")?;
    let config = child(&child(&child(root, "config")?, php)?, "module.ini")?;
    let config = parse(&fs::read_to_string(config)?)?;
    let profile =
        config.get("main").and_then(|values| values.get("profile")).map(String::as_str).unwrap_or("default");
    if !is_valid_module_name(profile) {
        return Err(CommandError::new(codes.environment));
    }
    let data = child(&child(root, "data")?, php)?;
    let composer_home = child(&child(&data, profile)?, "composer")?;
    let composer = child(&composer_home, "composer.phar")?;
    if !executable.is_file() || !ini.is_file() || !composer.is_file() {
        return Err(CommandError::new(codes.environment));
    }
    let mut paths = vec![
        external_path(&module),
        external_path(&child(root, "bin")?),
        external_path(&composer_home.join("vendor/bin")),
    ];
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path));
    }
    let mut command = hidden_command(external_path(&executable));
    command
        .current_dir(external_path(application))
        .args(["-d", "output_buffering=0", "-c"])
        .arg(external_path(&ini))
        .arg(external_path(&composer))
        .args(args)
        .env("PHPRC", external_path(&module))
        .env("COMPOSER_HOME", external_path(&composer_home))
        .env("COMPOSER_NO_INTERACTION", "1")
        .env("COMPOSER_PROCESS_TIMEOUT", "600")
        .env("PATH", std::env::join_paths(paths).map_err(|_| CommandError::new(codes.environment))?);
    for key in ["COMPOSER", "COMPOSER_VENDOR_DIR", "COMPOSER_BIN_DIR", "COMPOSER_ROOT_VERSION"] {
        command.env_remove(key);
    }
    let ssl = child(&child(root, "data")?, "ssl")?;
    let ca = child(&ssl, "cacert.pem")?;
    if ca.is_file() {
        command.env("COMPOSER_CAFILE", external_path(&ca)).env("CURL_CA_BUNDLE", external_path(&ca));
    }
    Ok(command)
}

// The site URL of the project: its domain plus TLS and port settings from
// project.ini, falling back to the panel's global values.
pub(crate) fn application_url(
    codes: &Codes,
    root: &Path,
    project: &Path,
    domain: &str,
) -> Result<String, CommandError> {
    let domain = crate::paths::normalize_project_domain(domain)?;
    let sections = parse(&fs::read_to_string(child(&child(project, ".osp")?, "project.ini")?)?)?;
    let values = sections.get(&domain).ok_or_else(|| CommandError::new(codes.not_prepared))?;
    site_url(root, &domain, values)
}

fn project_http_defaults(root: &Path) -> Option<serde_json::Value> {
    use crate::panel_api::{dat_field, parse_osp_json};
    let system = child(root, "system").ok()?;
    let text = fs::read_to_string(child(&system, "program.dat").ok()?).ok()?;
    dat_field(&parse_osp_json(&text)?, "projects").cloned()
}

fn http_setting(
    explicit: Option<&str>,
    defaults: Option<&serde_json::Value>,
    key: &str,
    fallback: &str,
) -> String {
    use crate::panel_api::{dat_field, dat_string_value};
    explicit
        .filter(|value| !value.is_empty() && *value != "auto")
        .map(str::to_owned)
        .or_else(|| {
            defaults
                .and_then(|node| dat_field(node, key))
                .map(dat_string_value)
                .filter(|value| !value.is_empty() && value != "auto")
        })
        .unwrap_or_else(|| fallback.into())
}

pub(crate) fn project_tls_enabled(root: &Path, explicit: Option<&str>) -> bool {
    http_setting(explicit, project_http_defaults(root).as_ref(), "tls_enabled", "on") != "off"
}

pub(crate) fn site_url(
    root: &Path,
    domain: &str,
    values: &std::collections::BTreeMap<String, String>,
) -> Result<String, CommandError> {
    let defaults = project_http_defaults(root);
    let setting = |key: &str, fallback: &str| {
        http_setting(values.get(key).map(String::as_str), defaults.as_ref(), key, fallback)
    };
    let tls = setting("tls_enabled", "on") != "off";
    let scheme = if tls { "https" } else { "http" };
    let default_port = if tls { "443" } else { "80" };
    let port = setting(if tls { "https_port" } else { "http_port" }, default_port);
    let number: u16 = port
        .parse()
        .ok()
        .filter(|p| *p > 0)
        .ok_or_else(|| CommandError::new("err.projectWorkspaceInvalid"))?;
    let suffix = if port == default_port { String::new() } else { format!(":{number}") };
    Ok(format!("{scheme}://{domain}{suffix}"))
}

pub(crate) fn copy_configuration(
    files: &Snapshot,
    application: &Path,
    kind: &str,
) -> Result<(), CommandError> {
    for (path, content) in files.iter().filter(|(path, _)| path.starts_with(".osp")) {
        let parent = path.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(Path::new(""));
        let mut dir = application.to_path_buf();
        for part in parent.components() {
            dir = ensure_dir(
                &dir,
                part.as_os_str().to_str().ok_or_else(|| CommandError::new("err.accessDenied"))?,
            )?;
        }
        let target = child(
            &dir,
            path.file_name()
                .and_then(|name| name.to_str())
                .ok_or_else(|| CommandError::new("err.accessDenied"))?,
        )?;
        if let Some(content) = content {
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(target)?;
            file.write_all(content)?;
        } else {
            ensure_dir(&dir, path.file_name().unwrap().to_str().unwrap())?;
        }
    }
    let marker_path = PathBuf::from(format!(".osp/{kind}.json"));
    let bytes = files
        .get(&marker_path)
        .and_then(Option::as_deref)
        .ok_or_else(|| CommandError::new("err.projectTemplateInvalid"))?;
    fs::write(application.join(marker_path), crate::project_starter_locale::installed_marker(bytes)?)?;
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Installed {
    pub(crate) backup_path: String,
}
pub(crate) fn publish_project(
    dir: &Path,
    application: &Path,
    backup: &Path,
    stage: &Path,
    codes: &Codes,
    mut move_dir: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    finish: impl FnOnce() -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let recovery = || {
        CommandError::new(codes.recovery)
            .with("path", external_path(backup).to_string_lossy())
            .with("staging", external_path(stage).to_string_lossy())
    };
    move_dir(dir, backup).map_err(|error| swap_error(error, dir, backup))?;
    if let Err(publish_error) = move_dir(application, dir) {
        if move_dir(backup, dir).is_err() {
            return Err(recovery());
        }
        return Err(swap_error(publish_error, application, dir));
    }
    if let Err(error) = finish() {
        if move_dir(dir, application).is_err() || move_dir(backup, dir).is_err() {
            return Err(recovery());
        }
        return Err(error);
    }
    Ok(())
}

fn swap_error(error: std::io::Error, from: &Path, to: &Path) -> CommandError {
    use std::io::ErrorKind;

    // Windows can report access denied for a lock or for permissions on either side of the move.
    if error.kind() == ErrorKind::PermissionDenied {
        return CommandError::new("err.installFolderMoveDenied")
            .with("path", external_path(from).to_string_lossy())
            .with("destination", external_path(to).to_string_lossy())
            .with("detail", error.to_string());
    }
    if error.kind() == ErrorKind::ResourceBusy || (cfg!(windows) && error.raw_os_error() == Some(32)) {
        return CommandError::new("err.installFolderBusy")
            .with("path", external_path(from).to_string_lossy())
            .with("detail", error.to_string());
    }
    error.into()
}

// The whole one-click installation: prepare, run the installer in isolation, verify the
// payload, set the application up, re-check for conflicts, then swap directories
// and run path-sensitive steps with an exact backup and rollback. kind names the marker (".osp/<kind>.json")
// and the backup folder prefix.
// Setup reports whether it initialized a server database, which survives a failed file transfer.
#[allow(clippy::too_many_arguments)]
pub(crate) fn install_application(
    kind: &str,
    codes: &Codes,
    root: &Path,
    domain: &str,
    base_dir: &str,
    prepared: impl Fn(&Path, &str, &str) -> Result<(PathBuf, String, Snapshot), CommandError>,
    payload: impl Fn(&Path) -> Result<PathBuf, CommandError>,
    runner: impl FnOnce(&Path, &str) -> Result<(), CommandError>,
    publishing: impl FnOnce(),
    setup: impl FnOnce(&Path, &str, &Path) -> Result<bool, CommandError>,
    after_publish: impl FnOnce(&Path, &str) -> Result<(), CommandError>,
) -> Result<Installed, CommandError> {
    let (dir, php, original) = prepared(root, domain, base_dir)?;
    let temp = ensure_dir(root, "temp")?;
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let name = format!("osp-control-{kind}-{}-{nonce}", std::process::id());
    let stage = child(&temp, &name)?;
    fs::create_dir(&stage)?;
    let stage = child(&temp, &name)?;
    let mut retain = false;
    let mut server_configured = false;
    let result = (|| {
        runner(&stage, &php)?;
        let application = payload(&stage)?;
        if prepared(root, domain, base_dir)?.2 != original {
            return Err(CommandError::new(codes.conflict));
        }
        let backups = ensure_dir(&ensure_dir(root, "backups")?, "starters")?;
        let backup = child(&backups, &format!("{kind}-{domain}-{nonce}"))?;
        server_configured = setup(&application, &php, &dir)?;
        let mut expected = original.clone();
        let after_setup = snapshot(&dir)?;
        if let Some(value) = after_setup.get(Path::new(".osp/database.json")) {
            if original.get(Path::new(".osp/database.json")) != Some(value)
                && !crate::project_database::permitted_status_update(
                    original.get(Path::new(".osp/database.json")).and_then(Option::as_deref),
                    value.as_deref(),
                )
            {
                return Err(CommandError::new(codes.conflict));
            }

            expected.insert(PathBuf::from(".osp/database.json"), value.clone());
        }
        if expected != after_setup {
            return Err(CommandError::new(codes.conflict));
        }
        copy_configuration(&expected, &application, kind)?;
        publishing();
        let (current, current_php, files) = prepared(root, domain, base_dir)?;
        if current != dir || current_php != php || files != expected {
            return Err(CommandError::new(codes.conflict));
        }
        // Retain a recovery record until the final directory and its path-sensitive steps are ready.
        fs::write(stage.join("recovery.json"), serde_json::to_vec(&serde_json::json!({
            "project": external_path(&dir), "backup": external_path(&backup), "application": external_path(&application)
        })).map_err(|_| CommandError::new(codes.install))?)?;
        if let Err(error) = publish_project(
            &dir,
            &application,
            &backup,
            &stage,
            codes,
            |from, to| fs::rename(from, to),
            || after_publish(&dir, &php),
        ) {
            retain = error.code == codes.recovery;
            return Err(error);
        }
        Ok(Installed { backup_path: external_path(&backup).to_string_lossy().into_owned() })
    })();
    if server_configured && !retain && let Err(error) = result {
        let staging = external_path(&stage);
        if matches!(error.code.as_str(), "err.installFolderBusy" | "err.installFolderMoveDenied") {
            let mut report = CommandError::new("err.installPublishWithDatabaseCause")
                .with("staging", staging.to_string_lossy())
                .with("cause", error.code);
            report.params.extend(error.params);
            return Err(report);
        }
        return Err(
            CommandError::new("err.installPublishWithDatabase").with("staging", staging.to_string_lossy())
        );
    }
    if !retain
        && stage.parent() == Some(temp.as_path())
        && child(&temp, &name).is_ok_and(|path| path == stage)
    {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    const CODES: Codes = Codes {
        install: "err.installFailed",
        timeout: "err.installTimeout",
        environment: "err.installEnvironment",
        conflict: "err.installConflict",
        not_prepared: "err.installNotPrepared",
        recovery: "err.installRecovery",
    };

    fn fixture(tag: &str) -> PathBuf {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-{tag}-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        fs::canonicalize(root).unwrap()
    }

    #[test]
    fn publication_failure_restores_original_and_failed_restore_retains_both_trees() {
        for restore_fails in [false, true] {
            let root = fixture("publish");
            let dir = root.join("project");
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("original.txt"), "original").unwrap();
            let app = root.join("application");
            fs::create_dir(&app).unwrap();
            fs::write(app.join("staged.txt"), "staged").unwrap();
            let backup = root.join("backup");
            let mut count = 0;
            let error = publish_project(
                &dir,
                &app,
                &backup,
                &root,
                &CODES,
                |from, to| {
                    count += 1;
                    if count == 2 || (restore_fails && count == 3) {
                        Err(if cfg!(windows) {
                            std::io::Error::from_raw_os_error(5)
                        } else {
                            std::io::ErrorKind::PermissionDenied.into()
                        })
                    } else {
                        fs::rename(from, to)
                    }
                },
                || panic!("publication did not complete"),
            )
            .unwrap_err();
            assert!(app.join("staged.txt").is_file());
            if restore_fails {
                assert_eq!(error.code, "err.installRecovery");
                assert!(backup.join("original.txt").is_file());
                assert!(!dir.exists());
            } else {
                assert_eq!(error.code, "err.installFolderMoveDenied");
                assert_eq!(error.params["path"], external_path(&app).to_string_lossy());
                assert_eq!(error.params["destination"], external_path(&dir).to_string_lossy());
                assert!(!error.params["detail"].is_empty());
                assert_eq!(fs::read_to_string(dir.join("original.txt")).unwrap(), "original");
                assert!(!backup.exists());
            }
            fs::remove_dir_all(&root).unwrap();
        }
    }

    #[test]
    fn finishing_in_the_project_directory_restores_the_scaffold_on_failure() {
        let root = fixture("publish-finish");
        let dir = root.join("project");
        let application = root.join("application");
        let backup = root.join("backup");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("scaffold.txt"), "scaffold").unwrap();
        fs::create_dir(&application).unwrap();
        fs::write(application.join("package.json"), "{}").unwrap();

        let error = publish_project(
            &dir,
            &application,
            &backup,
            &root,
            &CODES,
            |from, to| fs::rename(from, to),
            || {
                assert!(dir.join("package.json").is_file());
                assert!(!application.exists());
                fs::write(dir.join("partial.txt"), "step output")?;
                Err(CommandError::new("err.testStep"))
            },
        )
        .unwrap_err();
        assert_eq!(error.code, "err.testStep");
        assert!(dir.join("scaffold.txt").is_file());
        assert!(!dir.join("partial.txt").exists());
        assert!(application.join("partial.txt").is_file());
        assert!(!backup.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn busy_folder_swaps_name_the_folder_and_other_failures_stay_io_errors() {
        let root = fixture("publish-busy");
        // Each failure is built on demand: io::Error cannot be cloned, and the injected
        // move_dir closure has to stay callable more than once.
        let mut busy: Vec<fn() -> std::io::Error> =
            vec![|| -> std::io::Error { std::io::ErrorKind::ResourceBusy.into() }];
        if cfg!(windows) {
            busy.push(|| std::io::Error::from_raw_os_error(32));
        }
        let expected = external_path(&root.join("project")).to_string_lossy().into_owned();
        for make in busy {
            let dir = root.join("project");
            fs::create_dir(&dir).unwrap();
            let error = publish_project(
                &dir,
                &root.join("application"),
                &root.join("backup"),
                &root,
                &CODES,
                |_, _| Err(make()),
                || panic!("publication did not complete"),
            )
            .unwrap_err();
            assert_eq!(error.code, "err.installFolderBusy");
            assert_eq!(error.params.get("path"), Some(&expected));
            assert!(dir.is_dir());
            fs::remove_dir(&dir).unwrap();
        }
        let dir = root.join("project");
        fs::create_dir(&dir).unwrap();
        let error = publish_project(
            &dir,
            &root.join("application"),
            &root.join("backup"),
            &root,
            &CODES,
            |_, _| Err(std::io::Error::other("unrelated failure")),
            || panic!("publication did not complete"),
        )
        .unwrap_err();
        assert_eq!(error.code, "err.ioFailed");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn locked_project_after_database_setup_reports_cause_and_retains_staged_files() {
        use std::os::windows::fs::OpenOptionsExt;

        let root = fixture("publish-db-lock");
        let dir = root.join("example.test");
        fs::create_dir_all(dir.join(".osp")).unwrap();
        let locale = crate::project_starter_locale::StarterLocale::new("en").unwrap();
        let marker = locale.marker("placeholder").unwrap();
        fs::write(dir.join(".osp/synthetic.json"), &marker).unwrap();
        let handle = fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x02000000) // FILE_FLAG_BACKUP_SEMANTICS allows opening a directory.
            .share_mode(3) // Allow reads and writes while blocking the rename.
            .open(&dir)
            .unwrap();

        let error = install_application(
            "synthetic",
            &CODES,
            &root,
            "example.test",
            "",
            |_, _, _| Ok((dir.clone(), "PHP-8.5".into(), snapshot(&dir)?)),
            |stage| Ok(stage.join("application")),
            |stage, _| {
                let application = stage.join("application");
                fs::create_dir(&application)?;
                fs::write(application.join("payload.txt"), "prepared")?;
                Ok(())
            },
            || {},
            |_, _, _| Ok(true),
            |_, _| panic!("publication did not complete"),
        )
        .unwrap_err();
        assert_eq!(error.code, "err.installPublishWithDatabaseCause");
        assert!(matches!(
            error.params["cause"].as_str(),
            "err.installFolderBusy" | "err.installFolderMoveDenied"
        ));
        assert_eq!(error.params["path"], external_path(&dir).to_string_lossy());
        assert!(!error.params["detail"].is_empty());
        let staging = Path::new(&error.params["staging"]);
        assert_eq!(fs::read_to_string(staging.join("application/payload.txt")).unwrap(), "prepared");
        assert!(staging.join("recovery.json").is_file());
        assert_eq!(fs::read_to_string(dir.join(".osp/synthetic.json")).unwrap(), marker);

        drop(handle);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn command_uses_exact_php_and_active_composer_profile_without_shell_interpolation() {
        let root = fixture("composer");
        for path in ["modules/PHP-8.3", "config/PHP-8.3", "data/PHP-8.3/custom/composer", "bin"] {
            fs::create_dir_all(root.join(path)).unwrap();
        }
        for path in [
            "modules/PHP-8.3/php.exe",
            "modules/PHP-8.3/php.ini",
            "data/PHP-8.3/custom/composer/composer.phar",
        ] {
            fs::write(root.join(path), "fixture").unwrap();
        }
        fs::write(root.join("config/PHP-8.3/module.ini"), "[main]\nprofile = custom\nenabled = 1\n").unwrap();
        let command = composer_command(&CODES, &root, "PHP-8.3", &root, "laravel/laravel", false).unwrap();
        assert_eq!(command.get_program(), external_path(&root.join("modules/PHP-8.3/php.exe")));
        let args = command.get_args().map(|value| value.to_string_lossy().into_owned()).collect::<Vec<_>>();
        assert_eq!(
            &args[5..],
            [
                "create-project",
                "laravel/laravel",
                "application",
                "--prefer-dist",
                "--no-interaction",
                "--no-progress",
                "--remove-vcs",
                "--no-scripts"
            ]
        );
        assert!(args[4].ends_with(r"data\PHP-8.3\custom\composer\composer.phar"));
        assert_eq!(command.get_current_dir().unwrap(), external_path(&root));
        assert!(composer_command(&CODES, &root, "../outside", &root, "laravel/laravel", false).is_err());
        // A manifest may allow flex recipes: the scripts flag drops --no-scripts.
        let symfony = composer_command(&CODES, &root, "PHP-8.3", &root, "symfony/skeleton", true).unwrap();
        let args = symfony.get_args().map(|value| value.to_string_lossy().into_owned()).collect::<Vec<_>>();
        assert_eq!(
            &args[6..],
            [
                "symfony/skeleton",
                "application",
                "--prefer-dist",
                "--no-interaction",
                "--no-progress",
                "--remove-vcs"
            ]
        );
        let require = composer_in_project(
            &CODES,
            &root,
            "PHP-8.3",
            &root.join("application"),
            &["require", "webapp", "--no-interaction"],
        )
        .unwrap();
        let args = require.get_args().map(|value| value.to_string_lossy().into_owned()).collect::<Vec<_>>();
        assert_eq!(&args[5..], ["require", "webapp", "--no-interaction"]);
        assert_eq!(require.get_current_dir().unwrap(), external_path(&root.join("application")));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn application_url_uses_the_domain_and_inherits_tls_and_ports() {
        use crate::project_workspace::parse;
        let root = fixture("url");
        fs::create_dir_all(root.join("home/site.test/.osp")).unwrap();
        let project = root.join("home/site.test");
        fs::write(project.join(".osp/project.ini"), "[site.test]\n").unwrap();
        assert_eq!(application_url(&CODES, &root, &project, "site.test").unwrap(), "https://site.test");
        fs::create_dir(root.join("system")).unwrap();
        let scalar = |key: &str, value| serde_json::json!({"key": key, "value": {"_value": value}});
        let defaults = serde_json::json!({"_children": [{"key": "projects", "value": {"_children": [
            scalar("tls_enabled", serde_json::json!(false)),
            scalar("http_port", serde_json::json!(8080)),
        ]}}]});
        fs::write(root.join("system/program.dat"), defaults.to_string()).unwrap();
        assert_eq!(application_url(&CODES, &root, &project, "site.test").unwrap(), "http://site.test:8080");
        for (section, settings, expected) in [
            ("site.test", "tls_enabled = on\nhttps_port = 8443\n", "https://site.test:8443"),
            ("site", "tls_enabled = off\nhttp_port = 80\n", "http://site"),
            ("xn--caf-dma.test", "tls_enabled = auto\nhttp_port = auto\n", "http://xn--caf-dma.test:8080"),
        ] {
            fs::write(project.join(".osp/project.ini"), format!("[{section}]\n{settings}")).unwrap();
            assert_eq!(application_url(&CODES, &root, &project, section).unwrap(), expected);
        }
        let _ = parse;
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn composer_process_failure_retains_the_error_output() {
        let root = fixture("run");
        let script = root.join("composer-fixture.bat");
        fs::write(&script, "@echo synthetic-composer-error 1>&2\r\n@exit /b 7\r\n").unwrap();
        let mut command = hidden_command(external_path(&script));
        command.current_dir(external_path(&root));
        let channel = Channel::<Progress>::new(|_| Ok(()));
        let error = run(&CODES, &mut command, &channel).unwrap_err();
        assert_eq!(error.code, "err.installFailed");
        assert!(error.params["detail"].contains("synthetic-composer-error"));
        fs::remove_dir_all(&root).unwrap();
    }
}
