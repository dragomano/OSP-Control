//! Portable package managers used by OSP Control's project commands.

use std::{
    collections::BTreeMap,
    fs, io,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::read::GzDecoder;
use node_semver::{Range, Version};
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha512};

use crate::{
    composer_installer::ensure_dir,
    download_progress::{self, DownloadChannel},
    error::CommandError,
    node_package_manager::{PackageManager, node_versions},
    node_package_manager_update::ExternalManagers,
    paths::resolve_installation,
    php_releases::version,
    project_workspace::{child, read},
    update_files::{relative, safe_tree},
};

const STORE: &str = "osp-control-package-managers";
const REGISTRY: &str = "https://registry.npmjs.org";
const MAX_METADATA: u64 = 12_000_000;
const MAX_DOWNLOAD: u64 = 180_000_000;
const MAX_UNPACKED: u64 = 400_000_000;

#[derive(Clone, Copy)]
struct Package {
    name: &'static str,
    entry: &'static str,
}

impl Package {
    fn for_manager(manager: PackageManager) -> Self {
        use PackageManager::*;
        let (name, entry) = match manager {
            Npm => ("npm", "bin/npm-cli.js"),
            Yarn => ("@yarnpkg/cli-dist", "bin/yarn.js"),
            Pnpm if cfg!(target_arch = "aarch64") => ("@pnpm/exe.win32-arm64", "pnpm.exe"),
            Pnpm => ("@pnpm/exe.win32-x64", "pnpm.exe"),
            Bun if cfg!(target_arch = "aarch64") => ("@oven/bun-windows-aarch64", "bin/bun.exe"),
            Bun => ("@oven/bun-windows-x64", "bin/bun.exe"),
            Deno if cfg!(target_arch = "aarch64") => ("@deno/win32-arm64", "deno.exe"),
            Deno => ("@deno/win32-x64", "deno.exe"),
        };
        Self { name, entry }
    }

    fn requires_node(self) -> bool {
        self.entry.ends_with(".js")
    }

    fn metadata_url(self, suffix: &str) -> String {
        format!("{REGISTRY}/{}{suffix}", self.name.replace('/', "%2f"))
    }

    fn archive_url(self, version: &str) -> String {
        let filename = self.name.rsplit('/').next().unwrap_or(self.name);
        format!("{REGISTRY}/{}/-/{filename}-{version}.tgz", self.name)
    }

    fn entry_path(self, dir: &Path) -> Result<PathBuf, CommandError> {
        self.entry.split('/').try_fold(dir.to_owned(), |dir, name| child(&dir, name))
    }
}

#[derive(Default, Deserialize)]
struct Engines {
    node: Option<String>,
}

#[derive(Deserialize)]
struct LocalPackage {
    name: String,
    version: String,
    #[serde(default)]
    engines: Engines,
}

impl LocalPackage {
    fn supports(&self, nodes: &[Version]) -> bool {
        match &self.engines.node {
            Some(requirement) => {
                Range::parse(requirement).is_ok_and(|range| nodes.iter().any(|node| range.satisfies(node)))
            }
            None => !nodes.is_empty(),
        }
    }
}

#[derive(Deserialize)]
struct Dist {
    tarball: String,
    integrity: String,
}

