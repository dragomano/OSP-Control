use super::{
    Module, Preview, error, numeric_version, render,
    web::{Engine, Site},
};
use crate::{
    error::CommandError,
    node_package_manager::{self, PackageManager},
    project_workspace::{child, read},
};
use serde::Serialize;
use serde_json::Value;
use std::{
    net::IpAddr,
    path::{Path, PathBuf},
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Node {
    pub(super) module: Module,
    pub(super) backend_port: u16,
    pub(super) command: Option<Vec<String>>,
    pub(super) package_manager: Option<&'static str>,
}

pub(super) fn local_backend(value: &str) -> bool {
    let value = value.trim().trim_matches(['"', '[', ']']);
    value.is_empty()
        || value.eq_ignore_ascii_case("localhost")
        || value.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

fn application_dir(dir: &Path, relative: &str) -> Result<PathBuf, CommandError> {
    let mut result = dir.to_path_buf();
    if relative != "." {
        for part in relative.split('/') {
            result = child(&result, part)?;
        }
    }
    Ok(result)
}

fn configured_version(package: &Value) -> Option<(PackageManager, Option<&str>)> {
    let configured = package.get("packageManager")?.as_str()?;
    let (manager, release) = configured.split_once('@').unwrap_or((configured, ""));
    let release = release.split_once('+').map_or(release, |(version, _)| version);
    let exact =
        numeric_version(release).filter(|version| *version == release && version.split('.').count() == 3);
    Some((PackageManager::from_name(manager)?, exact))
}

const LOCKS: &[(PackageManager, &[&str])] = &[
    (PackageManager::Npm, &["npm-shrinkwrap.json", "package-lock.json"]),
    (PackageManager::Pnpm, &["pnpm-lock.yaml"]),
    (PackageManager::Yarn, &["yarn.lock"]),
    (PackageManager::Bun, &["bun.lock", "bun.lockb"]),
    (PackageManager::Deno, &["deno.lock"]),
];

fn program(value: &str) -> &str {
    value.strip_suffix(".cmd").or_else(|| value.strip_suffix(".exe")).unwrap_or(value)
}

fn script_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_:.".contains(&byte))
}

fn node_entry(dir: &Path, value: &str) -> Option<String> {
    let value = value.replace('\\', "/");
    let value = value.strip_prefix("./").unwrap_or(&value);
    if ![".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].iter().any(|ext| value.ends_with(ext)) {
        return None;
    }
    if !value.split('/').all(|part| {
        !part.is_empty()
            && part != ".."
            && part != "."
            && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
    }) {
        return None;
    }
    application_dir(dir, value).ok()?.is_file().then(|| format!("./{value}"))
}

fn launch(dir: &Path, explicit: &str, scripts: &Value, manager: PackageManager) -> Option<Vec<String>> {
    let explicit = explicit.trim();
    let run = |script: &str| {
        (script_name(script) && scripts.get(script).and_then(Value::as_str).is_some())
            .then(|| vec![manager.name().into(), "run".into(), script.into()])
    };
    if explicit.is_empty() {
        return run("start").or_else(|| run("dev"));
    }
    let words: Vec<_> = explicit.split_whitespace().collect();
    match words.as_slice() {
        [executable, script] if program(executable) == "node" => {
            Some(vec!["node".into(), node_entry(dir, script)?])
        }
        [executable, "--watch", script] if program(executable) == "node" => {
            Some(vec!["node".into(), "--watch".into(), node_entry(dir, script)?])
        }
        [executable, "run", script] if program(executable) == manager.name() => run(script),
        [executable, "start"] if program(executable) == manager.name() => run("start"),
        _ => None,
    }
}

fn install_command(manager: PackageManager, locked: bool, modern_yarn: bool) -> Option<&'static str> {
    match (manager, locked) {
        (PackageManager::Npm, true) => Some("npm ci"),
        (PackageManager::Npm, false) => Some("npm install"),
        (PackageManager::Pnpm, true) => Some("pnpm install --frozen-lockfile"),
        (PackageManager::Pnpm, false) => Some("pnpm install"),
        (PackageManager::Yarn, true) if modern_yarn => Some("yarn install --immutable"),
        (PackageManager::Yarn, true) => Some("yarn install --frozen-lockfile"),
        (PackageManager::Yarn, false) => Some("yarn install"),
        (PackageManager::Bun, true) => Some("bun install --frozen-lockfile"),
        (PackageManager::Bun, false) => Some("bun install"),
        (PackageManager::Deno, _) => None,
    }
}

