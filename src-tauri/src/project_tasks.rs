//! One-off runs from the project task editor.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    thread,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::ipc::Channel;

use crate::{
    composer_installer::{self, Codes},
    error::{CommandError, spawn_failed},
    node_package_manager::{self, PackageManager, Runner, effective_engine},
    panel_api::{dat_field, dat_string_value, parse_osp_json},
    paths::{external_path, hidden_command, normalize_project_domain, resolve_installation},
    project_starters::{self, NodeAction, NodeTools},
    project_workspace::{base, child, manifest_directory, read, sections_at},
    starter_install::chain_dir,
};

const MAX_OUTPUT_BYTES: usize = 256 * 1024;
static NODE_ACTION_RUNS: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());
static COMPOSER_UPDATES: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());
const COMPOSER_UPDATE_CODES: Codes = Codes {
    install: "err.composerUpdateFailed",
    timeout: "err.composerUpdateTimeout",
    environment: "err.installEnvironment",
    conflict: "err.projectWorkspaceConflict",
    not_prepared: "err.projectWorkspaceInvalid",
    recovery: "err.projectWorkspaceInvalid",
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectTaskResult {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    truncated: bool,
}

fn invalid() -> CommandError {
    CommandError::new("err.projectWorkspaceInvalid")
}

fn expand(text: &str, variables: &BTreeMap<&str, String>, depth: u8) -> Result<String, CommandError> {
    if depth > 8 {
        return Err(invalid());
    }
    let mut result = String::new();
    for part in text.split_inclusive('}') {
        if let Some((prefix, key)) = part.strip_suffix('}').and_then(|part| part.rsplit_once('{'))
            && let Some(value) = variables.get(key)
        {
            result.push_str(prefix);
            result.push_str(&expand(value, variables, depth + 1)?);
        } else {
            result.push_str(part);
        }
        if result.len() > 32768 {
            return Err(invalid());
        }
    }
    Ok(result)
}

fn expand_command(command: &str, root: &Path, dir: &Path, domain: &str) -> Result<String, CommandError> {
    if !command.contains('{') {
        return Ok(command.to_string());
    }
    let sections = sections_at(dir)?;
    let local = sections.get(domain);
    let program = child(&child(root, "system")?, "program.dat")?;
    let global = read(&program)?.and_then(|source| parse_osp_json(&source));
    let defaults = global.as_ref().and_then(|node| dat_field(node, "projects"));
    let setting = |key, fallback: &str| {
        local
            .and_then(|local| local.get(key))
            .filter(|value| !value.is_empty() && value.as_str() != "auto")
            .cloned()
            .or_else(|| {
                let value = dat_string_value(dat_field(defaults?, key)?);
                (!value.is_empty() && value != "auto").then_some(value)
            })
            .unwrap_or_else(|| fallback.to_string())
    };
    let root_dir = external_path(root).to_string_lossy().into_owned();
    let drive = root_dir.get(..2).filter(|text| text.ends_with(':')).unwrap_or("");
    let tls = matches!(setting("tls_enabled", "on").as_str(), "on" | "1");
    let http_port = setting("http_port", "80");
    let https_port = setting("https_port", "443");
    let (port, default_port) = if tls { (&https_port, "443") } else { (&http_port, "80") };
    let scheme_port = if port == default_port { String::new() } else { format!(":{port}") };
    expand(
        command,
        &BTreeMap::from([
            ("app_start_command", setting("app_start_command", "")),
            ("backend_ip", setting("backend_ip", "")),
            ("backend_port", setting("backend_port", "3000")),
            ("base_dir", external_path(dir).to_string_lossy().into_owned()),
            ("base_url", setting("base_url", "{host_scheme}://{host}{scheme_port}")),
            ("date_time", "%DATE% %TIME%".into()),
            ("host", domain.into()),
            ("host_decoded", idna::domain_to_unicode(domain).0),
            ("host_scheme", if tls { "https".into() } else { "http".into() }),
            ("http_engine", setting("http_engine", "")),
            ("http_port", http_port),
            ("https_port", https_port),
            ("node_engine", setting("node_engine", "")),
            ("php_engine", setting("php_engine", "")),
            ("project_root", setting("project_root", "{base_dir}")),
            ("root_drive", drive.into()),
            ("root_path", root_dir.strip_prefix(drive).unwrap_or(&root_dir).into()),
            ("root_dir", root_dir),
            ("scheme_port", scheme_port),
            ("terminal_codepage", setting("terminal_codepage", "65001")),
            ("web_root", setting("web_root", "{project_root}")),
        ]),
        0,
    )
}

fn task_command(root: &Path, dir: &Path, command: &str) -> Result<Command, CommandError> {
    if command.trim().is_empty() || command.chars().any(|ch| ch.is_control() && ch != '\t') {
        return Err(invalid());
    }
    let bin = external_path(&child(root, "bin")?);
    let path = std::env::var_os("PATH").unwrap_or_default();
    let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&path)))
        .map_err(|_| invalid())?;
    let mut shell = hidden_command("cmd.exe");
    shell.args(["/D", "/E:ON", "/V:OFF", "/S", "/C"]).current_dir(external_path(dir)).env("PATH", path);
    // /S removes just the outer quotes, preserving the task's own quoting and shell operators.
    let script = format!("\"{command}\"");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        shell.raw_arg(script);
    }
    #[cfg(not(windows))]
    shell.arg(script);
    Ok(shell)
}

