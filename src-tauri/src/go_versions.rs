//! Side-by-side Go SDKs for the OSPanel add-on's fixed GOROOT.

use std::{
    fs, io,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    addon_environment,
    composer_installer::ensure_dir,
    download_progress::{self, DownloadChannel},
    error::CommandError,
    offline::ini_sections,
    paths::{resolve_installation, unix_now},
    php_releases::version,
    project_workspace::child,
    update_files::{child_dir, extract_selected, safe_tree, write_package_metadata},
};

const STORE: &str = ".osp-control-versions";
const SWITCH: &str = ".switching";
const CATALOG: &str = "https://go.dev/dl/?mode=json";
const DOWNLOADS: &str = "https://dl.google.com/go";
const MAX_ARCHIVE: u64 = 256_000_000;
const PORTABLE_BIN: &str = r"{root_dir}\addons\{addon_name}\bin";
const SDK_ENTRIES: &[&str] = &[
    "api",
    "bin",
    "doc",
    "lib",
    "misc",
    "pkg",
    "src",
    "test",
    "AUTHORS",
    "CONTRIBUTORS",
    "LICENSE",
    "PATENTS",
    "README.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "VERSION",
    "codereview.cfg",
    "go.env",
];
pub(crate) static OPERATIONS: Mutex<()> = Mutex::new(());

fn changed() -> CommandError {
    CommandError::new("err.goChanged")
}

fn catalog_error() -> CommandError {
    CommandError::new("err.goCatalog")
}

fn archive_error() -> CommandError {
    CommandError::new("err.goArchive")
}

fn recovery_error() -> CommandError {
    CommandError::new("err.goRecovery")
}

fn addon(root: &Path) -> Result<PathBuf, CommandError> {
    let path = child(&child(root, "addons")?, "Go")?;
    if !path.is_dir() {
        return Err(CommandError::new("err.goMissing"));
    }
    Ok(path)
}

fn metadata(dir: &Path) -> Result<PathBuf, CommandError> {
    let file = child(&child(dir, "ospanel_data")?, "addon.ini")?;
    if !file.is_file() {
        return Err(CommandError::new("err.goMissing"));
    }
    Ok(file)
}

fn sdk_version(dir: &Path) -> Result<String, CommandError> {
    let bin = child(dir, "bin")?;
    if !child(&bin, "go.exe")?.is_file()
        || !child(&bin, "gofmt.exe")?.is_file()
        || !child(dir, "src")?.is_dir()
        || !child(dir, "pkg")?.is_dir()
    {
        return Err(changed());
    }
    let file = child(dir, "VERSION")?;
    let content = fs::read_to_string(file)?;
    let tag = content.split_whitespace().next().and_then(|tag| tag.strip_prefix("go")).ok_or_else(changed)?;
    // Older initial releases such as go1.20 omitted the zero patch component.
    let number = version(tag).or_else(|| version(&format!("{tag}.0"))).ok_or_else(changed)?;
    Ok(format!("{}.{}.{}", number.0, number.1, number.2))
}

#[cfg(windows)]
pub(crate) fn console_directory(root: &Path, requested: &str) -> Result<PathBuf, CommandError> {
    if version(requested).is_none() {
        return Err(crate::console_runtime::unavailable());
    }
    let dir = addon(root)?;
    let store = child(&dir, STORE)?;
    if child(&store, SWITCH)?.try_exists()? {
        return Err(recovery_error());
    }
    let sdk = if sdk_version(&dir).as_deref().ok() == Some(requested) {
        dir
    } else {
        child_dir(&store, requested).map_err(|_| crate::console_runtime::unavailable())?
    };
    if sdk_version(&sdk).as_deref().ok() != Some(requested) {
        return Err(crate::console_runtime::unavailable());
    }
    child_dir(&sdk, "bin")
}

#[cfg(windows)]
pub(crate) fn console_workspace_bin(root: &Path) -> Result<PathBuf, CommandError> {
    let workspace = child(&addon(root)?, "workspace")?;
    // Go can create the workspace and bin directories on its first tool installation.
    child(&workspace, "bin")
}

#[cfg(windows)]
pub(crate) fn console_version(root: &Path, bin: &Path) -> Option<String> {
    let sdk = bin.parent()?;
    let dir = addon(root).ok()?;
    let store = child(&dir, STORE).ok()?;
    if sdk != dir && sdk.parent() != Some(store.as_path()) {
        return None;
    }
    let version = sdk_version(sdk).ok()?;
    (console_directory(root, &version).ok()?.as_path() == bin).then_some(version)
}

