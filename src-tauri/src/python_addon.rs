//! Side-by-side CPython runtimes from the official Windows release index.

use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};

use crate::{
    addon_environment::{PANEL_CONSOLE, add_metadata_defaults, align_metadata, enabled_environment},
    addons::with_panel_stopped,
    composer_installer::ensure_dir,
    download_progress::{self, DownloadChannel},
    error::CommandError,
    module_actions::open_addon_console,
    offline::{ini_sections, parse_package_metadata},
    paths::{resolve_installation, unix_now},
    php_releases::version,
    project_workspace::child,
    update_files::{extract_selected, replace_package_metadata},
};

const BASE: &str = "https://www.python.org/ftp/python/";
const RELEASE_CYCLE: &str = "https://peps.python.org/api/release-cycle.json";
const DOCS: &str = "https://docs.python.org/3/";
const DOCS_RU: &str = "https://docs.python.org/ru/3.15/";
const LEGACY_OWNER: &str = "; OSP Control: portable Python";
const OWNER_FILE: &str = ".osp-control-python";
const LICENSE: &str = concat!(
    "license = https://docs.python.org/3/license.html\r\n",
    "license_type = PSF License Version 2\r\n",
);
const VERSIONS: &str = "versions";
const MAX_ARCHIVE: u64 = 128_000_000;
pub(crate) static OPERATIONS: Mutex<()> = Mutex::new(());

type Version = (u32, u32, u32);

fn python_version(value: &str) -> Option<Version> {
    let number = version(value)?;
    (number.0 == 3 && value == format!("{}.{}.{}", number.0, number.1, number.2)).then_some(number)
}

fn changed() -> CommandError {
    CommandError::new("err.pythonChanged")
}

fn catalog_error() -> CommandError {
    CommandError::new("err.pythonCatalog")
}

fn archive_error() -> CommandError {
    CommandError::new("err.pythonArchive")
}

fn architecture() -> Result<(&'static str, &'static str), CommandError> {
    match std::env::consts::ARCH {
        "x86_64" => Ok(("x64", "amd64")),
        "aarch64" => Ok(("arm64", "arm64")),
        "x86" => Ok(("x86", "win32")),
        _ => Err(CommandError::new("err.desktopOnly")),
    }
}

#[derive(Deserialize)]
struct Index {
    versions: Vec<IndexEntry>,
    next: Option<String>,
}

#[derive(Deserialize)]
struct IndexEntry {
    schema: u32,
    company: String,
    #[serde(rename = "sort-version")]
    version: String,
    url: String,
    #[serde(default)]
    hash: BTreeMap<String, String>,
}

struct Release {
    version: String,
    url: String,
    sha256: String,
}

#[derive(Deserialize)]
struct Cycle {
    status: String,
}

fn latest_supported(
    releases: BTreeMap<Version, Release>,
    cycles: &BTreeMap<String, Cycle>,
) -> BTreeMap<u32, Release> {
    let mut latest = BTreeMap::new();
    for ((major, minor, _), release) in releases.into_iter().rev() {
        if cycles
            .get(&format!("{major}.{minor}"))
            .is_some_and(|cycle| matches!(cycle.status.as_str(), "bugfix" | "security"))
        {
            latest.entry(minor).or_insert(release);
        }
    }
    latest
}

fn releases(index: Index, arch: &str) -> impl Iterator<Item = (Version, Release)> {
    index.versions.into_iter().filter_map(move |mut entry| {
        let number = python_version(&entry.version)?;
        let expected = format!("{BASE}{0}/python-{0}-{arch}.zip", entry.version);
        let sha256 = entry.hash.remove("sha256")?;
        (entry.schema == 1
            && entry.company == "PythonCore"
            && entry.url == expected
            && sha256.len() == 64
            && sha256.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then_some((number, Release { version: entry.version, url: expected, sha256 }))
    })
}

fn client() -> Result<Client, CommandError> {
    Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(600))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("OSP-Control")
        .build()
        .map_err(|_| catalog_error())
}

