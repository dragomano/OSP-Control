//! Profile-local Composer and module-wide PHP extensions.
use crate::{
    error::CommandError,
    module_releases, module_updates,
    paths::{external_path, hidden_command, is_valid_module_name},
    php_releases::{self, Build, version},
    project_workspace::parse,
    update_files::{child, child_dir, extract_selected},
};
use reqwest::blocking::{Client, Response};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::ipc::Channel;

const PECL: &str = "https://downloads.php.net/~windows/pecl/releases";
const COMPOSER_VERSIONS: &str = "https://getcomposer.org/versions";
const ARCHIVE_LIMIT: u64 = 80_000_000;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Component {
    Composer,
    Xdebug,
    Imagick,
    Apcu,
    Pcov,
}

impl Component {
    const ALL: [Self; 5] = [Self::Composer, Self::Xdebug, Self::Imagick, Self::Apcu, Self::Pcov];

    fn file(self) -> &'static str {
        match self {
            Self::Composer => "composer.phar",
            Self::Xdebug => "php_xdebug.dll",
            Self::Imagick => "php_imagick.dll",
            Self::Apcu => "php_apcu.dll",
            Self::Pcov => "php_pcov.dll",
        }
    }

    fn extension(self) -> Option<&'static str> {
        match self {
            Self::Composer => None,
            Self::Xdebug => Some("xdebug"),
            Self::Imagick => Some("imagick"),
            Self::Apcu => Some("apcu"),
            Self::Pcov => Some("pcov"),
        }
    }
}

#[derive(Serialize)]
struct ComponentInfo {
    id: Component,
    version: Option<String>,
    present: bool,
}

#[derive(Serialize)]
pub(crate) struct Components {
    profile: String,
    running: bool,
    items: Vec<ComponentInfo>,
}

struct Runtime {
    root: PathBuf,
    name: String,
    module: PathBuf,
    php: PathBuf,
    profile: String,
    config: PathBuf,
}

fn layout_error() -> CommandError {
    CommandError::new("err.phpComponentLayout")
}

fn probe_error(component: Component) -> CommandError {
    CommandError::new(if component == Component::Imagick {
        "err.phpComponentImagick"
    } else {
        "err.phpComponentProbe"
    })
}

impl Runtime {
    fn resolve(root: PathBuf, name: String) -> Result<Self, CommandError> {
        if !is_valid_module_name(&name) || php_releases::branch(&name).is_none() {
            return Err(layout_error());
        }
        let module = child_dir(&child_dir(&root, "modules")?, &name)?;
        let php = child(&module, "php.exe")?;
        if !php.is_file() {
            return Err(layout_error());
        }
        let config = child_dir(&child_dir(&root, "config")?, &name)?;
        let ini = parse(&fs::read_to_string(child(&config, "module.ini")?)?)?;
        let profile =
            ini.get("main").and_then(|values| values.get("profile")).map_or("default", String::as_str);
        if !is_valid_module_name(profile) {
            return Err(layout_error());
        }
        Ok(Self { root, name, module, php, profile: profile.to_owned(), config })
    }

    fn target(&self, component: Component) -> Result<Option<PathBuf>, CommandError> {
        let parent = match component {
            Component::Composer => {
                self.root.join("data").join(&self.name).join(&self.profile).join("composer")
            }
            _ => self.module.join("ext"),
        };
        if !parent.join(component.file()).try_exists()? {
            return Ok(None);
        }
        let parent = parent.strip_prefix(&self.root).map_err(|_| layout_error())?;
        let mut dir = self.root.clone();
        for part in parent {
            dir = child_dir(&dir, part.to_str().ok_or_else(layout_error)?)?;
        }
        let file = child(&dir, component.file())?;
        if !file.is_file() {
            return Err(layout_error());
        }
        Ok(Some(file))
    }