fn decode_output(bytes: &[u8], truncated: bool) -> String {
    if let Some(utf16) = bytes.strip_prefix(&[0xff, 0xfe]) {
        let words =
            utf16.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect::<Vec<_>>();
        return String::from_utf16_lossy(&words);
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    match std::str::from_utf8(bytes) {
        Ok(text) => return text.to_string(),
        Err(error) if truncated && error.error_len().is_none() => {
            return String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned();
        }
        Err(_) => {}
    }
    #[cfg(windows)]
    {
        use windows::Win32::Globalization::{GetOEMCP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS, MultiByteToWideChar};
        let page = unsafe { GetOEMCP() };
        let flags = MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0);
        let size = unsafe { MultiByteToWideChar(page, flags, bytes, None) };
        if size > 0 {
            let mut words = vec![0; size as usize];
            if unsafe { MultiByteToWideChar(page, flags, bytes, Some(&mut words)) } == size {
                return String::from_utf16_lossy(&words);
            }
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

fn read_output(mut stream: impl Read, max_bytes: Option<usize>) -> io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    let Some(max_bytes) = max_bytes else {
        stream.read_to_end(&mut bytes)?;
        return Ok((decode_output(&bytes, false), false));
    };
    stream.by_ref().take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    let truncated = bytes.len() > max_bytes;
    if truncated {
        bytes.truncate(max_bytes);
        // Drain the pipe so the command can continue writing and finish normally.
        io::copy(&mut stream, &mut io::sink())?;
    }
    Ok((decode_output(&bytes, truncated), truncated))
}

fn capture(command: &mut Command, max_bytes: Option<usize>) -> Result<ProjectTaskResult, CommandError> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(spawn_failed)?;
    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");
    let (stdout, stderr) = thread::scope(|scope| {
        let stdout = scope.spawn(|| read_output(stdout, max_bytes));
        let stderr = read_output(stderr, max_bytes);
        (stdout.join(), stderr)
    });
    let status = child.wait()?;
    let (stdout, stdout_truncated) = stdout.map_err(|_| CommandError::new("err.taskRunFailed"))??;
    let (stderr, stderr_truncated) = stderr?;
    Ok(ProjectTaskResult {
        exit_code: status.code(),
        stdout,
        stderr,
        truncated: stdout_truncated || stderr_truncated,
    })
}

#[tauri::command]
pub async fn run_project_task(
    domain: String,
    base_dir: String,
    command: String,
    custom_path: Option<String>,
) -> Result<ProjectTaskResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let domain = normalize_project_domain(&domain)?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let dir = base(&root, &domain, &base_dir)?;
        let command = expand_command(&command, &root, &dir, &domain)?;
        capture(&mut task_command(&root, &dir, &command)?, Some(MAX_OUTPUT_BYTES))
    })
    .await
    .map_err(|_| CommandError::new("err.taskRunFailed"))?
}

