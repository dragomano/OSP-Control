//! Disk-based discovery fallback used when the panel's HTTP API is silent (the
//! panel process is not running). Reconstructs modules and projects straight from
//! the installation directory, so the app stays useful without `ospanel.exe`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use crate::panel_api::{
    DocumentationLinks, ModuleActions, ModuleConnection, Project, Service, classify_module,
    module_connection, module_port, profile_port,
};
use crate::paths::{external_path, normalize_project_domain};
use crate::project_workspace::{child, home_project_dir, sections_at, sections_if_present};

/// A service reconstructed from disk, including the listener port used by the overview.
#[derive(Clone)]
pub(crate) struct ScanService {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) port: String,
    pub(crate) listen_port: Option<u16>,
    pub(crate) profile: Option<String>,
    pub(crate) connection: Option<ModuleConnection>,
    pub(crate) enabled: bool,
    pub(crate) running: bool,
    pub(crate) kind: &'static str,
    pub(crate) module_actions: ModuleActions,
    pub(crate) module_docs: DocumentationLinks,
}

impl ScanService {
    /// Convert to the UI-facing `Service` (the same shape the panel API produces).
    pub(crate) fn into_service(self) -> Service {
        let status = if !self.enabled {
            "stopped"
        } else if self.running {
            "running"
        } else {
            // Enabled but no process — the module failed to start.
            "warning"
        };
        Service {
            name: self.name,
            version: self.version,
            port: self.port,
            profile: self.profile,
            connection: self.connection,
            status: status.into(),
            detail: format!("svc.detail.{}", self.kind),
            kind: self.kind.into(),
            module_actions: self.module_actions,
            module_docs: self.module_docs,
        }
    }
}

/// First `key = value` assignment in a flat INI text. Section headers, comments and
/// empty lines are skipped; keys compare case-insensitively, like the rest of the
/// panel's configuration handling.
fn ini_value(content: &str, key: &str) -> Option<String> {
    content
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with([';', '#']) && !line.starts_with('['))
        .find_map(|line| {
            let (k, v) = line.split_once('=')?;
            k.trim().eq_ignore_ascii_case(key).then(|| v.trim().to_string())
        })
        .filter(|value| !value.is_empty())
}

/// Read `key` from a `file` (module.ini / settings.ini) inside `dir`.
fn read_pair(dir: &Path, file: &str, key: &str) -> Option<String> {
    fs::read_to_string(dir.join(file)).ok().and_then(|text| ini_value(&text, key))
}

#[derive(Default)]
pub(crate) struct PackageMetadata {
    pub(crate) version: Option<String>,
    pub(crate) docs: DocumentationLinks,
}

pub(crate) fn read_module_metadata(module_dir: &Path) -> Option<PackageMetadata> {
    let data = crate::update_files::child_dir(module_dir, "ospanel_data").ok()?;
    let ini = crate::update_files::child(&data, "module.ini").ok()?;
    let content = fs::read_to_string(ini).ok()?;
    Some(PackageMetadata { version: ini_value(&content, "version"), ..parse_package_metadata(&content) })
}

pub(crate) fn parse_package_metadata(content: &str) -> PackageMetadata {
    let sections = ini_sections(content);
    let section = |key: &str| {
        sections.iter().find(|(name, _)| name.trim().eq_ignore_ascii_case(key)).map(|(_, values)| values)
    };
    let docs = section("docs");
    let doc_url = |key| {
        let value = docs?.get(key)?;
        // OSPanel metadata can escape punctuation in otherwise ordinary URLs.
        crate::shell::browser_url(&value.replace(r"\:", ":").replace(r"\.", ".")).ok()
    };
    PackageMetadata {
        version: section("main")
            .and_then(|fields| fields.get("version"))
            .filter(|value| !value.is_empty())
            .cloned(),
        docs: DocumentationLinks { english: doc_url("english"), russian: doc_url("russian") },
    }
}