pub(crate) fn configured(root: &Path) -> Result<bool, CommandError> {
    let dir = addon(root)?;
    let content = fs::read_to_string(metadata(&dir)?)?;
    if addon_environment::is_system(&content) {
        return Ok(system_sdk_version(&content).is_some());
    }
    let store = child(&dir, STORE)?;
    Ok(addon_environment::enabled_environment(&content).is_some()
        && !child(&store, SWITCH)?.try_exists()?
        && sdk_version(&dir).is_ok())
}

fn system_sdk_version(content: &str) -> Option<String> {
    let fields = addon_environment::enabled_environment(content)?;
    let bin = addon_environment::system_bin(&fields)?;
    let sdk = fs::canonicalize(fields.get("goroot")?).ok()?;
    if child(&sdk, "bin").ok()? != bin {
        return None;
    }
    sdk_version(&sdk).ok()
}

fn architecture(ini: &Path) -> Result<&'static str, CommandError> {
    let content = fs::read_to_string(ini)?;
    let sections = ini_sections(&content);
    let value = sections
        .iter()
        .find(|(section, _)| section.eq_ignore_ascii_case("main"))
        .and_then(|(_, fields)| fields.get("architecture"));
    match value.map(|value| value.to_ascii_lowercase()).as_deref() {
        Some("x64" | "amd64") => Ok("amd64"),
        Some("x86" | "386") => Ok("386"),
        Some("arm64") => Ok("arm64"),
        _ => Err(CommandError::new("err.goArchitecture")),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GoVersions {
    installed: Vec<String>,
    primary: String,
    system_primary: bool,
    active_version: Option<String>,
}

fn inventory(dir: &Path) -> Result<GoVersions, CommandError> {
    let store = child(dir, STORE)?;
    if child(&store, SWITCH)?.try_exists()? {
        return Err(recovery_error());
    }
    let content = metadata(dir).ok().and_then(|ini| fs::read_to_string(ini).ok()).unwrap_or_default();
    let primary = if content.starts_with(addon_environment::SYSTEM_ONLY)
        && SDK_ENTRIES.iter().all(|name| !dir.join(name).exists())
    {
        String::new()
    } else {
        sdk_version(dir)?
    };
    let mut installed: Vec<_> = (!primary.is_empty()).then(|| primary.clone()).into_iter().collect();
    if store.is_dir() {
        for entry in fs::read_dir(&store)? {
            let Ok(name) = entry?.file_name().into_string() else { continue };
            if name != primary
                && version(&name).is_some()
                && child_dir(&store, &name).and_then(|dir| sdk_version(&dir)).as_deref().ok() == Some(&name)
            {
                installed.push(name);
            }
        }
    }
    installed.sort_by_key(|name| std::cmp::Reverse(version(name)));
    let system_primary = addon_environment::is_system(&content);
    let active_version = if system_primary {
        system_sdk_version(&content)
    } else {
        addon_environment::enabled_environment(&content)
            .filter(|_| !primary.is_empty())
            .map(|_| primary.clone())
    };
    Ok(GoVersions { installed, primary, system_primary, active_version })
}

#[derive(Deserialize)]
struct Release {
    version: String,
    stable: bool,
    files: Vec<Archive>,
}

#[derive(Deserialize)]
struct Archive {
    filename: String,
    os: String,
    arch: String,
    sha256: String,
    size: u64,
    kind: String,
}

fn select(releases: Vec<Release>, arch: &str) -> Vec<(String, Archive)> {
    select_packages(releases, arch, "zip", "archive")
}

fn select_packages(
    releases: Vec<Release>,
    arch: &str,
    extension: &str,
    kind: &str,
) -> Vec<(String, Archive)> {
    let mut archives = Vec::new();
    for mut release in releases.into_iter().filter(|release| release.stable) {
        let Some(number) = release.version.strip_prefix("go").and_then(version) else { continue };
        let filename = format!("{}.windows-{arch}.{extension}", release.version);
        if let Some(index) = release.files.iter().position(|file| {
            file.os == "windows"
                && file.arch == arch
                && file.kind == kind
                && file.filename == filename
                && file.sha256.len() == 64
                && file.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                && (1..=MAX_ARCHIVE).contains(&file.size)
        }) {
            archives.push((number, release.version[2..].to_owned(), release.files.swap_remove(index)));
        }
    }
    archives.sort_by_key(|(number, _, _)| std::cmp::Reverse(*number));
    archives.dedup_by_key(|(number, _, _)| *number);
    archives.into_iter().map(|(_, version, file)| (version, file)).collect()
}

fn client() -> Result<Client, CommandError> {
    Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("OSP-Control")
        .build()
        .map_err(|_| catalog_error())
}

fn releases(client: &Client, arch: &str) -> Result<Vec<(String, Archive)>, CommandError> {
    let archives = select(download_catalog(client)?, arch);
    if archives.is_empty() {
        return Err(catalog_error());
    }
    Ok(archives)
}

fn download_catalog(client: &Client) -> Result<Vec<Release>, CommandError> {
    const LIMIT: u64 = 2_000_000;
    let response = client
        .get(CATALOG)
        .timeout(Duration::from_secs(15))
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|_| catalog_error())?;
    let mut raw = Vec::new();
    response.take(LIMIT + 1).read_to_end(&mut raw).map_err(|_| catalog_error())?;
    if raw.len() as u64 > LIMIT {
        return Err(catalog_error());
    }
    serde_json::from_slice(&raw).map_err(|_| catalog_error())
}

