//! Discover Windows runtimes outside OSPanel and update them through their own installers.

use std::{
    collections::HashSet,
    env, fs, io,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    download_progress::{self, DownloadChannel},
    error::{CommandError, command_failed, spawn_failed},
    paths::{external_path, hidden_command, resolve_installation},
    php_releases::version,
    project_workspace::child,
};

const MAX_INSTALLER: u64 = 256_000_000;
pub(crate) const SYSTEM_NODE_ENGINE: &str = "Node-system";
static UPDATE: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Runtime {
    Go,
    Node,
}

impl Runtime {
    fn binary(self) -> &'static str {
        match self {
            Self::Go => "go.exe",
            Self::Node => "node.exe",
        }
    }

    pub(super) fn read_version(self, exe: &Path) -> Option<String> {
        let mut command = hidden_command(external_path(exe));
        command.current_dir(external_path(exe.parent()?)).stdin(Stdio::null());
        match self {
            Self::Go => {
                command.arg("version").env("GOTOOLCHAIN", "local").env("GOENV", "off").env_remove("GOROOT")
            }
            Self::Node => command.arg("--version").env_remove("NODE_OPTIONS"),
        };
        let output = command.output().ok()?;
        if !output.status.success() {
            return None;
        }
        self.parse_version(std::str::from_utf8(&output.stdout).ok()?)
    }

    fn parse_version(self, stdout: &str) -> Option<String> {
        let raw = match self {
            Self::Go => stdout.trim().strip_prefix("go version go")?.split_whitespace().next()?,
            Self::Node => stdout.trim().strip_prefix('v')?,
        };
        let (major, minor, patch) = version(raw).or_else(|| match self {
            Self::Go => version(&format!("{raw}.0")),
            Self::Node => None,
        })?;
        Some(format!("{major}.{minor}.{patch}"))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UpdateMethod {
    Msi,
    Nvm,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemRuntime {
    version: String,
    updater: Option<UpdateMethod>,
    herd: bool,
    can_make_primary: bool,
    primary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    herd_active_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    herd_primary_version: Option<String>,
}

#[derive(Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UpdateResult {
    Current,
    Updated,
    RestartRequired,
}

struct Installed {
    exe: PathBuf,
    version: String,
    provider: Option<Provider>,
}

enum Provider {
    Msi(Architecture),
    Nvm(Nvm),
    Herd(HerdSelection),
}

struct HerdSelection {
    active: Option<String>,
    primary: Option<String>,
}

impl Installed {
    fn is_herd(&self) -> bool {
        matches!(self.provider, Some(Provider::Herd(_)))
    }

    fn primary_version(&self, primary: Option<&Path>) -> Option<&str> {
        if primary == self.exe.parent() {
            return Some(&self.version);
        }
        match &self.provider {
            Some(Provider::Herd(selection)) => selection.primary.as_deref(),
            _ => None,
        }
    }
}

struct Nvm {
    exe: PathBuf,
    link: PathBuf,
    bits: &'static str,
}

#[derive(Clone, Copy)]
enum Architecture {
    X86,
    X64,
    Arm64,
}

impl Architecture {
    fn from_exe(path: &Path) -> Option<Self> {
        let mut file = fs::File::open(path).ok()?;
        let mut dos = [0; 64];
        file.read_exact(&mut dos).ok()?;
        if &dos[..2] != b"MZ" {
            return None;
        }
        let offset = u32::from_le_bytes(dos[60..64].try_into().ok()?);
        file.seek(SeekFrom::Start(u64::from(offset))).ok()?;
        let mut header = [0; 6];
        file.read_exact(&mut header).ok()?;
        if &header[..4] != b"PE\0\0" {
            return None;
        }
        match u16::from_le_bytes([header[4], header[5]]) {
            0x014c => Some(Self::X86),
            0x8664 => Some(Self::X64),
            0xaa64 => Some(Self::Arm64),
            _ => None,
        }
    }

    fn go(self) -> &'static str {
        match self {
            Self::X86 => "386",
            Self::X64 => "amd64",
            Self::Arm64 => "arm64",
        }
    }

    fn node(self) -> &'static str {
        match self {
            Self::X86 => "x86",
            Self::X64 => "x64",
            Self::Arm64 => "arm64",
        }
    }
}