pub(crate) fn node_package(dir: &Path) -> Option<serde_json::Value> {
    let package = read(&child(dir, "package.json").ok()?).ok()??;
    serde_json::from_str(&package).ok()
}

fn composer_update_command(
    root: &Path,
    base: &Path,
    domain: &str,
) -> Result<(PathBuf, Command), CommandError> {
    let sections = sections_at(base)?;
    let settings = sections.get(domain);
    let package = manifest_directory(root, base, settings, "composer.json").ok_or_else(invalid)?;
    let selected = settings
        .and_then(|values| values.get("php_engine"))
        .map(String::as_str)
        .filter(|value| !matches!(*value, "" | "auto"));
    let engines = crate::projects::scan_module_options(root).php_engines;
    let php = match selected {
        Some(engine) => engines.into_iter().find(|candidate| candidate == engine),
        None => {
            let global = crate::projects::read_global_project_engines(root)
                .map(|settings| settings.php_engine)
                .unwrap_or_default();
            crate::project_templates::preferred(&engines, &global)
        }
    }
    .ok_or_else(|| CommandError::new("err.projectTemplateModule").with("module", "PHP"))?;
    let command = composer_installer::composer_in_project(
        &COMPOSER_UPDATE_CODES,
        root,
        &php,
        &package,
        &["update", "--no-interaction", "--prefer-dist", "--no-progress"],
    )?;
    Ok((package, command))
}

#[tauri::command]
pub(crate) async fn update_project_composer_dependencies(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
    on_progress: Channel<composer_installer::Progress>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let domain = normalize_project_domain(&domain)?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let project = base(&root, &domain, &base_dir)?;
        let (dir, mut command) = composer_update_command(&root, &project, &domain)?;
        if !COMPOSER_UPDATES.lock().unwrap_or_else(|error| error.into_inner()).insert(dir.clone()) {
            return Err(CommandError::new("err.composerUpdateBusy"));
        }
        let result = composer_installer::run(&COMPOSER_UPDATE_CODES, &mut command, &on_progress);
        COMPOSER_UPDATES.lock().unwrap_or_else(|error| error.into_inner()).remove(&dir);
        result
    })
    .await
    .map_err(|_| CommandError::new("err.composerUpdateFailed"))?
}

fn with_node_action(
    dir: &Path,
    run: impl FnOnce() -> Result<ProjectTaskResult, CommandError>,
) -> Result<ProjectTaskResult, CommandError> {
    let failed = || CommandError::new("err.taskRunFailed");
    if !NODE_ACTION_RUNS.lock().map_err(|_| failed())?.insert(dir.to_path_buf()) {
        return Err(failed());
    }
    let result = run();
    NODE_ACTION_RUNS.lock().map_err(|_| failed())?.remove(dir);
    result
}

fn project_node_action_command(
    root: &Path,
    project: &Path,
    domain: &str,
    script: Option<&str>,
) -> Result<(PathBuf, Command), CommandError> {
    let sections = sections_at(project)?;
    let settings = sections.get(domain);
    let dir = manifest_directory(root, project, settings, "package.json").ok_or_else(invalid)?;
    let manager = node_package_manager::project_manager(project, &dir)?;
    let engine = node_package_manager::project_engine(root, settings)?;
    let runner = Runner::resolve(root, &engine, manager)?;
    let command = if let Some(script) = script {
        if !node_package_manager::project_scripts(&dir).iter().any(|name| name == script) {
            return Err(CommandError::new("err.projectNodeScriptUnavailable"));
        }
        runner.script_command(&dir, false, &[], script)?
    } else {
        let mut command = runner.command(&dir, false, &[])?;
        command.args(runner.update_args(&dir)?);
        command
    };
    Ok((dir, command))
}