#[derive(Deserialize)]
struct Manifest {
    #[serde(flatten)]
    local: LocalPackage,
    dist: Dist,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Packument {
    dist_tags: BTreeMap<String, String>,
    versions: BTreeMap<String, Manifest>,
}

fn store(root: &Path) -> Result<PathBuf, CommandError> {
    child(&child(root, "addons")?, STORE)
}

fn local_package(package: Package, dir: &Path) -> Option<LocalPackage> {
    if !package.entry_path(dir).ok()?.is_file() {
        return None;
    }
    let data = read(&child(dir, "package.json").ok()?).ok()??;
    let manifest: LocalPackage = serde_json::from_str(&data).ok()?;
    (manifest.name == package.name && version(&manifest.version).is_some()).then_some(manifest)
}

pub(super) fn managed_version(root: &Path, manager: PackageManager) -> Option<String> {
    let dir = child(&store(root).ok()?, manager.name()).ok()?;
    Some(local_package(Package::for_manager(manager), &dir)?.version)
}

pub(super) fn managed_entry(
    root: &Path,
    manager: PackageManager,
    nodes: &[Version],
) -> Option<(PathBuf, bool)> {
    let package = Package::for_manager(manager);
    let dir = child(&store(root).ok()?, manager.name()).ok()?;
    let manifest = local_package(package, &dir)?;
    if package.requires_node() && !manifest.supports(nodes) {
        return None;
    }
    Some((package.entry_path(&dir).ok()?, package.requires_node()))
}

fn catalog_error() -> CommandError {
    CommandError::new("err.nodeManagerCatalog")
}

fn operation_error() -> CommandError {
    CommandError::new("err.nodeManagerOperation")
}

fn client() -> Result<Client, CommandError> {
    Client::builder()
        .timeout(Duration::from_secs(60))
        .connect_timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("OSP-Control")
        .build()
        .map_err(|_| catalog_error())
}

fn json<T: DeserializeOwned>(response: Result<Response, reqwest::Error>) -> Result<T, CommandError> {
    let mut data = Vec::new();
    response
        .and_then(Response::error_for_status)
        .map_err(|_| catalog_error())?
        .take(MAX_METADATA + 1)
        .read_to_end(&mut data)
        .map_err(|_| catalog_error())?;
    if data.len() as u64 > MAX_METADATA {
        return Err(catalog_error());
    }
    serde_json::from_slice(&data).map_err(|_| catalog_error())
}

fn compatible_release(mut catalog: Packument, nodes: &[Version]) -> Option<Manifest> {
    let latest = catalog.dist_tags.get("latest")?;
    let ceiling = version(latest)?;
    let latest = catalog.versions.remove(latest)?;
    if latest.local.supports(nodes) {
        return Some(latest);
    }
    catalog
        .versions
        .into_values()
        .filter(|release| release.local.supports(nodes))
        .filter_map(|release| {
            let parsed = version(&release.local.version)?;
            (parsed < ceiling).then_some((parsed, release))
        })
        .max_by_key(|(parsed, _)| *parsed)
        .map(|(_, release)| release)
}

fn node_release(client: &Client, name: &str, nodes: &[Version]) -> Result<Option<Manifest>, CommandError> {
    if nodes.is_empty() {
        return Ok(None);
    }
    let catalog = json(
        client
            .get(format!("{REGISTRY}/{}", name.replace('/', "%2f")))
            .header("Accept", "application/vnd.npm.install-v1+json")
            .send(),
    )?;
    Ok(compatible_release(catalog, nodes))
}

fn latest_release(
    client: &Client,
    manager: PackageManager,
    nodes: &[Version],
) -> Result<Option<Manifest>, CommandError> {
    let package = Package::for_manager(manager);
    if package.requires_node() {
        return node_release(client, package.name, nodes);
    }
    if manager == PackageManager::Pnpm {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Pnpm {
            optional_dependencies: BTreeMap<String, String>,
        }
        // The platform package's latest tag can lag behind pnpm's public release.
        let release: Pnpm = json(client.get(format!("{REGISTRY}/pnpm/latest")).send())?;
        let number = release
            .optional_dependencies
            .get(package.name)
            .filter(|number| version(number).is_some())
            .ok_or_else(catalog_error)?;
        return json(client.get(package.metadata_url(&format!("/{number}"))).send()).map(Some);
    }
    json(client.get(package.metadata_url("/latest")).send()).map(Some)
}

fn offered_release(
    client: &Client,
    external: &ExternalManagers,
    root: Option<&Path>,
    manager: PackageManager,
    nodes: &[Version],
) -> Result<Option<Manifest>, CommandError> {
    if root.and_then(|root| managed_version(root, manager)).is_none()
        && let Some(tool) = external.find(manager)
    {
        if !tool.can_update() {
            return Ok(None);
        }
        if let Some(tag) = tool.legacy_pnpm_tag(external) {
            return json(client.get(format!("{REGISTRY}/pnpm/{tag}")).send()).map(Some);
        }
        if let Some(name) = tool.npm_release(external) {
            let node = tool.node_version(external);
            return node_release(client, name, node.as_slice());
        }
    }
    latest_release(client, manager, nodes)
}

#[derive(Serialize)]
pub(crate) struct PackageManagerRelease {
    manager: PackageManager,
    version: Option<String>,
    failed: bool,
}

#[tauri::command]
pub(crate) async fn get_node_package_manager_releases(
    custom_path: Option<String>,
) -> Result<Vec<PackageManagerRelease>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_installation(custom_path.as_deref()).ok();
        let nodes = root.as_deref().map(node_versions).unwrap_or_default();
        let external = ExternalManagers::discover(root.as_deref());
        let client = client()?;
        Ok(std::thread::scope(|scope| {
            PackageManager::ALL
                .map(|manager| {
                    let client = &client;
                    let nodes = &nodes;
                    let external = &external;
                    let root = root.as_deref();
                    (manager, scope.spawn(move || offered_release(client, external, root, manager, nodes)))
                })
                .into_iter()
                .map(|(manager, work)| {
                    let result = work.join().ok().and_then(Result::ok);
                    let failed = result.is_none();
                    let version = result.flatten().map(|manifest| manifest.local.version);
                    PackageManagerRelease { manager, version, failed }
                })
                .collect()
        }))
    })
    .await
    .map_err(|_| catalog_error())?
}

