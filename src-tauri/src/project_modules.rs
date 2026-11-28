//! Live state and startup of OSPanel services used by project starters.
use crate::{
    error::CommandError,
    panel_api::{Service, api_json, services_from_json},
    paths::{external_path, hidden_command, is_valid_module_name},
    project_database::{Database, module_endpoint},
    project_workspace::child,
};
use std::{
    collections::BTreeMap,
    net::{SocketAddr, TcpStream},
    path::Path,
    process::Stdio,
    thread,
    time::{Duration, Instant},
};

const START_TIMEOUT: Duration = Duration::from_secs(20);
const POLL_INTERVAL: Duration = Duration::from_millis(250);

pub(crate) fn required<'a>(http: &'a str, php: &'a str, db: Option<&'a Database>) -> Vec<&'a str> {
    [php, db.map_or("", |db| &db.engine), http]
        .into_iter()
        .filter(|engine| !matches!(*engine, "" | "auto" | "none" | "sqlite"))
        .collect()
}

fn services(root: &Path) -> Option<Vec<Service>> {
    api_json(root, "/getmodules").map(|json| services_from_json(&json))
}

fn find<'a>(services: &'a [Service], engine: &str) -> Option<&'a Service> {
    services.iter().find(|service| service.name == engine)
}

fn reported<'a>(services: &'a [Service], engine: &str) -> Result<&'a Service, CommandError> {
    find(services, engine)
        .filter(|service| service.status != "unknown")
        .ok_or_else(|| module_error("err.projectModuleUnknown", engine))
}

pub(crate) fn statuses(root: &Path, engines: &[&str]) -> BTreeMap<String, String> {
    let snapshot = services(root).unwrap_or_default();
    engines
        .iter()
        .map(|&engine| {
            let status = find(&snapshot, engine).map_or("unknown", |service| &service.status);
            (engine.into(), status.into())
        })
        .collect()
}

fn module_error(code: &str, engine: &str) -> CommandError {
    CommandError::new(code).with("module", engine)
}

fn start_action(status: &str, approved: bool) -> Option<&'static str> {
    match (status, approved) {
        ("stopped", true) => Some("on"),
        ("warning", true) => Some("restart"),
        _ => None,
    }
}

fn start(root: &Path, name: &str, action: &str, deadline: Instant) -> Result<(), CommandError> {
    let failed = || module_error("err.projectModuleStart", name);
    let bin = child(root, "bin")?;
    let script = child(&bin, "osp.bat")?;
    if !script.is_file() {
        return Err(CommandError::new("err.ospanelNotFound"));
    }
    let mut process = hidden_command(external_path(&script))
        .current_dir(external_path(&bin))
        .args([action, name])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| failed())?;
    loop {
        match process.try_wait() {
            Ok(Some(status)) => return if status.success() { Ok(()) } else { Err(failed()) },
            Ok(None) if Instant::now() < deadline => thread::sleep(POLL_INTERVAL),
            _ => {
                let _ = process.kill();
                let _ = process.wait();
                return Err(failed());
            }
        }
    }
}

fn ready(root: &Path, service: &Service, db: Option<&Database>) -> Result<bool, CommandError> {
    if service.status != "running" {
        return Ok(false);
    }
    let Some(db) = db.filter(|db| db.engine == service.name) else { return Ok(true) };
    // The database process can appear in the API before its socket accepts connections.
    let endpoint = module_endpoint(root, db, service.profile.as_deref().unwrap_or_default())?;
    let timeout = Duration::from_millis(250);
    if endpoint.host == "localhost" {
        return Ok([
            SocketAddr::from(([127, 0, 0, 1], endpoint.port)),
            SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, endpoint.port)),
        ]
        .into_iter()
        .any(|addr| TcpStream::connect_timeout(&addr, timeout).is_ok()));
    }
    let address = endpoint.host.parse().map_err(|_| module_error("err.projectModuleNotReady", &db.engine))?;
    Ok(TcpStream::connect_timeout(&SocketAddr::new(address, endpoint.port), timeout).is_ok())
}

