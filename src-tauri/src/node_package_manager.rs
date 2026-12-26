use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

use node_semver::Version;
use serde::{Deserialize, Serialize};

use crate::{
    error::CommandError,
    node_package_manager_install::{managed_entry, managed_version},
    node_package_manager_update::ExternalManagers,
    paths::{external_path, hidden_command, resolve_installation},
    project_workspace::{base, child, read, sections_at},
    projects::{node_options, read_global_project_engines},
};

pub(crate) const HIDDEN_KEY: &str = "ospanel.hiddenNodePackageManagers";
const FILE_NAME: &str = "osp-control.node-package-manager.json";
const DEPENDENCIES_FILE: &str = "osp-control.node-dependencies.json";

pub(crate) fn valid_hidden(managers: &[String]) -> bool {
    managers.len() <= PackageManager::ALL.len()
        && managers.iter().all(|name| PackageManager::ALL.iter().any(|manager| manager.name() == name))
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PackageManager {
    Npm,
    Pnpm,
    Yarn,
    Bun,
    Deno,
}

pub(crate) const LOCKS: &[(PackageManager, &[&str])] = &[
    (PackageManager::Npm, &["npm-shrinkwrap.json", "package-lock.json"]),
    (PackageManager::Pnpm, &["pnpm-lock.yaml"]),
    (PackageManager::Yarn, &["yarn.lock"]),
    (PackageManager::Bun, &["bun.lock", "bun.lockb"]),
    (PackageManager::Deno, &["deno.lock"]),
];

pub(crate) fn has_lockfile(dir: &Path, manager: PackageManager) -> Result<bool, CommandError> {
    let names = LOCKS.iter().find(|(kind, _)| *kind == manager).map(|(_, names)| *names).unwrap_or(&[]);
    for name in names {
        if child(dir, name)?.is_file() {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn for_dependencies(dir: &Path) -> Result<Option<PackageManager>, CommandError> {
    let package = read(&child(dir, "package.json")?)?;
    let deno = child(dir, "deno.json")?.is_file() || child(dir, "deno.jsonc")?.is_file();
    if package.is_none() && !deno {
        return Ok(None);
    }
    if let Some(package) = &package {
        let package: serde_json::Value =
            serde_json::from_str(package).map_err(|_| CommandError::new("err.projectWorkspaceInvalid"))?;
        if let Some(configured) = package.get("packageManager").and_then(serde_json::Value::as_str) {
            let name = configured.split('@').next().unwrap_or_default();
            return PackageManager::from_name(name)
                .map(Some)
                .ok_or_else(|| CommandError::new("err.nodePackageManagerRequired"));
        }
    }
    let mut locked = None;
    for &(manager, _) in LOCKS {
        if has_lockfile(dir, manager)? && locked.replace(manager).is_some() {
            return Err(CommandError::new("err.nodePackageManagerRequired"));
        }
    }
    let default = if package.is_none() { PackageManager::Deno } else { PackageManager::Npm };
    Ok(Some(locked.unwrap_or(default)))
}

pub(crate) fn project_script<'a>(dir: &Path, words: &[&'a str]) -> Option<(PackageManager, &'a str)> {
    let (manager, script) = match words {
        [] => (for_dependencies(dir).ok()??, "start"),
        [manager, "start"] => (PackageManager::from_name(manager)?, "start"),
        [manager, "run" | "task", script] => (PackageManager::from_name(manager)?, *script),
        _ => return None,
    };
    project_scripts(dir).iter().any(|name| name == script).then_some((manager, script))
}

pub(crate) fn project_scripts(dir: &Path) -> Vec<String> {
    let Some(package) = crate::project_tasks::node_package(dir) else { return Vec::new() };
    let Some(scripts) = package["scripts"].as_object() else { return Vec::new() };
    scripts
        .iter()
        .filter(|(name, value)| {
            name.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_:.".contains(&byte))
                && value.as_str().is_some_and(|command| !command.trim().is_empty())
        })
        .map(|(name, _)| name.clone())
        .collect()
}

pub(crate) fn project_manager(base: &Path, package: &Path) -> Result<PackageManager, CommandError> {
    match preference(base)? {
        Some(manager) => Ok(manager),
        None => Ok(for_dependencies(package)?.unwrap_or(PackageManager::Npm)),
    }
}

pub(crate) fn project_engine(
    root: &Path,
    settings: Option<&std::collections::BTreeMap<String, String>>,
) -> Result<String, CommandError> {
    match settings.and_then(|values| values.get("node_engine")).map(String::as_str) {
        Some(engine) if !matches!(engine, "" | "auto") => Ok(engine.to_owned()),
        _ => {
            let global =
                read_global_project_engines(root).map(|settings| settings.node_engine).unwrap_or_default();
            crate::project_templates::preferred(&node_options(root).1, &global).ok_or_else(runtime_required)
        }
    }
}

impl PackageManager {
    pub(super) const ALL: [Self; 5] = [Self::Npm, Self::Pnpm, Self::Yarn, Self::Bun, Self::Deno];

    pub(crate) fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|manager| manager.name() == name)
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Npm => "npm",
            Self::Pnpm => "pnpm",
            Self::Yarn => "yarn",
            Self::Bun => "bun",
            Self::Deno => "deno",
        }
    }

    fn unavailable(self) -> CommandError {
        CommandError::new("err.nodePackageManagerUnavailable").with("manager", self.name())
    }

    pub(crate) fn scaffold_args(
        self,
        initializer: &str,
        directory: &str,
        preset: &str,
        flags: Option<&[String]>,
    ) -> Vec<String> {
        let mut args = match self {
            Self::Npm => vec![
                "create".into(),
                "--yes".into(),
                format!("{initializer}@latest"),
                directory.into(),
                "--".into(),
            ],
            Self::Deno => vec![
                "create".into(),
                "--yes".into(),
                format!("npm:{initializer}"),
                "--".into(),
                directory.into(),
            ],
            _ => vec!["create".into(), initializer.into(), directory.into()],
        };
        args.extend(["--template", preset].map(str::to_owned));
        if let Some(flags) = flags {
            args.extend_from_slice(flags);
        } else {
            args.extend(["--no-interactive", "--no-immediate"].map(str::to_owned));
        }
        args
    }

    pub(crate) fn add_args(self, packages: &[String]) -> Vec<String> {
        let args: &[&str] = match self {
            Self::Npm => &["install", "--no-audit", "--no-fund"],
            Self::Deno => {
                &["add", "--package-json", "--node-modules-dir=manual", "--node-modules-linker=hoisted"]
            }
            _ => &["add"],
        };
        args.iter().map(|arg| (*arg).into()).chain(packages.iter().cloned()).collect()
    }
}