fn tooling(
    image: &str,
    major: u32,
    manager: PackageManager,
    release: Option<&str>,
    modern_yarn: bool,
    warnings: &mut Vec<CommandError>,
) -> Option<String> {
    let package = match manager {
        PackageManager::Npm | PackageManager::Pnpm | PackageManager::Bun => Some(manager.name()),
        PackageManager::Yarn if !modern_yarn => Some("yarn"),
        _ => None,
    };
    if let Some((package, release)) = package.zip(release) {
        return Some(format!(
            "FROM {image}\nRUN npm install --global --prefix /opt/osp-tools {package}@{release}\nENV PATH=/opt/osp-tools/bin:$PATH\n"
        ));
    }
    if manager == PackageManager::Npm || (manager == PackageManager::Yarn && !modern_yarn && major <= 25) {
        return None;
    }
    warnings.push(error("dockerExport.nodeManagerManual").with("manager", manager.name()));
    Some(format!("FROM {image}\n# Install the project's package manager here.\n"))
}

pub(super) fn prepare(
    base: &Path,
    domain: &str,
    server: Engine,
    engine: &str,
    backend_port: u16,
    explicit: &str,
    preview: &mut Preview,
) -> Result<(), CommandError> {
    let version = engine
        .split_once('-')
        .and_then(|(_, value)| numeric_version(value))
        .ok_or_else(|| error("err.dockerExportVersion").with("module", engine))?;
    let major = version
        .split('.')
        .next()
        .and_then(|major| major.parse::<u32>().ok())
        .ok_or_else(|| error("err.dockerExportVersion").with("module", engine))?;
    let module = Module {
        name: engine.into(),
        image: format!("node:{version}"),
        exact_version: version.split('.').count() == 3,
        profile: None,
    };
    if !module.exact_version {
        preview.warnings.push(error("dockerExport.version").with("image", &module.image));
    }
    let dir = application_dir(base, &preview.project_root)?;
    if dir != base && child(&dir, ".env")?.is_file() && !child(base, ".env")?.is_file() {
        preview.warnings.push(error("dockerExport.environment"));
    }
    let manifest = read(&child(&dir, "package.json")?)?;
    let package: Value = match manifest.as_deref().map(serde_json::from_str).transpose() {
        Ok(Some(package)) if Value::is_object(&package) => package,
        Ok(None) => Value::Null,
        _ => {
            preview.warnings.push(error("dockerExport.nodeManifest"));
            Value::Null
        }
    };
    let dependencies = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
        .iter()
        .any(|key| package[*key].as_object().is_some_and(|value| !value.is_empty()));
    let mut workspace = package.get("workspaces").is_some();
    for ancestor in dir.ancestors().take_while(|path| path.starts_with(base)) {
        workspace |= child(ancestor, "pnpm-workspace.yaml")?.is_file();
        if ancestor != dir {
            let parent_package = read(&child(ancestor, "package.json")?)?;
            workspace |= parent_package
                .as_deref()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
                .is_some_and(|value| value.get("workspaces").is_some());
        }
    }
    let mut lock_managers = Vec::new();
    for (manager, locks) in LOCKS {
        for filename in *locks {
            if child(&dir, filename)?.is_file() {
                lock_managers.push(*manager);
                break;
            }
        }
    }
    let configured = configured_version(&package);
    let preference = node_package_manager::preference(base).unwrap_or_else(|_| {
        preview.warnings.push(error("dockerExport.nodeManifest"));
        None
    });
    let explicit_manager =
        explicit.split_whitespace().next().and_then(|word| PackageManager::from_name(program(word)));
    let manager = explicit_manager
        .or(configured.map(|(manager, _)| manager))
        .or(preference)
        .or_else(|| if lock_managers.len() == 1 { lock_managers.first().copied() } else { None })
        .unwrap_or(PackageManager::Npm);
    let locked = lock_managers.contains(&manager);
    let manager_conflict = configured.is_some_and(|(configured, _)| configured != manager)
        || preference.is_some_and(|preference| preference != manager)
        || lock_managers.iter().any(|locked| *locked != manager);
    let mut command = launch(&dir, explicit, &package["scripts"], manager);
    let uses_manager = dependencies
        || workspace
        || explicit_manager.is_some()
        || command
            .as_ref()
            .is_some_and(|command| command.first().is_some_and(|program| program == manager.name()));
    let vite = command.as_mut().is_some_and(|args| {
        let Some(script) = args.get(2).filter(|_| args.get(1).is_some_and(|verb| verb == "run")) else {
            return false;
        };
        if !matches!(
            package["scripts"][script].as_str().map(str::trim),
            Some("vite" | "vite dev" | "vite serve")
        ) {
            return false;
        }
        if manager == PackageManager::Npm {
            args.push("--".into());
        }
        args.extend([
            "--host".into(),
            "0.0.0.0".into(),
            "--port".into(),
            backend_port.to_string(),
            "--strictPort".into(),
        ]);
        true
    });
    let release =
        configured.filter(|(configured, _)| *configured == manager).and_then(|(_, version)| version);
    let modern_yarn = manager == PackageManager::Yarn
        && (release.is_some_and(|release| !release.starts_with("1."))
            || child(&dir, ".yarnrc.yml")?.is_file());
    let need_install = dependencies || workspace;
    let install_command = if need_install && !workspace && !manager_conflict {
        install_command(manager, locked, modern_yarn)
            .map(|command| format!("docker compose run --rm --build app {command}"))
    } else {
        None
    };
    let warnings = &mut preview.warnings;
    warnings.push(error("dockerExport.nodeListen").with("port", backend_port.to_string()));
    if command.is_none() {
        warnings.push(error("dockerExport.nodeCommandManual"));
    }
    if uses_manager && manager_conflict {
        warnings.push(error("dockerExport.nodeManagerConflict"));
    }
    if workspace {
        warnings.push(error("dockerExport.nodeWorkspace"));
    }
    if need_install && !locked && !workspace && !manager_conflict {
        warnings.push(error("dockerExport.nodeLock"));
    }
    if let Some(command) = &install_command {
        warnings.push(error("dockerExport.nodeInstall").with("command", command));
    }
    if vite {
        warnings.push(error("dockerExport.nodeVite").with("domain", domain));
    }
    let dockerfile = uses_manager
        .then(|| tooling(&module.image, major, manager, release, modern_yarn, warnings))
        .flatten();
    let node = Node { module, backend_port, command, package_manager: uses_manager.then(|| manager.name()) };
    render_files(domain, server, preview, &node, dockerfile, need_install, vite);
    preview.node = Some(node);
    Ok(())
}

