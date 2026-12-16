//! Services (modules): the discovery snapshot, overview metrics, start/stop and panel restart.

use std::fs;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{CommandError, spawn_failed};
use crate::module_ram::module_processes_ram;
use crate::module_removal::{RemovedModule, latest_archives};
use crate::panel_api::{
    Project, Service, active_profile_settings, api_json, classify_module, dat_field, dat_node_map,
    dat_string_value, module_connection, module_port, modules_from_api, projects_from_api, read_osp_version,
    services_from_json,
};
use crate::paths::{external_path, hidden_command, is_valid_module_name, now_iso, resolve_installation};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    detected: bool,
    // The panel is running: its HTTP API answered /getmodules. detected only means
    // the installation was found on disk; the panel itself may be stopped.
    panel_running: bool,
    version: Option<String>,
    path: Option<String>,
    checked_at: String,
    source: String,
    services: Vec<Service>,
    removed_modules: Vec<RemovedModule>,
    installable_php_modules: Vec<String>,
    projects: Vec<Project>,
}

// --- Overview page metrics ---
// Computed from live data: modules and ports from /getmodules, projects from /getprojects,
// memory from the real module processes (exes under <root>\modules\).

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewMetrics {
    services_running: u32,
    services_total: u32,
    projects_total: u32,
    ram_bytes: u64,
    ports_open: u32,
    ports_total: u32,
    port_problems: u32,
    open_ports: Vec<ModulePort>,
    unavailable_ports: Vec<ModulePort>,
}

#[derive(Debug, Serialize)]
struct ModulePort {
    module: String,
    address: String,
}