#[tauri::command]
pub(crate) async fn run_project_node_action(
    domain: String,
    base_dir: String,
    script: Option<String>,
    custom_path: Option<String>,
) -> Result<ProjectTaskResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let domain = normalize_project_domain(&domain)?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let project = base(&root, &domain, &base_dir)?;
        let (dir, mut command) = project_node_action_command(&root, &project, &domain, script.as_deref())?;
        with_node_action(&dir, || capture(&mut command, Some(MAX_OUTPUT_BYTES)))
    })
    .await
    .map_err(|_| CommandError::new("err.taskRunFailed"))?
}

fn matches_node_tools(dir: &Path, package: &serde_json::Value, tools: &NodeTools) -> bool {
    ["devDependencies", "dependencies"].iter().any(|key| package[key][&tools.dependency].is_string())
        && tools.actions.iter().all(|action| package["scripts"][&action.script].is_string())
        && tools.config_files.iter().all(|path| chain_dir(dir, path).is_ok_and(|file| file.is_file()))
}

pub(crate) fn node_tools_for_project(dir: &Path) -> Option<(String, NodeTools)> {
    let package = node_package(dir)?;
    project_starters::project_node_tools()
        .into_iter()
        .find(|(_, tools)| matches_node_tools(dir, &package, tools))
}

fn replace_node_modules(
    dir: &Path,
    install: impl FnOnce() -> Result<ProjectTaskResult, CommandError>,
) -> Result<ProjectTaskResult, CommandError> {
    let modules = child(dir, "node_modules")?;
    if !modules.exists() {
        return install();
    }
    if !modules.is_dir() {
        return Err(invalid());
    }
    // A package manager may reuse incompatible modules or prompt before replacing them.
    // Keep the previous tree intact until the new install has succeeded in this directory.
    let osp = crate::composer_installer::ensure_dir(dir, ".osp")?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let backup = child(&osp, &format!(".node-modules-{}-{stamp}", std::process::id()))?;
    fs::create_dir(&backup)?;
    let previous = backup.join("node_modules");
    if let Err(error) = fs::rename(&modules, &previous) {
        let _ = fs::remove_dir(&backup);
        return Err(error.into());
    }
    let result = install();
    if result.as_ref().is_ok_and(|result| result.exit_code == Some(0)) {
        let _ = fs::remove_dir_all(&backup);
    } else {
        let restore = (|| {
            let modules = child(dir, "node_modules")?;
            if modules.exists() {
                fs::rename(&modules, backup.join("incomplete"))?;
            }
            fs::rename(&previous, &modules)?;
            Ok::<(), CommandError>(())
        })();
        if restore.is_err() {
            return Err(CommandError::new("err.nodeDependenciesRestore")
                .with("path", external_path(&previous).to_string_lossy()));
        }
        let _ = fs::remove_dir_all(&backup);
    }
    result
}