/// Entry of one module directory; returns `None` for non-directory entries (archives).
pub(crate) fn scan_module(root: &Path, name: &str, module_dir: &Path) -> Option<ScanService> {
    if !module_dir.is_dir() {
        return None;
    }

    let cfg = root.join("config").join(name);

    // Enabled state lives in config/<module>/module.ini. An explicit "off" disables
    // the module; otherwise an installed module is treated as startable — with the
    // panel stopped there is no other way to tell a configured-but-idle module from a
    // disabled one, and the user must be able to start it from the UI.
    let enabled = !matches!(read_pair(&cfg, "module.ini", "enabled").as_deref(), Some("0" | "off" | "false"));

    // Active profile: the name in module.ini, falling back to `default` when the
    // named profile (or the config folder) has no settings.ini.
    let active_profile = read_pair(&cfg, "module.ini", "profile");
    let settings_file = |profile: &str| {
        if !crate::module_profiles::valid_name(profile) {
            return None;
        }
        fs::canonicalize(cfg.join(profile).join("settings.ini"))
            .ok()
            .filter(|file| file.starts_with(root) && file.is_file())
    };
    let active_settings = settings_file(active_profile.as_deref().unwrap_or("default"));
    let fallback_settings = active_settings.is_none().then(|| settings_file("default")).flatten();
    let profile = if active_settings.is_some() {
        active_profile
    } else {
        fallback_settings.as_ref().map(|_| "default".to_string())
    };
    let settings = active_settings.as_ref().or(fallback_settings.as_ref());
    let text = settings.and_then(|file| fs::read_to_string(file).ok()).unwrap_or_default();

    let listen_port = ini_value(&text, "port").as_deref().and_then(profile_port);
    let kind = classify_module(name, None);
    let connection = module_connection(name, kind, listen_port.filter(|_| active_settings.is_some()));
    let port = connection
        .as_ref()
        .map(|connection| connection.port)
        .or(listen_port)
        .map(|port| format!(":{port}"))
        .unwrap_or_else(|| module_port(name));

    let web_ui = ini_value(&text, "web_ui_url").is_some();
    let shell_cmd = ini_value(&text, "shell_command").is_some();

    // Without the panel's process table we do not probe running state — probing
    // every process is too expensive for the cold startup path. Offline, a module
    // shows as stopped/warning based on its config alone.
    let running = false;

    let metadata = fs::canonicalize(module_dir)
        .ok()
        .filter(|dir| dir.starts_with(root))
        .and_then(|dir| read_module_metadata(&dir))
        .unwrap_or_default();

    Some(ScanService {
        name: name.to_string(),
        version: metadata.version.unwrap_or_default(),
        port,
        listen_port,
        profile,
        connection,
        enabled,
        running,
        kind,
        module_actions: ModuleActions { browser: enabled && web_ui, shell: enabled && shell_cmd },
        module_docs: metadata.docs,
    })
}

/// Module list from the installation directory, sorted by name. This is a pure
/// disk read (no binary launches), so it is cheap enough to run at startup.
pub(crate) fn scan_services(root: &Path) -> Vec<ScanService> {
    let Ok(root) = fs::canonicalize(root) else { return Vec::new() };
    let Ok(modules_dir) = fs::read_dir(root.join("modules")) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in modules_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(service) = scan_module(&root, &name, &entry.path()) {
            out.push(service);
        }
    }
    out.sort_by_key(|service| service.name.to_lowercase());
    out
}