fn node_dir(root: &Path, engine: &str) -> Result<PathBuf, CommandError> {
    if engine == crate::system_runtimes::SYSTEM_NODE_ENGINE {
        return crate::system_runtimes::project_node_dir(root);
    }
    let version = engine
        .strip_prefix("Node-")
        .filter(|version| {
            version.split('.').count() == 3 && version.split('.').all(|part| part.parse::<u32>().is_ok())
        })
        .ok_or_else(runtime_required)?;
    child(&child(&child(root, "addons")?, "NVM")?, &format!("v{version}"))
}

pub(crate) fn effective_engine(root: &Path, dir: &Path, domain: &str) -> Result<String, CommandError> {
    let sections = sections_at(dir)?;
    match sections.get(domain).and_then(|values| values.get("node_engine")).map(String::as_str) {
        None | Some("" | "auto") => Ok(read_global_project_engines(root)?.node_engine),
        Some(engine) => Ok(engine.into()),
    }
}

fn runtime_required() -> CommandError {
    CommandError::new("err.projectTemplateModule").with("module", "Node.js")
}

pub(super) fn user_paths() -> Vec<PathBuf> {
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default()).collect();
    for (variable, relative) in [
        ("BUN_INSTALL", "bin"),
        ("DENO_INSTALL", "bin"),
        ("PNPM_HOME", ""),
        ("PNPM_HOME", "bin"),
        ("APPDATA", "npm"),
        ("LOCALAPPDATA", "pnpm"),
        ("LOCALAPPDATA", "pnpm/bin"),
        ("LOCALAPPDATA", "Yarn/bin"),
        ("USERPROFILE", ".bun/bin"),
        ("USERPROFILE", ".deno/bin"),
        ("USERPROFILE", ".volta/bin"),
    ] {
        if let Some(path) = env::var_os(variable).filter(|path| !path.is_empty()) {
            dirs.push(PathBuf::from(path).join(relative));
        }
    }
    dirs.retain(|dir| dir.is_absolute());
    dirs
}