fn run_node_action(
    dir: &Path,
    tools: &NodeTools,
    action: Option<&NodeAction>,
    runner: &Runner,
) -> Result<ProjectTaskResult, CommandError> {
    if let Some(path) = action.and_then(|action| action.output_dir.as_ref()) {
        // A build may clear this directory before writing its output.
        chain_dir(dir, path)?;
    }
    let bin = child(&child(dir, "node_modules")?, ".bin")?;
    let installed = (runner.manager == PackageManager::Yarn && child(dir, ".pnp.cjs")?.is_file())
        || ["cmd", "exe", "bunx"].iter().any(|suffix| {
            child(&bin, &format!("{}.{suffix}", tools.dependency)).is_ok_and(|path| path.is_file())
        });
    let mut result = ProjectTaskResult {
        exit_code: Some(0),
        stdout: String::new(),
        stderr: String::new(),
        truncated: false,
    };
    if !installed || !runner.dependencies_current(dir)? {
        result = replace_node_modules(dir, || {
            let result = capture(runner.command(dir, false, &[])?.args(runner.install_args()), None)?;
            if result.exit_code == Some(0) {
                runner.remember_dependencies(dir)?;
            }
            Ok(result)
        })?;
        if result.exit_code != Some(0) {
            return Ok(result);
        }
    }
    if let Some(action) = action.filter(|action| action.console) {
        runner.script_console(dir, &action.script)?.spawn().map_err(spawn_failed)?;
    } else {
        let mut command = match action {
            Some(action) => runner.script_command(dir, false, &[], &action.script)?,
            None => {
                let mut command = runner.command(dir, false, &[])?;
                command.args(runner.update_args(dir)?);
                command
            }
        };
        let run = capture(&mut command, None)?;
        result.exit_code = run.exit_code;
        result.stdout.push_str(&run.stdout);
        result.stderr.push_str(&run.stderr);
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn run_starter_node_action(
    domain: String,
    base_dir: String,
    starter_id: String,
    action_id: Option<String>,
    custom_path: Option<String>,
) -> Result<ProjectTaskResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let domain = normalize_project_domain(&domain)?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let project = base(&root, &domain, &base_dir)?;
        let sections = sections_at(&project)?;
        let dir =
            manifest_directory(&root, &project, sections.get(&domain), "package.json").ok_or_else(invalid)?;
        let tools = project_starters::project_node_tools().remove(&starter_id).ok_or_else(invalid)?;
        let package = node_package(&dir).ok_or_else(invalid)?;
        if !matches_node_tools(&dir, &package, &tools) {
            return Err(invalid());
        }
        let action = action_id
            .map(|id| tools.actions.iter().find(|action| action.id == id).ok_or_else(invalid))
            .transpose()?;
        let engine = effective_engine(&root, &project, &domain)?;
        if tools.version(&engine).is_none() {
            return Err(tools.runtime_required());
        }
        let manager = node_package_manager::project_manager(&project, &dir)?;
        let runner = Runner::resolve(&root, &engine, manager)?;
        with_node_action(&dir, || run_node_action(&dir, &tools, action, &runner))
    })
    .await
    .map_err(|_| CommandError::new("err.taskRunFailed"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_manifest_directories_for_build_and_dependency_updates() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-manifest-actions-{}-{nonce}", std::process::id()));
        for (file, contents) in [
            (
                "home/sample.test/.osp/project.ini",
                "[sample.test]\nproject_root={base_dir}/source/node\nweb_root={base_dir}/source/php/public\nphp_engine=PHP-8.3\nnode_engine=Node-24.0.0",
            ),
            ("home/sample.test/source/node/package.json", r#"{"scripts":{"build":"node build.js"}}"#),
            ("home/sample.test/source/php/composer.json", "{}"),
            ("home/sample.test/source/php/public/index.php", "<?php"),
            ("addons/NVM/nvm.exe", ""),
            ("addons/NVM/v24.0.0/node.exe", ""),
            ("addons/NVM/v24.0.0/node_modules/npm/bin/npm-cli.js", ""),
            ("modules/PHP-8.3/php.exe", ""),
            ("modules/PHP-8.3/php.ini", ""),
            ("config/PHP-8.3/module.ini", "[main]\nprofile=default"),
            ("data/PHP-8.3/default/composer/composer.phar", ""),
        ] {
            let file = root.join(file);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, contents).unwrap();
        }
        let root = fs::canonicalize(root).unwrap();
        let project = root.join("home/sample.test");
        let domain = "sample.test";
        let (package, build) = project_node_action_command(&root, &project, domain, Some("build")).unwrap();
        assert_eq!(package, project.join("source/node"));
        assert_eq!(build.get_current_dir(), Some(external_path(&package).as_path()));
        assert!(build.get_args().any(|arg| arg == "build"));
        assert_eq!(
            project_node_action_command(&root, &project, domain, Some("missing")).unwrap_err().code,
            "err.projectNodeScriptUnavailable",
        );
        let (package, node_update) = project_node_action_command(&root, &project, domain, None).unwrap();
        assert_eq!(node_update.get_current_dir(), Some(external_path(&package).as_path()));
        assert!(node_update.get_args().any(|arg| arg == "update"));
        let (package, composer) = composer_update_command(&root, &project, domain).unwrap();
        assert_eq!(package, project.join("source/php"));
        assert_eq!(composer.get_current_dir(), Some(external_path(&package).as_path()));
        assert!(composer.get_args().any(|arg| arg == "update"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_empty_and_multiline_commands_before_launch() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        for command in ["", " \t ", "echo one\r\necho two", "echo one\0echo two"] {
            assert_eq!(task_command(root, root, command).unwrap_err().code, "err.projectWorkspaceInvalid");
        }
    }

    #[test]
    fn expands_nested_variables_without_touching_shell_syntax() {
        let variables = BTreeMap::from([
            ("base_dir", r"C:\Dev Folder\example.test".into()),
            ("web_root", r"{base_dir}\public".into()),
        ]);
        assert_eq!(
            expand(r#"echo {json} & cd "{web_root}" & echo %PATH%"#, &variables, 0).unwrap(),
            r#"echo {json} & cd "C:\Dev Folder\example.test\public" & echo %PATH%"#
        );
    }

    #[test]
    fn dependency_install_restores_the_previous_tree_when_the_manager_fails() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("osp-dependency-test-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let dir = fs::canonicalize(dir).unwrap();
        let modules = dir.join("node_modules");
        fs::create_dir(&modules).unwrap();
        fs::write(modules.join("previous.txt"), "previous").unwrap();

        let result = replace_node_modules(&dir, || {
            assert!(!modules.exists());
            fs::create_dir(&modules)?;
            fs::write(modules.join("incomplete.txt"), "incomplete")?;
            Ok(ProjectTaskResult {
                exit_code: Some(1),
                stdout: String::new(),
                stderr: "install failed".into(),
                truncated: false,
            })
        })
        .unwrap();
        assert_eq!(result.exit_code, Some(1));
        assert!(modules.join("previous.txt").is_file());
        assert!(!modules.join("incomplete.txt").exists());
        assert_eq!(fs::read_dir(dir.join(".osp")).unwrap().count(), 0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn keeps_bounded_output_and_drains_the_pipe() {
        let mut stream = io::repeat(b'x').take(MAX_OUTPUT_BYTES as u64 + 100);
        let (text, truncated) = read_output(&mut stream, Some(MAX_OUTPUT_BYTES)).unwrap();
        assert_eq!(text.len(), MAX_OUTPUT_BYTES);
        assert!(truncated);
        assert_eq!(stream.limit(), 0);
    }

    #[test]
    fn keeps_the_entire_stream_when_no_limit_is_requested() {
        let stream = (&b"first line\n"[..])
            .chain(io::repeat(b'x').take(MAX_OUTPUT_BYTES as u64))
            .chain(&b"\nlast line\n"[..]);
        let (text, truncated) = read_output(stream, None).unwrap();
        assert!(text.starts_with("first line\n"));
        assert!(text.ends_with("\nlast line\n"));
        assert!(!truncated);
    }

    #[test]
    fn decodes_unicode_output() {
        assert_eq!(decode_output("команда".as_bytes(), false), "команда");
        assert_eq!(decode_output(&[0xff, 0xfe, 0x16, 0x04], false), "Ж");
        assert_eq!(decode_output(b"done \xd0", true), "done ");
    }

    #[cfg(windows)]
    #[test]
    fn captures_both_streams_and_the_exit_code_from_a_native_task() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let command = r#"cmd.exe /D /S /C "if exist Cargo.toml echo Project directory & echo x=y" & echo Task error 1>&2 & exit /b 7"#;
        let result =
            capture(&mut task_command(root, root, command).unwrap(), Some(MAX_OUTPUT_BYTES)).unwrap();
        assert_eq!(result.exit_code, Some(7));
        assert_eq!(
            result.stdout.lines().map(str::trim_end).collect::<Vec<_>>(),
            ["Project directory", "x=y"]
        );
        assert_eq!(result.stderr.trim(), "Task error");
        assert!(!result.truncated);
    }
}