/// Sections of an INI text as (name, key → value), mirroring the panel's parser.
pub(crate) fn ini_sections(content: &str) -> Vec<(String, BTreeMap<String, String>)> {
    let mut sections = Vec::new();
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with([';', '#']) {
            continue;
        }
        if trimmed.len() >= 2 && trimmed.starts_with('[') && trimmed.ends_with(']') {
            sections.push((trimmed[1..trimmed.len() - 1].to_string(), BTreeMap::new()));
            continue;
        }
        if let Some((_, values)) = sections.last_mut()
            && let Some((key, value)) = trimmed.split_once('=')
        {
            values.insert(key.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    sections
}

fn tls_state(value: Option<&String>) -> &'static str {
    match value.map(String::as_str) {
        Some("on") => "on",
        Some("off") => "off",
        _ => "auto",
    }
}

/// Recover the raw TLS setting from disk because the panel API reports an effective flag.
pub(crate) fn apply_project_tls(root: &Path, projects: &mut [Project]) {
    let default_tls = panel_tls_default(root);
    for project in projects {
        let sections = home_project_dir(root, &project.path).and_then(|dir| sections_at(&dir));
        let value = sections
            .as_ref()
            .ok()
            .and_then(|sections| sections.get(&project.domain))
            .and_then(|values| values.get("tls_enabled"));
        let tls = tls_state(value);
        project.tls = tls.into();
        project.ssl = effective_tls(tls, default_tls);
    }
}

/// Effective TLS for a project: `on`/`off` are forced for the domain,
/// `auto` follows the panel-wide default.
pub(crate) fn effective_tls(tls_state: &str, default: bool) -> bool {
    match tls_state {
        "on" => true,
        "off" => false,
        _ => default,
    }
}

/// The panel-wide TLS default from system/program.dat (`projects.tls_enabled`),
/// which `tls_enabled = auto` inherits. The panel's documented default is on.
pub(crate) fn panel_tls_default(root: &Path) -> bool {
    let Some(text) = fs::read_to_string(root.join("system").join("program.dat")).ok() else {
        return true;
    };
    let Some(json) = crate::panel_api::parse_osp_json(&text) else {
        return true;
    };
    match crate::panel_api::dat_field(&json, "projects")
        .and_then(|projects| crate::panel_api::dat_field(projects, "tls_enabled"))
        .map(crate::panel_api::dat_string_value)
    {
        Some(value) => value != "off",
        None => true,
    }
}

/// Projects from the domain sections of each home directory's project.ini.
pub(crate) fn scan_projects(root: &Path) -> Vec<Project> {
    let Ok(home) = child(root, "home") else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&home) else {
        return Vec::new();
    };

    let default_tls = panel_tls_default(root);
    let mut out = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let folder = entry.file_name();
        let Some(folder) = folder.to_str() else { continue };
        if folder.starts_with(crate::backups::RESTORE_STAGE_PREFIX) {
            continue;
        }
        let Ok(dir) = child(&home, folder) else { continue };
        let sections = match sections_if_present(&dir) {
            Ok(Some(sections)) => sections,
            Ok(None) => {
                let domain = normalize_project_domain(folder).unwrap_or_else(|_| folder.to_owned());
                BTreeMap::from([(domain, BTreeMap::new())])
            }
            Err(_) => continue,
        };
        let dir = external_path(&dir);
        let folder_path = dir.to_string_lossy();
        for (domain, values) in sections {
            let path = values
                .get("base_dir")
                .filter(|value| !value.is_empty())
                .map_or(folder_path.as_ref(), String::as_str);
            let php = values.get("php_engine").filter(|value| !value.is_empty()).map_or("-", String::as_str);
            let http = values.get("http_engine").filter(|value| !value.is_empty()).map_or("-", String::as_str);
            let tls = tls_state(values.get("tls_enabled"));
            out.push(Project {
                domain,
                path: path.into(),
                php: php.strip_prefix("PHP-").unwrap_or(php).into(),
                r#type: http.into(),
                ssl: effective_tls(tls, default_tls),
                tls: tls.into(),
            });
        }
    }

    out.sort_by_key(|p| p.domain.to_lowercase());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let nonce =
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let root = std::env::temp_dir().join(format!("osp-offline-{}-{nonce}", std::process::id()));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn file(&self, path: &str, content: &str) {
            let full = self.0.join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            let mut f = fs::File::create(full).unwrap();
            f.write_all(content.as_bytes()).unwrap();
        }

        fn expected_project_path(&self, folder: &str) -> String {
            // The temp directory can contain Windows short names, but scan results use canonical paths.
            let path = fs::canonicalize(self.0.join("home").join(folder)).unwrap();
            external_path(&path).to_string_lossy().into_owned()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn ini_value_skips_sections_and_comments() {
        let text = "[main]\n; comment\nprofile = custom\nenabled = 1\n";
        assert_eq!(ini_value(text, "profile").as_deref(), Some("custom"));
        assert_eq!(ini_value(text, "enabled").as_deref(), Some("1"));
        assert_eq!(ini_value(text, "missing"), None);
    }

    #[test]
    fn projects_are_built_from_home_directories() {
        let f = Fixture::new();
        f.file(
            "home/site.test/.osp/project.ini",
            "\u{feff}[site.test]\r\nhttp_engine = Apache\r\nphp_engine = PHP-8.3\r\ntls_enabled = on\r\n",
        );
        f.file("home/static.test/index.html", "<html></html>");
        f.file("home/not-a-project.txt", "");
        f.file("home/.backup-restore-example/original/site.test/index.html", "recovery file");

        let projects = scan_projects(&f.0);
        assert_eq!(projects.len(), 2);

        let site = projects.iter().find(|p| p.domain == "site.test").unwrap();
        assert_eq!(site.path, f.expected_project_path("site.test"));
        assert_eq!(site.php, "8.3");
        assert_eq!(site.r#type, "Apache");
        assert!(site.ssl);
        assert_eq!(site.tls, "on");

        let static_site = projects.iter().find(|p| p.domain == "static.test").unwrap();
        assert_eq!(static_site.php, "-");
        assert_eq!(static_site.r#type, "-");
        // A missing project.ini means "auto" — the panel's documented default is on.
        assert!(static_site.ssl);
        assert_eq!(static_site.tls, "auto");
    }

    #[test]
    fn projects_in_a_shared_directory_keep_their_domains_and_settings() {
        let f = Fixture::new();
        f.file(
            "home/shared/.osp/project.ini",
            "[Shop.Test]\nhttp_engine = Apache\nphp_engine = PHP-8.3\ntls_enabled = on ; local certificate\n\
             [api.test] ; API project\nhttp_engine = Nginx\ntls_enabled = off # local HTTP\n",
        );
        f.file("home/empty.test/.osp/project.ini", "; No domains configured\n");

        let projects = scan_projects(&f.0);
        let [api, shop] = projects.as_slice() else { panic!("expected both configured domains") };
        assert_eq!(api.domain, "api.test");
        assert_eq!(shop.domain, "shop.test");
        assert_eq!(api.path, f.expected_project_path("shared"));
        assert_eq!(shop.path, api.path);
        assert_eq!(api.r#type, "Nginx");
        assert_eq!(api.php, "-");
        assert_eq!(api.tls, "off");
        assert!(!api.ssl);
        assert_eq!(shop.r#type, "Apache");
        assert_eq!(shop.php, "8.3");
        assert_eq!(shop.tls, "on");
        assert!(shop.ssl);
    }

    #[test]
    fn api_projects_read_tls_from_their_own_section_in_the_reported_directory() {
        let f = Fixture::new();
        f.file(
            "home/shared/.osp/project.ini",
            "[shop.test]\ntls_enabled = on ; local certificate\n\
             [API.Test] # API project\ntls_enabled = off # local HTTP\n\
             [static.test]\ntls_enabled = auto # inherit\n",
        );
        f.file("home/api.test/.osp/project.ini", "[api.test]\ntls_enabled = on\n");
        let base_dir = f.0.join("home/shared");
        let children: Vec<_> = ["api.test", "shop.test", "static.test"]
            .into_iter()
            .map(|domain| {
                serde_json::json!({"key": domain, "value": {"_children": [
                    {"key": "base_dir", "value": {"_value": base_dir}},
                    {"key": "tls_enabled", "value": {"_value": true}}
                ]}})
            })
            .collect();
        let mut projects =
            crate::panel_api::projects_from_json(&serde_json::json!({"_children": children}), &f.0);

        for default_tls in [true, false] {
            f.file(
                "system/program.dat",
                &serde_json::json!({"_children": [
                    {"key": "projects", "value": {"_children": [
                        {"key": "tls_enabled", "value": {"_value": default_tls}}
                    ]}}
                ]})
                .to_string(),
            );
            apply_project_tls(&f.0, &mut projects);
            let [api, shop, static_site] = projects.as_slice() else { panic!("expected three projects") };
            assert_eq!((api.tls.as_str(), api.ssl), ("off", false));
            assert_eq!((shop.tls.as_str(), shop.ssl), ("on", true));
            assert_eq!((static_site.tls.as_str(), static_site.ssl), ("auto", default_tls));
        }
    }

    #[test]
    fn auto_tls_follows_the_panel_default() {
        let f = Fixture::new();
        f.file("home/auto.test/index.html", "<html></html>");
        f.file(
            "system/program.dat",
            "{\"_type\":\"Empty\",\"_children\":[{\"key\":\"projects\",\"value\":{\"_type\":\"Empty\",\"_children\":[{\"key\":\"tls_enabled\",\"value\":{\"_type\":\"Boolean\",\"_value\":false}}]}}]}",
        );

        let projects = scan_projects(&f.0);
        let auto = projects.iter().find(|p| p.domain == "auto.test").unwrap();
        assert_eq!(auto.tls, "auto");
        assert!(!auto.ssl);
    }

    #[test]
    fn services_report_enabled_and_profile_from_disk() {
        let f = Fixture::new();
        f.file("modules/Example/example.exe", "");
        f.file(
            "modules/Example/ospanel_data/module.ini",
            "[main]\nversion = 1.2.3\n[DoCs]\nRussian = https\\://module\\.example/ru/\nEnglish = file:///not-documentation\n",
        );
        f.file("config/Example/module.ini", "[main]\nprofile = dev\nenabled = 1\n");
        f.file("config/Example/dev/settings.ini", "ip = 127.0.1.10\nport = 4040\n");
        f.file("modules/Stopped/binary.exe", "");
        f.file("config/Stopped/module.ini", "[main]\nprofile = default\nenabled = 0\n");
        f.file("modules/Idle/idle.exe", "");

        let services = scan_services(&f.0);
        assert_eq!(services.len(), 3);

        let example = services.iter().find(|s| s.name == "Example").unwrap();
        assert!(example.enabled);
        assert_eq!(example.version, "1.2.3");
        assert_eq!(example.profile.as_deref(), Some("dev"));
        assert_eq!(example.port, ":4040");
        assert_eq!(example.listen_port, Some(4040));
        let service = example.clone().into_service();
        assert_eq!(service.connection, Some(ModuleConnection { host: "Example".into(), port: 4040 }));
        let docs = service.module_docs;
        assert_eq!(docs.russian.as_deref(), Some("https://module.example/ru/"));
        assert!(docs.english.is_none());

        let stopped = services.iter().find(|s| s.name == "Stopped").unwrap();
        assert!(!stopped.enabled);
        assert_eq!(stopped.clone().into_service().status, "stopped");
        assert!(stopped.module_docs.english.is_none());
        assert!(stopped.module_docs.russian.is_none());

        let idle = services.iter().find(|s| s.name == "Idle").unwrap();
        assert!(idle.enabled);
        assert_eq!(idle.profile.as_deref(), None);
        assert_eq!(idle.port, "—");
        assert_eq!(idle.clone().into_service().status, "warning");
        assert!(idle.connection.is_none());
    }

    #[test]
    fn offline_connection_does_not_copy_the_display_fallback_for_a_missing_active_profile() {
        let f = Fixture::new();
        f.file("modules/MySQL-8.4/fixture.exe", "");
        f.file("config/MySQL-8.4/module.ini", "[main]\nprofile = missing\n");
        f.file("config/MySQL-8.4/default/settings.ini", "[main]\nport = 4406\n");

        let service = scan_services(&f.0).pop().unwrap().into_service();
        assert_eq!(service.port, ":4406");
        assert!(service.connection.is_none());
    }

    #[test]
    fn bundled_dns_connections_are_available_offline_without_a_profile_port() {
        let f = Fixture::new();
        f.file("modules/Bind/fixture.exe", "");
        f.file("modules/Unbound/fixture.exe", "");
        f.file("config/Bind/default/settings.ini", "[main]\nport = 0\n");
        f.file("config/Unbound/default/settings.ini", "[main]\nport = 5300\n");

        let services = scan_services(&f.0);
        assert_eq!(services.len(), 2);
        for service in services {
            assert_eq!(service.port, ":53");
            assert_eq!(service.connection, Some(ModuleConnection { host: "localhost".into(), port: 53 }));
        }
    }
}
