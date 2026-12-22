//! Installed add-ons and Node.js operations through the panel's NVM wrapper.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    composer_installer::ensure_dir,
    error::{CommandError, spawn_failed},
    offline::{PackageMetadata, parse_package_metadata},
    panel_api::{DocumentationLinks, api_json, dat_field, dat_node_map, dat_string_value, parse_osp_json},
    paths::{explorer_open, external_path, hidden_command, resolve_installation},
    php_releases::version as version_triplet,
    project_workspace::{base, child, sections_at},
    projects::{node_options, read_global_project_engines},
    services::panel_process_running,
};

#[derive(Serialize)]
struct Addon {
    name: String,
    version: Option<String>,
    docs: DocumentationLinks,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Addons {
    addons: Vec<Addon>,
    nvm_available: bool,
    installed: Vec<String>,
    primary: Option<String>,
}

#[tauri::command]
pub async fn get_addons(custom_path: Option<String>) -> Result<Addons, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let (nvm_available, installed) = node_options(&root);
        Ok(Addons {
            addons: scan_addons(&child(&root, "addons")?, nvm_available)?,
            nvm_available,
            installed: installed.into_iter().map(|name| name[5..].to_owned()).collect(),
            primary: read_global_project_engines(&root).ok().and_then(|engines| {
                engines
                    .node_engine
                    .strip_prefix("Node-")
                    .filter(|value| version_triplet(value).is_some())
                    .map(str::to_owned)
            }),
        })
    })
    .await
    .map_err(|_| node_error())?
}

fn scan_addons(directory: &Path, nvm_available: bool) -> Result<Vec<Addon>, CommandError> {
    let mut addons = Vec::new();
    if directory.is_dir() {
        for entry in fs::read_dir(directory)?.flatten() {
            let Ok(name) = entry.file_name().into_string() else { continue };
            if name.chars().any(char::is_control) {
                continue;
            }
            let Ok(ini) = child(directory, &name)
                .and_then(|folder| child(&folder, "ospanel_data"))
                .and_then(|data| child(&data, "addon.ini"))
            else {
                continue;
            };
            if ini.is_file() {
                let PackageMetadata { version, docs } =
                    fs::read_to_string(ini).ok().as_deref().map(parse_package_metadata).unwrap_or_default();
                addons.push(Addon { name, version, docs });
            }
        }
    }
    if nvm_available && !addons.iter().any(|addon| addon.name.eq_ignore_ascii_case("NVM")) {
        addons.push(Addon { name: "NVM".into(), version: None, docs: DocumentationLinks::default() });
    }
    addons.sort_by_key(|addon| addon.name.to_lowercase());
    Ok(addons)
}

fn addon_folder(root: &Path, name: &str) -> Result<PathBuf, CommandError> {
    if name.is_empty()
        || matches!(name, "." | "..")
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err(CommandError::new("err.accessDenied"));
    }
    let addons = child(root, "addons")?;
    let directory = child(&addons, name)?;
    if !directory.is_dir() {
        return Err(CommandError::new("err.folderNotFound").with("path", format!("addons\\{name}")));
    }
    Ok(directory)
}

#[tauri::command]
pub fn open_addon_folder(name: String, custom_path: Option<String>) -> Result<(), CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let directory = addon_folder(&root, &name)?;
    explorer_open(&external_path(&directory))
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NodeAction {
    Install,
    Update,
    Primary,
    ClearPrimary,
    Remove,
}

fn node_error() -> CommandError {
    CommandError::new("err.nodeOperation")
}

fn changed() -> CommandError {
    CommandError::new("err.nodeChanged")
}

fn engine(version: &str) -> String {
    format!("Node-{version}")
}