fn unpack(archive: fs::File, dir: &Path) -> Result<(), CommandError> {
    let contents = GzDecoder::new(archive).take(MAX_UNPACKED);
    let mut archive = tar::Archive::new(contents);
    for (index, entry) in archive.entries()?.enumerate() {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        if index >= 20_000 || (!kind.is_file() && !kind.is_dir()) {
            return Err(CommandError::new("err.accessDenied"));
        }
        let name = entry.path_bytes();
        let name = std::str::from_utf8(&name)
            .ok()
            .and_then(|name| name.strip_prefix("package/"))
            .ok_or_else(|| CommandError::new("err.accessDenied"))?;
        if kind.is_dir() && name.is_empty() {
            continue;
        }
        let out = dir.join(relative(name)?);
        if kind.is_dir() {
            fs::create_dir_all(&out)?;
        } else {
            fs::create_dir_all(out.parent().unwrap_or(dir))?;
            let mut file = fs::File::create_new(out)?;
            let size = io::copy(&mut entry, &mut file)?;
            if size != entry.size() {
                return Err(CommandError::new("err.accessDenied"));
            }
        }
    }
    if archive.into_inner().limit() == 0 {
        return Err(CommandError::new("err.accessDenied"));
    }
    safe_tree(dir)
}

fn download(
    client: &Client,
    package: Package,
    release: &Manifest,
    stage: &Path,
    on_progress: &DownloadChannel,
) -> Result<PathBuf, CommandError> {
    let invalid = operation_error;
    let url = package.archive_url(&release.local.version);
    if release.dist.tarball != url || release.local.name != package.name {
        return Err(invalid());
    }
    let expected = STANDARD
        .decode(release.dist.integrity.strip_prefix("sha512-").ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    let response = client.get(url).send().and_then(Response::error_for_status).map_err(|_| invalid())?;
    let total = response.content_length().filter(|size| *size <= MAX_DOWNLOAD);
    let path = stage.join("download.tgz");
    let mut output = fs::File::create_new(&path)?;
    let size = download_progress::transfer(response.take(MAX_DOWNLOAD + 1), &mut output, total, on_progress)
        .map_err(|_| invalid())?;
    drop(output);
    let mut hash = Sha512::new();
    io::copy(&mut fs::File::open(&path)?, &mut hash)?;
    if size > MAX_DOWNLOAD || hash.finalize()[..] != expected {
        return Err(invalid());
    }
    let incoming = stage.join("incoming");
    fs::create_dir(&incoming)?;
    unpack(fs::File::open(path)?, &incoming).map_err(|_| invalid())?;
    if local_package(package, &incoming).is_none_or(|manifest| manifest.version != release.local.version) {
        return Err(invalid());
    }
    Ok(incoming)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ManagerAction {
    Install,
    Update,
    Remove,
}

#[tauri::command]
pub(crate) async fn change_node_package_manager(
    custom_path: Option<String>,
    manager: PackageManager,
    action: ManagerAction,
    release: Option<String>,
    on_progress: DownloadChannel,
) -> Result<Option<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = crate::module_updates::mutation()?;
        let installation = resolve_installation(custom_path.as_deref());
        let root = installation.as_deref().ok();
        if matches!(action, ManagerAction::Update)
            && root.and_then(|root| managed_version(root, manager)).is_none()
        {
            let external = ExternalManagers::discover(root);
            let current = external.find(manager).ok_or_else(operation_error)?;
            return current.update(&external, release.as_deref().ok_or_else(operation_error)?).map(Some);
        }
        let root = fs::canonicalize(installation?)?;
        let package = Package::for_manager(manager);
        let invalid = operation_error;
        let directory = store(&root)?;
        let target = child(&directory, manager.name())?;
        let current = local_package(package, &target);
        let replacing = target.try_exists()?;
        if replacing && current.is_none() {
            return Err(invalid());
        }
        if matches!(action, ManagerAction::Remove) {
            if !replacing {
                return Err(invalid());
            }
            safe_tree(&target)?;
            let stage = tempfile::TempDir::with_prefix_in(".removed-", &directory)?;
            fs::rename(&target, stage.path().join("previous"))?;
            return Ok(None);
        }
        if matches!(action, ManagerAction::Install) && replacing {
            return Err(invalid());
        }
        let requested = release.as_deref().and_then(version).ok_or_else(invalid)?;
        if current
            .as_ref()
            .and_then(|manifest| version(&manifest.version))
            .is_some_and(|current| current >= requested)
        {
            return Err(invalid());
        }
        let number = format!("{}.{}.{}", requested.0, requested.1, requested.2);
        let client = client()?;
        let release: Manifest = json(client.get(package.metadata_url(&format!("/{number}"))).send())?;
        if release.local.version != number
            || (package.requires_node() && !release.local.supports(&node_versions(&root)))
        {
            return Err(invalid());
        }
        let addons = ensure_dir(&root, "addons")?;
        let directory = ensure_dir(&addons, STORE)?;
        let stage = tempfile::TempDir::with_prefix_in(".install-", &directory)?;
        let incoming = download(&client, package, &release, stage.path(), &on_progress)?;
        let previous = stage.path().join("previous");
        if replacing {
            safe_tree(&target)?;
            fs::rename(&target, &previous)?;
        }
        if let Err(error) = fs::rename(&incoming, &target) {
            if replacing && fs::rename(&previous, &target).is_err() {
                let _ = stage.keep();
                return Err(invalid());
            }
            return Err(error.into());
        }
        Ok(Some(number))
    })
    .await
    .map_err(|_| operation_error())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_the_latest_stable_release_that_supports_installed_node() {
        let entry = |version: &str, node: &str| {
            serde_json::json!({
                "name": "npm", "version": version, "engines": {"node": node},
                "dist": {"tarball": "https://registry.example/archive.tgz", "integrity": "sha512-synthetic"}
            })
        };
        let catalog = serde_json::from_value(serde_json::json!({
            "dist-tags": {"latest": "11.0.0"},
            "versions": {
                "11.0.0": entry("11.0.0", "^20.17.0 || >=22.9.0"),
                "10.9.0": entry("10.9.0", "^18.17.0 || >=20.5.0"),
                "11.0.0-beta.1": entry("11.0.0-beta.1", ">=18"),
            }
        }))
        .unwrap();
        let node = Version::parse("18.20.0").unwrap();
        assert_eq!(compatible_release(catalog, &[node]).unwrap().local.version, "10.9.0");
    }

    #[test]
    fn rejects_archive_links_before_creating_them() {
        use flate2::{Compression, write::GzEncoder};

        let stage = tempfile::tempdir().unwrap();
        let path = stage.path().join("test.tgz");
        let output = fs::File::create(&path).unwrap();
        let mut tar = tar::Builder::new(GzEncoder::new(output, Compression::default()));
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Symlink);
        header.set_size(0);
        tar.append_link(&mut header, "package/deno.exe", "../../outside.exe").unwrap();
        tar.into_inner().unwrap().finish().unwrap();

        let incoming = stage.path().join("incoming");
        fs::create_dir(&incoming).unwrap();
        assert!(unpack(fs::File::open(path).unwrap(), &incoming).is_err());
        assert!(fs::read_dir(incoming).unwrap().next().is_none());
    }
}
