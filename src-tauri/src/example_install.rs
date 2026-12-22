//! Install scaffold examples with vetted bundled recipes.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::ipc::Channel;

use crate::{
    composer_installer::{self, Progress},
    error::CommandError,
    paths::{external_path, hidden_command, normalize_project_domain, resolve_installation},
    project_database::{self, Connection},
    project_starters::{self, Document, ExampleInstaller, ExampleTool, Text},
    project_workspace::{base, child, sections_at},
};

const MARKER: &str = "example-install.json";

#[derive(Serialize, Deserialize)]
struct Selection {
    starter: String,
    example: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct View {
    title: Text,
    button: Text,
    ready: Text,
    installed: bool,
    can_build: bool,
    web_root: String,
    previous_web_root: Option<String>,
    tool: Option<ToolView>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolView {
    button: Text,
    installed: bool,
}

pub(crate) fn marker(starter: &str, example: &str) -> Result<(String, String), CommandError> {
    let text = serde_json::to_string(&Selection { starter: starter.into(), example: example.into() })
        .map_err(|_| project_starters::invalid())?;
    Ok((format!(".osp/{MARKER}"), text))
}

fn selection(project: &Path) -> Option<(Document, ExampleInstaller)> {
    let path = child(&child(project, ".osp").ok()?, MARKER).ok()?;
    let selection: Selection = serde_json::from_str(&crate::project_workspace::read(&path).ok()??).ok()?;
    let doc = project_starters::load(&selection.starter).ok()?;
    let install =
        doc.manifest.examples.iter().find(|example| example.id == selection.example)?.installer.clone()?;
    doc.example_recipe(&install)?;
    Some((doc, install))
}

fn inside(directory: &Path, relative: &str) -> Result<PathBuf, CommandError> {
    relative.split('/').try_fold(directory.to_path_buf(), |parent, part| child(&parent, part))
}

pub(crate) fn web_root(relative: &str) -> String {
    format!("{{base_dir}}\\{}", relative.replace('/', "\\"))
}

fn tool_version(path: &Path, prefix: &str) -> bool {
    path.is_file()
        && crate::module_releases::run(hidden_command(external_path(path)).arg("--version"))
            .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).trim_start().starts_with(prefix))
}

fn user_tool_path(tool: &ExampleTool) -> Option<PathBuf> {
    let profile = fs::canonicalize(std::env::var_os("USERPROFILE")?).ok()?;
    inside(&profile, &tool.executable).ok()
}

fn available_tool(tool: &ExampleTool) -> Option<PathBuf> {
    if let Some(path) = user_tool_path(tool).filter(|path| tool_version(path, &tool.version_prefix)) {
        return Some(path);
    }
    let program = Path::new(&tool.executable).file_name()?;
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(program))
        .find(|path| tool_version(path, &tool.version_prefix))
}

pub(crate) fn view(project: &Path) -> Option<View> {
    let (_, install) = selection(project)?;
    let installed = child(project, &install.directory).is_ok_and(|directory| {
        directory.is_dir() && executable(project, &directory, &install).is_ok_and(|path| path.is_file())
    });
    let tool = install.tool.filter(|_| !installed).map(|tool| {
        let installed = available_tool(&tool).is_some();
        ToolView { button: if installed { tool.update_button } else { tool.install_button }, installed }
    });
    Some(View {
        title: install.title,
        button: install.button,
        ready: install.ready,
        installed,
        can_build: installed && !install.build_arguments.is_empty(),
        web_root: web_root(&install.web_root),
        previous_web_root: install
            .previous_web_root
            .as_deref()
            .filter(|_| inside(project, &install.web_root).is_ok_and(|path| path.is_dir()))
            .map(web_root),
        tool,
    })
}

pub(crate) fn health_check(project: &Path, domain: &str) -> Result<Option<(u16, String)>, CommandError> {
    let Some(path) = selection(project).and_then(|(_, install)| install.health_path) else { return Ok(None) };
    let sections = sections_at(project)?;
    let settings = sections.get(domain).ok_or_else(project_starters::invalid)?;
    Ok(Some((backend(settings)?, path)))
}

