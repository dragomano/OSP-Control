//! Rustup and its toolchains in an OSP Control-owned add-on directory.

use std::{
    collections::BTreeMap,
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    addon_environment,
    composer_installer::ensure_dir,
    download_progress::{self, DownloadChannel},
    error::{CommandError, command_failed, spawn_failed},
    module_actions::open_addon_console,
    paths::{explorer_open, external_path, hidden_command, resolve_installation, unix_now},
    php_releases::version,
    project_workspace::child,
    update_files::{replace_package_metadata, write_package_metadata},
};

const DIRECTORY: &str = "Rust";
const INSTALLER: &str = "rustup-init.exe";
const DOWNLOADS: &str = "https://static.rust-lang.org/rustup/dist";
const PORTABLE_BIN: &str = r"{root_dir}\addons\{addon_name}\cargo\bin";
const PANEL_LICENSE: &str = concat!(
    "license = https://rust-lang.org/policies/licenses/\r\n",
    "license_type = MIT OR Apache-2.0\r\n",
    "min_windows_ver = 10.0.10240\r\n",
);
const ACTIVATE: &str = concat!(
    "@echo off\r\n",
    "set \"RUSTUP_HOME=%~dp0rustup\"\r\n",
    "set \"CARGO_HOME=%~dp0cargo\"\r\n",
    "set \"RUSTUP_TOOLCHAIN=\"\r\n",
    "set \"PATH=%CARGO_HOME%\\bin;%PATH%\"\r\n",
);
pub(crate) static OPERATIONS: Mutex<()> = Mutex::new(());

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RustAction {
    Bootstrap,
    Install,
    Primary,
    Remove,
    Update,
    UpdateSystem,
    PrimarySystem,
    ClearSystemPrimary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SystemRust {
    version: String,
    can_update: bool,
    can_make_primary: bool,
}

struct SystemToolchain {
    version: String,
    bin: PathBuf,
    rustup: Option<PathBuf>,
    cargo_home: PathBuf,
    rustup_home: PathBuf,
}

impl SystemToolchain {
    fn environment(&self) -> Result<[(&'static str, String); 2], CommandError> {
        addon_environment::path_value(&self.bin)?;
        Ok([
            ("CARGO_HOME", addon_environment::path_value(&self.cargo_home)?),
            ("RUSTUP_HOME", addon_environment::path_value(&self.rustup_home)?),
        ])
    }

    fn configure(&self, command: &mut Command) -> Result<(), CommandError> {
        let path = env::var_os("PATH").unwrap_or_default();
        let path = env::join_paths(std::iter::once(external_path(&self.bin)).chain(env::split_paths(&path)))
            .map_err(|_| operation_error())?;
        command
            .env("PATH", path)
            .env("CARGO_HOME", external_path(&self.cargo_home))
            .env("RUSTUP_HOME", external_path(&self.rustup_home))
            .env_remove("RUSTUP_TOOLCHAIN");
        Ok(())
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RustAddon {
    ready: bool,
    installed: Vec<String>,
    toolchain_versions: BTreeMap<String, String>,
    primary: Option<String>,
    build_tools: bool,
    system: Option<SystemRust>,
    system_primary: bool,
}

fn operation_error() -> CommandError {
    CommandError::new("err.rustOperation")
}

fn download_error() -> CommandError {
    CommandError::new("err.rustDownload")
}

fn toolchain_error() -> CommandError {
    CommandError::new("err.rustToolchain")
}

fn host() -> Result<&'static str, CommandError> {
    match (env::consts::OS, env::consts::ARCH) {
        ("windows", "x86_64") => Ok("x86_64-pc-windows-msvc"),
        ("windows", "x86") => Ok("i686-pc-windows-msvc"),
        ("windows", "aarch64") => Ok("aarch64-pc-windows-msvc"),
        _ => Err(CommandError::new("err.desktopOnly")),
    }
}

fn addon_directory(custom_path: Option<&str>, create: bool) -> Result<PathBuf, CommandError> {
    let root = fs::canonicalize(resolve_installation(custom_path)?)?;
    if create {
        return ensure_dir(&ensure_dir(&root, "addons")?, DIRECTORY);
    }
    child(&child(&root, "addons")?, DIRECTORY)
}

impl RustAddon {
    fn read(store: &Path) -> Result<Self, CommandError> {
        let system_primary = system_primary(store);
        let mut state = if let Some(exe) = rustup(store)? {
            let output = run(&exe, store, &["toolchain", "list"])?;
            repair_console_metadata(store)?;
            parse_list(&output)
        } else {
            if system_primary {
                repair_console_metadata(store)?;
            }
            Self::default()
        };
        state.toolchain_versions = state
            .installed
            .iter()
            .filter_map(|name| compiler_release(store, name).ok().map(|release| (name.clone(), release)))
            .collect();
        state.build_tools = build_tools_present(host()?);
        state.system_primary = system_primary;
        state.system = system_rust(store).map(|toolchain| SystemRust {
            can_make_primary: toolchain.environment().is_ok(),
            can_update: toolchain.rustup.is_some(),
            version: toolchain.version,
        });
        Ok(state)
    }
}

fn rustup(store: &Path) -> Result<Option<PathBuf>, CommandError> {
    let bin = child(&child(store, "cargo")?, "bin")?;
    let exe = child(&bin, "rustup.exe")?;
    // An interrupted installer can leave rustup.exe behind before creating its proxies.
    if !exe.is_file() {
        return Ok(None);
    }
    for proxy in ["cargo.exe", "rustc.exe"] {
        match fs::canonicalize(bin.join(proxy)) {
            Ok(path) if path.starts_with(&bin) && path.is_file() => (),
            Ok(_) => return Err(CommandError::new("err.accessDenied")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(Some(exe))
}

fn configure(command: &mut Command, store: &Path) -> Result<(), CommandError> {
    let cargo = external_path(&child(store, "cargo")?);
    let rustup = external_path(&child(store, "rustup")?);
    let path = env::var_os("PATH").unwrap_or_default();
    let path = env::join_paths(std::iter::once(cargo.join("bin")).chain(env::split_paths(&path)))
        .map_err(|_| operation_error())?;
    command
        .current_dir(external_path(store))
        .env("PATH", path)
        .env("CARGO_HOME", cargo)
        .env("RUSTUP_HOME", rustup)
        .env_remove("RUSTUP_TOOLCHAIN");
    Ok(())
}

fn portable_command(exe: &Path, store: &Path) -> Result<Command, CommandError> {
    let mut command = hidden_command(external_path(exe));
    configure(&mut command, store)?;
    command
        .env_remove("RUSTUP_DIST_SERVER")
        .env_remove("RUSTUP_UPDATE_ROOT")
        .env_remove("RUSTUP_OVERRIDE_HOST_TUPLE");
    Ok(command)
}

fn run(exe: &Path, store: &Path, args: &[&str]) -> Result<String, CommandError> {
    execute(&mut portable_command(exe, store)?, args)
}

fn execute(command: &mut Command, args: &[&str]) -> Result<String, CommandError> {
    let output = invoke_rust(command, args)?;
    if !output.status.success() {
        return Err(command_failed("err.rustCommand", &output));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn invoke_rust(command: &mut Command, args: &[&str]) -> Result<Output, CommandError> {
    command
        .args(args)
        .env("RUSTUP_AUTO_INSTALL", "0")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .output()
        .map_err(spawn_failed)
}

fn local_executable(bin: &Path, name: &str) -> Option<PathBuf> {
    let path = bin.join(name);
    let resolved = fs::canonicalize(&path).ok()?;
    // Rustup proxies may be symlinks. Keep the original executable name for dispatch.
    (resolved.starts_with(bin) && resolved.is_file()).then_some(path)
}

fn system_rust(store: &Path) -> Option<SystemToolchain> {
    let addons = store.parent()?;
    let path = env::var_os("PATH").unwrap_or_default();
    let profile = fs::canonicalize(env::var_os("USERPROFILE")?).ok()?;
    let external_home = |key, default| {
        let inherited = env::var_os(key)
            .and_then(|home| fs::canonicalize(home).ok())
            .filter(|home| !home.starts_with(addons));
        #[cfg(windows)]
        let inherited = inherited.or_else(|| {
            crate::console_runtime::previous_rust_home(key)
                .and_then(|home| fs::canonicalize(home).ok())
                .filter(|home| !home.starts_with(addons))
        });
        inherited.unwrap_or_else(|| profile.join(default))
    };
    let default_cargo = external_home("CARGO_HOME", ".cargo");
    let rustup_home = external_home("RUSTUP_HOME", ".rustup");
    [default_cargo.clone(), profile.join(".cargo")]
        .into_iter()
        .map(|cargo| cargo.join("bin"))
        .chain(env::split_paths(&path))
        .filter(|directory| directory.is_absolute())
        .filter_map(|directory| fs::canonicalize(directory).ok())
        .filter(|bin| !bin.starts_with(addons))
        .find_map(|bin| {
            let compiler = local_executable(&bin, "rustc.exe")?;
            local_executable(&bin, "cargo.exe")?;
            let rustup = (bin.file_name()?.eq_ignore_ascii_case("bin"))
                .then(|| local_executable(&bin, "rustup.exe"))
                .flatten();
            let cargo_home = rustup
                .as_ref()
                .and_then(|_| bin.parent())
                .map(Path::to_path_buf)
                .unwrap_or_else(|| default_cargo.clone());
            let mut toolchain = SystemToolchain {
                version: String::new(),
                bin,
                rustup,
                cargo_home,
                rustup_home: rustup_home.clone(),
            };
            let mut command = hidden_command(external_path(&compiler));
            command.current_dir(external_path(compiler.parent()?));
            toolchain.configure(&mut command).ok()?;
            let output = execute(&mut command, &["--version"]).ok()?;
            let release = output.strip_prefix("rustc ")?.split_whitespace().next()?;
            version(release.split('-').next()?)?;
            toolchain.version = release.into();
            Some(toolchain)
        })
}

fn update_system_rust(store: &Path) -> Result<(), CommandError> {
    let unavailable = || CommandError::new("err.rustSystemUnavailable");
    let toolchain = system_rust(store).ok_or_else(unavailable)?;
    let exe = toolchain.rustup.as_ref().ok_or_else(unavailable)?;
    let mut command = hidden_command(external_path(exe));
    command.current_dir(external_path(exe.parent().ok_or_else(unavailable)?));
    toolchain.configure(&mut command)?;
    execute(&mut command, &["update"])?;
    Ok(())
}

fn channel(value: &str) -> bool {
    matches!(value, "stable" | "beta" | "nightly") || version(value).is_some()
}

fn qualified(value: &str) -> bool {
    ["-x86_64-pc-windows-msvc", "-i686-pc-windows-msvc", "-aarch64-pc-windows-msvc"]
        .iter()
        .any(|suffix| value.strip_suffix(suffix).is_some_and(channel))
}

fn toolchain_bin(store: &Path, name: &str) -> Result<PathBuf, CommandError> {
    if !qualified(name) {
        return Err(toolchain_error());
    }
    let toolchains = child(&child(store, "rustup")?, "toolchains")?;
    child(&child(&toolchains, name)?, "bin")
}

#[cfg(windows)]
pub(crate) fn console_directories(root: &Path, name: &str) -> Result<[PathBuf; 3], CommandError> {
    let store = child(&child(root, "addons")?, DIRECTORY)?;
    let bin = toolchain_bin(&store, name)?;
    if rustup(&store)?.is_none()
        || !child(&bin, "rustc.exe")?.is_file()
        || !child(&bin, "cargo.exe")?.is_file()
    {
        return Err(crate::console_runtime::unavailable());
    }
    let cargo = child(&store, "cargo")?;
    let home = child(&store, "rustup")?;
    Ok([child(&cargo, "bin")?, home, cargo])
}

fn parse_list(output: &str) -> RustAddon {
    let mut state = RustAddon { ready: true, ..RustAddon::default() };
    for (name, flags) in output.lines().map(|line| line.trim().split_once(' ').unwrap_or((line.trim(), ""))) {
        if qualified(name) {
            state.installed.push(name.into());
            if matches!(flags.trim(), "(default)" | "(active, default)" | "(default, active)") {
                state.primary = Some(name.into());
            }
        }
    }
    state
}

fn build_tools_present(host: &str) -> bool {
    let Some(program_files) = env::var_os("ProgramFiles(x86)").or_else(|| env::var_os("ProgramFiles")) else {
        return false;
    };
    let program_files = PathBuf::from(program_files);
    let (component, arch) = match host {
        "aarch64-pc-windows-msvc" => ("Microsoft.VisualStudio.Component.VC.Tools.ARM64", "arm64"),
        "i686-pc-windows-msvc" => ("Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "x86"),
        _ => ("Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "x64"),
    };
    let vswhere = program_files.join(r"Microsoft Visual Studio\Installer\vswhere.exe");
    if !vswhere.is_file()
        || !hidden_command(vswhere)
            .args(["-products", "*", "-prerelease", "-requires", component, "-property", "installationPath"])
            .output()
            .is_ok_and(|output| {
                output.status.success() && output.stdout.iter().any(|b| !b.is_ascii_whitespace())
            })
    {
        return false;
    }
    let sdk = env::var_os("WindowsSdkDir")
        .map(PathBuf::from)
        .unwrap_or_else(|| program_files.join(r"Windows Kits\10"));
    fs::read_dir(sdk.join("Lib")).into_iter().flatten().flatten().any(|entry| {
        let path = entry.path();
        path.join("um").join(arch).join("kernel32.lib").is_file()
            && path.join("ucrt").join(arch).join("ucrt.lib").is_file()
    })
}

struct InstallerStage(PathBuf);

impl Drop for InstallerStage {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join(INSTALLER));
        let _ = fs::remove_dir(&self.0);
    }
}

fn fetch(
    client: &reqwest::blocking::Client,
    url: &str,
    limit: u64,
    on_progress: Option<&DownloadChannel>,
) -> Result<Vec<u8>, CommandError> {
    let response = client.get(url).send().map_err(|_| download_error())?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(download_error());
    }
    let mut data = Vec::new();
    if let Some(channel) = on_progress {
        let total = response.content_length().filter(|size| *size <= limit);
        download_progress::transfer(response.take(limit + 1), &mut data, total, channel)
    } else {
        response.take(limit + 1).read_to_end(&mut data).map(|size| size as u64)
    }
    .map_err(|_| download_error())?;
    if data.is_empty() || data.len() as u64 > limit {
        return Err(download_error());
    }
    Ok(data)
}

fn activate_script(store: &Path) -> Result<(), CommandError> {
    let script = child(store, "env.bat")?;
    match fs::File::create_new(script) {
        Ok(mut file) => file.write_all(ACTIVATE.as_bytes())?,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

fn package_metadata(architecture: &str, version: &str, timestamp: u64, enabled: &str) -> String {
    addon_environment::align_metadata(&format!(
        "[main]\r\n\r\narchitecture = {architecture}\r\ncategory = Rust\r\nenabled = {enabled}\r\n\
         {PANEL_LICENSE}timestamp = {timestamp}\r\nversion = {version}\r\n\r\n{}\r\n[addon_env.bat]\r\n\r\n{}",
        concat!(
            "[docs]\r\n\r\n",
            "English = https://doc.rust-lang.org/book/\r\n",
            "Russian = https://doc.rust-lang.ru/book/\r\n\r\n",
            "[environment]\r\n\r\n",
            "RUSTUP_HOME = {root_dir}\\addons\\{addon_name}\\rustup\r\n",
            "CARGO_HOME = {root_dir}\\addons\\{addon_name}\\cargo\r\n",
            "RUSTUP_TOOLCHAIN =\r\n",
            "PATH = {root_dir}\\addons\\{addon_name}\\cargo\\bin;%PATH%\r\n",
        ),
        addon_environment::PANEL_CONSOLE,
    ))
}

fn architecture(host: &str) -> &'static str {
    match host {
        "aarch64-pc-windows-msvc" => "arm64",
        "i686-pc-windows-msvc" => "x86",
        _ => "x64",
    }
}

fn addon_ini(store: &Path) -> Result<PathBuf, CommandError> {
    child(&child(store, "ospanel_data")?, "addon.ini")
}

fn has_toolchain(home: &Path) -> Result<bool, CommandError> {
    let toolchains = child(home, "toolchains")?;
    if !toolchains.is_dir() {
        return Ok(false);
    }
    for entry in fs::read_dir(&toolchains)? {
        let name = entry?.file_name();
        let Some(name) = name.to_str().filter(|name| qualified(name)) else { continue };
        let bin = child(&child(&toolchains, name)?, "bin")?;
        if ["cargo.exe", "rustc.exe"].iter().all(|name| local_executable(&bin, name).is_some()) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn configured(root: &Path) -> Result<bool, CommandError> {
    let store = child(&child(root, "addons")?, DIRECTORY)?;
    let content = fs::read_to_string(addon_ini(&store)?)?;
    let Some(fields) = addon_environment::enabled_environment(&content) else { return Ok(false) };
    if addon_environment::is_system(&content) {
        let Some(bin) = addon_environment::system_bin(&fields) else { return Ok(false) };
        if ["cargo.exe", "rustc.exe"].iter().any(|name| local_executable(&bin, name).is_none()) {
            return Ok(false);
        }
        if local_executable(&bin, "rustup.exe").is_none() {
            return Ok(true);
        }
        let Some(home) = fields.get("rustup_home").map(fs::canonicalize).transpose()? else {
            return Ok(false);
        };
        return has_toolchain(&home);
    }
    Ok(rustup(&store)?.is_some() && has_toolchain(&child(&store, "rustup")?)?)
}

fn system_primary(store: &Path) -> bool {
    addon_ini(store)
        .ok()
        .and_then(|ini| fs::read_to_string(ini).ok())
        .is_some_and(|content| addon_environment::is_system(&content))
}

fn change_system_primary(
    store: &Path,
    host: &str,
    action: &RustAction,
    expected: Option<&str>,
) -> Result<(), CommandError> {
    let _mutation = crate::module_updates::mutation()?;
    let root = store.parent().and_then(Path::parent).ok_or_else(operation_error)?;
    if matches!(action, RustAction::ClearSystemPrimary) {
        return crate::addons::with_panel_stopped(root, || {
            addon_environment::use_portable(&addon_ini(store)?, rustup(store)?.is_some())
        });
    }
    let toolchain = system_rust(store)
        .filter(|toolchain| Some(toolchain.version.as_str()) == expected)
        .ok_or_else(|| CommandError::new("err.rustSystemUnavailable"))?;
    let homes = toolchain.environment()?;
    let values = [(homes[0].0, homes[0].1.as_str()), (homes[1].0, homes[1].1.as_str())];
    let version = toolchain.version.split('-').next().ok_or_else(operation_error)?;
    let fallback = format!(
        "{}{}",
        addon_environment::SYSTEM_ONLY,
        package_metadata(architecture(host), version, unix_now(), "off"),
    );
    crate::addons::with_panel_stopped(root, || {
        let addons = ensure_dir(root, "addons")?;
        let store = ensure_dir(&addons, DIRECTORY)?;
        let ini = child(&ensure_dir(&store, "ospanel_data")?, "addon.ini")?;
        addon_environment::use_system(&ini, &fallback, &toolchain.bin, PORTABLE_BIN, &values)
    })
}

fn console_metadata(content: &str) -> String {
    let main = format!("category = Rust\r\nenabled = on\r\n{PANEL_LICENSE}");
    let updated = addon_environment::add_metadata_defaults(content, "main", &main);
    let updated = addon_environment::add_metadata_defaults(&updated, "environment", "RUSTUP_TOOLCHAIN =\r\n");
    let updated =
        addon_environment::add_metadata_defaults(&updated, "addon_env.bat", addon_environment::PANEL_CONSOLE);
    addon_environment::align_metadata(&updated)
}

fn repair_console_metadata(store: &Path) -> Result<(), CommandError> {
    let ini = addon_ini(store)?;
    if !ini.try_exists()? {
        return Ok(());
    }
    let content = fs::read_to_string(&ini)?;
    let updated = console_metadata(&content);
    if updated != content {
        replace_package_metadata(&ini, &updated)?;
    }
    Ok(())
}

fn compiler_release(store: &Path, name: &str) -> Result<String, CommandError> {
    let compiler = child(&toolchain_bin(store, name)?, "rustc.exe")?;
    let actual = run(&compiler, store, &["--version"])?;
    actual
        .strip_prefix("rustc ")
        .and_then(|value| value.split_whitespace().next())
        .filter(|release| release.split('-').next().and_then(version).is_some())
        .map(str::to_owned)
        .ok_or_else(operation_error)
}

fn save_metadata(store: &Path, state: &RustAddon, host: &str) -> Result<(), CommandError> {
    let Some(primary) = &state.primary else { return Ok(()) };
    let release = state.toolchain_versions.get(primary).ok_or_else(operation_error)?;
    let number =
        release.split('-').next().filter(|value| version(value).is_some()).ok_or_else(operation_error)?;
    let data = ensure_dir(store, "ospanel_data")?;
    let ini = child(&data, "addon.ini")?;
    let timestamp = unix_now();
    if ini.try_exists()? {
        return write_package_metadata(&ini, number, timestamp);
    }
    let arch = architecture(host);
    fs::File::create_new(&ini)?.write_all(package_metadata(arch, number, timestamp, "on").as_bytes())?;
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct RustRelease {
    version: String,
    update: bool,
}

fn rust_releases(stdout: &str) -> BTreeMap<String, RustRelease> {
    stdout
        .lines()
        .filter_map(|line| {
            let (name, report) = line.trim().split_once(" - ")?;
            if !qualified(name) {
                return None;
            }
            let (status, versions) = report.split_once(':')?;
            let status = status.trim();
            let (update, release) = if status.eq_ignore_ascii_case("update available") {
                (true, versions.split_once("->")?.1)
            } else if status.eq_ignore_ascii_case("up to date") {
                (false, versions)
            } else {
                return None;
            };
            let number = release.split_whitespace().next()?;
            version(number.split('-').next()?)?;
            Some((name.to_owned(), RustRelease { version: number.to_owned(), update }))
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn get_rust_releases(
    custom_path: Option<String>,
) -> Result<BTreeMap<String, RustRelease>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = addon_directory(custom_path.as_deref(), false)?;
        let Some(exe) = rustup(&store)? else {
            return Ok(BTreeMap::new());
        };
        let mut command = portable_command(&exe, &store)?;
        command
            .env("RUSTUP_TERM_COLOR", "never")
            .env("RUSTUP_TERM_PROGRESS_WHEN", "never")
            .env("RUSTUP_DOWNLOAD_TIMEOUT", "15");
        let output = invoke_rust(&mut command, &["check", "--no-self-update"])?;
        if !output.status.success() && output.status.code() != Some(100) {
            return Err(CommandError::new("err.rustCatalog"));
        }
        Ok(rust_releases(&String::from_utf8_lossy(&output.stdout)))
    })
    .await
    .map_err(|_| CommandError::new("err.rustCatalog"))?
}

fn bootstrap(store: &Path, on_progress: &DownloadChannel) -> Result<(), CommandError> {
    let host = host()?;
    let client = reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(90))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("OSP-Control")
        .build()
        .map_err(|_| download_error())?;
    let url = format!("{DOWNLOADS}/{host}/{INSTALLER}");
    let checksum = fetch(&client, &format!("{url}.sha256"), 1024, None)?;
    let hash = std::str::from_utf8(&checksum)
        .ok()
        .and_then(|text| text.split_whitespace().next())
        .ok_or_else(download_error)?;
    let data = fetch(&client, &url, 32 * 1024 * 1024, Some(on_progress))?;
    if !format!("{:x}", Sha256::digest(&data)).eq_ignore_ascii_case(hash) {
        return Err(download_error());
    }

    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let path = store.join(format!(".installer-{}-{nonce}", std::process::id()));
    fs::create_dir(&path)?;
    let stage = InstallerStage(path);
    let exe = stage.0.join(INSTALLER);
    fs::File::create_new(&exe)?.write_all(&data)?;
    run(
        &exe,
        store,
        &[
            "-y",
            "--no-modify-path",
            "--profile",
            "minimal",
            "--default-host",
            host,
            "--default-toolchain",
            "stable",
        ],
    )?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn get_rust_addon(custom_path: Option<String>) -> Result<RustAddon, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = OPERATIONS.lock().map_err(|_| operation_error())?;
        RustAddon::read(&addon_directory(custom_path.as_deref(), false)?)
    })
    .await
    .map_err(|_| operation_error())?
}

#[tauri::command]
pub(crate) async fn change_rust_addon(
    action: RustAction,
    toolchain: Option<String>,
    custom_path: Option<String>,
    on_progress: DownloadChannel,
) -> Result<RustAddon, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = host()?;
        let _guard = OPERATIONS.lock().map_err(|_| operation_error())?;
        let store = addon_directory(custom_path.as_deref(), matches!(action, RustAction::Bootstrap))?;
        if matches!(action, RustAction::PrimarySystem | RustAction::ClearSystemPrimary) {
            change_system_primary(&store, host, &action, toolchain.as_deref())?;
            return RustAddon::read(&store);
        }
        if matches!(action, RustAction::UpdateSystem) {
            update_system_rust(&store)?;
            return RustAddon::read(&store);
        }
        let state = RustAddon::read(&store)?;
        if !state.ready {
            if !matches!(action, RustAction::Bootstrap) {
                return Err(toolchain_error());
            }
            activate_script(&store)?;
            bootstrap(&store, &on_progress)?;
            let state = RustAddon::read(&store)?;
            if state.primary.is_none() {
                return Err(operation_error());
            }
            save_metadata(&store, &state, host)?;
            if !state.system_primary {
                addon_environment::use_portable(&addon_ini(&store)?, true)?;
            }
            return Ok(state);
        }

        let exe = rustup(&store)?.ok_or_else(toolchain_error)?;
        let name = toolchain.as_deref().unwrap_or_default();
        let installed = state.installed.iter().any(|value| value == name);
        match action {
            RustAction::Install if channel(name) => {
                let name = format!("{name}-{host}");
                run(&exe, &store, &["toolchain", "install", "--no-self-update", "--no-update", &name])?;
            }
            RustAction::Primary if installed => {
                if state.system_primary {
                    let _mutation = crate::module_updates::mutation()?;
                    let root = store.parent().and_then(Path::parent).ok_or_else(operation_error)?;
                    crate::addons::with_panel_stopped(root, || {
                        run(&exe, &store, &["default", name])?;
                        addon_environment::use_portable(&addon_ini(&store)?, true)
                    })?;
                } else {
                    run(&exe, &store, &["default", name])?;
                }
            }
            RustAction::Remove if installed && state.primary.as_deref() != Some(name) => {
                #[cfg(windows)]
                crate::console_runtime::protect_rust_selection(&store, name, &toolchain_bin(&store, name)?)?;
                run(&exe, &store, &["toolchain", "uninstall", name])?;
            }
            RustAction::Update => {
                run(&exe, &store, &["update"])?;
            }
            _ => return Err(toolchain_error()),
        }
        let state = RustAddon::read(&store)?;
        save_metadata(&store, &state, host)?;
        Ok(state)
    })
    .await
    .map_err(|_| operation_error())?
}

#[tauri::command]
pub(crate) fn open_rust_addon(terminal: bool, custom_path: Option<String>) -> Result<(), CommandError> {
    let store = addon_directory(custom_path.as_deref(), false)?;
    if terminal {
        let _guard = OPERATIONS.try_lock().map_err(|_| CommandError::new("err.updateBusy"))?;
        let root = store.parent().and_then(Path::parent).ok_or_else(operation_error)?;
        if !configured(root)? {
            return Err(if system_primary(&store) {
                CommandError::new("err.rustSystemUnavailable")
            } else {
                toolchain_error()
            });
        }
        return open_addon_console(root, DIRECTORY, &["RUSTUP_TOOLCHAIN"]);
    }
    if !system_primary(&store) && rustup(&store)?.is_none() {
        return Err(toolchain_error());
    }
    explorer_open(&external_path(&store))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_supported_channel_or_release_arguments() {
        for valid in ["stable", "beta", "nightly", "1.75.0"] {
            assert!(channel(valid));
        }
        for invalid in ["", "--force", "stable --force", "../stable", "nightly-2025-01-12", "1.75"] {
            assert!(!channel(invalid));
        }
    }

    #[test]
    fn reads_default_independently_of_the_active_toolchain() {
        let state = parse_list(concat!(
            "nightly-x86_64-pc-windows-msvc (active)\r\n",
            "stable-x86_64-pc-windows-msvc (default)\r\n",
            "custom\r\n",
        ));
        assert_eq!(state.installed.len(), 2);
        assert_eq!(state.primary.as_deref(), Some("stable-x86_64-pc-windows-msvc"));
        let state = parse_list("stable-aarch64-pc-windows-msvc (active, default)\n");
        assert_eq!(state.primary.as_deref(), Some("stable-aarch64-pc-windows-msvc"));
        assert!(parse_list("no installed toolchains").installed.is_empty());
    }

    #[test]
    fn reads_tracking_channel_versions_from_rustup_check() {
        let stable = "stable-x86_64-pc-windows-msvc";
        let nightly = "nightly-x86_64-pc-windows-msvc";
        let releases = rust_releases(concat!(
            "stable-x86_64-pc-windows-msvc - up to date: 1.96.0 (abcdef0 2026-05-28)\r\n",
            "nightly-x86_64-pc-windows-msvc - update available: 1.97.0-nightly (abcdef0 2026-05-29) ",
            "-> 1.97.0-nightly (abcdef1 2026-05-30)\r\n",
            "rustup - update available: 1.28.0 -> 1.29.0\r\n",
        ));
        assert_eq!(releases.len(), 2);
        assert_eq!(releases[stable].version, "1.96.0");
        assert!(!releases[stable].update);
        assert_eq!(releases[nightly].version, "1.97.0-nightly");
        assert!(releases[nightly].update);
    }

    #[test]
    fn package_metadata_uses_the_addon_schema_and_relative_environment() {
        let ini = package_metadata("x64", "1.75.0", 1, "on");
        let metadata = crate::offline::parse_package_metadata(&ini);
        assert_eq!(metadata.version.as_deref(), Some("1.75.0"));
        assert_eq!(metadata.docs.english.as_deref(), Some("https://doc.rust-lang.org/book/"));
        assert_eq!(metadata.docs.russian.as_deref(), Some("https://doc.rust-lang.ru/book/"));
        let sections = crate::offline::ini_sections(&ini);
        assert_eq!(sections[0].1["category"], "Rust");
        assert_eq!(sections[0].1["enabled"], "on");
        assert_eq!(sections[0].1["license"], "https://rust-lang.org/policies/licenses/");
        assert_eq!(sections[0].1["license_type"], "MIT OR Apache-2.0");
        assert_eq!(sections[0].1["min_windows_ver"], "10.0.10240");
        assert!(ini.lines().filter_map(|line| line.find('=')).all(|index| index == 25));
        assert_eq!(sections.last().unwrap().0, "addon_env.bat");
        let console = &sections.last().unwrap().1;
        assert_eq!(console["enabled"], "on");
        assert_eq!(console["destination"], r"{root_dir}\data\cli\env_{addon_name}.bat");
        assert_eq!(console["source_dir"], r"{root_dir}\system\templates");
        let (_, environment) = sections.iter().find(|(section, _)| section == "environment").unwrap();
        assert_eq!(environment["path"], r"{root_dir}\addons\{addon_name}\cargo\bin;%PATH%");
    }

    #[test]
    fn repairs_existing_metadata_without_rewriting_links_or_explicit_settings() {
        let old = concat!(
            "\u{feff}[MAIN]\r\n",
            "category = Compilers\r\n",
            "version = 1.75.0\r\n",
            "[docs]\r\n",
            "English = https://addon.example/manual/\r\n",
            "[addon_env.bat]\r\n",
            "enabled = off\r\n",
        );
        let repaired = console_metadata(old);
        assert!(repaired.starts_with("\u{feff}[MAIN]\r\n"));
        let sections = crate::offline::ini_sections(&repaired);
        assert_eq!(sections[0].1["category"], "Compilers");
        assert_eq!(sections[0].1["enabled"], "on");
        assert_eq!(sections[0].1["license_type"], "MIT OR Apache-2.0");
        assert_eq!(sections[1].1["english"], "https://addon.example/manual/");
        assert_eq!(sections[2].1["destination"], r"{root_dir}\data\cli\env_{addon_name}.bat");
        assert_eq!(sections[2].1["enabled"], "off");
        assert_eq!(console_metadata(&repaired), repaired);
        let disabled = repaired.replace("= on", "= off");
        assert_eq!(console_metadata(&disabled), disabled);
    }
}