fn cli(root: &Path, args: &[&str], timeout: Duration) -> Result<(), CommandError> {
    let bin = child(root, "bin")?;
    let script = child(&bin, "osp.bat")?;
    if !script.is_file() {
        return Err(CommandError::new("err.ospanelNotFound"));
    }
    let mut process = hidden_command(external_path(&script))
        .current_dir(external_path(&bin))
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(spawn_failed)?;
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = process.try_wait()? {
            return if status.success() { Ok(()) } else { Err(node_error()) };
        }
        if Instant::now() >= deadline {
            let _ = process.kill();
            let _ = process.wait();
            return Err(node_error());
        }
        thread::sleep(Duration::from_millis(80));
    }
}

fn node_version_dir(root: &Path, version: &str) -> Result<PathBuf, CommandError> {
    let nvm = child(&child(root, "addons")?, "NVM")?;
    child(&nvm, &format!("v{version}"))
}

#[cfg(windows)]
pub(crate) fn console_node_directory(root: &Path, version: &str) -> Result<PathBuf, CommandError> {
    if version.len() > 32 || version_triplet(version).is_none() || !node_options(root).0 {
        return Err(crate::console_runtime::unavailable());
    }
    let directory = node_version_dir(root, version)?;
    if !child(&directory, "node.exe")?.is_file() {
        return Err(crate::console_runtime::unavailable());
    }
    Ok(directory)
}

fn install_or_remove(root: &Path, version: &str, install: bool) -> Result<(), CommandError> {
    let directory = node_version_dir(root, version)?;
    if !install {
        crate::console_runtime::protect_selection(crate::console_runtime::ConsoleRuntimeId::Nvm, &directory)?;
    }
    let verb = if install { "install" } else { "uninstall" };
    let result = cli(root, &["node", verb, version], Duration::from_secs(600));
    let directory = node_version_dir(root, version)?;
    let complete =
        if install { child(&directory, "node.exe")?.is_file() } else { !directory.try_exists()? };
    // The batch wrapper's exit code describes the panel rescan, so check the install itself.
    if complete { Ok(()) } else { result.and(Err(node_error())) }
}

fn pinned(domain: &str, version: &str) -> CommandError {
    CommandError::new("err.nodeInUse").with("domain", domain).with("version", version)
}

fn ensure_not_pinned(root: &Path, version: &str, global: &str) -> Result<(), CommandError> {
    let expected = engine(version);
    let projects = api_json(root, "/getprojects").ok_or_else(|| CommandError::new("err.panelNotReady"))?;
    let projects = dat_node_map(&projects).ok_or_else(|| CommandError::new("err.panelNotReady"))?;
    for (domain, project) in projects {
        let value = |key| dat_field(project, key).map(dat_string_value).unwrap_or_default();
        if !value("node_engine").eq_ignore_ascii_case(&expected) {
            continue;
        }
        if !global.eq_ignore_ascii_case(&expected) {
            return Err(pinned(domain, version));
        }
        let dir = base(root, domain, &value("base_dir")).map_err(|_| pinned(domain, version))?;
        let sections = sections_at(&dir).map_err(|_| pinned(domain, version))?;
        if sections
            .values()
            .filter_map(|section| section.get("node_engine"))
            .any(|value| value.eq_ignore_ascii_case(&expected))
        {
            return Err(pinned(domain, version));
        }
    }

    // Include projects on disk which have not yet been loaded by the panel.
    let home = child(root, "home")?;
    if home.is_dir() {
        for entry in fs::read_dir(&home)? {
            let entry = entry?;
            let Some(folder) = entry.file_name().to_str().map(str::to_owned) else { continue };
            let Ok(dir) = child(&home, &folder) else { continue };
            if dir.is_dir()
                && sections_at(&dir).is_ok_and(|sections| {
                    sections
                        .values()
                        .filter_map(|section| section.get("node_engine"))
                        .any(|value| value.eq_ignore_ascii_case(&expected))
                })
            {
                return Err(pinned(&folder, version));
            }
        }
    }
    Ok(())
}

fn dat_error() -> CommandError {
    CommandError::new("err.programDatCorrupt")
}

fn field_mut<'a>(node: &'a mut Value, key: &str) -> Option<&'a mut Value> {
    node.get_mut("_children")?
        .as_array_mut()?
        .iter_mut()
        .find(|entry| entry.get("key").and_then(Value::as_str) == Some(key))?
        .get_mut("value")
}