fn unavailable() -> CommandError {
    CommandError::new("err.systemRuntimeUnavailable")
}

fn failed() -> CommandError {
    CommandError::new("err.systemRuntimeFailed").with("detail", "")
}

fn download_error() -> CommandError {
    CommandError::new("err.systemRuntimeDownload")
}

fn windows_binary(name: &str) -> Option<PathBuf> {
    let system = fs::canonicalize(PathBuf::from(env::var_os("SystemRoot")?).join("System32")).ok()?;
    name.split('\\').try_fold(system, |dir, entry| child(&dir, entry).ok()).filter(|path| path.is_file())
}

fn program_files() -> impl Iterator<Item = PathBuf> {
    ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(env::var_os)
        .filter_map(|dir| fs::canonicalize(dir).ok())
}

fn standard_bins(runtime: Runtime) -> impl Iterator<Item = PathBuf> {
    program_files().filter_map(move |dir| match runtime {
        Runtime::Go => child(&child(&dir, "Go").ok()?, "bin").ok(),
        Runtime::Node => child(&dir, "nodejs").ok(),
    })
}

fn msi_registered(runtime: Runtime, release: &str, install_dir: &Path, arch: Architecture) -> bool {
    const PROBE: &str = r#"
$paths = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
$package = Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue | Where-Object {
  $matchesPackage = if ($env:OSP_RUNTIME_NAME -eq 'Node.js') {
    ($_.DisplayName -eq 'Node.js') -and
    ($_.DisplayVersion -eq $env:OSP_RUNTIME_VERSION)
  } else {
    $name = $env:OSP_RUNTIME_NAME
    ($_.DisplayName -eq $name) -or ($name.EndsWith('.0') -and $_.DisplayName -eq $name.Substring(0, $name.Length - 2))
  }
  ($_.WindowsInstaller -eq 1) -and
  $matchesPackage -and
  (!$_.InstallLocation -or ($_.InstallLocation.TrimEnd('\') -eq $env:OSP_RUNTIME_DIRECTORY))
} | Select-Object -First 1
if ($package) { exit 0 }
exit 1
"#;
    let Some(powershell) = windows_binary(r"WindowsPowerShell\v1.0\powershell.exe") else {
        return false;
    };
    hidden_command(external_path(&powershell))
        .args(["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", PROBE])
        .env("OSP_RUNTIME_VERSION", release)
        .env(
            "OSP_RUNTIME_NAME",
            match runtime {
                // Go's product name includes the release and architecture.
                Runtime::Go => format!("Go Programming Language {} go{release}", arch.go()),
                Runtime::Node => "Node.js".to_owned(),
            },
        )
        .env("OSP_RUNTIME_DIRECTORY", external_path(install_dir))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

fn is_herd(path: &Path) -> bool {
    path.iter()
        .any(|part| ["herd", "herd-lite", "laravel herd"].iter().any(|name| part.eq_ignore_ascii_case(name)))
}

fn nvm_setting<'a>(settings: &'a str, key: &str) -> Option<&'a str> {
    settings.lines().find_map(|line| {
        let (field, value) = line.trim_start_matches('\u{feff}').split_once(':')?;
        field.trim().eq_ignore_ascii_case(key).then(|| value.trim())
    })
}

fn nvm_owner(exe: &Path, release: &str, panel: Option<&Path>) -> Option<Provider> {
    let home = fs::canonicalize(env::var_os("NVM_HOME")?).ok()?;
    let link = PathBuf::from(env::var_os("NVM_SYMLINK")?);
    let link_parent = fs::canonicalize(link.parent()?).ok()?;
    if panel.is_some_and(|root| home.starts_with(root) || link_parent.starts_with(root)) {
        return None;
    }
    let link = link_parent.join(link.file_name()?);
    let settings = fs::read_to_string(child(&home, "settings.txt").ok()?).ok()?;
    let setting = |key| nvm_setting(&settings, key).map(PathBuf::from);
    // Recent NVM versions use NVM_SYMLINK alone. Older versions can read a path from settings.txt.
    if fs::canonicalize(setting("root")?).ok()? != home
        || setting("path").is_some_and(|path| {
            !link.parent().zip(path.parent()).is_some_and(|(parent, configured)| {
                fs::canonicalize(configured).ok().as_deref() == Some(parent)
                    && link.file_name().zip(path.file_name()).is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
            })
        })
        || fs::read_link(&link).is_err()
        || fs::canonicalize(link.join("node.exe")).ok()? != exe
        || child(&child(&home, &format!("v{release}")).ok()?, "node.exe").ok()? != exe
    {
        return None;
    }
    let nvm = child(&home, "nvm.exe").ok().filter(|exe| exe.is_file())?;
    if is_herd(&home) || is_herd(&link) {
        return Some(Provider::Herd(HerdSelection { active: Some(release.into()), primary: None }));
    }
    let bits = match Architecture::from_exe(exe)? {
        Architecture::X86 => "32",
        Architecture::X64 => "64",
        Architecture::Arm64 => return None,
    };
    Some(Provider::Nvm(Nvm { exe: nvm, link, bits }))
}

fn primary_node_dir(panel: Option<&Path>) -> Option<PathBuf> {
    panel
        .filter(|root| {
            crate::projects::read_global_project_engines(root)
                .is_ok_and(|engines| engines.node_engine == SYSTEM_NODE_ENGINE)
        })
        .and_then(|root| project_node_dir(root).ok())
}

fn find_herd(
    nvm: &Path,
    active_link: Option<&Path>,
    primary: Option<&Path>,
    read_version: impl Fn(&Path) -> Option<String>,
) -> Option<Installed> {
    if !child(nvm, "nvm.exe").ok()?.is_file() {
        return None;
    }
    let settings = fs::read_to_string(child(nvm, "settings.txt").ok()?).ok()?;
    if fs::canonicalize(nvm_setting(&settings, "root")?).ok()? != nvm {
        return None;
    }
    let installed = |dir: PathBuf| {
        if dir.parent()? != nvm {
            return None;
        }
        let name = dir.file_name()?.to_str()?.strip_prefix('v')?;
        version(name)?;
        let exe = child(&dir, "node.exe").ok()?;
        let release = read_version(&exe)?;
        (release == name).then_some((exe, release))
    };
    let mut releases: Vec<_> = fs::read_dir(nvm)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            Some((version(name.strip_prefix('v')?)?, child(nvm, name).ok()?))
        })
        .collect();
    releases.sort_unstable_by_key(|(number, _)| std::cmp::Reverse(*number));
    let (exe, version) = releases.into_iter().map(|(_, dir)| dir).find_map(&installed)?;
    // The NVM link and the OSPanel default can each refer to a different installed release.
    let active = nvm_setting(&settings, "path")
        .map(Path::new)
        .into_iter()
        .chain(active_link)
        .filter_map(|dir| fs::canonicalize(dir).ok())
        .find_map(&installed)
        .map(|(_, release)| release);
    let primary = primary.and_then(|dir| installed(dir.to_path_buf())).map(|(_, release)| release);
    Some(Installed { exe, version, provider: Some(Provider::Herd(HerdSelection { active, primary })) })
}