    fn imagick_addon(&self) -> Option<PathBuf> {
        let profile = child_dir(&self.config, &self.profile).ok()?;
        let settings = child(&profile, "settings.ini").ok()?;
        let ini = parse(&fs::read_to_string(settings).ok()?).ok()?;
        let addon = ini.get("main")?.get("used_addons_environment")?.split_whitespace().find(|name| {
            is_valid_module_name(name)
                && (name.eq_ignore_ascii_case("ImageMagick")
                    || name.to_ascii_lowercase().starts_with("imagemagick-"))
        })?;
        let addons = child_dir(&self.root, "addons").ok()?;
        child_dir(&addons, addon).ok()
    }

    fn php_command(&self, dir: &Path) -> Command {
        let mut command = hidden_command(external_path(&self.php));
        command.current_dir(external_path(dir)).env("PHP_INI_SCAN_DIR", "");
        command
    }

    fn composer(&self, phar: &Path, home: &Path) -> Result<Command, CommandError> {
        let ini = child(&self.module, "php.ini")?;
        let mut command = self.php_command(phar.parent().ok_or_else(layout_error)?);
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy().to_ascii_uppercase();
            if name == "COMPOSER" || name.starts_with("COMPOSER_") {
                command.env_remove(key);
            }
        }
        command
            .arg("-c")
            .arg(external_path(&ini))
            .arg(external_path(phar))
            .args(["--no-ansi", "--no-plugins", "--no-scripts", "--no-interaction"])
            .env("COMPOSER_HOME", external_path(home))
            .env("XDEBUG_MODE", "off");
        if let Ok(data) = child_dir(&self.root, "data")
            && let Ok(ssl) = child_dir(&data, "ssl")
            && let Ok(ca) = child(&ssl, "cacert.pem")
            && ca.is_file()
        {
            command.env("COMPOSER_CAFILE", external_path(&ca));
        }
        Ok(command)
    }

    fn extension_version(
        &self,
        component: Component,
        dll: &Path,
        validate: bool,
    ) -> Result<String, CommandError> {
        let extension = component.extension().ok_or_else(layout_error)?;
        let mut command = self.php_command(dll.parent().ok_or_else(layout_error)?);
        if component == Component::Imagick {
            // Use the add-on selected by the profile; do not stage the ZIP's optional runtime DLLs.
            let mut paths = self.imagick_addon().map(|p| vec![external_path(&p)]).unwrap_or_default();
            if let Some(path) = std::env::var_os("PATH") {
                paths.extend(std::env::split_paths(&path));
            }
            command.env("PATH", std::env::join_paths(paths).map_err(|_| layout_error())?);
        }
        let script = if component == Component::Imagick && validate {
            concat!(
                "$image = new Imagick(); $image->newImage(1, 1, 'white', 'PNG'); ",
                "if (!$image->getImageBlob()) exit(1); echo phpversion('imagick');"
            )
            .to_owned()
        } else {
            format!("echo phpversion('{extension}');")
        };
        let directive = if component == Component::Xdebug { "zend_extension" } else { "extension" };
        command.args([
            "-n",
            "-d",
            "display_errors=stderr",
            "-d",
            "log_errors=0",
            "-d",
            "extension_dir=.",
            "-d",
            &format!("{directive}=./{}", component.file()),
        ]);
        if component == Component::Pcov {
            // Read the loaded DLL's version without activating its coverage hooks.
            command.args(["-d", "pcov.enabled=0"]);
        }
        let output =
            module_releases::run(command.arg("-r").arg(script)).map_err(|_| probe_error(component))?;
        let value = String::from_utf8_lossy(&output.stdout);
        if installed_base(value.trim()).is_none() || (validate && !output.stderr.is_empty()) {
            return Err(probe_error(component));
        }
        Ok(value.trim().to_owned())
    }

    fn installed(&self, component: Component, file: &Path) -> Result<String, CommandError> {
        if component != Component::Composer {
            return self.extension_version(component, file, false);
        }
        let mut command = self.composer(file, file.parent().ok_or_else(layout_error)?)?;
        let output = module_releases::run(command.arg("--version"))?;
        composer_version(&String::from_utf8_lossy(&output.stdout)).ok_or_else(|| probe_error(component))
    }

    fn build(&self) -> Result<Build, CommandError> {
        let build = php_releases::identify(&self.module)?;
        if build.version.rsplit_once('.').map(|(branch, _)| branch) != php_releases::branch(&self.name) {
            return Err(layout_error());
        }
        Ok(build)
    }

    fn panel_status(&self) -> Result<Option<String>, CommandError> {
        // The default API address may be serving a different OSPanel installation.
        if !self.root.join("bin/ospanel.exe").try_exists()? {
            return Ok(None);
        }
        let panel = child(&child_dir(&self.root, "bin")?, "ospanel.exe")?;
        if !crate::services::panel_process_running(&panel)? {
            return Ok(None);
        }
        Ok(crate::panel_api::modules_from_api(&self.root)
            .into_iter()
            .find(|service| service.name.eq_ignore_ascii_case(&self.name))
            .map(|service| service.status))
    }

    fn restart_needed(&self) -> Result<bool, CommandError> {
        match self.panel_status()?.as_deref() {
            Some("running") => Ok(true),
            Some(status) if status != "stopped" => Err(CommandError::new("err.updateState")),
            _ if module_updates::processes(&self.module)? => {
                Err(CommandError::new("err.phpComponentRunning"))
            }
            _ => Ok(false),
        }
    }
}