fn success(response: Response) -> Option<Response> {
    response.status().is_success().then_some(response)
}

fn catalog_json<T: DeserializeOwned>(client: &Client, url: &str, limit: u64) -> Result<T, CommandError> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .ok()
        .and_then(success)
        .ok_or_else(catalog_error)?;
    let mut bytes = Vec::new();
    response.take(limit + 1).read_to_end(&mut bytes).map_err(|_| catalog_error())?;
    if bytes.len() as u64 > limit {
        return Err(catalog_error());
    }
    serde_json::from_slice(&bytes).map_err(|_| catalog_error())
}

fn catalog(client: &Client, arch: &str) -> Result<BTreeMap<u32, Release>, CommandError> {
    let cycles = catalog_json(client, RELEASE_CYCLE, 256_000)?;
    // Only follow the official index pages on this origin.
    const PAGES: [&str; 3] = ["index-windows.json", "index-windows-recent.json", "index-windows-legacy.json"];
    let mut result = BTreeMap::new();
    let mut next = Some(PAGES[0].to_owned());
    for page in PAGES {
        match next.as_deref() {
            None | Some("") => break,
            Some(value) if value == page => (),
            _ => return Err(catalog_error()),
        }
        let mut index: Index = catalog_json(client, &format!("{BASE}{page}"), 8_000_000)?;
        next = index.next.take();
        for (number, release) in releases(index, arch) {
            result.entry(number).or_insert(release);
        }
    }
    let latest = latest_supported(result, &cycles);
    if latest.is_empty() { Err(catalog_error()) } else { Ok(latest) }
}

fn panel_bin(version: &str) -> String {
    format!(r"{{root_dir}}\addons\{{addon_name}}\{VERSIONS}\{version}")
}

fn license_metadata(version: &str, architecture: &str) -> String {
    let windows = if architecture != "arm64" && matches!(python_version(version), Some((3, 11 | 12, _))) {
        "6.3.9600"
    } else {
        "10.0.10240"
    };
    format!("{LICENSE}min_windows_ver = {windows}\r\n")
}

fn metadata(version: &str, architecture: &str, timestamp: u64) -> String {
    let bin = panel_bin(version);
    let license = license_metadata(version, architecture);
    align_metadata(&format!(
        "[main]\r\n\r\narchitecture = {architecture}\r\ncategory = Python\r\nenabled = on\r\n\
         {license}timestamp = {timestamp}\r\nversion = {version}\r\n\r\n\
         [docs]\r\n\r\nEnglish = {DOCS}\r\nRussian = {DOCS_RU}\r\n\r\n\
         [environment]\r\n\r\nPATH = {bin};{bin}\\Scripts;%PATH%\r\n\r\n\
         [addon_env.bat]\r\n\r\n{PANEL_CONSOLE}"
    ))
}

fn ini(dir: &Path) -> Result<PathBuf, CommandError> {
    child(&child(dir, "ospanel_data")?, "addon.ini")
}

fn owner_file(file: &Path) -> Result<PathBuf, CommandError> {
    child(file.parent().ok_or_else(changed)?, OWNER_FILE)
}

fn write_metadata(file: &Path, content: &str) -> Result<(), CommandError> {
    let owner = owner_file(file)?;
    match fs::File::create_new(&owner) {
        Ok(_) => (),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && owner.is_file() => (),
        Err(error) => return Err(error.into()),
    }
    replace_package_metadata(file, content)
}

fn repair_metadata(dir: &Path) -> Result<(), CommandError> {
    let file = ini(dir)?;
    let content = match fs::read_to_string(&file) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let Some((_, body)) =
        content.split_once('\n').filter(|(line, _)| line.trim_end_matches('\r') == LEGACY_OWNER)
    else {
        return Ok(());
    };
    let main = ini_sections(body).into_iter().find(|(name, _)| name.eq_ignore_ascii_case("main"));
    let lookup = |key| main.as_ref().and_then(|(_, fields)| fields.get(key)).map(String::as_str);
    let defaults =
        license_metadata(lookup("version").unwrap_or_default(), lookup("architecture").unwrap_or_default());
    write_metadata(&file, &align_metadata(&add_metadata_defaults(body, "main", &defaults)))
}