pub(super) fn bundled_npm(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let node = child(dir, "node.exe").ok()?;
    let cli =
        child(&child(&child(&child(dir, "node_modules").ok()?, "npm").ok()?, "bin").ok()?, "npm-cli.js")
            .ok()?;
    (node.is_file() && cli.is_file()).then_some((node, cli))
}

pub(super) fn on_path(
    manager: PackageManager,
    dirs: impl IntoIterator<Item = impl AsRef<Path>>,
) -> Option<PathBuf> {
    dirs.into_iter().find_map(|dir| {
        ["exe", "cmd", "bat"].iter().find_map(|suffix| {
            let path = dir.as_ref().join(format!("{}.{suffix}", manager.name()));
            path.is_file().then_some(path)
        })
    })
}

pub(super) fn node_installations(root: &Path, selected: Option<&str>) -> Vec<(String, PathBuf)> {
    let mut engines = node_options(root).1;
    if let Some(engine) = selected {
        engines.retain(|candidate| candidate == engine);
    }
    if selected.is_none_or(|engine| engine == crate::system_runtimes::SYSTEM_NODE_ENGINE) {
        engines.push(crate::system_runtimes::SYSTEM_NODE_ENGINE.into());
    }
    engines.into_iter().filter_map(|engine| Some((engine.clone(), node_dir(root, &engine).ok()?))).collect()
}

fn node_version(engine: &str, dir: &Path) -> Option<Version> {
    if engine == crate::system_runtimes::SYSTEM_NODE_ENGINE {
        let node = child(dir, "node.exe").ok()?;
        return crate::system_runtimes::Runtime::Node.read_version(&node)?.parse().ok();
    }
    engine.strip_prefix("Node-")?.parse().ok()
}

pub(super) fn node_versions(root: &Path) -> Vec<Version> {
    node_installations(root, None).iter().filter_map(|(engine, dir)| node_version(engine, dir)).collect()
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum ManagerSource {
    Managed,
    Bundled,
    External,
    Missing,
}

#[derive(Serialize)]
pub(crate) struct PackageManagerDetails {
    manager: PackageManager,
    source: ManagerSource,
    version: Option<String>,
}

#[tauri::command]
pub(crate) async fn get_node_package_manager_details(
    custom_path: Option<String>,
) -> Result<Vec<PackageManagerDetails>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_installation(custom_path.as_deref()).ok();
        let external = ExternalManagers::discover(root.as_deref());
        Ok(std::thread::scope(|scope| {
            PackageManager::ALL
                .map(|manager| {
                    let external = &external;
                    let root = root.as_deref();
                    (
                        manager,
                        scope.spawn(move || {
                            if let Some(version) = root.and_then(|root| managed_version(root, manager)) {
                                return (ManagerSource::Managed, Some(version));
                            }
                            let Some(tool) = external.find(manager) else {
                                return (ManagerSource::Missing, None);
                            };
                            let source =
                                if tool.bundled { ManagerSource::Bundled } else { ManagerSource::External };
                            (source, tool.version(&external))
                        }),
                    )
                })
                .into_iter()
                .map(|(manager, work)| {
                    let (source, version) = work.join().unwrap_or((ManagerSource::External, None));
                    PackageManagerDetails { manager, source, version }
                })
                .collect()
        }))
    })
    .await
    .map_err(|_| CommandError::new("err.nodeManagerDetect"))?
}

#[tauri::command]
pub(crate) async fn get_node_package_managers(
    custom_path: Option<String>,
    node_engine: Option<String>,
) -> Result<Vec<PackageManager>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_installation(custom_path.as_deref()).ok();
        installed(root.as_deref(), node_engine.as_deref(), &user_paths())
    })
    .await
    .map_err(|_| CommandError::new("err.nodeManagerDetect"))
}