fn composer_version(output: &str) -> Option<String> {
    output.lines().find_map(|line| {
        line.strip_prefix("Composer version ")?.split_ascii_whitespace().next().map(str::to_owned)
    })
}

fn newer_version(candidate: &str, installed: &str) -> bool {
    version(candidate)
        .zip(installed_base(installed))
        .is_some_and(|(next, base)| next > base || (next == base && installed.contains('-')))
}

fn installed_base(value: &str) -> Option<(u32, u32, u32)> {
    value.split(['-', '+']).next().and_then(version)
}

fn network(detail: impl ToString) -> CommandError {
    CommandError::new("err.phpComponentNetwork").with("detail", detail.to_string())
}

fn get(client: &Client, url: &str) -> Result<Response, CommandError> {
    let response = client.get(url).send().map_err(network)?;
    if !response.status().is_success() {
        return Err(network(response.status()));
    }
    Ok(response)
}

fn text(client: &Client, url: &str) -> Result<String, CommandError> {
    const LIMIT: u64 = 128_000;
    let mut body = String::new();
    get(client, url)?.take(LIMIT + 1).read_to_string(&mut body).map_err(network)?;
    if body.len() as u64 > LIMIT {
        return Err(layout_error());
    }
    Ok(body)
}

#[derive(Deserialize)]
struct ComposerRelease {
    version: String,
    #[serde(rename = "min-php")]
    min_php: u64,
}

fn composer_release(body: &str, php: &str) -> Result<Option<String>, CommandError> {
    #[derive(Deserialize)]
    struct Versions {
        stable: Vec<ComposerRelease>,
    }
    let (major, minor, patch, _, _) = php_releases::package_version(php).ok_or_else(layout_error)?;
    let php_id = u64::from(major) * 10_000 + u64::from(minor) * 100 + u64::from(patch);
    let catalog: Versions = serde_json::from_str(body).map_err(network)?;
    if catalog.stable.is_empty() || catalog.stable.iter().any(|entry| version(&entry.version).is_none()) {
        return Err(layout_error());
    }
    Ok(catalog
        .stable
        .into_iter()
        .filter(|entry| entry.min_php <= php_id)
        .max_by_key(|entry| version(&entry.version))
        .map(|entry| entry.version))
}

