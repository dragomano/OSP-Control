//! Background applications shared by project import and the project workspace.

mod background;

use serde::Serialize;
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{self, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::{
    error::CommandError,
    node_package_manager::{self, Runner},
    paths::{normalize_project_domain, resolve_installation},
    project_workspace::{base, manifest_directory, sections_at},
};

const WORKER: &str = "--project-application-worker";
static APPLICATIONS: Mutex<BTreeMap<PathBuf, background::Process>> = Mutex::new(BTreeMap::new());

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    running: bool,
    failed: bool,
    output: String,
}

fn unavailable() -> CommandError {
    CommandError::new("err.projectApplicationUnavailable")
}

fn start_failed() -> CommandError {
    CommandError::new("err.projectApplicationStart")
}

fn wait_for_health(port: u16, path: &str, application: &background::Process) -> Result<(), CommandError> {
    let failed = || CommandError::new("err.projectApplicationHealth").with("port", port.to_string());
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(600))
        .build()
        .map_err(|_| failed())?;
    let url = format!("http://127.0.0.1:{port}{path}");
    let deadline = Instant::now() + Duration::from_secs(15);
    while application.running().map_err(|_| failed())? {
        if client.get(&url).send().is_ok_and(|response| response.status().is_success()) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err(failed())
}

pub(crate) fn application_command(
    root: &Path,
    project: &Path,
    domain: &str,
) -> Result<Command, CommandError> {
    if let Some(command) = crate::example_install::application_command(root, project, domain) {
        return command;
    }
    let sections = sections_at(project)?;
    let settings = sections.get(domain);
    let package = manifest_directory(root, project, settings, "package.json").ok_or_else(unavailable)?;
    let setting = |key| settings.and_then(|values| values.get(key)).map(String::as_str);
    let (manager, script) = match setting("app_start_command").filter(|value| !value.is_empty()) {
        Some(command) => {
            let words: Vec<_> = command.split_whitespace().collect();
            node_package_manager::project_script(&package, &words).ok_or_else(unavailable)?
        }
        None => {
            let manager = node_package_manager::project_manager(project, &package)?;
            let scripts = node_package_manager::project_scripts(&package);
            ["start", "dev", "serve", "preview"]
                .into_iter()
                .find(|script| scripts.iter().any(|name| name == script))
                .map(|script| (manager, script))
                .ok_or_else(unavailable)?
        }
    };
    let engine = node_package_manager::project_engine(root, settings)?;
    let mut launch = Runner::resolve(root, &engine, manager)?.script_command(&package, false, &[], script)?;
    if let Some(port) =
        setting("backend_port").and_then(|value| value.parse::<u16>().ok()).filter(|port| *port > 0)
    {
        launch.env("PORT", port.to_string());
    }
    Ok(launch)
}

pub(crate) fn early_mode() {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_none_or(|arg| arg != WORKER) {
        return;
    }
    // The parent joins this worker to its job before allowing it to spawn children.
    let mut ready = [0];
    if io::stdin().read_exact(&mut ready).is_err() || ready != [1] {
        process::exit(1);
    }
    let run = || -> Result<_, CommandError> {
        let args: Vec<_> = args.collect();
        let [root, project, domain] = args.as_slice() else { return Err(unavailable()) };
        let domain = normalize_project_domain(domain.to_str().ok_or_else(unavailable)?)?;
        let root = fs::canonicalize(resolve_installation(Some(root.to_str().ok_or_else(unavailable)?))?)?;
        let project = base(&root, &domain, project.to_str().ok_or_else(unavailable)?)?;
        Ok(application_command(&root, &project, &domain)?
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .status()?)
    };
    match run() {
        Ok(status) => process::exit(status.code().unwrap_or(1)),
        Err(_) => process::exit(1),
    }
}

fn status(
    project: &Path,
    applications: &mut BTreeMap<PathBuf, background::Process>,
) -> Result<Status, CommandError> {
    let Some(application) = applications.get_mut(project) else { return Ok(Status::default()) };
    if application.running().map_err(|_| start_failed())? {
        return Ok(Status { running: true, ..Status::default() });
    }
    let Some(application) = applications.remove(project) else { return Ok(Status::default()) };
    let (failed, output) = application.finish();
    Ok(Status { running: false, failed, output })
}

fn project_location(
    domain: &str,
    base_dir: &str,
    custom_path: Option<&str>,
) -> Result<(PathBuf, PathBuf, String), CommandError> {
    let domain = normalize_project_domain(domain)?;
    let root = fs::canonicalize(resolve_installation(custom_path)?)?;
    let project = base(&root, &domain, base_dir)?;
    Ok((root, project, domain))
}

#[tauri::command]
pub(crate) async fn project_application_status(
    domain: String,
    base_dir: String,
    custom_path: Option<String>,
) -> Result<Status, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (_, project, _) = project_location(&domain, &base_dir, custom_path.as_deref())?;
        status(&project, &mut APPLICATIONS.lock().unwrap_or_else(|error| error.into_inner()))
    })
    .await
    .map_err(|_| start_failed())?
}

#[tauri::command]
pub(crate) async fn set_project_application_running(
    domain: String,
    base_dir: String,
    running: bool,
    custom_path: Option<String>,
) -> Result<Status, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (root, project, domain) = project_location(&domain, &base_dir, custom_path.as_deref())?;
        let mut applications = APPLICATIONS.lock().unwrap_or_else(|error| error.into_inner());
        if running {
            if status(&project, &mut applications)?.running {
                return Ok(Status { running: true, ..Status::default() });
            }
            application_command(&root, &project, &domain)?;
            let health = crate::example_install::health_check(&project, &domain)?;
            if let Some((port, _)) = &health {
                TcpListener::bind(("127.0.0.1", *port)).map_err(|_| {
                    CommandError::new("err.projectApplicationPort").with("port", port.to_string())
                })?;
            }
            let mut application =
                background::Process::start(&root, &project, &domain).map_err(|_| start_failed())?;
            if let Some((port, path)) = health {
                if let Err(error) = wait_for_health(port, &path, &application) {
                    let _ = application.stop();
                    applications.insert(project, application);
                    return Err(error);
                }
            }
            applications.insert(project, application);
            return Ok(Status { running: true, ..Status::default() });
        }
        if let Some(application) = applications.get_mut(&project) {
            application.stop().map_err(|_| CommandError::new("err.projectApplicationStop"))?;
            applications.remove(&project);
        }
        Ok(Status::default())
    })
    .await
    .map_err(|_| start_failed())?
}