fn runtime_present(dir: &Path) -> Result<bool, CommandError> {
    Ok(child(dir, "python.exe")?.is_file())
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PythonVersions {
    installed: Vec<String>,
    primary: Option<String>,
}

fn inventory(dir: &Path) -> Result<PythonVersions, CommandError> {
    let mut state = PythonVersions { installed: Vec::new(), primary: None };
    if !dir.try_exists()? {
        return Ok(state);
    }
    let file = ini(dir)?;
    let content = match fs::read_to_string(&file) {
        Ok(content) if content.lines().next() == Some(LEGACY_OWNER) || owner_file(&file)?.is_file() => {
            content
        }
        Ok(_) => return Err(CommandError::new("err.pythonConflict")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(CommandError::new("err.pythonConflict"));
        }
        Err(error) => return Err(error.into()),
    };
    let store = child(dir, VERSIONS)?;
    if store.try_exists()? {
        for entry in fs::read_dir(&store)? {
            let Ok(name) = entry?.file_name().into_string() else { continue };
            if python_version(&name).is_some()
                && child(&store, &name).and_then(|path| runtime_present(&path)).unwrap_or(false)
            {
                state.installed.push(name);
            }
        }
    }
    state.installed.sort_by_key(|name| std::cmp::Reverse(python_version(name)));
    state.primary = parse_package_metadata(&content).version.filter(|version| {
        state.installed.contains(version)
            && enabled_environment(&content)
                .and_then(|fields| fields.get("path").cloned())
                .is_some_and(|path| path.split(';').next() == Some(panel_bin(version).as_str()))
    });
    Ok(state)
}

pub(crate) fn configured(root: &Path) -> Result<bool, CommandError> {
    let dir = child(&child(root, "addons")?, "Python")?;
    Ok(inventory(&dir)?.primary.is_some())
}

#[cfg(windows)]
pub(crate) fn console_directory(root: &Path, version: &str) -> Result<PathBuf, CommandError> {
    let dir = child(&child(root, "addons")?, "Python")?;
    if python_version(version).is_none() || !inventory(&dir)?.installed.iter().any(|name| name == version) {
        return Err(crate::console_runtime::unavailable());
    }
    let version = child(&child(&dir, VERSIONS)?, version)?;
    let scripts = child(&version, "Scripts")?;
    if scripts.try_exists()? && !scripts.is_dir() {
        return Err(crate::console_runtime::unavailable());
    }
    Ok(version)
}

fn stage(parent: &Path) -> Result<tempfile::TempDir, CommandError> {
    Ok(tempfile::Builder::new().prefix(".osp-python-").tempdir_in(parent)?)
}

fn download(
    client: &Client,
    release: Release,
    stage: &Path,
    on_progress: &DownloadChannel,
) -> Result<PathBuf, CommandError> {
    let response = client.get(release.url).send().ok().and_then(success).ok_or_else(archive_error)?;
    let total = response.content_length();
    if total.is_some_and(|size| !(1..=MAX_ARCHIVE).contains(&size)) {
        return Err(archive_error());
    }
    let zip = stage.join("python.zip");
    let mut output = fs::File::create_new(&zip)?;
    let size = download_progress::transfer(response.take(MAX_ARCHIVE + 1), &mut output, total, on_progress)
        .map_err(|_| archive_error())?;
    drop(output);
    let mut hash = Sha256::new();
    if !(1..=MAX_ARCHIVE).contains(&size)
        || total.is_some_and(|total| total != size)
        || io::copy(&mut fs::File::open(&zip)?, &mut hash).is_err()
        || !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&release.sha256)
    {
        return Err(archive_error());
    }
    let unpacked = stage.join("runtime");
    extract_selected(&zip, &unpacked, 50_000, 800_000_000, |_| true).map_err(|_| archive_error())?;
    if !runtime_present(&unpacked)? {
        return Err(archive_error());
    }
    Ok(unpacked)
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PythonAction {
    Install,
    Update,
    Primary,
    Remove,
}

fn check_action(
    state: &PythonVersions,
    action: &PythonAction,
    target: &str,
    previous: Option<&str>,
) -> Result<bool, CommandError> {
    let number = python_version(target).ok_or_else(changed)?;
    let installed = state.installed.iter().any(|item| item == target);
    let is_primary = state.primary.as_deref() == Some(target);
    match action {
        PythonAction::Install if !installed => Ok(state.primary.is_none()),
        PythonAction::Update if !installed => {
            let previous = previous.filter(|old| state.installed.iter().any(|item| item == old));
            let old = previous.and_then(python_version).ok_or_else(changed)?;
            if old.1 != number.1 || old >= number {
                return Err(changed());
            }
            Ok(state.primary.as_deref() == previous)
        }
        PythonAction::Primary if installed && !is_primary => Ok(true),
        PythonAction::Remove if installed && !is_primary => Ok(false),
        _ => Err(changed()),
    }
}

fn setup(
    root: &Path,
    dir: &Path,
    scratch: &Path,
    runtime: &Path,
    target: &str,
    arch: &str,
) -> Result<(), CommandError> {
    let addon = ensure_dir(scratch, "Python")?;
    let store = ensure_dir(&addon, VERSIONS)?;
    fs::rename(runtime, child(&store, target)?)?;
    ensure_dir(&addon, "ospanel_data")?;
    write_metadata(&ini(&addon)?, &metadata(target, arch, unix_now()))?;
    with_panel_stopped(root, || {
        if dir.try_exists()? {
            return Err(changed());
        }
        fs::rename(addon, dir)?;
        Ok(())
    })
}

#[tauri::command]
pub(crate) async fn get_python_versions(custom_path: Option<String>) -> Result<PythonVersions, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = OPERATIONS.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let dir = child(&child(&root, "addons")?, "Python")?;
        repair_metadata(&dir)?;
        inventory(&dir)
    })
    .await
    .map_err(|_| changed())?
}