fn stable_versions(index: &str) -> Result<Vec<&str>, CommandError> {
    let mut versions: Vec<_> = index
        .split("href=\"")
        .skip(1)
        .filter_map(|href| href.split_once("/\"").map(|(value, _)| value))
        .filter(|value| version(value).is_some())
        .collect();
    if versions.is_empty() {
        return Err(layout_error());
    }
    versions.sort_unstable_by_key(|v| std::cmp::Reverse(version(v)));
    versions.dedup();
    Ok(versions)
}

fn extension_archive(extension: &str, release: &str, branch: &str, build: &Build) -> String {
    format!(
        "{PECL}/{extension}/{release}/php_{extension}-{release}-{branch}-nts-{}-{}.zip",
        build.toolchain, build.arch
    )
}

fn extension_release(
    client: &Client,
    component: Component,
    branch: &str,
    build: &Build,
    installed: &str,
) -> Result<Option<(String, String)>, CommandError> {
    let extension = component.extension().ok_or_else(layout_error)?;
    let index = text(client, &format!("{PECL}/{extension}/"))?;
    let deadline = Instant::now() + Duration::from_secs(30);
    for release in stable_versions(&index)?.into_iter().filter(|release| newer_version(release, installed)) {
        let url = extension_archive(extension, release, branch, build);
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(CommandError::new("err.phpComponentTimeout"));
        }
        let status = client.head(&url).timeout(remaining).send().map_err(network)?.status();
        if status.is_success() {
            return Ok(Some((release.to_owned(), url)));
        }
        if status != reqwest::StatusCode::NOT_FOUND {
            return Err(network(status));
        }
    }
    Ok(None)
}

struct ComponentRelease {
    version: String,
    archive_url: Option<String>,
}

fn available_release(
    runtime: &Runtime,
    client: &Client,
    component: Component,
    installed: &str,
) -> Result<Option<ComponentRelease>, CommandError> {
    let build = runtime.build()?;
    if component == Component::Composer {
        return Ok(composer_release(&text(client, COMPOSER_VERSIONS)?, &build.version)?
            .filter(|release| newer_version(release, installed))
            .map(|version| ComponentRelease { version, archive_url: None }));
    }
    let branch = php_releases::branch(&runtime.name).ok_or_else(layout_error)?;
    Ok(extension_release(client, component, branch, &build, installed)?
        .map(|(version, url)| ComponentRelease { version, archive_url: Some(url) }))
}

fn check_update(
    runtime: &Runtime,
    component: Component,
    expected_profile: &str,
) -> Result<Option<String>, CommandError> {
    if runtime.profile != expected_profile {
        return Err(CommandError::new("err.phpComponentChanged"));
    }
    let target = runtime.target(component)?.ok_or_else(layout_error)?;
    let installed = runtime.installed(component, &target)?;
    let release = available_release(runtime, &php_releases::client()?, component, &installed)?;
    Ok(release.map(|release| release.version))
}

struct Stage(PathBuf);