fn render_files(
    domain: &str,
    engine: Engine,
    preview: &mut Preview,
    node: &Node,
    dockerfile: Option<String>,
    isolate_dependencies: bool,
    vite: bool,
) {
    let root = render::container_root(&preview.project_root);
    let working_dir = render::quoted(root.clone());
    let backend = node.backend_port;
    let runtime = if dockerfile.is_some() {
        "    build:\n      context: .\n      dockerfile: node.Dockerfile\n".into()
    } else {
        format!("    image: {}\n", node.module.image)
    };
    let command = node.command.as_ref().map_or_else(
        || r#"["node","-e","console.error('Set the app command in compose.yaml'); process.exit(1)"]"#.into(),
        |command| serde_json::json!(command).to_string(),
    );
    let mut compose = render::web_service(engine, preview);
    compose.push_str(&format!(
        r#"    depends_on:
      app:
        condition: service_healthy
  app:
{runtime}    init: true
    working_dir: {working_dir}
    command: {command}
    environment:
      HOST: "0.0.0.0"
      PORT: "{backend}"
"#,
    ));
    if vite {
        compose.push_str(&format!("      __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: {domain}\n"));
    }
    compose.push_str(
        r#"    healthcheck:
      test: ["CMD", "node", "-e", "const s=require('node:net').connect(Number(process.env.PORT),'app'); s.on('connect',()=>s.end()); s.on('error',()=>process.exit(1));"]
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 10s
    volumes:
      - ../..:/app
"#,
    );
    if isolate_dependencies {
        let target = render::quoted(format!("{root}/node_modules"));
        compose.push_str(&format!(
            "      - type: volume\n        source: node-deps\n        target: {target}\n        volume:\n          nocopy: true\nvolumes:\n  node-deps:\n"
        ));
    }
    preview.files =
        render::bundle(domain, engine, preview, Site::Proxy(backend), compose, render::HTTP_PORT_ENV.into());
    if let Some(dockerfile) = dockerfile {
        preview.files.insert("node.Dockerfile", dockerfile);
        preview.files.insert(".dockerignore", "*\n!node.Dockerfile\n".into());
    }
}