fn find_runtimes(runtime: Runtime, panel: Option<&Path>, primary: Option<&Path>) -> Vec<Installed> {
    let path = env::var_os("PATH").unwrap_or_default();
    let is_node = matches!(runtime, Runtime::Node);
    let nvm_link = is_node.then(|| env::var_os("NVM_SYMLINK")).flatten().map(PathBuf::from);
    let mut herd = is_node
        .then(|| {
            let standard = env::var_os("USERPROFILE").and_then(|profile| {
                let profile = fs::canonicalize(profile).ok()?;
                [".config", "herd", "bin", "nvm"]
                    .into_iter()
                    .try_fold(profile, |dir, name| child(&dir, name).ok())
            });
            let custom = env::var_os("NVM_HOME")
                .and_then(|home| fs::canonicalize(home).ok())
                .filter(|home| is_herd(home) || nvm_link.as_deref().is_some_and(is_herd));
            standard
                .into_iter()
                .chain(custom)
                .filter(|dir| !panel.is_some_and(|root| dir.starts_with(root)))
                .find_map(|dir| {
                    find_herd(&dir, nvm_link.as_deref(), primary, |exe| Runtime::Node.read_version(exe))
                })
        })
        .flatten();
    let mut seen = HashSet::new();
    let candidates = primary
        .map(Path::to_path_buf)
        .into_iter()
        .chain(env::split_paths(&path))
        .chain(nvm_link)
        .chain(standard_bins(runtime))
        .filter(|dir| dir.is_absolute())
        .filter_map(|dir| fs::canonicalize(dir.join(runtime.binary())).ok())
        .filter(|exe| exe.is_file() && !panel.is_some_and(|root| exe.starts_with(root)))
        .filter(|exe| seen.insert(exe.clone()))
        .filter_map(|exe| runtime.read_version(&exe).map(|version| (exe, version)));
    let mut system = None;
    let mut fallback = None;
    for (exe, version) in candidates {
        if herd
            .as_ref()
            .and_then(|found| found.exe.parent()?.parent())
            .is_some_and(|home| exe.starts_with(home))
        {
            continue;
        }
        let provider = match runtime {
            Runtime::Node => nvm_owner(&exe, &version, panel),
            Runtime::Go => None,
        }
        .or_else(|| {
            let bin = exe.parent()?;
            let install = match runtime {
                Runtime::Go => bin.parent()?,
                Runtime::Node => bin,
            };
            let arch = Architecture::from_exe(&exe)?;
            (standard_bins(runtime).any(|standard| standard == bin)
                && msi_registered(runtime, &version, install, arch))
            .then_some(Provider::Msi(arch))
        });
        let installed = Installed { exe, version, provider };
        match installed.provider {
            Some(Provider::Msi(_) | Provider::Nvm(_)) => {
                system.get_or_insert(installed);
            }
            Some(Provider::Herd(_)) => {
                herd.get_or_insert(installed);
            }
            None => {
                fallback.get_or_insert(installed);
            }
        }
        if system.is_some() && (!is_node || herd.is_some()) {
            break;
        }
    }
    system
        .or_else(|| fallback.filter(|found| !is_herd(&found.exe) || herd.is_none()))
        .into_iter()
        .chain(herd)
        .collect()
}