pub(crate) fn latest_msi(arch: &str) -> Result<crate::system_runtimes::MsiRelease, CommandError> {
    let catalog = download_catalog(&client()?)?;
    let (version, file) =
        select_packages(catalog, arch, "msi", "installer").into_iter().next().ok_or_else(catalog_error)?;
    Ok(crate::system_runtimes::MsiRelease {
        version,
        url: format!("{DOWNLOADS}/{}", file.filename),
        sha256: file.sha256,
        size: Some(file.size),
    })
}

struct Stage(PathBuf);

impl Stage {
    fn new(store: &Path) -> Result<Self, CommandError> {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let path = store.join(format!(".stage-{}-{stamp}", std::process::id()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn install(
    store: &Path,
    target: &Path,
    wanted: &str,
    arch: &str,
    on_progress: &DownloadChannel,
) -> Result<(), CommandError> {
    let client = client()?;
    let (_, file) =
        releases(&client, arch)?.into_iter().find(|(tag, _)| tag == wanted).ok_or_else(changed)?;
    let stage = Stage::new(store)?;
    let zip = stage.0.join("download.zip");
    let response = client
        .get(format!("{DOWNLOADS}/{}", file.filename))
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|_| archive_error())?;
    let mut output = fs::File::create_new(&zip)?;
    let mut hash = Sha256::new();
    let size =
        download_progress::transfer(response.take(file.size + 1), &mut output, Some(file.size), on_progress)
            .map_err(|_| archive_error())?;
    drop(output);
    io::copy(&mut fs::File::open(&zip)?, &mut hash)?;
    if size != file.size || !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&file.sha256) {
        return Err(archive_error());
    }
    let unpacked = stage.0.join("unpacked");
    extract_selected(&zip, &unpacked, 50_000, 1_000_000_000, |_| true).map_err(|_| archive_error())?;
    let sdk = child_dir(&unpacked, "go").map_err(|_| archive_error())?;
    if sdk_version(&sdk).as_deref().ok() != Some(wanted)
        || !fs::read_dir(&sdk)?.all(|entry| {
            entry
                .is_ok_and(|entry| entry.file_name().to_str().is_some_and(|name| SDK_ENTRIES.contains(&name)))
        })
    {
        return Err(archive_error());
    }
    fs::rename(sdk, target)?;
    Ok(())
}

fn sdk_moves(from: &Path, to: &Path) -> Result<Vec<(PathBuf, PathBuf)>, CommandError> {
    let mut moves = Vec::new();
    for name in SDK_ENTRIES {
        let source = child(from, name)?;
        if source.try_exists()? {
            moves.push((source, child(to, name)?));
        }
    }
    Ok(moves)
}

fn set_primary(
    dir: &Path,
    store: &Path,
    incoming: &Path,
    primary: &str,
    wanted: &str,
    ini: &Path,
) -> Result<(), CommandError> {
    let previous = (!primary.is_empty()).then(|| child(store, primary)).transpose()?;
    let mut moves = previous.as_ref().map(|path| sdk_moves(dir, path)).transpose()?.unwrap_or_default();
    moves.extend(sdk_moves(incoming, dir)?);
    let marker = child(store, SWITCH)?;
    fs::create_dir(&marker)?;
    if let Some(previous) = &previous
        && let Err(error) = fs::create_dir(previous)
    {
        fs::remove_dir(marker).map_err(|_| recovery_error())?;
        return Err(error.into());
    }
    // Keep a marker if rollback is interrupted so a later action cannot overwrite either SDK.
    let mut completed = 0;
    let result = (|| {
        for (from, to) in &moves {
            fs::rename(from, to)?;
            completed += 1;
        }
        crate::console_runtime::relocate_go(dir, incoming, previous.as_deref(), || {
            write_package_metadata(ini, wanted, unix_now())
        })
    })();
    if result.is_err() {
        if result.as_ref().is_err_and(|error| error.code == "err.consoleRuntimeRollback") {
            return Err(recovery_error());
        }
        for (from, to) in moves[..completed].iter().rev() {
            fs::rename(to, from).map_err(|_| recovery_error())?;
        }
        if let Some(previous) = previous {
            fs::remove_dir(previous).map_err(|_| recovery_error())?;
        }
    } else {
        let _ = fs::remove_dir(incoming);
    }
    fs::remove_dir(marker).map_err(|_| recovery_error())?;
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum GoVersionAction {
    Install,
    Primary,
    Remove,
}

fn installation(custom_path: Option<&str>) -> Result<PathBuf, CommandError> {
    addon(&fs::canonicalize(resolve_installation(custom_path)?)?)
}

pub(crate) fn system_primary(root: &Path) -> bool {
    addon(root)
        .and_then(|dir| metadata(&dir))
        .ok()
        .and_then(|ini| fs::read_to_string(ini).ok())
        .is_some_and(|content| addon_environment::is_system(&content))
}

#[tauri::command]
pub(crate) async fn set_system_go_primary(
    enabled: bool,
    version: String,
    custom_path: Option<String>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _mutation = crate::module_updates::mutation()?;
        let _guard = OPERATIONS.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        if !enabled {
            let dir = addon(&root)?;
            let ini = metadata(&dir)?;
            return crate::addons::with_panel_stopped(&root, || addon_environment::use_portable(&ini, sdk_version(&dir).is_ok()));
        }
        let (bin, arch) = crate::system_runtimes::system_go_sdk(&root, &version)?;
        let sdk = addon_environment::path_value(bin.parent().ok_or_else(changed)?)?;
        let fallback = format!(
            "{}[main]\ncategory = Go\narchitecture = {arch}\nenabled = off\nversion = {version}\ntimestamp = {}\n\
             [docs]\nEnglish = https://go.dev/doc/\n\
             [environment]\nGOROOT = {{root_dir}}\\addons\\{{addon_name}}\nPATH = {PORTABLE_BIN};%PATH%\n\
             [addon_env.bat]\ncomment = ::\ndestination = {{root_dir}}\\data\\cli\\env_{{addon_name}}.bat\n\
             directory_separator = \\\nenabled = on\nencoding = UTF8\nsource_dir = {{root_dir}}\\system\\templates\n",
            addon_environment::SYSTEM_ONLY, unix_now()
        );
        crate::addons::with_panel_stopped(&root, || {
            let dir = ensure_dir(&ensure_dir(&root, "addons")?, "Go")?;
            let ini = child(&ensure_dir(&dir, "ospanel_data")?, "addon.ini")?;
            addon_environment::use_system(&ini, &fallback, &bin, PORTABLE_BIN, &[("GOROOT", &sdk)])
        })
    }).await.map_err(|_| changed())?
}

#[tauri::command]
pub async fn get_go_versions(custom_path: Option<String>) -> Result<GoVersions, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = OPERATIONS.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
        let dir = installation(custom_path.as_deref())?;
        metadata(&dir)?;
        inventory(&dir)
    })
    .await
    .map_err(|_| changed())?
}