pub(crate) fn ensure_ready(
    root: &Path,
    engines: &[&str],
    db: Option<&Database>,
    approved: &[String],
) -> Result<(), CommandError> {
    ensure_ready_with(
        root,
        engines,
        db,
        approved,
        || services(root),
        |name, action, deadline| start(root, name, action, deadline),
    )
}

fn ensure_ready_with(
    root: &Path,
    engines: &[&str],
    db: Option<&Database>,
    approved: &[String],
    services: impl Fn() -> Option<Vec<Service>>,
    mut start: impl FnMut(&str, &str, Instant) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    if engines.is_empty() {
        return Ok(());
    }
    let mut snapshot = services().ok_or_else(|| CommandError::new("err.panelRequired"))?;
    let modules = child(root, "modules")?;
    let authorized = |engine: &str| approved.iter().any(|name| name == engine);
    // Validate all dependencies before changing any global module state.
    for &engine in engines {
        if !is_valid_module_name(engine) || !child(&modules, engine)?.is_dir() {
            return Err(module_error("err.projectTemplateModule", engine));
        }
        let service = reported(&snapshot, engine)?;
        if service.status != "running" && !authorized(engine) {
            return Err(module_error("err.projectModuleNotReady", engine));
        }
    }
    for &engine in engines {
        let service = reported(&snapshot, engine)?;
        let deadline = Instant::now() + START_TIMEOUT;
        if let Some(action) = start_action(&service.status, authorized(engine)) {
            start(&service.name, action, deadline)?;
        } else if service.status != "running" {
            return Err(module_error("err.projectModuleNotReady", engine));
        } else if ready(root, service, db)? {
            continue;
        }
        loop {
            if let Some(current) = services()
                && let Some(service) = find(&current, engine)
                && ready(root, service, db)?
            {
                snapshot = current;
                break;
            }
            if Instant::now() >= deadline {
                return Err(module_error("err.projectModuleNotReady", engine));
            }
            thread::sleep(POLL_INTERVAL);
        }
    }
    for &engine in engines {
        if !ready(root, reported(&snapshot, engine)?, db)? {
            return Err(module_error("err.projectModuleNotReady", engine));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, fs, time::SystemTime};

    #[test]
    fn starts_only_approved_exact_versions_and_waits_for_the_panel_to_report_running() {
        let nonce = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-project-modules-{}-{nonce}", std::process::id()));
        for name in ["PHP-8.3", "PHP-8.4", "Nginx"] {
            fs::create_dir_all(root.join("modules").join(name)).unwrap();
        }
        let php = Cell::new((false, -1));
        let nginx = Cell::new((false, -1));
        let reads = Cell::new(0);
        let snapshot = || {
            reads.set(reads.get() + 1);
            let module = |name, (enabled, handle)| {
                serde_json::json!({
                    "key": name, "value": { "_children": [
                        {"key": "enabled", "value": {"_value": enabled}},
                        {"key": "handle", "value": {"_value": handle}},
                    ]}
                })
            };
            Some(services_from_json(&serde_json::json!({"_children": [
                module("PHP-8.3", php.get()), module("PHP-8.4", (true, 1)), module("Nginx", nginx.get()),
            ]})))
        };
        let engines = ["PHP-8.3", "Nginx"];
        let error = ensure_ready_with(&root, &engines, None, &["PHP-8.3".into()], snapshot, |_, _, _| {
            panic!("an unapproved dependency must block all starts");
        })
        .unwrap_err();
        assert_eq!(error.code, "err.projectModuleNotReady");

        let mut started = Vec::new();
        ensure_ready_with(
            &root,
            &engines,
            None,
            &["PHP-8.3".into(), "Nginx".into()],
            snapshot,
            |name, action, _| {
                assert_eq!(action, "on");
                started.push(name.to_string());
                match name {
                    "PHP-8.3" => php.set((true, 1)),
                    "Nginx" => nginx.set((true, 1)),
                    _ => panic!("unexpected module"),
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(started, engines);
        assert_eq!(reads.get(), 4);
        fs::remove_dir_all(root).unwrap();
    }
}