pub(crate) struct MsiRelease {
    pub version: String,
    pub url: String,
    pub sha256: String,
    pub size: Option<u64>,
}

fn client() -> Result<reqwest::blocking::Client, CommandError> {
    reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("OSP-Control")
        .build()
        .map_err(|_| download_error())
}

fn response(
    client: &reqwest::blocking::Client,
    url: &str,
) -> Result<reqwest::blocking::Response, CommandError> {
    let res = client.get(url).send().map_err(|_| download_error())?;
    if res.status() != reqwest::StatusCode::OK {
        return Err(download_error());
    }
    Ok(res)
}

fn checksum(checksums: &str, name: &str) -> Option<String> {
    let mut matches = checksums.lines().filter_map(|line| {
        let mut words = line.split_ascii_whitespace();
        let hash = words.next()?;
        (words.next()? == name
            && words.next().is_none()
            && hash.len() == 64
            && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| hash.to_owned())
    });
    let found = matches.next()?;
    matches.next().is_none().then_some(found)
}

fn latest_node(release: &str, file: &str) -> Result<Option<String>, CommandError> {
    let current = version(release).ok_or_else(unavailable)?;
    Ok(crate::node_releases::latest_in_branch(current.0, file)?
        .filter(|next| version(next).is_some_and(|number| number > current)))
}

fn node_msi(
    client: &reqwest::blocking::Client,
    next: String,
    arch: &str,
) -> Result<MsiRelease, CommandError> {
    let name = format!("node-v{next}-{arch}.msi");
    let base = format!("https://nodejs.org/dist/v{next}");
    let mut bytes = Vec::new();
    response(client, &format!("{base}/SHASUMS256.txt"))?.take(65_537).read_to_end(&mut bytes)?;
    if bytes.len() > 65_536 {
        return Err(download_error());
    }
    let sha256 =
        std::str::from_utf8(&bytes).ok().and_then(|raw| checksum(raw, &name)).ok_or_else(download_error)?;
    Ok(MsiRelease { version: next, url: format!("{base}/{name}"), sha256, size: None })
}

struct Installer(PathBuf);

impl Drop for Installer {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("runtime.msi"));
        let _ = fs::remove_dir(&self.0);
    }
}