#[tauri::command]
pub async fn get_go_releases(custom_path: Option<String>) -> Result<Vec<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = installation(custom_path.as_deref())?;
        let arch = architecture(&metadata(&dir)?)?;
        Ok(releases(&client()?, arch)?.into_iter().map(|(tag, _)| tag).collect())
    })
    .await
    .map_err(|_| catalog_error())?
}

#[tauri::command]
pub async fn change_go_version(
    action: GoVersionAction,
    version: String,
    primary: String,
    custom_path: Option<String>,
    on_progress: DownloadChannel,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = OPERATIONS.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let dir = addon(&root)?;
        let ini = metadata(&dir)?;
        let current = inventory(&dir)?;
        if crate::php_releases::version(&version).is_none()
            || current.primary != primary
            || (version == primary && !(current.system_primary && matches!(action, GoVersionAction::Primary)))
        {
            return Err(changed());
        }
        if version == primary {
            let _mutation = crate::module_updates::mutation()?;
            return crate::addons::with_panel_stopped(&root, || addon_environment::use_portable(&ini, true));
        }
        let store = child(&dir, STORE)?;
        if !store.try_exists()? {
            fs::create_dir(&store)?;
        }
        let store = child_dir(&dir, STORE)?;
        let target = child(&store, &version)?;
        let installed = current.installed.contains(&version);
        match action {
            GoVersionAction::Install if !installed && !target.try_exists()? => {
                install(&store, &target, &version, architecture(&ini)?, &on_progress)
            }
            GoVersionAction::Primary if installed => {
                if current.system_primary || primary.is_empty() {
                    let _mutation = crate::module_updates::mutation()?;
                    crate::addons::with_panel_stopped(&root, || {
                        set_primary(&dir, &store, &target, &primary, &version, &ini)?;
                        addon_environment::use_portable(&ini, true)
                    })
                } else {
                    set_primary(&dir, &store, &target, &primary, &version, &ini)
                }
            }
            GoVersionAction::Remove if installed => {
                crate::console_runtime::protect_selection(
                    crate::console_runtime::ConsoleRuntimeId::Go,
                    &target.join("bin"),
                )?;
                safe_tree(&target)?;
                let stage = Stage::new(&store)?;
                fs::rename(target, stage.0.join("removed"))?;
                Ok(())
            }
            _ => Err(changed()),
        }
    })
    .await
    .map_err(|_| changed())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_sdk(dir: &Path, version: &str) {
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::create_dir(dir.join("pkg")).unwrap();
        fs::create_dir(dir.join("src")).unwrap();
        fs::write(dir.join("VERSION"), format!("go{version}\ntime 2026-01-01T00:00:00Z\n")).unwrap();
        fs::write(dir.join("bin/go.exe"), version).unwrap();
        fs::write(dir.join("bin/gofmt.exe"), version).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn console_selection_resolves_both_sdk_locations_and_checks_the_installed_version() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        let addon = root.join("addons/Go");
        let archived = addon.join(STORE).join("1.26.0");
        write_sdk(&addon, "1.25.0");
        write_sdk(&archived, "1.26.0");
        assert_eq!(console_directory(&root, "1.25.0").unwrap(), addon.join("bin"));
        assert_eq!(console_directory(&root, "1.26.0").unwrap(), archived.join("bin"));
        assert_eq!(console_version(&root, &archived.join("bin")).as_deref(), Some("1.26.0"));
        write_sdk(&addon.join(STORE).join("1.27.0"), "1.26.0");
        assert!(console_directory(&root, "1.27.0").is_err());
        assert!(console_directory(&root, "../1.26.0").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn console_workspace_is_shared_by_all_sdk_versions_and_can_be_absent() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap().join("Example Panel");
        let addon = root.join("addons/Go");
        write_sdk(&addon, "1.25.0");
        write_sdk(&addon.join(STORE).join("1.26.0"), "1.26.0");
        let workspace_bin = addon.join("workspace/bin");
        assert_eq!(console_workspace_bin(&root).unwrap(), workspace_bin);
        assert!(!workspace_bin.exists());
        fs::create_dir_all(&workspace_bin).unwrap();
        assert_eq!(console_workspace_bin(&root).unwrap(), workspace_bin);
    }

    #[test]
    fn reports_the_configured_system_sdk_instead_of_the_portable_version() {
        let parent = fs::canonicalize(std::env::temp_dir()).unwrap();
        let stage = Stage::new(&parent).unwrap();
        let dir = stage.0.join("portable");
        let system = stage.0.join("system");
        write_sdk(&dir, "1.26.0");
        write_sdk(&system, "1.27.0");
        let data = dir.join("ospanel_data");
        fs::create_dir(&data).unwrap();
        let ini = data.join("addon.ini");
        let fallback = "[main]\nenabled = on\n[environment]\nPATH = %PATH%\n";
        fs::write(&ini, fallback).unwrap();
        assert_eq!(inventory(&dir).unwrap().active_version.as_deref(), Some("1.26.0"));

        let goroot = addon_environment::path_value(&system).unwrap();
        addon_environment::use_system(
            &ini,
            fallback,
            &system.join("bin"),
            PORTABLE_BIN,
            &[("GOROOT", &goroot)],
        )
        .unwrap();
        let versions = inventory(&dir).unwrap();
        assert_eq!(versions.primary, "1.26.0");
        assert_eq!(versions.active_version.as_deref(), Some("1.27.0"));
    }

    #[test]
    fn switches_sdks_without_overlaying_old_files_or_moving_addon_data() {
        let parent = fs::canonicalize(std::env::temp_dir()).unwrap();
        let stage = Stage::new(&parent).unwrap();
        let dir = &stage.0;
        write_sdk(dir, "1.25.5");
        fs::write(dir.join("src/old.go"), "").unwrap();
        let store = dir.join(STORE);
        let next = store.join("1.26.2");
        write_sdk(&next, "1.26.2");
        fs::create_dir(dir.join("workspace")).unwrap();
        fs::write(dir.join("workspace/local.txt"), "keep").unwrap();
        fs::create_dir(dir.join("ospanel_data")).unwrap();
        let ini = dir.join("ospanel_data/addon.ini");
        fs::write(&ini, "[main]\nversion = 1.25.5\ntimestamp = 1\n[environment]\nGOROOT = {root_dir}\n")
            .unwrap();

        assert_eq!(inventory(dir).unwrap().installed, ["1.26.2", "1.25.5"]);
        set_primary(dir, &store, &next, "1.25.5", "1.26.2", &ini).unwrap();
        assert_eq!(inventory(dir).unwrap().primary, "1.26.2");
        assert_eq!(fs::read_to_string(dir.join("bin/go.exe")).unwrap(), "1.26.2");
        assert_eq!(fs::read_to_string(dir.join("workspace/local.txt")).unwrap(), "keep");
        assert!(fs::read_to_string(&ini).unwrap().contains("version = 1.26.2"));
        assert!(fs::read_to_string(&ini).unwrap().contains("GOROOT = {root_dir}"));
        assert!(!dir.join("src/old.go").exists());
        assert!(store.join("1.25.5/src/old.go").exists());

        set_primary(dir, &store, &store.join("1.25.5"), "1.26.2", "1.25.5", &ini).unwrap();
        assert_eq!(inventory(dir).unwrap().primary, "1.25.5");
        assert!(dir.join("src/old.go").exists());
    }

    #[test]
    fn restores_both_sdks_if_addon_metadata_cannot_be_updated() {
        let parent = fs::canonicalize(std::env::temp_dir()).unwrap();
        let stage = Stage::new(&parent).unwrap();
        let dir = &stage.0;
        write_sdk(dir, "1.25.5");
        let store = dir.join(STORE);
        let next = store.join("1.26.2");
        write_sdk(&next, "1.26.2");
        let ini = dir.join("addon.ini");
        fs::write(&ini, "[main]\narchitecture = x64\n").unwrap();

        assert!(set_primary(dir, &store, &next, "1.25.5", "1.26.2", &ini).is_err());
        assert_eq!(inventory(dir).unwrap().primary, "1.25.5");
        assert_eq!(sdk_version(&next).unwrap(), "1.26.2");
        assert!(!store.join("1.25.5").exists());
    }

    #[test]
    fn selects_only_checksummed_stable_windows_zips_for_the_addon_architecture() {
        let release = |tag: &str, stable: bool, arch: &str, hash: String| Release {
            version: tag.into(),
            stable,
            files: vec![Archive {
                filename: format!("{tag}.windows-{arch}.zip"),
                os: "windows".into(),
                arch: arch.into(),
                sha256: hash,
                size: 100,
                kind: "archive".into(),
            }],
        };
        let releases = vec![
            release("go1.27rc1", false, "amd64", "a".repeat(64)),
            release("go1.26.9", true, "arm64", "a".repeat(64)),
            release("go1.26.10", true, "amd64", "b".repeat(64)),
            release("go1.26.11", true, "amd64", "invalid".into()),
            release("go1.26.2", true, "amd64", "c".repeat(64)),
        ];
        let versions: Vec<_> = select(releases, "amd64").into_iter().map(|(tag, _)| tag).collect();
        assert_eq!(versions, ["1.26.10", "1.26.2"]);
    }
}
