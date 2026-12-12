//! Discover the existing command and use the updater for its installation method.

use std::{
    env, fs,
    io::{Read, Seek},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use node_semver::Version;

use crate::{
    error::CommandError,
    node_package_manager::{PackageManager, bundled_npm, node_installations, on_path, user_paths},
    paths::{external_path, hidden_command},
    php_releases::version,
    project_workspace::{child, read},
    projects::read_global_project_engines,
};

pub(super) struct ExternalManagers {
    nodes: Vec<(String, PathBuf)>,
    paths: Vec<PathBuf>,
}

enum Updater {
    Npm { package: &'static str, prefix: PathBuf },
    Corepack(PathBuf),
    Volta(PathBuf),
    Scoop { shell: PathBuf, script: PathBuf },
    WinGet(PathBuf),
    Native,
    Unavailable,
}

pub(super) struct ExternalManager {
    manager: PackageManager,
    program: PathBuf,
    node: Option<PathBuf>,
    script: Option<PathBuf>,
    updater: Updater,
    package_version: Option<String>,
    pub(super) bundled: bool,
}

fn node_at(dir: &Path) -> Option<PathBuf> {
    let node = dir.join("node.exe");
    node.is_file().then_some(node)
}

fn env_path(key: &str) -> Option<PathBuf> {
    let path = PathBuf::from(env::var_os(key)?);
    path.is_absolute().then_some(path)
}

impl ExternalManagers {
    pub(super) fn discover(root: Option<&Path>) -> Self {
        let mut nodes = root.map(|root| node_installations(root, None)).unwrap_or_default();
        nodes.reverse();
        if let Some(primary) = root.and_then(|root| read_global_project_engines(root).ok()) {
            nodes.sort_by_key(|(engine, _)| engine != &primary.node_engine);
        }
        Self { nodes, paths: user_paths() }
    }

    fn system_or_panel_node(&self) -> Option<PathBuf> {
        self.paths
            .iter()
            .find_map(|dir| node_at(dir))
            .or_else(|| self.nodes.iter().find_map(|(_, dir)| node_at(dir)))
    }

    fn command(
        &self,
        program: &Path,
        node: Option<&Path>,
        workspace: &Path,
    ) -> Result<Command, CommandError> {
        let program = external_path(program);
        let path = env::join_paths(
            node.and_then(Path::parent)
                .map(external_path)
                .into_iter()
                .chain(program.parent().map(Path::to_path_buf))
                .chain(self.paths.iter().map(|path| external_path(path))),
        )
        .map_err(|_| update_failed())?;
        let mut command = hidden_command(program);
        command
            .current_dir(external_path(workspace))
            .env("PATH", path)
            .stdin(Stdio::null())
            .env_remove("NODE_OPTIONS")
            .env("COREPACK_ENABLE_PROJECT_SPEC", "0")
            .env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
            .env("COREPACK_ENV_FILE", "0");
        Ok(command)
    }

    pub(super) fn find(&self, manager: PackageManager) -> Option<ExternalManager> {
        if manager == PackageManager::Npm
            && let Some((node, cli)) = self.nodes.iter().find_map(|(_, dir)| bundled_npm(dir))
        {
            let prefix = node.parent()?.to_owned();
            let package_version = npm_package(&prefix, "npm");
            return Some(ExternalManager {
                manager,
                program: node.clone(),
                node: Some(node),
                script: Some(cli),
                updater: Updater::Npm { package: "npm", prefix },
                package_version,
                bundled: true,
            });
        }
        let path = on_path(manager, self.nodes.iter().map(|(_, dir)| dir).chain(&self.paths))?;
        let dir = path.parent()?;
        let node = node_at(dir).or_else(|| self.system_or_panel_node());
        let mut script = None;
        let mut package_version = None;
        let updater = if let Some(cli) = corepack_cli(&path, manager) {
            let entry = child(cli.parent()?, &format!("{}.js", manager.name())).ok()?;
            if entry.is_file() {
                script = Some(entry);
            }
            Updater::Corepack(cli)
        } else if let Some((package, detected)) =
            npm_names(manager).iter().find_map(|&package| Some((package, npm_package(dir, package)?)))
        {
            package_version = Some(detected);
            if manager == PackageManager::Npm {
                script = package_file(dir, package, &["bin", "npm-cli.js"]);
            }
            Updater::Npm { package, prefix: fs::canonicalize(dir).ok()? }
        } else {
            system_updater(&path, manager)
        };
        let program = if script.is_some() { node.clone().unwrap_or_else(|| path.clone()) } else { path };
        Some(ExternalManager { manager, program, node, script, updater, package_version, bundled: false })
    }

    fn npm_cli(&self, node: &Path, prefix: &Path) -> Option<PathBuf> {
        [node.parent()?, prefix]
            .into_iter()
            .chain(self.paths.iter().map(PathBuf::as_path))
            .find_map(|dir| package_file(dir, "npm", &["bin", "npm-cli.js"]))
            .or_else(|| self.nodes.iter().find_map(|(_, dir)| bundled_npm(dir).map(|(_, cli)| cli)))
    }
}

fn npm_names(manager: PackageManager) -> &'static [&'static str] {
    match manager {
        PackageManager::Npm => &["npm"],
        PackageManager::Pnpm => &["pnpm", "@pnpm/exe"],
        PackageManager::Yarn => &["yarn", "@yarnpkg/cli-dist"],
        PackageManager::Bun => &["bun"],
        PackageManager::Deno => &["deno"],
    }
}

fn package_file(prefix: &Path, package: &str, tail: &[&str]) -> Option<PathBuf> {
    let path = package
        .split('/')
        .chain(tail.iter().copied())
        .try_fold(child(prefix, "node_modules").ok()?, |dir, name| child(&dir, name).ok())?;
    path.is_file().then_some(path)
}

fn npm_package(prefix: &Path, package: &str) -> Option<String> {
    let manifest: serde_json::Value =
        serde_json::from_str(&read(&package_file(prefix, package, &["package.json"])?).ok()??).ok()?;
    let number = manifest.get("version")?.as_str()?;
    (manifest.get("name")?.as_str()? == package && version(number).is_some()).then(|| number.to_owned())
}

fn corepack_cli(path: &Path, manager: PackageManager) -> Option<PathBuf> {
    let extension = path.extension()?.to_str()?;
    if !matches!(extension.to_ascii_lowercase().as_str(), "cmd" | "bat") {
        return None;
    }
    let shim = read(path).ok()??.to_ascii_lowercase().replace('\\', "/");
    if !shim.contains(&format!("node_modules/corepack/dist/{}.js", manager.name())) {
        return None;
    }
    package_file(path.parent()?, "corepack", &["dist", "corepack.js"])
}

fn system_updater(path: &Path, manager: PackageManager) -> Updater {
    let dir = path.parent().unwrap_or(path);
    let profile = env_path("USERPROFILE");
    let volta = env_path("VOLTA_HOME")
        .or_else(|| env_path("LOCALAPPDATA").map(|dir| dir.join("Volta")))
        .map(|dir| dir.join("bin"));
    let volta_exe = dir.join("volta.exe");
    if volta_exe.is_file()
        && volta.as_deref().and_then(|dir| fs::canonicalize(dir).ok()) == fs::canonicalize(dir).ok()
    {
        return Updater::Volta(volta_exe);
    }
    let scoop = env_path("SCOOP").or_else(|| profile.map(|dir| dir.join("scoop")));
    if let Some(root) = scoop
        && let (Ok(shims), Ok(dir)) = (fs::canonicalize(root.join("shims")), fs::canonicalize(dir))
        && shims == dir
        && root.join("apps").join(manager.name()).join("current").is_dir()
        && let Some(shell) = env_path("SystemRoot")
            .map(|dir| dir.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
            .filter(|path| path.is_file())
    {
        let script = root.join("apps/scoop/current/bin/scoop.ps1");
        if script.is_file() {
            return Updater::Scoop { shell, script };
        }
    }
    if manager == PackageManager::Yarn
        && env_path("ProgramFiles(x86)")
            .into_iter()
            .chain(env_path("ProgramFiles"))
            .filter_map(|dir| fs::canonicalize(dir.join("Yarn/bin")).ok())
            .any(|yarn| fs::canonicalize(dir).is_ok_and(|dir| dir == yarn))
        && let Some(winget) = env_path("LOCALAPPDATA")
            .map(|dir| dir.join("Microsoft/WindowsApps/winget.exe"))
            .filter(|path| path.is_file())
    {
        return Updater::WinGet(winget);
    }
    match manager {
        PackageManager::Pnpm | PackageManager::Bun | PackageManager::Deno => Updater::Native,
        _ => Updater::Unavailable,
    }
}

fn read_version(command: &mut Command, manager: Option<PackageManager>) -> Option<String> {
    let mut output = tempfile::tempfile().ok()?;
    let mut process = command
        .arg("--version")
        .stdout(output.try_clone().ok()?)
        .stderr(Stdio::null())
        .env("COREPACK_ENABLE_NETWORK", "0")
        .env("COREPACK_DEFAULT_TO_LATEST", "0")
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Some(status) = process.try_wait().ok()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = process.kill();
            let _ = process.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    if !status.success() {
        return None;
    }
    output.rewind().ok()?;
    let mut text = String::new();
    output.take(2048).read_to_string(&mut text).ok()?;
    parse_version(manager, &text)
}

fn parse_version(manager: Option<PackageManager>, text: &str) -> Option<String> {
    let first_line = text.lines().find(|line| !line.trim().is_empty())?.trim();
    let number = match manager {
        Some(PackageManager::Deno) => first_line.strip_prefix("deno ")?.split_whitespace().next()?,
        None => first_line.strip_prefix('v')?,
        _ => first_line,
    };
    version(number).map(|(major, minor, patch)| format!("{major}.{minor}.{patch}"))
}

fn update_failed() -> CommandError {
    CommandError::new("err.nodeManagerUpdate")
}

fn legacy_pnpm_major(number: (u32, u32, u32)) -> Option<u32> {
    // pnpm's standalone updater gained support for installing v12 in v11.10.
    (number < (11, 10, 0)).then_some(number.0)
}

impl ExternalManager {
    pub(super) fn version(&self, search: &ExternalManagers) -> Option<String> {
        if let Some(version) = &self.package_version {
            return Some(version.clone());
        }
        let temp = tempfile::tempdir().ok()?;
        let mut command = search.command(&self.program, self.node.as_deref(), temp.path()).ok()?;
        if let Some(script) = &self.script {
            command.arg(external_path(script));
        }
        read_version(&mut command, Some(self.manager))
    }

    pub(super) fn can_update(&self) -> bool {
        match self.updater {
            Updater::Npm { .. } | Updater::Corepack(_) => self.node.is_some(),
            Updater::Unavailable => false,
            _ => true,
        }
    }

    pub(super) fn legacy_pnpm_tag(&self, search: &ExternalManagers) -> Option<String> {
        if self.manager != PackageManager::Pnpm || !matches!(self.updater, Updater::Native) {
            return None;
        }
        let current = version(&self.version(search)?)?;
        Some(format!("latest-{}", legacy_pnpm_major(current)?))
    }

    pub(super) fn npm_release(&self, search: &ExternalManagers) -> Option<&'static str> {
        match self.updater {
            Updater::Npm { package, .. } => Some(package),
            Updater::Corepack(_) if self.manager != PackageManager::Yarn => Some(self.manager.name()),
            _ if self.manager == PackageManager::Yarn => {
                if self.version(search).is_some_and(|number| number.starts_with("1.")) {
                    Some("yarn")
                } else {
                    Some("@yarnpkg/cli-dist")
                }
            }
            _ => None,
        }
    }

    pub(super) fn node_version(&self, search: &ExternalManagers) -> Option<Version> {
        let node = self.node.as_deref()?;
        let workspace = tempfile::tempdir().ok()?;
        read_version(&mut search.command(node, Some(node), workspace.path()).ok()?, None)?.parse().ok()
    }

    fn update_command(
        &self,
        search: &ExternalManagers,
        workspace: &Path,
        release: &str,
        detached_pnpm: Option<&Path>,
    ) -> Result<Command, CommandError> {
        let command = |program| search.command(program, self.node.as_deref(), workspace);
        let coordinate = |name: &str| format!("{name}@{release}");
        let node = || self.node.as_deref().ok_or_else(update_failed);
        let mut process = match &self.updater {
            Updater::Npm { package, prefix } => {
                let node = node()?;
                let cli = search.npm_cli(node, prefix).ok_or_else(update_failed)?;
                let mut process = command(node)?;
                process
                    .arg(external_path(&cli))
                    .args(["install", "--global", "--prefix"])
                    .arg(external_path(prefix))
                    .args(["--no-audit", "--no-fund", "--engine-strict"])
                    .arg(coordinate(package));
                process
            }
            Updater::Corepack(cli) => {
                let mut process = command(node()?)?;
                process
                    .arg(external_path(cli))
                    .args(["install", "--global"])
                    .arg(coordinate(self.manager.name()));
                process
            }
            Updater::Volta(volta) => {
                let mut process = command(volta)?;
                process.arg("install").arg(coordinate(self.manager.name()));
                process
            }
            Updater::Scoop { shell, script } => {
                let mut process = command(shell)?;
                process
                    .args(["-NoProfile", "-NonInteractive", "-File"])
                    .arg(external_path(script))
                    .args(["update", self.manager.name()]);
                process
            }
            Updater::WinGet(winget) => {
                let mut process = command(winget)?;
                process.args([
                    "upgrade",
                    "--id",
                    "Yarn.Yarn",
                    "--exact",
                    "--source",
                    "winget",
                    "--version",
                    release,
                    "--disable-interactivity",
                ]);
                process
            }
            Updater::Native => {
                let mut process = command(detached_pnpm.unwrap_or(&self.program))?;
                match self.manager {
                    PackageManager::Pnpm => {
                        process.args(["self-update", release]);
                        let dir = self.program.parent().ok_or_else(update_failed)?;
                        let home = env_path("PNPM_HOME")
                            .or_else(|| env_path("LOCALAPPDATA").map(|dir| dir.join("pnpm")));
                        let home = home
                            .filter(|home| external_path(dir).starts_with(home))
                            .unwrap_or_else(|| dir.to_owned());
                        process.env("PNPM_HOME", external_path(&home));
                    }
                    PackageManager::Bun => {
                        process.arg("upgrade");
                    }
                    PackageManager::Deno => {
                        process.args(["upgrade", "--version", release]);
                    }
                    _ => return Err(update_failed()),
                }
                process
            }
            Updater::Unavailable => return Err(update_failed()),
        };
        process.stdout(Stdio::null()).stderr(Stdio::null());
        Ok(process)
    }

    pub(super) fn update(&self, search: &ExternalManagers, release: &str) -> Result<String, CommandError> {
        let current = self.version(search).as_deref().and_then(version).ok_or_else(update_failed)?;
        let requested =
            version(release).filter(|requested| *requested > current).ok_or_else(update_failed)?;
        let legacy_pnpm = self.manager == PackageManager::Pnpm
            && matches!(self.updater, Updater::Native)
            && legacy_pnpm_major(current).is_some();
        if legacy_pnpm && requested.0 != current.0 {
            return Err(update_failed());
        }
        let workspace = tempfile::tempdir()?;
        // The legacy updater unlinks pnpm.exe before writing its new launcher.
        // On Windows that fails when the file it wants to replace is the running image.
        let detached = if legacy_pnpm
            && self.program.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
        {
            let bin = fs::canonicalize(self.program.parent().ok_or_else(update_failed)?)?;
            let original = child(&bin, "pnpm.exe")?;
            let stage = tempfile::TempDir::with_prefix_in(".osp-pnpm-", &bin)?;
            let executable = stage.path().join("pnpm.exe");
            fs::copy(&original, &executable)?;
            Some((stage, original, executable))
        } else {
            None
        };
        let result = (|| {
            let executable = detached.as_ref().map(|(_, _, executable)| executable.as_path());
            if !self.update_command(search, workspace.path(), release, executable)?.status()?.success() {
                return Err(update_failed());
            }
            let installed =
                search.find(self.manager).and_then(|tool| tool.version(search)).ok_or_else(update_failed)?;
            if !version(&installed).is_some_and(|number| number >= requested) {
                return Err(update_failed());
            }
            Ok(installed)
        })();
        if let (Err(_), Some((stage, original, executable))) = (&result, detached)
            && matches!(original.try_exists(), Ok(false))
            && fs::rename(&executable, &original).is_err()
        {
            let _ = stage.keep();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn updates_the_discovered_pnpm_shim_and_checks_its_new_version() {
        let fixture = tempfile::tempdir().unwrap();
        fs::write(fixture.path().join("version.txt"), "10.18.3\r\n").unwrap();
        fs::write(
            fixture.path().join("pnpm.cmd"),
            concat!(
                "@echo off\r\n",
                "if \"%~1\"==\"--version\" (type \"%~dp0version.txt\" & exit /b 0)\r\n",
                "if not \"%~1\"==\"self-update\" exit /b 1\r\n",
                ">\"%~dp0version.txt\" echo %~2\r\n",
            ),
        )
        .unwrap();
        let search = ExternalManagers { nodes: vec![], paths: vec![fixture.path().to_owned()] };
        let pnpm = search.find(PackageManager::Pnpm).unwrap();

        assert_eq!(pnpm.version(&search).as_deref(), Some("10.18.3"));
        assert_eq!(pnpm.legacy_pnpm_tag(&search).as_deref(), Some("latest-10"));
        assert!(pnpm.update(&search, "12.29.0").is_err());
        assert_eq!(pnpm.update(&search, "10.19.0").unwrap(), "10.19.0");
        assert!(pnpm.update(&search, "10.18.3").is_err());
    }

    #[test]
    fn limits_old_pnpm_updaters_to_their_series() {
        assert_eq!(legacy_pnpm_major((10, 18, 3)), Some(10));
        assert_eq!(legacy_pnpm_major((11, 9, 3)), Some(11));
        assert_eq!(legacy_pnpm_major((11, 10, 0)), None);
        assert_eq!(legacy_pnpm_major((12, 0, 0)), None);
    }

    #[test]
    fn keeps_npm_global_prefix_and_uses_corepack_for_its_own_shim() {
        let fixture = tempfile::tempdir().unwrap();
        let prefix = fixture.path();
        fs::write(prefix.join("node.exe"), "").unwrap();
        let npm = prefix.join("node_modules/npm/bin");
        fs::create_dir_all(&npm).unwrap();
        fs::write(npm.join("npm-cli.js"), "").unwrap();
        let yarn = prefix.join("node_modules/yarn");
        fs::create_dir_all(&yarn).unwrap();
        fs::write(yarn.join("package.json"), r#"{"name":"yarn","version":"1.22.21"}"#).unwrap();
        let shim = prefix.join("yarn.cmd");
        fs::write(&shim, "").unwrap();
        let search = ExternalManagers { nodes: vec![], paths: vec![prefix.to_owned()] };
        let tool = search.find(PackageManager::Yarn).unwrap();
        let command = tool.update_command(&search, prefix, "1.22.22", None).unwrap();
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(args[3], "--prefix");
        assert_eq!(args[4], external_path(&fs::canonicalize(prefix).unwrap()).as_os_str());
        assert_eq!(args.last().unwrap(), &"yarn@1.22.22");

        fs::write(&shim, r#""%~dp0\node_modules\corepack\dist\yarn.js" %*"#).unwrap();
        let corepack = prefix.join("node_modules/corepack/dist");
        fs::create_dir_all(&corepack).unwrap();
        fs::write(corepack.join("corepack.js"), "").unwrap();
        fs::write(corepack.join("yarn.js"), "").unwrap();
        let tool = search.find(PackageManager::Yarn).unwrap();
        let command = tool.update_command(&search, prefix, "4.10.3", None).unwrap();
        let args: Vec<_> = command.get_args().skip(1).collect();
        assert_eq!(args, ["install", "--global", "yarn@4.10.3"]);
    }

    #[test]
    fn reads_the_deno_version_and_ignores_its_embedded_engine_versions() {
        assert_eq!(
            parse_version(
                Some(PackageManager::Deno),
                "deno 2.5.6 (stable, release, x86_64-pc-windows-msvc)\nv8 14.0.0\n"
            ),
            Some("2.5.6".into()),
        );
        assert!(parse_version(Some(PackageManager::Deno), "v8 14.0.0").is_none());
    }
}