fn download_msi(
    client: &reqwest::blocking::Client,
    release: &MsiRelease,
    on_progress: &DownloadChannel,
) -> Result<Installer, CommandError> {
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let path = env::temp_dir().join(format!("osp-runtime-{}-{stamp}", std::process::id()));
    fs::create_dir(&path)?;
    let installer = Installer(path);
    let path = installer.0.join("runtime.msi");
    let limit = release.size.unwrap_or(MAX_INSTALLER).min(MAX_INSTALLER);
    let body = response(client, &release.url)?;
    let total = release.size.or_else(|| body.content_length()).filter(|size| *size <= limit);
    let mut target = fs::File::create_new(&path)?;
    let size = download_progress::transfer(body.take(limit + 1), &mut target, total, on_progress)
        .map_err(|_| download_error())?;
    drop(target);
    let mut sha = Sha256::new();
    io::copy(&mut fs::File::open(&path)?, &mut sha)?;
    if size == 0
        || size > limit
        || release.size.is_some_and(|expected| expected != size)
        || !format!("{:x}", sha.finalize()).eq_ignore_ascii_case(&release.sha256)
    {
        return Err(download_error());
    }
    Ok(installer)
}

fn update_msi(
    runtime: Runtime,
    installed: &Installed,
    arch: Architecture,
    on_progress: &DownloadChannel,
) -> Result<UpdateResult, CommandError> {
    let client = client()?;
    let release = match runtime {
        Runtime::Go => crate::go_versions::latest_msi(arch.go())?,
        Runtime::Node => {
            let arch = arch.node();
            let Some(next) = latest_node(&installed.version, &format!("win-{arch}-msi"))? else {
                return Ok(UpdateResult::Current);
            };
            node_msi(&client, next, arch)?
        }
    };
    if version(&release.version) <= version(&installed.version) {
        return Ok(UpdateResult::Current);
    }
    let installer = download_msi(&client, &release, on_progress)?;
    if runtime.read_version(&installed.exe).as_deref() != Some(&installed.version) {
        return Err(unavailable());
    }
    let msiexec = windows_binary("msiexec.exe").ok_or_else(unavailable)?;
    let status = Command::new(external_path(&msiexec))
        .arg("/i")
        .arg(installer.0.join("runtime.msi"))
        .args(["/passive", "/norestart"])
        .stdin(Stdio::null())
        .status()
        .map_err(spawn_failed)?;
    match status.code() {
        Some(3010) => Ok(UpdateResult::RestartRequired),
        Some(0) if runtime.read_version(&installed.exe).as_deref() == Some(&release.version) => {
            Ok(UpdateResult::Updated)
        }
        _ => Err(CommandError::new("err.systemRuntimeFailed").with("detail", status.to_string())),
    }
}

impl Nvm {
    fn run(&self, verb: &str, release: &str) -> Result<(), CommandError> {
        let output = hidden_command(external_path(&self.exe))
            .current_dir(external_path(self.exe.parent().ok_or_else(unavailable)?))
            .env("NVM_HOME", external_path(self.exe.parent().ok_or_else(unavailable)?))
            .env("NVM_SYMLINK", external_path(&self.link))
            .args([verb, release, self.bits])
            .stdin(Stdio::null())
            .output()
            .map_err(spawn_failed)?;
        if !output.status.success() {
            return Err(command_failed("err.systemRuntimeFailed", &output));
        }
        Ok(())
    }

    fn update(&self, current: &str) -> Result<UpdateResult, CommandError> {
        let package = if self.bits == "32" { "win-x86-zip" } else { "win-x64-zip" };
        let Some(next) = latest_node(current, package)? else {
            return Ok(UpdateResult::Current);
        };
        let root = self.exe.parent().ok_or_else(unavailable)?;
        let target = child(root, &format!("v{next}"))?;
        if !child(&target, "node.exe")?.is_file() {
            self.run("install", &next)?;
        }
        if Runtime::Node.read_version(&child(&target, "node.exe")?).as_deref() != Some(&next) {
            return Err(failed());
        }
        let active = self.link.join("node.exe");
        if Runtime::Node.read_version(&active).as_deref() != Some(current) {
            return Err(unavailable());
        }
        let changed = self.run("use", &next);
        if Runtime::Node.read_version(&active).as_deref() == Some(&next) {
            return Ok(UpdateResult::Updated);
        }
        if !active.is_file() {
            let _ = self.run("use", current);
        }
        changed?;
        Err(failed())
    }
}