fn backend(settings: &std::collections::BTreeMap<String, String>) -> Result<u16, CommandError> {
    settings
        .get("backend_port")
        .and_then(|port| port.parse::<u16>().ok())
        .filter(|port| {
            *port > 0
                && settings.get("backend_enabled").is_some_and(|value| value == "on")
                && settings.get("backend_ip").is_some_and(|value| value == "127.0.0.1")
        })
        .ok_or_else(project_starters::invalid)
}

fn database_environment(command: &mut Command, connection: &Connection) -> Result<(), CommandError> {
    let db = &connection.db;
    let engine = project_database::family(&db.engine)
        .ok_or_else(|| CommandError::new("err.projectDatabaseInvalid"))?;
    command
        .env("OSP_EXAMPLE_DB_ENGINE", engine)
        .env("OSP_EXAMPLE_DB_NAME", &db.name)
        .env("OSP_EXAMPLE_DB_HOST", &connection.host)
        .env("OSP_EXAMPLE_DB_PORT", connection.port.to_string())
        .env("OSP_EXAMPLE_DB_USER", &db.username)
        .env("OSP_EXAMPLE_DB_PASSWORD", &db.password);
    Ok(())
}

fn executable(project: &Path, directory: &Path, install: &ExampleInstaller) -> Result<PathBuf, CommandError> {
    let environment =
        install.environment_directory.as_ref().map(|name| child(project, name)).transpose()?;
    inside(environment.as_deref().unwrap_or(directory), &install.executable)
}

fn example_command(project: &Path, install: &ExampleInstaller) -> Result<Command, CommandError> {
    let directory = child(project, &install.directory)?;
    let path = executable(project, &directory, install)?;
    if !directory.is_dir() || !path.is_file() {
        return Err(CommandError::new("err.projectApplicationUnavailable"));
    }
    let mut command = hidden_command(external_path(&path));
    command.current_dir(external_path(&directory));
    Ok(command)
}

pub(crate) fn application_command(
    root: &Path,
    project: &Path,
    domain: &str,
) -> Option<Result<Command, CommandError>> {
    let (_, install) = selection(project)?;
    Some((|| {
        let mut command = example_command(project, &install)?;
        if install.arguments.iter().any(|arg| arg.contains("{port}") || arg.contains("{url}")) {
            let sections = sections_at(project)?;
            let settings = sections.get(domain).ok_or_else(project_starters::invalid)?;
            let port = backend(settings)?.to_string();
            let url = if install.arguments.iter().any(|arg| arg.contains("{url}")) {
                composer_installer::site_url(root, domain, settings)?
            } else {
                String::new()
            };
            command.args(
                install.arguments.iter().map(|arg| arg.replace("{port}", &port).replace("{url}", &url)),
            );
        } else {
            command.args(install.arguments);
        }
        Ok(command)
    })())
}

#[tauri::command]
pub(crate) async fn build_project_example(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
    on_progress: Channel<Progress>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::module_updates::mutation()?;
        let domain = normalize_project_domain(&domain)?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let project = base(&root, &domain, &base_dir)?;
        let (_, install) = selection(&project)
            .filter(|(_, install)| !install.build_arguments.is_empty())
            .ok_or_else(|| CommandError::new("err.projectApplicationUnavailable"))?;
        let mut command = example_command(&project, &install)?;
        command.args(&install.build_arguments);
        let codes = composer_installer::Codes {
            install: "err.projectApplicationBuild",
            timeout: "err.projectApplicationBuild",
            ..crate::starter_install::CODES
        };
        composer_installer::run_phase(&codes, &mut command, &on_progress, "building")
    })
    .await
    .map_err(|_| CommandError::new("err.projectApplicationBuild"))?
}