impl Stage {
    fn new(parent: &Path) -> Result<Self, CommandError> {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let path = parent.join(format!(".osp-control-component-{}-{stamp}", std::process::id()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn publish(stage: &Path, candidate: &Path, target: &Path) -> Result<PathBuf, CommandError> {
    let filename = target.file_name().and_then(|name| name.to_str()).ok_or_else(layout_error)?;
    let parent = target.parent().ok_or_else(layout_error)?;
    let backup_name = format!("{filename}.osp-control.bak");
    let backup = parent.join(&backup_name);
    match fs::symlink_metadata(&backup) {
        Ok(_) if !child(parent, &backup_name)?.is_file() => return Err(layout_error()),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let old = stage.join("previous");
    fs::copy(target, &old)?;
    fs::OpenOptions::new().write(true).open(&old)?.sync_all()?;
    fs::OpenOptions::new().write(true).open(candidate)?.sync_all()?;
    fs::rename(old, &backup)?;
    // Both files live on the same volume; a failed replacement leaves the current file usable.
    fs::rename(candidate, target)?;
    Ok(backup)
}

fn recover_error(cause: CommandError, recovery: Result<(), CommandError>) -> CommandError {
    match recovery {
        Ok(()) => module_updates::failed("err.updateFailed", cause),
        Err(error) => module_updates::rollback_failed("err.phpComponentRecovery", cause, error),
    }
}

fn publish_with_restart(
    stage: &Path,
    candidate: &Path,
    target: &Path,
    mut set_running: impl FnMut(bool) -> Result<(), CommandError>,
    progress: &impl Fn(&'static str),
) -> Result<(), CommandError> {
    progress("stopping");
    if let Err(error) = set_running(false) {
        progress("starting");
        return Err(recover_error(error, set_running(true)));
    }
    progress("install");
    let backup = match publish(stage, candidate, target) {
        Ok(backup) => backup,
        Err(error) => {
            progress("starting");
            return Err(recover_error(error, set_running(true)));
        }
    };
    progress("starting");
    if let Err(error) = set_running(true) {
        progress("rollback");
        let recovery = (|| {
            set_running(false)?;
            let previous = stage.join("restore");
            fs::copy(backup, &previous)?;
            fs::OpenOptions::new().write(true).open(&previous)?.sync_all()?;
            fs::rename(previous, target)?;
            progress("starting");
            set_running(true)
        })();
        return Err(recover_error(error, recovery));
    }
    Ok(())
}

fn update(
    runtime: &Runtime,
    component: Component,
    expected_profile: &str,
    channel: &Channel<module_updates::Progress>,
) -> Result<Option<String>, CommandError> {
    let progress = |phase| module_updates::progress(channel, phase);
    if runtime.profile != expected_profile {
        return Err(CommandError::new("err.phpComponentChanged"));
    }
    module_updates::ensure_no_recovery(&runtime.root, &runtime.name)?;
    progress("preparing");
    let target = runtime.target(component)?.ok_or_else(layout_error)?;
    let installed = runtime.installed(component, &target)?;
    let client = php_releases::client()?;
    let Some(ComponentRelease { version: release, archive_url }) =
        available_release(runtime, &client, component, &installed)?
    else {
        return Ok(None);
    };
    progress("download");
    let stage = Stage::new(target.parent().ok_or_else(layout_error)?)?;
    let candidate = if let Some(url) = archive_url {
        let archive = stage.0.join("download.zip");
        let mut file = fs::File::create_new(&archive)?;
        let response = get(&client, &url)?;
        let total = response.content_length().filter(|size| *size <= ARCHIVE_LIMIT);
        let size = crate::download_progress::copy(
            response.take(ARCHIVE_LIMIT + 1),
            &mut file,
            total,
            |received, total| module_updates::download_progress(channel, received, total),
        )
        .map_err(network)?;
        drop(file);
        if size == 0 || size > ARCHIVE_LIMIT {
            return Err(CommandError::new("err.updateArchive"));
        }
        progress("preparing");
        let extracted = stage.0.join("extracted");
        extract_selected(&archive, &extracted, 1_000, 20_000_000, |file| {
            file == Path::new(component.file())
        })?;
        let candidate = child(&extracted, component.file())?;
        if runtime.extension_version(component, &candidate, true)? != release {
            return Err(probe_error(component));
        }
        candidate
    } else {
        let candidate = stage.0.join(component.file());
        let home = stage.0.join("home");
        fs::create_dir(&home)?;
        fs::copy(&target, &candidate)?;
        let openssl = module_releases::run(
            runtime
                .php_command(&stage.0)
                .arg("-c")
                .arg(external_path(&child(&runtime.module, "php.ini")?))
                .args(["-r", "exit(extension_loaded('openssl') ? 0 : 1);"]),
        );
        if openssl.is_err() {
            return Err(CommandError::new("err.phpComponentOpenSsl"));
        }
        let mut composer = runtime.composer(&candidate, &home)?;
        module_releases::run(composer.args(["self-update", "--stable", "--no-progress", &release]))?;
        let output = module_releases::run(runtime.composer(&candidate, &home)?.arg("--version"))?;
        if composer_version(&String::from_utf8_lossy(&output.stdout)).as_deref() != Some(&release) {
            return Err(probe_error(component));
        }
        candidate
    };
    let current = Runtime::resolve(runtime.root.clone(), runtime.name.clone())?;
    if current.profile != runtime.profile
        || current.target(component)?.as_deref() != Some(target.as_path())
        || current.installed(component, &target)? != installed
    {
        return Err(CommandError::new("err.phpComponentChanged"));
    }
    if component != Component::Composer && current.restart_needed()? {
        // Only the owning panel can stop and start a running module.
        let cli = child(&child_dir(&current.root, "bin")?, "osp.bat")?;
        if !cli.is_file() {
            return Err(layout_error());
        }
        publish_with_restart(
            &stage.0,
            &candidate,
            &target,
            |on| module_updates::command(&current.root, &current.name, on),
            &progress,
        )?;
    } else {
        progress("install");
        publish(&stage.0, &candidate, &target)?;
    }
    Ok(Some(release))
}

#[tauri::command]
pub async fn list_php_components(
    name: String,
    custom_path: Option<String>,
) -> Result<Components, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = module_updates::mutation()?;
        let runtime = Runtime::resolve(module_updates::root(custom_path.as_deref())?, name)?;
        let running = runtime.panel_status()?.as_deref() == Some("running");
        let mut items = Vec::new();
        for id in Component::ALL {
            let target = runtime.target(id)?;
            let version = target.as_deref().and_then(|file| runtime.installed(id, file).ok());
            items.push(ComponentInfo { id, version, present: target.is_some() });
        }
        Ok(Components { profile: runtime.profile, running, items })
    })
    .await
    .map_err(|_| layout_error())?
}

#[tauri::command]
pub async fn check_php_component_update(
    name: String,
    component: Component,
    profile: String,
    custom_path: Option<String>,
) -> Result<Option<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        check_update(
            &Runtime::resolve(module_updates::root(custom_path.as_deref())?, name)?,
            component,
            &profile,
        )
    })
    .await
    .map_err(|_| layout_error())?
}