fn installation(custom_path: Option<&str>) -> Option<PathBuf> {
    resolve_installation(custom_path).ok().and_then(|root| fs::canonicalize(root).ok())
}

fn go_sdk_bin(exe: &Path) -> Option<&Path> {
    let bin = exe.parent()?;
    let sdk = bin.parent()?;
    (bin.file_name()?.eq_ignore_ascii_case("bin")
        && child(bin, "gofmt.exe").ok()?.is_file()
        && child(sdk, "src").ok()?.is_dir()
        && crate::addon_environment::path_value(bin).is_ok()
        && Architecture::from_exe(exe).is_some())
    .then_some(bin)
}

pub(crate) fn system_go_sdk(root: &Path, version: &str) -> Result<(PathBuf, &'static str), CommandError> {
    let found = find_runtimes(Runtime::Go, Some(root), None)
        .into_iter()
        .find(|item| item.version == version)
        .ok_or_else(unavailable)?;
    let bin = go_sdk_bin(&found.exe).ok_or_else(unavailable)?;
    let arch = Architecture::from_exe(&found.exe).ok_or_else(unavailable)?;
    Ok((bin.to_path_buf(), arch.go()))
}

fn panel_node_link(root: &Path) -> Result<PathBuf, CommandError> {
    let nvm = child(&child(root, "addons")?, "NVM")?;
    if !child(&nvm, "nvm.exe")?.is_file() {
        return Err(CommandError::new("err.nodeNvmMissing"));
    }
    // OSPanel resolves Node-system through this exact NVM entry.
    Ok(nvm.join("vsystem"))
}

pub(crate) fn project_node_dir(root: &Path) -> Result<PathBuf, CommandError> {
    let root = fs::canonicalize(root)?;
    let link = panel_node_link(&root)?;
    fs::read_link(&link)?;
    let dir = fs::canonicalize(&link)?;
    if dir.starts_with(&root) || !child(&dir, "node.exe")?.is_file() {
        return Err(unavailable());
    }
    Ok(dir)
}

fn create_node_junction(link: &Path, target: &Path) -> Result<(), CommandError> {
    let powershell = windows_binary(r"WindowsPowerShell\v1.0\powershell.exe").ok_or_else(unavailable)?;
    let result = hidden_command(external_path(&powershell))
        .args(["-NoProfile", "-NoLogo", "-NonInteractive", "-Command",
            "$ErrorActionPreference = 'Stop'; New-Item -ItemType Junction -Path $env:OSP_NODE_LINK -Target $env:OSP_NODE_TARGET | Out-Null"])
        .env("OSP_NODE_LINK", external_path(link))
        .env("OSP_NODE_TARGET", external_path(target))
        .stdin(Stdio::null())
        .output()
        .map_err(spawn_failed)?;
    if !result.status.success() {
        return Err(command_failed("err.systemNodePrimary", &result));
    }
    Ok(())
}

struct NodeJunctionStage(PathBuf);

impl Drop for NodeJunctionStage {
    fn drop(&mut self) {
        let _ = fs::remove_dir(self.0.join("next"));
        let _ = fs::remove_dir(&self.0);
    }
}