fn replace_default(raw: &str, from: &str, to: &str) -> Result<String, CommandError> {
    let mut expected = parse_osp_json(raw).ok_or_else(dat_error)?;
    let value = field_mut(&mut expected, "projects")
        .and_then(|project| field_mut(project, "node_engine"))
        .and_then(|node| node.get_mut("_value"))
        .ok_or_else(dat_error)?;
    if value.as_str() != Some(from) {
        return Err(changed());
    }
    *value = Value::String(to.into());
    let serialized = serde_json::to_string(to).map_err(|_| dat_error())?;
    for (key, token) in raw.match_indices("\"node_engine\"") {
        let Some(object) = raw[key + token.len()..]
            .trim_start()
            .strip_prefix(',')
            .and_then(|text| text.trim_start().strip_prefix("\"value\""))
            .and_then(|text| text.trim_start().strip_prefix(':'))
            .map(str::trim_start)
            .filter(|text| text.starts_with('{'))
        else {
            continue;
        };
        let mut fields = serde_json::Deserializer::from_str(object).into_iter::<Value>();
        if fields.next().is_none_or(|result| result.is_err()) {
            continue;
        }
        let Some(field) = object[..fields.byte_offset()].find("\"_value\"") else { continue };
        let Some(literal) =
            object[field + "\"_value\"".len()..].trim_start().strip_prefix(':').map(str::trim_start)
        else {
            continue;
        };
        let mut stream = serde_json::Deserializer::from_str(literal).into_iter::<String>();
        if !matches!(stream.next(), Some(Ok(ref value)) if value == from) {
            continue;
        }
        // Preserve bytes that parse_osp_json discards, including raw environment separators and the BOM.
        let offset = raw.len() - literal.len();
        let mut candidate = raw.to_owned();
        candidate.replace_range(offset..offset + stream.byte_offset(), &serialized);
        if parse_osp_json(&candidate).as_ref() == Some(&expected) {
            return Ok(candidate);
        }
    }
    Err(dat_error())
}

fn write_new(path: &Path, content: &str) -> Result<(), CommandError> {
    let mut file = fs::OpenOptions::new().create_new(true).write(true).open(path)?;
    file.write_all(content.as_bytes())?;
    file.sync_all()?;
    Ok(())
}

pub(crate) fn save_default(root: &Path, from: &str, to: &str) -> Result<(), CommandError> {
    let system = child(root, "system")?;
    let dat = child(&system, "program.dat")?;
    let original = fs::read_to_string(&dat)?;
    let next = replace_default(&original, from, to)?;
    let stamp = format!(
        "{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos()
    );
    let backups = ensure_dir(&ensure_dir(root, "backups")?, "node-settings")?;
    write_new(&backups.join(format!("program-{stamp}.dat")), &original)?;
    let temporary = system.join(format!(".node-settings-{stamp}.tmp"));
    write_new(&temporary, &next)?;
    let replace = (|| {
        if child(&system, "program.dat")? != dat || fs::read_to_string(&dat)? != original {
            return Err(changed());
        }
        fs::rename(&temporary, &dat)?;
        Ok(())
    })();
    if replace.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    replace
}

pub(crate) fn set_default(root: &Path, from: &str, to: &str) -> Result<(), CommandError> {
    if from == to {
        return Ok(());
    }
    with_panel_stopped(root, || save_default(root, from, to))
}