#[tauri::command]
pub async fn update_php_component(
    name: String,
    component: Component,
    profile: String,
    custom_path: Option<String>,
    on_progress: Channel<module_updates::Progress>,
) -> Result<Option<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = module_updates::mutation()?;
        update(
            &Runtime::resolve(module_updates::root(custom_path.as_deref())?, name)?,
            component,
            &profile,
            &on_progress,
        )
    })
    .await
    .map_err(|_| layout_error())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_selects_stable_builds_and_respects_the_php_minimum() {
        let releases = r#"{"stable":[{"version":"2.2.15","min-php":50300},{"version":"2.9.4","min-php":70205}],
            "preview":[{"version":"2.10.0-RC1","min-php":70205}]}"#;
        assert_eq!(composer_release(releases, "7.2.4").unwrap().as_deref(), Some("2.2.15"));
        assert_eq!(composer_release(releases, "7.2.34").unwrap().as_deref(), Some("2.9.4"));
        assert_eq!(composer_release(releases, "8.5.4-pl1").unwrap().as_deref(), Some("2.9.4"));
        assert_eq!(composer_release(releases, "5.2.4").unwrap(), None);
        assert_eq!(
            composer_version("PHP startup notice\nComposer version 2.9.4 2026-01-01\n").as_deref(),
            Some("2.9.4")
        );

        let index = r#"<a href="/">Parent</a><a href="3.9.1/">3.9.1</a><a href="3.10.0RC1/">RC</a>
            <a href="3.10.0/">3.10.0</a><a href="3.10.0/">Duplicate</a><a href="../3.11.0/">Link</a>"#;
        assert_eq!(stable_versions(index).unwrap(), ["3.10.0", "3.9.1"]);
        assert!(newer_version("3.10.0", "3.9.1"));
        assert!(newer_version("3.10.0", "3.10.0-RC1"));
        assert!(!newer_version("3.9.0", "3.9.1"));
        let build = Build { version: "8.5.4".into(), arch: "x64".into(), toolchain: "vs17".into() };
        assert_eq!(
            extension_archive("xdebug", "3.5.3", "8.5", &build),
            format!("{PECL}/xdebug/3.5.3/php_xdebug-3.5.3-8.5-nts-vs17-x64.zip")
        );
    }

    #[test]
    fn composer_targets_the_active_profile_while_extensions_target_the_module() {
        let fixture = Stage::new(&std::env::temp_dir()).unwrap();
        let root = fs::canonicalize(&fixture.0).unwrap();
        for file in [
            "modules/PHP-8.5/php.exe",
            "modules/PHP-8.5/ext/php_xdebug.dll",
            "config/PHP-8.5/module.ini",
            "data/PHP-8.5/custom/composer/composer.phar",
            "data/PHP-8.5/default/composer/composer.phar",
        ] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, if file.ends_with("module.ini") { "[main]\nprofile=custom\n" } else { "" })
                .unwrap();
        }
        let runtime = Runtime::resolve(root.clone(), "PHP-8.5".into()).unwrap();
        assert_eq!(runtime.profile, "custom");
        assert_eq!(
            runtime.target(Component::Composer).unwrap(),
            Some(root.join("data/PHP-8.5/custom/composer/composer.phar"))
        );
        assert_eq!(
            runtime.target(Component::Xdebug).unwrap(),
            Some(root.join("modules/PHP-8.5/ext/php_xdebug.dll"))
        );
        assert!(runtime.target(Component::Imagick).unwrap().is_none());
        assert!(Runtime::resolve(root, "PHP-8.5/../../config".into()).is_err());
    }

    #[test]
    fn replacing_a_component_keeps_the_previous_file_and_is_retryable() {
        let fixture = Stage::new(&std::env::temp_dir()).unwrap();
        let target = fixture.0.join("php_xdebug.dll");
        let backup = fixture.0.join("php_xdebug.dll.osp-control.bak");
        let stage = Stage::new(&fixture.0).unwrap();
        let candidate = stage.0.join("candidate");
        fs::write(&target, b"old").unwrap();
        assert!(publish(&stage.0, &candidate, &target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"old");
        let releases: [(&[u8], &[u8]); 2] = [(b"new", b"old"), (b"next", b"new")];
        for (next, previous) in releases {
            fs::write(&candidate, next).unwrap();
            publish(&stage.0, &candidate, &target).unwrap();
            assert_eq!(fs::read(&target).unwrap(), next);
            assert_eq!(fs::read(&backup).unwrap(), previous);
        }
    }

    #[test]
    fn replaces_the_dll_between_stop_and_start_and_recovers_from_a_failed_start() {
        for fail_start in [false, true] {
            let fixture = Stage::new(&std::env::temp_dir()).unwrap();
            let target = fixture.0.join("php_xdebug.dll");
            let candidate = fixture.0.join("candidate");
            fs::write(&target, b"old").unwrap();
            fs::write(&candidate, b"new").unwrap();
            let mut calls = Vec::new();
            let result = publish_with_restart(
                &fixture.0,
                &candidate,
                &target,
                |running| {
                    let file = fs::read_to_string(&target)?;
                    let fails = fail_start && running && file == "new";
                    calls.push((running, file));
                    if fails { Err(CommandError::new("err.updateState")) } else { Ok(()) }
                },
                &|_| {},
            );
            let mut expected = vec![(false, "old".to_owned()), (true, "new".to_owned())];
            if fail_start {
                assert_eq!(result.unwrap_err().code, "err.updateFailed");
                expected.extend([(false, "new".to_owned()), (true, "old".to_owned())]);
                assert_eq!(fs::read(&target).unwrap(), b"old");
            } else {
                result.unwrap();
                assert_eq!(fs::read(&target).unwrap(), b"new");
            }
            assert_eq!(calls, expected);
            assert_eq!(fs::read(fixture.0.join("php_xdebug.dll.osp-control.bak")).unwrap(), b"old");
        }
    }

    #[test]
    fn tries_to_restore_running_state_when_the_module_cannot_be_stopped() {
        let fixture = Stage::new(&std::env::temp_dir()).unwrap();
        let target = fixture.0.join("php_xdebug.dll");
        let candidate = fixture.0.join("candidate");
        fs::write(&target, b"old").unwrap();
        fs::write(&candidate, b"new").unwrap();
        let mut calls = Vec::new();
        let error = publish_with_restart(
            &fixture.0,
            &candidate,
            &target,
            |running| {
                calls.push(running);
                Err(CommandError::new(if running { "err.updateState" } else { "err.updateProbe" }))
            },
            &|_| {},
        )
        .unwrap_err();
        assert_eq!(calls, [false, true]);
        assert_eq!(error.code, "err.phpComponentRecovery");
        assert_eq!(error.params["cause"], "err.updateProbe");
        assert_eq!(error.params["rollbackCause"], "err.updateState");
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert!(!fixture.0.join("php_xdebug.dll.osp-control.bak").exists());
    }

    #[test]
    #[ignore = "Requires a disposable OSPanel copy and network access to Composer and PHP for Windows"]
    fn updates_disposable_php_modules_from_real_catalogs() {
        let root = fs::canonicalize(std::env::var_os("OSP_COMPONENT_FIXTURE").unwrap()).unwrap();
        assert!(root.file_name().unwrap().to_string_lossy().starts_with(".osp-control-component-fixture-"));
        let runtime = Runtime::resolve(root.clone(), "PHP-8.5".into()).unwrap();
        // The preceding stable PCOV release has Windows builds through PHP 8.3.
        let pcov_runtime = Runtime::resolve(root, "PHP-8.3".into()).unwrap();
        let ini = pcov_runtime.module.join("php.ini");
        let template = pcov_runtime.config.join(&pcov_runtime.profile).join("templates/php.ini");
        let original_ini = fs::read(&ini).unwrap();
        let original_template = fs::read(&template).unwrap();
        for component in Component::ALL {
            let runtime = if component == Component::Pcov { &pcov_runtime } else { &runtime };
            let target = runtime.target(component).unwrap().unwrap();
            let before = runtime.installed(component, &target).unwrap();
            let original = fs::read(&target).unwrap();
            let available = check_update(runtime, component, &runtime.profile).unwrap();
            let after = update(runtime, component, &runtime.profile, &Channel::new(|_| Ok(())))
                .unwrap()
                .expect("Fixture must start with an older release");
            assert!(newer_version(&after, &before));
            assert_eq!(available.as_deref(), Some(after.as_str()));
            assert_eq!(runtime.installed(component, &target).unwrap(), after);
            let backup = target.with_file_name(format!("{}.osp-control.bak", component.file()));
            assert_eq!(fs::read(backup).unwrap(), original);
            assert!(check_update(runtime, component, &runtime.profile).unwrap().is_none());
        }
        assert_eq!(fs::read(&ini).unwrap(), original_ini);
        assert_eq!(fs::read(template).unwrap(), original_template);
        module_releases::run(
            pcov_runtime
                .php_command(&pcov_runtime.module)
                .arg("-c")
                .arg(external_path(&ini))
                .args(["-r", "exit(extension_loaded('pcov') ? 1 : 0);"]),
        )
        .expect("The updated PCOV DLL must stay unloaded in the original PHP configuration");
    }
}