#[tauri::command]
pub(crate) async fn get_python_releases() -> Result<Vec<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(catalog(&client()?, architecture()?.1)?.into_values().rev().map(|item| item.version).collect())
    })
    .await
    .map_err(|_| catalog_error())?
}

#[tauri::command]
pub(crate) async fn change_python_version(
    custom_path: Option<String>,
    action: PythonAction,
    target: String,
    previous: Option<String>,
    primary: Option<String>,
    on_progress: DownloadChannel,
) -> Result<PythonVersions, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = OPERATIONS.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let addons = child(&root, "addons")?;
        let dir = child(&addons, "Python")?;
        let first_install = !dir.try_exists()?;
        let state = inventory(&dir)?;
        if state.primary != primary {
            return Err(changed());
        }
        let make_primary = check_action(&state, &action, &target, previous.as_deref())?;
        let (arch, release_arch) = architecture()?;
        match action {
            PythonAction::Install | PythonAction::Update => {
                let client = client()?;
                let release = catalog(&client, release_arch)?
                    .remove(&python_version(&target).ok_or_else(changed)?.1)
                    .filter(|release| release.version == target)
                    .ok_or_else(changed)?;
                let addons = ensure_dir(&root, "addons")?;
                let scratch = stage(&addons)?;
                let runtime = download(&client, release, scratch.path(), &on_progress)?;
                let dir = child(&addons, "Python")?;
                if first_install {
                    setup(&root, &dir, scratch.path(), &runtime, &target, arch)?;
                    return inventory(&dir);
                }
                if inventory(&dir)? != state {
                    return Err(changed());
                }
                let store = ensure_dir(&dir, VERSIONS)?;
                let path = child(&store, &target)?;
                if path.try_exists()? {
                    return Err(changed());
                }
                fs::rename(runtime, path)?;
            }
            PythonAction::Remove => {
                let scratch = stage(&addons)?;
                let path = child(&child(&dir, VERSIONS)?, &target)?;
                crate::console_runtime::protect_selection(
                    crate::console_runtime::ConsoleRuntimeId::Python,
                    &path,
                )?;
                fs::rename(path, scratch.path().join("removed"))?;
            }
            PythonAction::Primary => (),
        }
        if make_primary {
            let file = ini(&dir)?;
            with_panel_stopped(&root, || {
                let current = inventory(&dir)?;
                if current.primary != primary || !current.installed.contains(&target) {
                    return Err(changed());
                }
                write_metadata(&file, &metadata(&target, arch, unix_now()))
            })?;
        }
        inventory(&dir)
    })
    .await
    .map_err(|_| changed())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_only_verified_full_stable_archives_for_the_requested_architecture() {
        let entry = |version: &str, filename: &str, sha256: &str| IndexEntry {
            schema: 1,
            company: "PythonCore".into(),
            version: version.into(),
            url: format!("{BASE}{version}/{filename}"),
            hash: BTreeMap::from([("sha256".into(), sha256.into())]),
        };
        let hash = "a".repeat(64);
        let index = Index {
            next: None,
            versions: vec![
                entry("3.14.7", "python-3.14.7-amd64.zip", &hash),
                entry("3.14.8", "python-3.14.8-arm64.zip", &hash),
                entry("3.14.8", "python-3.14.8-embeddable-amd64.zip", &hash),
                entry("3.14.8", "python-3.14.8t-amd64.zip", &hash),
                entry("3.14.9", "python-3.14.9-amd64.zip", ""),
                entry("3.15.0rc1", "python-3.15.0rc1-amd64.zip", &hash),
            ],
        };
        assert_eq!(
            releases(index, "amd64").map(|(_, release)| release.version).collect::<Vec<_>>(),
            ["3.14.7"]
        );
    }

    #[test]
    fn offers_only_the_latest_windows_archive_of_each_supported_branch() {
        let cycles = serde_json::from_str(
            r#"{"3.10":{"status":"end-of-life"},"3.11":{"status":"security"},"3.14":{"status":"bugfix"},"3.15":{"status":"prerelease"}}"#,
        )
        .unwrap();
        let releases = ["3.10.11", "3.11.9", "3.14.9", "3.14.10", "3.15.0", "3.16.0"]
            .into_iter()
            .map(|value| {
                (
                    python_version(value).unwrap(),
                    Release { version: value.into(), url: String::new(), sha256: String::new() },
                )
            })
            .collect();
        let versions: Vec<_> =
            latest_supported(releases, &cycles).into_values().rev().map(|release| release.version).collect();
        assert_eq!(versions, ["3.14.10", "3.11.9"]);
    }

    #[test]
    fn reads_and_switches_the_default_from_panel_metadata() {
        let root = tempfile::tempdir().unwrap();
        let addon = root.path().join("Python");
        assert_eq!(inventory(&addon).unwrap(), PythonVersions { installed: vec![], primary: None });
        for tag in ["3.14.7", "3.14.10"] {
            let runtime = addon.join(VERSIONS).join(tag);
            fs::create_dir_all(&runtime).unwrap();
            fs::write(runtime.join("python.exe"), "").unwrap();
        }
        fs::create_dir_all(addon.join("ospanel_data")).unwrap();
        let ini = ini(&addon).unwrap();
        fs::write(&ini, "[main]\nenabled = on\n").unwrap();
        assert!(inventory(&addon).is_err());
        write_metadata(&ini, &metadata("3.14.7", "x64", 1)).unwrap();
        let state = inventory(&addon).unwrap();
        assert_eq!(state.installed, ["3.14.10", "3.14.7"]);
        assert_eq!(state.primary.as_deref(), Some("3.14.7"));
        write_metadata(&ini, &metadata("3.14.10", "x64", 2)).unwrap();
        assert_eq!(inventory(&addon).unwrap().primary.as_deref(), Some("3.14.10"));
        let content = fs::read_to_string(ini).unwrap();
        assert!(content.contains(r"{root_dir}\addons\{addon_name}\versions\3.14.10\Scripts;%PATH%"));
        assert_eq!(parse_package_metadata(&content).docs.russian.as_deref(), Some(DOCS_RU));
        assert!(content.starts_with("[main]\r\n\r\n"));
        assert!(content.lines().filter_map(|line| line.find('=')).all(|index| index == 25));
        let sections = ini_sections(&content);
        assert_eq!(sections[0].1["license"], "https://docs.python.org/3/license.html");
        assert_eq!(sections[0].1["license_type"], "PSF License Version 2");
        assert_eq!(sections[0].1["min_windows_ver"], "10.0.10240");
    }

    #[test]
    fn replaces_the_legacy_owner_comment_without_changing_settings() {
        let root = tempfile::tempdir().unwrap();
        let addon = root.path().join("Python");
        let runtime = addon.join(VERSIONS).join("3.11.9");
        fs::create_dir_all(&runtime).unwrap();
        fs::write(runtime.join("python.exe"), "").unwrap();
        fs::create_dir_all(addon.join("ospanel_data")).unwrap();
        let ini = ini(&addon).unwrap();
        let bin = panel_bin("3.11.9");
        let old = format!(
            "{LEGACY_OWNER}\r\n[main]\r\narchitecture = x64\r\nenabled = on\r\nversion = 3.11.9\r\n\
            [environment]\r\nPATH = {bin};%PATH%\r\nPYTHONUTF8 = 1\r\n"
        );
        fs::write(&ini, old).unwrap();
        let before = inventory(&addon).unwrap();
        repair_metadata(&addon).unwrap();
        assert_eq!(inventory(&addon).unwrap(), before);
        assert!(owner_file(&ini).unwrap().is_file());
        let content = fs::read_to_string(&ini).unwrap();
        assert!(!content.contains(LEGACY_OWNER));
        let sections = ini_sections(&content);
        assert_eq!(sections[0].1["min_windows_ver"], "6.3.9600");
        assert_eq!(sections[1].1["pythonutf8"], "1");
        repair_metadata(&addon).unwrap();
        assert_eq!(fs::read_to_string(&ini).unwrap(), content);
    }

    #[test]
    fn keeps_the_default_on_install_and_advances_it_only_on_an_update_of_that_version() {
        let state = PythonVersions {
            installed: vec!["3.14.7".into(), "3.13.8".into()],
            primary: Some("3.14.7".into()),
        };
        assert!(!check_action(&state, &PythonAction::Install, "3.15.1", None).unwrap());
        assert!(check_action(&state, &PythonAction::Update, "3.14.10", Some("3.14.7")).unwrap());
        assert!(!check_action(&state, &PythonAction::Update, "3.13.9", Some("3.13.8")).unwrap());
        assert!(check_action(&state, &PythonAction::Update, "3.15.0", Some("3.14.7")).is_err());
        assert!(check_action(&state, &PythonAction::Update, "3.14.6", Some("3.14.7")).is_err());
        assert!(check_action(&state, &PythonAction::Remove, "3.14.7", None).is_err());
        assert!(check_action(&state, &PythonAction::Install, "../3.14.8", None).is_err());
    }
}

#[tauri::command]
pub(crate) fn open_python_terminal(custom_path: Option<String>) -> Result<(), CommandError> {
    let _guard = OPERATIONS.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let dir = child(&child(&root, "addons")?, "Python")?;
    inventory(&dir)?.primary.ok_or_else(changed)?;
    open_addon_console(&root, "Python", &[])
}