fn bind_project_node(
    link: &Path,
    target: &Path,
    executable: &Path,
    apply: impl FnOnce() -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let previous = match fs::symlink_metadata(link) {
        Ok(_) => Some(fs::read_link(link).map_err(|_| unavailable())?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if previous.as_deref().is_some_and(|dir| external_path(dir) == external_path(target))
        && fs::canonicalize(link.join("node.exe")).ok().as_deref() == Some(executable)
    {
        return apply();
    }
    let parent = link.parent().ok_or_else(unavailable)?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let stage = parent.join(format!(".osp-node-{}-{stamp}", std::process::id()));
    fs::create_dir(&stage)?;
    let stage = NodeJunctionStage(stage);
    let next = stage.0.join("next");
    let backup = stage.0.join("previous");
    create_node_junction(&next, target)?;
    if fs::read_link(&next).is_err()
        || fs::canonicalize(next.join("node.exe")).ok().as_deref() != Some(executable)
    {
        return Err(unavailable());
    }
    if let Some(previous) = previous {
        if fs::read_link(link)? != previous {
            return Err(unavailable());
        }
        fs::rename(link, &backup)?;
    } else if !matches!(fs::symlink_metadata(link), Err(error) if error.kind() == io::ErrorKind::NotFound) {
        return Err(unavailable());
    }
    let result = match fs::rename(&next, link) {
        Ok(()) => apply().inspect_err(|_| {
            let _ = fs::remove_dir(link);
        }),
        Err(error) => Err(error.into()),
    };
    if backup.symlink_metadata().is_ok() {
        if result.is_err() {
            fs::rename(backup, link)?;
        } else {
            let _ = fs::remove_dir(backup);
        }
    }
    result
}

#[tauri::command]
pub(crate) async fn set_system_node_primary(
    enabled: bool,
    version: String,
    herd: bool,
    custom_path: Option<String>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _mutation = crate::module_updates::mutation()?;
        let _guard = UPDATE.lock().map_err(|_| failed())?;
        let root = installation(custom_path.as_deref()).ok_or_else(unavailable)?;
        let global = crate::projects::read_global_project_engines(&root)?.node_engine;
        let primary = primary_node_dir(Some(&root));
        let installed = find_runtimes(Runtime::Node, Some(&root), primary.as_deref())
            .into_iter()
            .find(|item| {
                let selected_version = if enabled {
                    Some(item.version.as_str())
                } else {
                    item.primary_version(primary.as_deref())
                };
                item.provider.is_some()
                    && item.is_herd() == herd
                    && selected_version == Some(version.as_str())
            })
            .ok_or_else(unavailable)?;
        if !enabled {
            return crate::addons::set_default(&root, &global, "");
        }
        let link = panel_node_link(&root)?;
        let target = match installed.provider.as_ref().ok_or_else(unavailable)? {
            // Keep NVM's stable path through updates and CLI version switches.
            Provider::Nvm(nvm) => &nvm.link,
            // Herd may share the global NVM link with the other installation.
            Provider::Msi(_) | Provider::Herd(_) => installed.exe.parent().ok_or_else(unavailable)?,
        };
        crate::addons::with_panel_stopped(&root, || {
            bind_project_node(&link, target, &installed.exe, || {
                let current = crate::projects::read_global_project_engines(&root)?.node_engine;
                if current != global {
                    return Err(unavailable());
                }
                if current == SYSTEM_NODE_ENGINE {
                    Ok(())
                } else {
                    crate::addons::save_default(&root, &global, SYSTEM_NODE_ENGINE)
                }
            })
        })
    })
    .await
    .map_err(|_| failed())?
}

#[tauri::command]
pub(crate) async fn get_system_runtime(
    runtime: Runtime,
    custom_path: Option<String>,
) -> Result<Vec<SystemRuntime>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = installation(custom_path.as_deref());
        let panel =
            root.as_deref().filter(|root| matches!(runtime, Runtime::Node) && panel_node_link(root).is_ok());
        let primary = primary_node_dir(panel);
        find_runtimes(runtime, root.as_deref(), primary.as_deref())
            .into_iter()
            .map(|installed| {
                let go_root = root.as_deref().filter(|_| matches!(runtime, Runtime::Go));
                let is_primary =
                    installed.primary_version(primary.as_deref()) == Some(installed.version.as_str());
                let is_herd = installed.is_herd();
                let (herd_active_version, herd_primary_version) = match &installed.provider {
                    Some(Provider::Herd(selection)) => (selection.active.clone(), selection.primary.clone()),
                    _ => (None, None),
                };
                SystemRuntime {
                    version: installed.version,
                    updater: match installed.provider {
                        Some(Provider::Msi(_)) => Some(UpdateMethod::Msi),
                        Some(Provider::Nvm(_)) => Some(UpdateMethod::Nvm),
                        _ => None,
                    },
                    herd: is_herd,
                    can_make_primary: (panel.is_some() && installed.provider.is_some())
                        || (go_root.is_some() && go_sdk_bin(&installed.exe).is_some()),
                    primary: is_primary || go_root.is_some_and(crate::go_versions::system_primary),
                    herd_active_version,
                    herd_primary_version,
                }
            })
            .collect()
    })
    .await
    .map_err(|_| failed())
}