#[tauri::command]
pub async fn overview_metrics(custom_path: Option<String>) -> Result<OverviewMetrics, CommandError> {
    tauri::async_runtime::spawn_blocking(move || collect_overview_metrics(custom_path.as_deref()))
        .await
        .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

fn collect_overview_metrics(custom_path: Option<&str>) -> Result<OverviewMetrics, CommandError> {
    let root = resolve_installation(custom_path)?;

    // While the panel API is silent (panel off) the aggregates are rebuilt from the
    // disk scan instead of staying at their default zeros.
    let (agg, projects_total, ram_bytes) = match api_json(&root, "/getmodules") {
        Some(json) => (
            aggregate_module_metrics(&json, endpoint_is_reachable),
            projects_from_api(&root).len(),
            module_processes_ram(&root).unwrap_or_default(),
        ),
        None => {
            // Offline: cheap disk aggregates, no process-table walk for the RAM sum.
            let services = crate::offline::scan_services(&root);
            (aggregate_scan_metrics(&services), crate::offline::scan_projects(&root).len(), 0)
        }
    };

    Ok(OverviewMetrics {
        services_running: agg.running,
        services_total: agg.total,
        projects_total: projects_total as u32,
        ram_bytes,
        ports_open: agg.open_ports.len() as u32,
        ports_total: agg.ports_total,
        port_problems: agg.unavailable_ports.len() as u32,
        open_ports: agg.open_ports,
        unavailable_ports: agg.unavailable_ports,
    })
}

#[derive(Default)]
struct ModuleAggregates {
    running: u32,
    total: u32,
    open_ports: Vec<ModulePort>,
    unavailable_ports: Vec<ModulePort>,
    ports_total: u32,
}

// Aggregate counters over the /getmodules JSON. Endpoint reachability is injected
// as a check, so aggregation can be tested separately from the network.
// Each module listens on its own IP: endpoints (ip:port) are counted per module.
fn aggregate_module_metrics(
    json: &serde_json::Value,
    endpoint_reachable: impl Fn(SocketAddr) -> bool,
) -> ModuleAggregates {
    let mut agg = ModuleAggregates::default();
    let Some(modules) = dat_node_map(json) else {
        return agg;
    };

    for (name, node) in modules {
        agg.total += 1;
        let Some(fields) = dat_node_map(node) else { continue };
        let enabled = fields
            .get("enabled")
            .and_then(|field| field.get("_value"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        if !enabled {
            continue;
        }
        agg.running += 1;

        let profile = fields.get("profile").map(|field| dat_string_value(field)).unwrap_or_default();
        let settings = active_profile_settings(node, &profile);
        let port = settings
            .and_then(|settings| dat_field(settings, "port"))
            .map(dat_string_value)
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port > 0);
        let Some(port) = port else { continue };

        agg.ports_total += 1;
        // Auto, empty and unparseable addresses use the local loopback.
        let ip = settings
            .and_then(|settings| dat_field(settings, "ip"))
            .and_then(|value| dat_string_value(value).parse().ok())
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let address = SocketAddr::new(ip, port);
        let results =
            if endpoint_reachable(address) { &mut agg.open_ports } else { &mut agg.unavailable_ports };
        results.push(ModulePort { module: name.to_owned(), address: address.to_string() });
    }

    agg.open_ports.sort_by(|left, right| left.module.cmp(&right.module));
    agg.unavailable_ports.sort_by(|left, right| left.module.cmp(&right.module));
    agg
}

// Aggregate counters over scanned services — the offline fallback of
// aggregate_module_metrics, fed from disk data instead of /getmodules JSON.
fn aggregate_scan_metrics(services: &[crate::offline::ScanService]) -> ModuleAggregates {
    let mut agg = ModuleAggregates::default();
    for service in services {
        agg.total += 1;
        if !service.enabled {
            continue;
        }
        agg.running += 1;
        if service.listen_port.is_some() {
            agg.ports_total += 1;
        }
    }
    // Port reachability is not probed offline: no TCP connections on the cold
    // startup path. The open/problem counters stay at zero (unknown).
    agg
}

// Whether the ip:port TCP address is being listened on. OSPanel modules each live
// on their own IP in 127.0.0.0/8, so we check the address from the module's profile.
fn endpoint_is_reachable(address: SocketAddr) -> bool {
    TcpStream::connect_timeout(&address, Duration::from_millis(700)).is_ok()
}

#[tauri::command]
pub fn discover_ospanel(custom_path: Option<String>) -> Snapshot {
    // The same resolution the other commands use — here a missing installation is not
    // an error but the "not detected" state.
    let root = resolve_installation(custom_path.as_deref()).ok();

    let detected = root.is_some();
    let root_path = root.as_ref();

    let mut services = Vec::new();
    let mut removed_modules = Vec::new();
    let mut installable_php_modules = Vec::new();
    let mut projects = Vec::new();
    let mut version = detected.then(|| "6.x".to_string());
    let mut panel_running = false;

    if let Some(path) = root_path {
        // A single /getmodules request yields both the module list and the "panel is running" flag.
        if let Some(json) = api_json(path, "/getmodules") {
            services = services_from_json(&json);
            apply_installed_metadata(path, &mut services);
            panel_running = true;
            projects = projects_from_api(path);
            // Trust the per-project disk config over the panel's effective TLS flag:
            // the API resolves `auto` against the global default and reports it as
            // enabled for every project, hiding which projects configure TLS. The raw
            // tri-state stays as the label; `auto` resolves against the same global
            // default for the icon and the opening URL.
            let default_tls = crate::offline::panel_tls_default(path);
            for project in &mut projects {
                let tls = crate::offline::project_tls_state(path, &project.domain);
                project.tls = tls.to_string();
                project.ssl = crate::offline::effective_tls(tls, default_tls);
            }
        } else {
            // The panel is stopped: rebuild services and projects from the installation
            // directory, so the app stays useful without a running ospanel.exe.
            services = crate::offline::scan_services(path)
                .into_iter()
                .map(crate::offline::ScanService::into_service)
                .collect();
            projects = crate::offline::scan_projects(path);
        }
        if let Some(v) = read_osp_version(path) {
            version = Some(v);
        }
        if let Ok(root) = fs::canonicalize(path) {
            removed_modules = reconcile_module_archives(&root, &mut services, panel_running);
            installable_php_modules = reconcile_php_modules(&root, &mut services, panel_running);
        }
    }

    Snapshot {
        detected,
        panel_running,
        version,
        path: root_path.map(|p| p.to_string_lossy().into_owned()),
        checked_at: now_iso(),
        source: "tauri".into(),
        services,
        removed_modules,
        installable_php_modules,
        projects,
    }
}

fn reconcile_php_modules(root: &Path, services: &mut Vec<Service>, online: bool) -> Vec<String> {
    let Ok(modules) = crate::update_files::child_dir(root, "modules") else { return Vec::new() };
    let mut missing = Vec::new();
    for name in crate::php_module_install::names() {
        let path = modules.join(name);
        if matches!(crate::module_removal::exists(&path), Ok(false)) {
            missing.push(name.into());
        } else if online
            && !services.iter().any(|service| service.name.eq_ignore_ascii_case(name))
            && path.join("php-cgi.exe").is_file()
            && crate::offline::read_module_metadata(&path).is_some()
            && let Some(scanned) = crate::offline::scan_module(root, name, &path)
        {
            // OSPanel discovers added modules when it reloads its catalogue.
            let mut service = scanned.into_service();
            service.status = "unknown".into();
            service.module_actions = Default::default();
            services.push(service);
        }
    }
    services.sort_by_key(|service| service.name.to_ascii_lowercase());
    missing
}

fn reconcile_module_archives(root: &Path, services: &mut Vec<Service>, online: bool) -> Vec<RemovedModule> {
    let modules = root.join("modules");
    if !modules.is_dir() {
        return Vec::new();
    }
    // The panel can keep removed modules in its catalogue until the next restart.
    services.retain(|service| {
        !is_valid_module_name(&service.name) || !matches!(modules.join(&service.name).try_exists(), Ok(false))
    });
    let mut removed = Vec::new();
    for archive in latest_archives(root) {
        let path = modules.join(&archive.name);
        if matches!(path.try_exists(), Ok(false)) {
            removed.push(archive);
        } else if online
            && !services.iter().any(|s| s.name.eq_ignore_ascii_case(&archive.name))
            && let Some(scanned) = crate::offline::scan_module(root, &archive.name, &path)
        {
            // Wait for OSPanel to recognise a restored module before sending it CLI commands.
            let mut service = scanned.into_service();
            service.status = "unknown".into();
            service.module_actions = Default::default();
            services.push(service);
        }
    }
    services.sort_by_key(|service| service.name.to_ascii_lowercase());
    removed
}

fn apply_installed_metadata(root: &Path, services: &mut [Service]) {
    let Ok(modules) = crate::update_files::child_dir(root, "modules") else { return };
    for service in services {
        if is_valid_module_name(&service.name)
            && let Ok(dir) = crate::update_files::child_dir(&modules, &service.name)
            && let Some(metadata) = crate::offline::read_module_metadata(&dir)
        {
            // A running OSPanel can retain the previous package version after a module update.
            if let Some(version) = metadata.version {
                service.version = version;
            }
            service.module_docs = metadata.docs;
        }
    }
}

// Live panel status for the sidebar card: a lightweight poll without a full snapshot.
// The installation exists but the API is silent — the panel is stopped.
#[tauri::command]
pub fn panel_online(custom_path: Option<String>) -> bool {
    resolve_installation(custom_path.as_deref())
        .map(|root| api_json(&root, "/getmodules").is_some())
        .unwrap_or(false)
}

#[tauri::command]
pub fn service_action(
    name: String,
    action: String,
    custom_path: Option<String>,
) -> Result<Service, CommandError> {
    let _guard = crate::module_updates::mutation()?;
    // One match serves both as validation and as the osp.bat argument.
    let cmd = match action.as_str() {
        "start" => "on",
        "stop" => "off",
        "restart" => "restart",
        _ => return Err(CommandError::new("err.operationNotAllowed")),
    };

    if !is_valid_module_name(&name) {
        return Err(CommandError::new("err.invalidModuleName"));
    }

    let root = resolve_installation(custom_path.as_deref())?;
    let osp_bat = root.join("bin").join("osp.bat");

    // Module start/stop is orchestrated by the running panel; without it osp.bat
    // cannot manage modules. Report this clearly instead of a cryptic command error.
    if api_json(&root, "/getmodules").is_none() {
        return Err(CommandError::new("err.panelRequired"));
    }

    if osp_bat.exists() {
        // osp.bat resolves modules relative to its own directory — run it from bin.
        let status = hidden_command(&osp_bat)
            .current_dir(root.join("bin"))
            .args([cmd, &name])
            .status()
            .map_err(spawn_failed)?;

        if !status.success() {
            return Err(CommandError::new("err.ospCommandFailed")
                .with("cmd", cmd)
                .with("name", name.clone()));
        }

        // Reread the state via the API to return up-to-date module data.
        let services = modules_from_api(&root);
        if let Some(mut service) = services.into_iter().find(|s| s.name == name) {
            apply_installed_metadata(&root, std::slice::from_mut(&mut service));
            return Ok(service);
        }
        // The panel's API is silent (panel stopped): re-read the module from disk.
        if let Some(service) = crate::offline::scan_services(&root)
            .into_iter()
            .find(|s| s.name == name)
            .map(crate::offline::ScanService::into_service)
        {
            return Ok(service);
        }
    }

    let new_status = if action == "stop" { "stopped" } else { "running" };
    let kind = classify_module(&name, None);
    let port = module_port(&name);
    let connection = module_connection(&name, kind, None);

    let mut service = Service {
        name,
        version: "—".into(),
        port,
        profile: None,
        connection,
        status: new_status.into(),
        detail: format!("svc.detail.{}", kind),
        kind: kind.into(),
        module_actions: Default::default(),
        module_docs: Default::default(),
    };
    apply_installed_metadata(&root, std::slice::from_mut(&mut service));
    Ok(service)
}

// Process identity is checked independently of the HTTP API: the process can be
// running while its API is still starting or has been disabled.
#[cfg(windows)]
pub(crate) fn panel_process_running(executable: &Path) -> Result<bool, CommandError> {
    use windows::{
        Win32::{
            Foundation::CloseHandle,
            System::{
                ProcessStatus::EnumProcesses,
                Threading::{
                    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                    QueryFullProcessImageNameW,
                },
            },
        },
        core::PWSTR,
    };

    let expected = external_path(executable).to_string_lossy().to_lowercase();
    let mut pids = vec![0u32; 65536];
    let mut returned = 0;
    unsafe {
        EnumProcesses(pids.as_mut_ptr(), std::mem::size_of_val(pids.as_slice()) as u32, &mut returned)
            .map_err(|_| CommandError::new("err.panelStartFailed"))?;
    }
    if returned as usize >= std::mem::size_of_val(pids.as_slice()) {
        return Err(CommandError::new("err.panelStartFailed"));
    }
    for pid in &pids[..returned as usize / std::mem::size_of::<u32>()] {
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, *pid) else {
                continue;
            };
            let mut buffer = vec![0u16; 32768];
            let mut len = buffer.len() as u32;
            let queried =
                QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut len)
                    .is_ok();
            let _ = CloseHandle(handle);
            if queried && String::from_utf16_lossy(&buffer[..len as usize]).to_lowercase() == expected {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(not(windows))]
pub(crate) fn panel_process_running(_: &Path) -> Result<bool, CommandError> {
    Err(CommandError::new("err.desktopOnly"))
}

fn ensure_panel_started(
    root: &Path,
    running: impl FnOnce(&Path) -> Result<bool, CommandError>,
    launch: impl FnOnce(&Path, &Path) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let root = fs::canonicalize(root).map_err(|_| CommandError::new("err.ospanelNotFound"))?;
    let executable = fs::canonicalize(root.join("bin/ospanel.exe"))
        .map_err(|_| CommandError::new("err.ospanelNotFound"))?;
    if !executable.starts_with(&root) || !executable.is_file() {
        return Err(CommandError::new("err.accessDenied"));
    }
    if !running(&executable)? {
        launch(&external_path(&executable), &external_path(&root))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn start_ospanel(custom_path: String) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::module_updates::mutation()?;
        let root = resolve_installation(Some(&custom_path))?;
        ensure_panel_started(&root, panel_process_running, |executable, root| {
            hidden_command(executable).current_dir(root).spawn().map_err(spawn_failed)?;
            Ok(())
        })
    })
    .await
    .map_err(|_| CommandError::new("err.panelStartFailed"))?
}

// --- Restarting the OSPanel panel ---
// osp.bat exit stops the panel together with the modules, then we launch
// ospanel.exe again. This is the same fast path as the panel's own restart
// button and avoids one shell/API round-trip per module.
#[tauri::command]
pub fn restart_ospanel(custom_path: Option<String>) -> Result<(), CommandError> {
    let _guard = crate::module_updates::mutation()?;
    let root = resolve_installation(custom_path.as_deref())?;
    let osp_bat = root.join("bin").join("osp.bat");
    let panel_exe = root.join("bin").join("ospanel.exe");
    if !osp_bat.exists() || !panel_exe.exists() {
        return Err(CommandError::new("err.ospanelNotFound"));
    }

    let status = hidden_command(&osp_bat).args(["exit"]).status().map_err(spawn_failed)?;
    if !status.success() {
        return Err(CommandError::new("err.ospCommandFailed").with("cmd", "exit").with("name", ""));
    }

    hidden_command(&panel_exe).spawn().map_err(spawn_failed)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct PanelFixture(std::path::PathBuf);

    impl PanelFixture {
        fn new() -> Self {
            let nonce =
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let root = std::env::temp_dir().join(format!("osp-startup-{}-{nonce}", std::process::id()));
            fs::create_dir_all(root.join("bin")).unwrap();
            fs::write(root.join("bin/ospanel.exe"), b"fixture").unwrap();
            Self(root)
        }
    }

    impl Drop for PanelFixture {
        fn drop(&mut self) {
            assert_eq!(self.0.parent(), Some(std::env::temp_dir().as_path()));
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn discovery_reports_an_unavailable_selection_without_using_another_panel() {
        let panel = PanelFixture::new();
        let snapshot = discover_ospanel(Some(panel.0.to_string_lossy().into_owned()));
        assert!(!snapshot.detected);
        assert!(!snapshot.panel_running);
        assert!(snapshot.path.is_none());
        assert!(snapshot.projects.is_empty() && snapshot.services.is_empty());
    }

    #[test]
    fn php_catalog_only_offers_absent_modules_and_keeps_newly_installed_modules_visible() {
        let panel = PanelFixture::new();
        let root = fs::canonicalize(&panel.0).unwrap();
        let module = root.join("modules/PHP-8.6");
        fs::create_dir_all(module.parent().unwrap()).unwrap();
        let mut services = Vec::new();
        assert_eq!(reconcile_php_modules(&root, &mut services, true)[0], "PHP-8.6");
        fs::create_dir_all(module.join("ospanel_data")).unwrap();
        fs::write(module.join("php-cgi.exe"), "fixture").unwrap();
        fs::write(module.join("ospanel_data/module.ini"), "[main]\nversion = 8.6.1\n").unwrap();

        let missing = reconcile_php_modules(&root, &mut services, true);
        assert!(!missing.iter().any(|name| name == "PHP-8.6"));
        assert_eq!(services.len(), 1);
        assert_eq!(services[0].name, "PHP-8.6");
        assert_eq!(services[0].version, "8.6.1");
        assert_eq!(services[0].status, "unknown");

        services[0].status = "stopped".into();
        reconcile_php_modules(&root, &mut services, true);
        assert_eq!(services.len(), 1);
        assert_eq!(services[0].status, "stopped");
    }

    #[test]
    fn installed_module_metadata_adds_docs_and_overrides_a_cached_version_in_the_panel() {
        let panel = PanelFixture::new();
        let metadata = panel.0.join("modules/PocketBase/ospanel_data");
        fs::create_dir_all(&metadata).unwrap();
        fs::write(
            metadata.join("module.ini"),
            "[main]\nversion = 0.42.3\nEnglish = https://wrong.example/\n\n[docs]\nEnglish = https://module.example/en/\n",
        )
        .unwrap();
        let mut services = services_from_json(&serde_json::json!({"_children": [
            {"key":"PocketBase", "value":{"_children":[
                {"key":"version", "value":{"_value":"0.36.1"}},
                {"key":"enabled", "value":{"_value":true}},
                {"key":"handle", "value":{"_value":1}},
                {"key":"profile", "value":{"_value":"default"}}
            ]}},
            {"key":"Apache", "value":{"_children":[
                {"key":"version", "value":{"_value":"2.4.63"}}
            ]}}
        ]}));
        apply_installed_metadata(&panel.0, &mut services);
        let pocketbase = services.iter().find(|service| service.name == "PocketBase").unwrap();
        assert_eq!(pocketbase.version, "0.42.3");
        assert_eq!(pocketbase.status, "running");
        assert_eq!(pocketbase.profile.as_deref(), Some("default"));
        assert_eq!(pocketbase.module_docs.english.as_deref(), Some("https://module.example/en/"));
        assert!(pocketbase.module_docs.russian.is_none());
        assert_eq!(services.iter().find(|service| service.name == "Apache").unwrap().version, "2.4.63");
    }

    #[test]
    fn startup_launches_the_configured_executable_in_its_installation() {
        let panel = PanelFixture::new();
        let mut launched = false;
        ensure_panel_started(
            &panel.0,
            |_| Ok(false),
            |executable, root| {
                assert_eq!(root, external_path(&fs::canonicalize(&panel.0).unwrap()));
                assert_eq!(executable, root.join("bin/ospanel.exe"));
                launched = true;
                Ok(())
            },
        )
        .unwrap();
        assert!(launched);
    }

    #[test]
    fn startup_does_not_launch_an_existing_process_even_without_an_api() {
        let panel = PanelFixture::new();
        ensure_panel_started(&panel.0, |_| Ok(true), |_, _| panic!("duplicate launch")).unwrap();
    }

    #[test]
    fn startup_rejects_a_missing_executable_without_falling_back() {
        let panel = PanelFixture::new();
        fs::remove_file(panel.0.join("bin/ospanel.exe")).unwrap();
        let error =
            ensure_panel_started(&panel.0, |_| panic!("invalid executable"), |_, _| panic!("invalid launch"))
                .unwrap_err();
        assert_eq!(error.code, "err.ospanelNotFound");
    }

    #[test]
    fn startup_does_not_launch_if_process_detection_fails() {
        let panel = PanelFixture::new();
        let error = ensure_panel_started(
            &panel.0,
            |_| Err(CommandError::new("err.panelStartFailed")),
            |_, _| panic!("unverified launch"),
        )
        .unwrap_err();
        assert_eq!(error.code, "err.panelStartFailed");
    }

    #[cfg(windows)]
    #[test]
    fn startup_process_detection_matches_the_full_executable_path() {
        let executable = fs::canonicalize(std::env::current_exe().unwrap()).unwrap();
        assert!(panel_process_running(&executable).unwrap());
        let panel = PanelFixture::new();
        assert!(!panel_process_running(&fs::canonicalize(panel.0.join("bin/ospanel.exe")).unwrap()).unwrap());
    }

    // Overview metrics: enabled modules and their addresses; reachability is stubbed.
    #[test]
    fn overview_metrics_aggregate_from_modules_json() {
        let module = |name: &str, enabled: bool, ip: &str, port: &str| {
            serde_json::json!({
                "key": name, "value": {"_type": "Empty", "_children": [
                    {"key": "enabled", "value": {"_type": "Boolean", "_value": enabled}},
                    {"key": "profile", "value": {"_type": "UString", "_value": "default"}},
                    {"key": "profiles", "value": {"_type": "Empty", "_children": [
                        {"key": "default", "value": {"_type": "Empty", "_children": [
                            {"key": "ip", "value": {"_type": "UString", "_value": ip}},
                            {"key": "port", "value": {"_type": "UString", "_value": port}}
                        ]}}
                    ]}}
                ]}
            })
        };
        let json = serde_json::json!({"_type": "Empty", "_children": [
            module("Apache", true, "127.0.1.11", "80"),
            module("Nginx", true, "127.0.1.12", "80"),
            module("MySQL-8.0", true, "127.0.1.30", "3306"),
            module("Bind", true, "", "0"),
            module("Redis", false, "127.0.1.55", "6379"),
        ]});

        // Each module has its own IP, so the shared port 80 is two endpoints;
        // Bind's "0" is not checked; Redis is disabled — not counted.
        let apache: SocketAddr = "127.0.1.11:80".parse().unwrap();
        let agg = aggregate_module_metrics(&json, |address| address == apache);
        assert_eq!(agg.total, 5);
        assert_eq!(agg.running, 4);
        assert_eq!(agg.ports_total, 3);
        assert_eq!(agg.open_ports.len(), 1);
        assert_eq!(agg.open_ports[0].module, "Apache");
        assert_eq!(agg.open_ports[0].address, "127.0.1.11:80");
        assert_eq!(agg.unavailable_ports.len(), 2);
        assert_eq!(agg.unavailable_ports[1].module, "Nginx");
        assert_eq!(agg.unavailable_ports[1].address, "127.0.1.12:80");
    }
}