#[cfg(windows)]
fn install(
    root: &Path,
    project: &Path,
    domain: &str,
    approved_modules: &[String],
    channel: &Channel<Progress>,
) -> Result<(), CommandError> {
    use std::os::windows::process::CommandExt;

    let _guard = crate::module_updates::mutation()?;
    let (doc, install) = selection(project).ok_or_else(|| CommandError::new("err.installNotPrepared"))?;
    let recipe = doc.example_recipe(&install).ok_or_else(project_starters::invalid)?;
    let tool_path = install
        .tool
        .as_ref()
        .map(|tool| available_tool(tool).ok_or_else(|| CommandError::new("err.installToolMissing")))
        .transpose()?;
    let destination = child(project, &install.directory)?;
    if fs::symlink_metadata(&destination).is_ok() {
        return Err(CommandError::new("err.installConflict"));
    }
    let sections = sections_at(project)?;
    let settings = sections.get(domain).ok_or_else(project_starters::invalid)?;
    let url = composer_installer::site_url(root, domain, settings)?;
    let port = backend(settings)?;
    if TcpListener::bind(("127.0.0.1", port)).is_err() {
        return Err(CommandError::new("err.invalidSettingValue").with("value", port.to_string()));
    }
    let node_versions = crate::projects::node_options(root).1;
    let selected_node = settings.get("node_engine").filter(|engine| !matches!(engine.as_str(), "" | "auto"));
    let engine = if node_versions.is_empty() && selected_node.is_none() {
        None
    } else {
        let engine = crate::node_package_manager::project_engine(root, Some(settings))?;
        if !node_versions.contains(&engine) {
            return Err(CommandError::new("err.projectTemplateModule").with("module", "Node.js"));
        }
        Some(engine)
    };
    for addon in &doc.manifest.required_addons {
        if !addon.available(root) {
            return Err(CommandError::new("err.projectTemplateAddon").with("addon", addon.name()));
        }
    }
    let cli = child(&child(root, "bin")?, "osp.bat")?;
    if !cli.is_file() {
        return Err(CommandError::new("err.ospanelNotFound"));
    }
    let osp = child(project, ".osp")?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let stage = child(&osp, &format!("example-build-{}-{stamp}", std::process::id()))?;
    let environment =
        install.environment_directory.as_ref().map(|name| child(project, name)).transpose()?;
    fs::create_dir(&stage)?;
    let mut created_environment = None;
    let result = (|| {
        if let Some(environment) = &environment {
            // Environment launchers can embed absolute paths, so create this directory in place.
            fs::create_dir(environment).map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    CommandError::new("err.installConflict")
                } else {
                    error.into()
                }
            })?;
            created_environment = install.environment_directory.as_deref();
        }
        let database = project_database::read(project)?;
        if let Some(db) = database.as_ref().filter(|db| !matches!(db.engine.as_str(), "none" | "sqlite")) {
            composer_installer::progress(channel, "startingModules", String::new());
            crate::project_modules::ensure_ready(root, &[&db.engine], Some(db), approved_modules)?;
        }
        let connection = project_database::provision(root, project, &stage)?;
        let prepared_database = connection.as_ref().map(|connection| &connection.db).or(database.as_ref());

        fs::write(child(&stage, "install.ps1")?, recipe)?;
        let mut script = String::from(
            "@echo off\r\ncall \"%%OSP_EXAMPLE_CLI%%\" reset init noprint\r\nif errorlevel 1 exit /b 1\r\n",
        );
        for module in doc.manifest.required_addons.iter().map(|addon| addon.name()).chain(engine.as_deref()) {
            script.push_str(&format!(
                "call \"%%OSP_EXAMPLE_CLI%%\" add {module} silent\r\nif errorlevel 1 exit /b 1\r\n"
            ));
        }
        script.push_str("cd /d \"%~dp0\"\r\n\"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File install.ps1\r\nexit /b %errorlevel%\r\n");
        fs::write(child(&stage, "install.cmd")?, script)?;
        let mut command = hidden_command("cmd.exe");
        command
            .args(["/D", "/V:OFF", "/C"])
            .raw_arg("cmd.exe /D /V:OFF /C install.cmd")
            .current_dir(external_path(&stage))
            .env("OSP_EXAMPLE_CLI", external_path(&cli))
            .env("OSP_EXAMPLE_DIRECTORY", &install.directory)
            .env("OSP_EXAMPLE_BINARY", &install.executable)
            .env("OSP_EXAMPLE_URL", url)
            .env("OSP_EXAMPLE_PORT", port.to_string());
        command.env_remove("OSP_EXAMPLE_ENVIRONMENT");
        if let Some(environment) = &environment {
            command.env("OSP_EXAMPLE_ENVIRONMENT", external_path(environment));
        }
        if let Some(connection) = &connection {
            database_environment(&mut command, connection)?;
        } else {
            command.env_remove("OSP_EXAMPLE_DB_ENGINE").env_remove("OSP_EXAMPLE_DB_NAME");
        }
        if let Some(binary) = &tool_path {
            command.env("OSP_EXAMPLE_TOOL_BINARY", external_path(binary));
        }
        composer_installer::run(&crate::starter_install::CODES, &mut command, channel)?;
        let application = child(&stage, &install.directory)?;
        if !application.is_dir() || !executable(project, &application, &install)?.is_file() {
            return Err(CommandError::new("err.installPayloadFile").with("path", &install.executable));
        }
        if let Some(path) = install.web_root.strip_prefix(&format!("{}/", install.directory)) {
            if !inside(&application, path)?.is_dir() {
                return Err(CommandError::new("err.installPayloadFile").with("path", &install.web_root));
            }
        }
        crate::update_files::safe_tree(&application)?;
        if sections_at(project)?.get(domain) != Some(settings)
            || project_database::read(project)?.as_ref() != prepared_database
            || fs::symlink_metadata(&destination).is_ok()
        {
            return Err(CommandError::new("err.installConflict"));
        }
        composer_installer::progress(channel, "publishing", String::new());
        fs::rename(application, destination)?;
        Ok(())
    })();
    let _ = fs::remove_dir_all(&stage);
    if let Some(name) = created_environment.filter(|_| result.is_err()) {
        let environment = child(project, name)?;
        fs::remove_dir_all(environment)?;
    }
    result
}