fn installed(root: Option<&Path>, node_engine: Option<&str>, system_dirs: &[PathBuf]) -> Vec<PackageManager> {
    let nodes = root.map(|root| node_installations(root, node_engine)).unwrap_or_default();
    let managed_nodes = if root.is_some_and(|root| {
        [PackageManager::Npm, PackageManager::Yarn]
            .iter()
            .any(|&manager| managed_version(root, manager).is_some())
    }) {
        nodes.iter().filter_map(|(engine, dir)| node_version(engine, dir)).collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    PackageManager::ALL
        .into_iter()
        .filter(|&manager| {
            root.is_some_and(|root| managed_entry(root, manager, &managed_nodes).is_some())
                || (manager == PackageManager::Npm && nodes.iter().any(|(_, dir)| bundled_npm(dir).is_some()))
                || on_path(manager, nodes.iter().map(|(_, dir)| dir).chain(system_dirs)).is_some()
        })
        .collect()
}

fn project_file(dir: &Path) -> Result<PathBuf, CommandError> {
    child(&child(dir, ".osp")?, FILE_NAME)
}

pub(crate) fn preference(dir: &Path) -> Result<Option<PackageManager>, CommandError> {
    read(&project_file(dir)?)?
        .map(|contents| serde_json::from_str(&contents))
        .transpose()
        .map(Option::flatten)
        .map_err(|_| CommandError::new("err.projectWorkspaceInvalid"))
}

fn write_project_data(dir: &Path, name: &str, data: &[u8]) -> Result<(), CommandError> {
    let osp = crate::composer_installer::ensure_dir(dir, ".osp")?;
    let path = child(&osp, name)?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let temporary = osp.join(format!(".node-manager-{}-{stamp}.tmp", std::process::id()));
    let mut output = fs::OpenOptions::new().create_new(true).write(true).open(&temporary)?;
    let result = (|| -> Result<(), CommandError> {
        output.write_all(data)?;
        output.sync_all()?;
        drop(output);
        fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[tauri::command]
pub(crate) async fn save_project_node_package_manager(
    domain: String,
    base_dir: String,
    manager: Option<PackageManager>,
    custom_path: Option<String>,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::module_updates::mutation()?;
        let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
        let dir = base(&root, &domain, &base_dir)?;
        if let Some(manager) = manager
            && !installed(Some(&root), None, &user_paths()).contains(&manager)
        {
            return Err(manager.unavailable());
        }
        let json = serde_json::to_string(&manager).expect("package manager is a string or null");
        write_project_data(&dir, FILE_NAME, json.as_bytes())
    })
    .await
    .map_err(|_| CommandError::new("err.projectWorkspaceInvalid"))?
}

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
struct DependencyInstall {
    manager: PackageManager,
    project_dir: PathBuf,
    node_dir: PathBuf,
}

pub(crate) struct Runner {
    pub manager: PackageManager,
    node_dir: PathBuf,
    executable: PathBuf,
    cli: Option<PathBuf>,
    scripts_use_node: bool,
}

impl Runner {
    pub(crate) fn resolve(root: &Path, engine: &str, manager: PackageManager) -> Result<Self, CommandError> {
        if engine != crate::system_runtimes::SYSTEM_NODE_ENGINE
            && !node_options(root).1.iter().any(|version| version == engine)
        {
            return Err(runtime_required());
        }
        let node_dir = node_dir(root, engine)?;
        let managed = managed_version(root, manager).and_then(|_| {
            let versions = if matches!(manager, PackageManager::Npm | PackageManager::Yarn) {
                node_version(engine, &node_dir).into_iter().collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            managed_entry(root, manager, &versions)
        });
        let (executable, cli) = if let Some((path, needs_node)) = managed {
            if needs_node { (child(&node_dir, "node.exe")?, Some(path)) } else { (path, None) }
        } else if let Some((node, cli)) =
            (manager == PackageManager::Npm).then(|| bundled_npm(&node_dir)).flatten()
        {
            (node, Some(cli))
        } else {
            let path = on_path(manager, std::iter::once(&node_dir).chain(&user_paths()))
                .ok_or_else(|| manager.unavailable())?;
            (path, None)
        };
        let scripts_use_node = manager == PackageManager::Deno
            && engine
                .strip_prefix("Node-")
                .and_then(|version| version.split('.').next())
                .and_then(|major| major.parse::<u32>().ok())
                .is_some_and(|major| major >= 22);
        Ok(Self { manager, node_dir, executable, cli, scripts_use_node })
    }

    pub(crate) fn command(
        &self,
        dir: &Path,
        visible: bool,
        extra_paths: &[PathBuf],
    ) -> Result<Command, CommandError> {
        let mut command = self.command_for(&self.executable, dir, visible, extra_paths)?;
        if let Some(cli) = &self.cli {
            command.arg(external_path(cli));
        }
        Ok(command)
    }

    fn command_for(
        &self,
        executable: &Path,
        dir: &Path,
        visible: bool,
        extra_paths: &[PathBuf],
    ) -> Result<Command, CommandError> {
        let executable = external_path(executable);
        let search = env::join_paths(
            std::iter::once(external_path(&self.node_dir))
                .chain(executable.parent().map(Path::to_path_buf))
                .chain(extra_paths.iter().map(|path| external_path(path)))
                .chain(user_paths()),
        )
        .map_err(|_| runtime_required())?;
        let mut command = if visible { Command::new(executable) } else { hidden_command(executable) };
        command.current_dir(external_path(dir)).env("PATH", search);
        Ok(command)
    }

    pub(crate) fn install_args(&self) -> &'static [&'static str] {
        match self.manager {
            PackageManager::Npm => &["install", "--include=dev", "--no-audit", "--no-fund"],
            PackageManager::Deno => {
                &["install", "--node-modules-dir=manual", "--node-modules-linker=hoisted"]
            }
            _ => &["install"],
        }
    }

    pub(crate) fn yarn_classic(&self, dir: &Path) -> Result<bool, CommandError> {
        let version = self.command(dir, false, &[])?.arg("--version").output()?;
        Ok(version.status.success() && String::from_utf8_lossy(&version.stdout).trim().starts_with("1."))
    }

    pub(crate) fn update_args(&self, dir: &Path) -> Result<&'static [&'static str], CommandError> {
        Ok(match self.manager {
            PackageManager::Npm => &["update", "--include=dev", "--no-audit", "--no-fund"],
            PackageManager::Yarn if self.yarn_classic(dir)? => &["upgrade", "--non-interactive"],
            PackageManager::Yarn => &["up", "-R", "*", "@*/*"],
            _ => &["update"],
        })
    }

    fn dependency_install(&self, dir: &Path) -> DependencyInstall {
        DependencyInstall {
            manager: self.manager,
            project_dir: dir.to_path_buf(),
            node_dir: self.node_dir.clone(),
        }
    }

    pub(crate) fn dependencies_current(&self, dir: &Path) -> Result<bool, CommandError> {
        let state = read(&child(&child(dir, ".osp")?, DEPENDENCIES_FILE)?)?;
        Ok(state.and_then(|json| serde_json::from_str::<DependencyInstall>(&json).ok())
            == Some(self.dependency_install(dir)))
    }

    pub(crate) fn remember_dependencies(&self, dir: &Path) -> Result<(), CommandError> {
        let data = serde_json::to_vec(&self.dependency_install(dir))
            .map_err(|_| CommandError::new("err.projectWorkspaceInvalid"))?;
        write_project_data(dir, DEPENDENCIES_FILE, &data)
    }

    pub(crate) fn script_command(
        &self,
        dir: &Path,
        visible: bool,
        extra_paths: &[PathBuf],
        script: &str,
    ) -> Result<Command, CommandError> {
        // Deno task executes npm binaries under Deno, where some Node tools can hang.
        if self.scripts_use_node {
            let mut command =
                self.command_for(&child(&self.node_dir, "node.exe")?, dir, visible, extra_paths)?;
            command.args(["--run", script]);
            return Ok(command);
        }
        let mut command = self.command(dir, visible, extra_paths)?;
        command.args([if self.manager == PackageManager::Deno { "task" } else { "run" }, script]);
        Ok(command)
    }

    pub(crate) fn script_console(&self, dir: &Path, script: &str) -> Result<Command, CommandError> {
        let mut command = self.script_command(dir, true, &[], script)?;
        // Closing the console stops its script and child processes.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0000_0010); // CREATE_NEW_CONSOLE
        }
        Ok(command)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_the_saved_manager_before_the_manifest_and_lockfile() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = env::temp_dir().join(format!("osp-manager-order-{}-{stamp}", std::process::id()));
        let package = root.join("source");
        fs::create_dir_all(&package).unwrap();
        let manifest = package.join("package.json");
        let lockfile = package.join("pnpm-lock.yaml");
        fs::write(&manifest, r#"{"packageManager":"yarn@4.0.0"}"#).unwrap();
        fs::write(&lockfile, "").unwrap();

        assert_eq!(project_manager(&root, &package).unwrap(), PackageManager::Yarn);
        write_project_data(&root, FILE_NAME, br#""bun""#).unwrap();
        assert_eq!(project_manager(&root, &package).unwrap(), PackageManager::Bun);

        write_project_data(&root, FILE_NAME, b"null").unwrap();
        fs::write(&manifest, "{}").unwrap();
        assert_eq!(project_manager(&root, &package).unwrap(), PackageManager::Pnpm);
        let other_lockfile = package.join("yarn.lock");
        fs::write(&other_lockfile, "").unwrap();
        assert_eq!(project_manager(&root, &package).unwrap_err().code, "err.nodePackageManagerRequired");
        fs::remove_file(other_lockfile).unwrap();
        fs::remove_file(lockfile).unwrap();
        fs::write(package.join("deno.json"), "{}").unwrap();
        assert_eq!(project_manager(&root, &package).unwrap(), PackageManager::Npm);
        fs::remove_file(manifest).unwrap();
        assert_eq!(for_dependencies(&package).unwrap(), Some(PackageManager::Deno));
        assert_eq!(root.parent(), Some(env::temp_dir().as_path()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn detects_system_managers_and_scopes_nvm_managers_to_the_chosen_node() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = env::temp_dir().join(format!("osp-managers-{}-{stamp}", std::process::id()));
        let older = root.join("addons/NVM/v22.0.0");
        let newer = root.join("addons/NVM/v24.0.0");
        let scripts = root.join("system tools");
        fs::create_dir_all(older.join("node_modules/npm/bin")).unwrap();
        fs::create_dir_all(&newer).unwrap();
        fs::create_dir(&scripts).unwrap();
        for path in [
            older.parent().unwrap().join("nvm.exe"),
            older.join("node.exe"),
            older.join("node_modules/npm/bin/npm-cli.js"),
            newer.join("node.exe"),
            newer.join("pnpm.cmd"),
            scripts.join("bun.exe"),
            scripts.join("deno.exe"),
        ] {
            fs::write(path, "").unwrap();
        }
        assert_eq!(
            installed(Some(&root), None, std::slice::from_ref(&scripts)),
            [PackageManager::Npm, PackageManager::Pnpm, PackageManager::Bun, PackageManager::Deno]
        );
        assert_eq!(
            installed(Some(&root), Some("Node-24.0.0"), std::slice::from_ref(&scripts)),
            [PackageManager::Pnpm, PackageManager::Bun, PackageManager::Deno]
        );
        let runner = Runner::resolve(&root, "Node-22.0.0", PackageManager::Npm).unwrap();
        assert!(!runner.dependencies_current(&scripts).unwrap());
        runner.remember_dependencies(&scripts).unwrap();
        assert!(runner.dependencies_current(&scripts).unwrap());
        let other = Runner::resolve(&root, "Node-24.0.0", PackageManager::Pnpm).unwrap();
        assert!(!other.dependencies_current(&scripts).unwrap());
        let moved = root.join("moved");
        fs::rename(&scripts, &moved).unwrap();
        assert!(!runner.dependencies_current(&moved).unwrap());
        fs::rename(&moved, &scripts).unwrap();
        let command = runner.command(&scripts, false, &[]).unwrap();
        assert!(command.get_program().to_string_lossy().ends_with("node.exe"));
        assert!(command.get_args().next().unwrap().to_string_lossy().ends_with("npm-cli.js"));
        #[cfg(windows)]
        {
            fs::write(newer.join("pnpm.cmd"), "@echo off\r\necho %~1 %~2\r\n").unwrap();
            let runner = Runner::resolve(&root, "Node-24.0.0", PackageManager::Pnpm).unwrap();
            assert_eq!(runner.update_args(&scripts).unwrap(), ["update"]);
            let output =
                runner.command(&scripts, false, &[]).unwrap().args(runner.install_args()).output().unwrap();
            assert!(output.status.success());
            assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "install");
            fs::write(newer.join("deno.cmd"), "@echo off\r\necho %~1 %~2\r\n").unwrap();
            let runner = Runner::resolve(&root, "Node-24.0.0", PackageManager::Deno).unwrap();
            let script = runner.script_command(&scripts, false, &[], "build").unwrap();
            assert!(script.get_program().to_string_lossy().ends_with("node.exe"));
            assert_eq!(script.get_args().collect::<Vec<_>>(), ["--run", "build"]);
        }
        assert_eq!(preference(&scripts).unwrap(), None);
        write_project_data(&scripts, FILE_NAME, br#""deno""#).unwrap();
        assert_eq!(preference(&scripts).unwrap(), Some(PackageManager::Deno));
        assert_eq!(root.parent(), Some(env::temp_dir().as_path()));
        fs::remove_dir_all(root).unwrap();
    }
}