pub(crate) fn with_panel_stopped(
    root: &Path,
    apply: impl FnOnce() -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let executable = child(&child(root, "bin")?, "ospanel.exe")?;
    if !executable.is_file() {
        return Err(CommandError::new("err.ospanelNotFound"));
    }
    let running = panel_process_running(&executable)?;
    if !running && api_json(root, "/getprojects").is_some() {
        return Err(CommandError::new("err.nodePanelStop"));
    }
    let launch = || {
        hidden_command(external_path(&executable))
            .current_dir(external_path(root))
            .spawn()
            .map_err(spawn_failed)?;
        Ok(())
    };
    if running {
        if let Err(error) = cli(root, &["exit"], Duration::from_secs(30)) {
            if matches!(panel_process_running(&executable), Ok(false)) {
                let _ = launch();
            }
            return Err(error);
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        while panel_process_running(&executable)? {
            if Instant::now() >= deadline {
                return Err(CommandError::new("err.nodePanelStop"));
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
    // An external launch must never make us overwrite the panel's live in-memory state.
    let saved = if panel_process_running(&executable)? { Err(changed()) } else { apply() };
    if running && !panel_process_running(&executable)? {
        let restarted = launch().and_then(|()| wait_panel(root));
        return saved.and(restarted);
    }
    saved
}

fn wait_panel(root: &Path) -> Result<(), CommandError> {
    let deadline = Instant::now() + Duration::from_secs(25);
    while api_json(root, "/getprojects").is_none() {
        if Instant::now() >= deadline {
            return Err(CommandError::new("err.panelNotReady"));
        }
        thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

fn change(
    root: &Path,
    action: NodeAction,
    version: &str,
    previous: Option<&str>,
) -> Result<(), CommandError> {
    let target = version_triplet(version).filter(|_| version.len() <= 32).ok_or_else(changed)?;
    let (has_nvm, installed) = node_options(root);
    if !has_nvm {
        return Err(CommandError::new("err.nodeNvmMissing"));
    }
    let target_engine = engine(version);
    let global = read_global_project_engines(root)?.node_engine;
    let already_installed = installed.contains(&target_engine);
    if action == NodeAction::Primary {
        return if already_installed { set_default(root, &global, &target_engine) } else { Err(changed()) };
    }
    if action == NodeAction::ClearPrimary {
        return if global == target_engine { set_default(root, &global, "") } else { Err(changed()) };
    }
    if api_json(root, "/getprojects").is_none() {
        return Err(CommandError::new("err.panelNotReady"));
    }
    match action {
        NodeAction::Install => {
            if installed
                .iter()
                .any(|name| version_triplet(&name[5..]).is_some_and(|value| value.0 == target.0))
            {
                return Err(changed());
            }
            install_or_remove(root, version, true)
        }
        NodeAction::Remove => {
            if !already_installed || global.eq_ignore_ascii_case(&target_engine) {
                return Err(changed());
            }
            ensure_not_pinned(root, version, &global)?;
            install_or_remove(root, version, false)
        }
        NodeAction::Update => {
            let old = previous.ok_or_else(changed)?;
            if old.len() > 32
                || !version_triplet(old).is_some_and(|value| value.0 == target.0 && value < target)
                || !installed.contains(&engine(old))
            {
                return Err(changed());
            }
            ensure_not_pinned(root, old, &global)?;
            if !already_installed {
                install_or_remove(root, version, true)?;
            }
            let global = read_global_project_engines(root)?.node_engine;
            ensure_not_pinned(root, old, &global)?;
            if global.eq_ignore_ascii_case(&engine(old)) {
                set_default(root, &global, &target_engine)?;
                ensure_not_pinned(root, old, &target_engine)?;
            }
            crate::console_runtime::replace_nvm_selection(root, old, version)?;
            // Keep the replacement if the old executable is locked; the next scan shows both.
            install_or_remove(root, old, false)
                .map_err(|_| CommandError::new("err.nodeCleanup").with("version", old))
        }
        NodeAction::Primary | NodeAction::ClearPrimary => unreachable!(),
    }
}

#[tauri::command]
pub async fn change_node_version(
    action: NodeAction,
    version: String,
    previous: Option<String>,
    custom_path: Option<String>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::module_updates::mutation()?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        change(&root, action, &version, previous.as_deref())
    })
    .await
    .map_err(|_| node_error())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inventory_reads_addon_version_and_documentation_from_their_sections() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-addon-metadata-{}-{nonce}", std::process::id()));
        let metadata = root.join("ExampleAddon/ospanel_data");
        fs::create_dir_all(&metadata).unwrap();
        let ini = metadata.join("addon.ini");
        fs::write(
            &ini,
            "\u{feff}[environment]\r\nversion=ignored\r\n[MAIN]\r\nVersion = 1.2.3\r\n[docs]\r\nEnglish = file:///no\r\nRussian = https\\://addon\\.example/ru/\r\n",
        )
        .unwrap();

        let addons = scan_addons(&root, true).unwrap();
        assert_eq!(addons.len(), 2);
        assert_eq!(addons[0].name, "ExampleAddon");
        assert_eq!(addons[0].version.as_deref(), Some("1.2.3"));
        assert_eq!(addons[0].docs.russian.as_deref(), Some("https://addon.example/ru/"));
        assert!(addons[0].docs.english.is_none());
        assert_eq!(addons[1].name, "NVM");
        assert!(addons[1].version.is_none());

        fs::remove_file(ini).unwrap();
        fs::remove_dir(metadata).unwrap();
        fs::remove_dir(root.join("ExampleAddon")).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn resolves_only_the_requested_directory_beneath_addons() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-addon-folder-{}-{nonce}", std::process::id()));
        let selected = root.join("addons/Example Addon");
        let sibling = root.join("addons/OtherAddon");
        let file = root.join("addons/Readme.txt");
        fs::create_dir_all(&selected).unwrap();
        fs::create_dir(&sibling).unwrap();
        fs::write(&file, []).unwrap();
        fs::create_dir(root.join("OtherAddon")).unwrap();

        let resolved = addon_folder(&root, "Example Addon").unwrap();
        assert_eq!(resolved, fs::canonicalize(&selected).unwrap());
        assert_eq!(addon_folder(&root, "OtherAddon").unwrap(), fs::canonicalize(&sibling).unwrap());
        for name in ["", ".", "..", "../OtherAddon", "..\\OtherAddon", "/OtherAddon", "C:OtherAddon"] {
            assert_eq!(addon_folder(&root, name).unwrap_err().code, "err.accessDenied");
        }
        for name in ["Missing", "Readme.txt"] {
            assert_eq!(addon_folder(&root, name).unwrap_err().code, "err.folderNotFound");
        }

        fs::remove_file(file).unwrap();
        fs::remove_dir(selected).unwrap();
        fs::remove_dir(sibling).unwrap();
        fs::remove_dir(root.join("addons")).unwrap();
        fs::remove_dir(root.join("OtherAddon")).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn updates_only_the_project_default_including_with_raw_control_bytes() {
        let source = "\u{feff}{\"_children\":[
          {\"key\":\"env\",\"value\":{\"_value\":\"one\0two\"}},
          {\"key\":\"general\",\"value\":{\"_children\":[{\"key\":\"node_engine\",\"value\":{\"_value\":\"Node-24.1.0\"}}]}},
          {\"key\":\"projects\",\"value\":{\"_children\":[{\"key\":\"node_engine\",\"value\":{\"_type\":\"UString\",\"_value\":\"Node-24.1.0\",\"_strict\":true}}]}}
        ]}";
        let result = replace_default(source, "Node-24.1.0", "Node-24.2.1").unwrap();
        assert_eq!(result, source.replacen("\"_value\":\"Node-24.1.0\",", "\"_value\":\"Node-24.2.1\",", 1));
        assert!(replace_default(source, "Node-24.1.1", "Node-24.2.1").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn clears_the_global_default_without_uninstalling_the_release() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-node-reset-{}-{nonce}", std::process::id()));
        let nvm = root.join("addons/NVM");
        for folder in [root.join("bin"), root.join("system"), nvm.join("v24.1.0")] {
            fs::create_dir_all(folder).unwrap();
        }
        for file in ["bin/ospanel.exe", "addons/NVM/nvm.exe", "addons/NVM/v24.1.0/node.exe"] {
            fs::write(root.join(file), []).unwrap();
        }
        let program = serde_json::json!({"_children": [
            {"key":"general","value":{"_children":[
                {"key":"api_ip","value":{"_value":"127.0.0.1"}},
                {"key":"api_port","value":{"_value":"0"}}
            ]}},
            {"key":"projects","value":{"_children":[{"key":"node_engine","value":{"_value":"Node-24.1.0"}}]}}
        ]})
        .to_string();
        fs::write(root.join("system/program.dat"), &program).unwrap();
        let root = fs::canonicalize(root).unwrap();

        let stale = change(&root, NodeAction::ClearPrimary, "22.1.0", None);
        let cleared = change(&root, NodeAction::ClearPrimary, "24.1.0", None);
        let global = read_global_project_engines(&root).unwrap();
        let installed = node_options(&root).1;
        let mut backups = fs::read_dir(root.join("backups/node-settings")).unwrap();
        let backup = fs::read_to_string(backups.next().unwrap().unwrap().path()).unwrap();
        assert!(backups.next().is_none());
        drop(backups);
        fs::remove_dir_all(root).unwrap();

        assert!(stale.is_err());
        cleared.unwrap();
        assert_eq!(global.node_engine, "");
        assert_eq!(installed, ["Node-24.1.0"]);
        assert_eq!(backup, program);
    }

    #[cfg(windows)]
    #[test]
    fn replaces_the_previous_release_via_the_panel_cli() {
        use std::{
            io::Read,
            net::{Ipv4Addr, TcpListener},
        };

        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("osp-node-update-{}-{nonce}", std::process::id()));
        let nvm = root.join("addons/NVM");
        for folder in [root.join("bin"), root.join("system"), nvm.join("v24.1.0"), nvm.join("v22.1.0")] {
            fs::create_dir_all(folder).unwrap();
        }
        for file in ["nvm.exe", "v24.1.0/node.exe", "v22.1.0/node.exe"] {
            fs::write(nvm.join(file), []).unwrap();
        }

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port().to_string();
        listener.set_nonblocking(true).unwrap();
        let program = serde_json::json!({"_children": [
            {"key":"general","value":{"_children":[
                {"key":"api_ip","value":{"_value":"127.0.0.1"}},
                {"key":"api_port","value":{"_value":port}}
            ]}},
            {"key":"projects","value":{"_children":[{"key":"node_engine","value":{"_value":"Node-22.1.0"}}]}}
        ]});
        fs::write(root.join("system/program.dat"), program.to_string()).unwrap();
        let script = r#"@echo off
set "NVM=%~dp0..\addons\NVM"
if "%*"=="node install 24.2.0" (
    mkdir "%NVM%\v24.2.0"
    type nul > "%NVM%\v24.2.0\node.exe"
    exit /b 0
)
if "%*"=="node uninstall 24.1.0" (
    del "%NVM%\v24.1.0\node.exe"
    rmdir "%NVM%\v24.1.0"
    exit /b 0
)
exit /b 1
"#;
        fs::write(root.join("bin/osp.bat"), script.replace('\n', "\r\n")).unwrap();
        let server = thread::spawn(move || {
            let body = r#"{"_children":[]}"#;
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut requests = 0;
            while requests < 3 && Instant::now() < deadline {
                if let Ok((mut stream, _)) = listener.accept() {
                    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
                    let mut request = [0; 1024];
                    let length = stream.read(&mut request).unwrap();
                    assert!(request[..length].starts_with(b"GET /getprojects "));
                    write!(stream, "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len())
                        .unwrap();
                    requests += 1;
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
            assert_eq!(requests, 3);
        });
        let root = fs::canonicalize(root).unwrap();
        let result = change(&root, NodeAction::Update, "24.2.0", Some("24.1.0"));
        let installed = node_options(&root).1;
        fs::remove_dir_all(root).unwrap();
        server.join().unwrap();
        result.unwrap();
        assert_eq!(installed, ["Node-22.1.0", "Node-24.2.0"]);
    }
}