#[tauri::command]
pub(crate) async fn install_project_example_tool(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
    on_progress: Channel<Progress>,
) -> Result<(), CommandError> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let domain = normalize_project_domain(&domain)?;
            let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
            let project = base(&root, &domain, &base_dir)?;
            let _guard = crate::module_updates::mutation()?;
            let (doc, install) = selection(&project).ok_or_else(project_starters::invalid)?;
            let tool = install.tool.as_ref().ok_or_else(project_starters::invalid)?;
            let recipe = doc.example_tool_recipe(tool).ok_or_else(project_starters::invalid)?;
            let destination = user_tool_path(tool).ok_or_else(project_starters::invalid)?;
            let osp = child(&project, ".osp")?;
            let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
            let stage = child(&osp, &format!("example-tool-{}-{stamp}", std::process::id()))?;
            fs::create_dir(&stage)?;
            let result = (|| {
                let script = child(&stage, "tool.ps1")?;
                fs::write(&script, recipe)?;
                let windows = std::env::var_os("SystemRoot").ok_or_else(project_starters::invalid)?;
                let mut command = hidden_command(
                    PathBuf::from(windows).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
                );
                command
                    .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
                    .arg(external_path(&script))
                    .current_dir(external_path(&stage));
                composer_installer::run(&crate::starter_install::CODES, &mut command, &on_progress)?;
                if !tool_version(&destination, &tool.version_prefix) {
                    return Err(CommandError::new("err.installToolMissing"));
                }
                Ok(())
            })();
            let _ = fs::remove_dir_all(&stage);
            result
        })
        .await
        .map_err(|_| CommandError::new("err.installFailed"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (domain, base_dir, custom_path, on_progress);
        Err(CommandError::new("err.desktopOnly"))
    }
}

#[tauri::command]
pub(crate) async fn install_project_example(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
    approved_module_starts: Option<Vec<String>>,
    on_progress: Channel<Progress>,
) -> Result<(), CommandError> {
    #[cfg(windows)]
    {
        let (root, project, domain) = tauri::async_runtime::spawn_blocking(move || {
            let domain = normalize_project_domain(&domain)?;
            let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
            let project = base(&root, &domain, &base_dir)?;
            install(
                &root,
                &project,
                &domain,
                approved_module_starts.as_deref().unwrap_or_default(),
                &on_progress,
            )?;
            Ok::<_, CommandError>((root, project, domain))
        })
        .await
        .map_err(|_| CommandError::new("err.installFailed"))??;
        crate::project_application::set_project_application_running(
            domain,
            external_path(&project).to_string_lossy().into_owned(),
            true,
            Some(external_path(&root).to_string_lossy().into_owned()),
        )
        .await
        .map(|_| ())
    }
    #[cfg(not(windows))]
    {
        let _ = (domain, base_dir, custom_path, approved_module_starts, on_progress);
        Err(CommandError::new("err.desktopOnly"))
    }
}