#[tauri::command]
pub(crate) async fn update_system_runtime(
    runtime: Runtime,
    version: String,
    custom_path: Option<String>,
    on_progress: DownloadChannel,
) -> Result<UpdateResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = UPDATE.lock().map_err(|_| failed())?;
        let root = installation(custom_path.as_deref());
        let primary = matches!(runtime, Runtime::Node).then(|| primary_node_dir(root.as_deref())).flatten();
        let installed = find_runtimes(runtime, root.as_deref(), primary.as_deref())
            .into_iter()
            .find(|item| {
                item.version == version && matches!(item.provider, Some(Provider::Msi(_) | Provider::Nvm(_)))
            })
            .ok_or_else(unavailable)?;
        match installed.provider.as_ref() {
            Some(Provider::Msi(arch)) => update_msi(runtime, &installed, *arch, &on_progress),
            Some(Provider::Nvm(nvm)) => nvm.update(&installed.version),
            _ => Err(unavailable()),
        }
    })
    .await
    .map_err(|_| failed())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_native_runtime_versions_only() {
        assert_eq!(
            Runtime::Go.parse_version("go version go1.20 windows/amd64\r\n").as_deref(),
            Some("1.20.0")
        );
        assert_eq!(Runtime::Node.parse_version("v24.20.0\r\n").as_deref(), Some("24.20.0"));
        assert!(Runtime::Node.parse_version("v24.20.0 unexpected").is_none());
    }

    #[test]
    fn binds_the_msi_checksum_to_one_exact_filename() {
        let name = "node-v24.20.0-x64.msi";
        let hash = "a".repeat(64);
        let row = format!("{hash}  {name}");
        assert_eq!(checksum(&row, name).as_deref(), Some(hash.as_str()));
        assert!(checksum(&format!("{row}\n{row}"), name).is_none());
        assert!(checksum(&row, "node-v24.20.0-x86.msi").is_none());
    }

    #[test]
    fn herd_reports_the_newest_install_independently_of_the_active_and_primary_versions() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = env::temp_dir().join(format!("osp-herd-{}-{stamp}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        fs::write(root.join("nvm.exe"), []).unwrap();
        fs::write(root.join("settings.txt"), format!("root: {}", external_path(&root).display())).unwrap();
        for (folder, release) in
            [("v22.8.0", "22.8.0"), ("v22.9.0", "22.9.0"), ("v22.10.0", "22.10.0"), ("v22.11.0", "22.9.0")]
        {
            let dir = root.join(folder);
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("node.exe"), release).unwrap();
        }
        let active = root.join("v22.9.0");
        let primary = root.join("v22.8.0");
        let found =
            find_herd(&root, Some(&active), Some(&primary), |exe| fs::read_to_string(exe).ok()).unwrap();
        assert_eq!(found.version, "22.10.0");
        assert_eq!(found.primary_version(Some(&primary)), Some("22.8.0"));
        let Some(Provider::Herd(selection)) = found.provider else { panic!("Herd provider expected") };
        assert_eq!(selection.active.as_deref(), Some("22.9.0"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn switches_project_node_junction_and_restores_it_on_failure() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = env::temp_dir().join(format!("osp-node-switch-{}-{stamp}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let system = root.join("system-node");
        let herd = root.join("herd-node");
        for dir in [&system, &herd] {
            fs::create_dir(dir).unwrap();
            fs::write(dir.join("node.exe"), []).unwrap();
        }
        let link = root.join("vsystem");
        bind_project_node(&link, &system, &system.join("node.exe"), || Ok(())).unwrap();
        assert_eq!(fs::canonicalize(&link).unwrap(), system);
        assert!(bind_project_node(&link, &herd, &herd.join("node.exe"), || Err(unavailable())).is_err());
        assert_eq!(fs::canonicalize(&link).unwrap(), system);
        bind_project_node(&link, &herd, &herd.join("node.exe"), || Ok(())).unwrap();
        assert_eq!(fs::canonicalize(&link).unwrap(), herd);
        bind_project_node(&link, &system, &system.join("node.exe"), || Ok(())).unwrap();
        assert_eq!(fs::canonicalize(&link).unwrap(), system);
        fs::remove_dir(&link).unwrap();
        for dir in [&system, &herd] {
            fs::remove_file(dir.join("node.exe")).unwrap();
            fs::remove_dir(dir).unwrap();
        }
        fs::remove_dir(root).unwrap();
    }
}
