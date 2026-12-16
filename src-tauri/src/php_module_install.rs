//! Install a Windows PHP runtime with the file layout used by Open Server Panel 6.
use crate::{
    backups::BackupStage,
    error::CommandError,
    module_releases::{self as releases, Kind, Release},
    module_removal::{exists, move_parts},
    module_updates::{self as updates, Progress},
    paths::unix_now,
    php_releases::{Build, branch},
    update_files as files, update_sources,
};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tauri::{Manager, ipc::Channel};

const INI: &str = include_str!("../resources/php-module/php.ini");
const EXTENSIONS: &str = include_str!("../resources/php-module/extensions.ini");
const SETTINGS: &str = include_str!("../resources/php-module/settings.ini");
const BRANCHES: &[(&str, &str)] = &[
    ("PHP-8.6", "vs18"),
    ("PHP-8.5", "vs17"),
    ("PHP-8.4", "vs17"),
    ("PHP-8.3", "vs16"),
    ("PHP-8.2", "vs16"),
    ("PHP-8.1", "vs16"),
    ("PHP-8.0", "vs16"),
    ("PHP-7.4", "vc15"),
    ("PHP-7.3", "vc15"),
    ("PHP-7.2", "vc15"),
];

pub(crate) fn names() -> impl Iterator<Item = &'static str> {
    BRANCHES.iter().map(|(name, _)| *name)
}

fn target_build(name: &str) -> Result<Build, CommandError> {
    let (_, toolchain) =
        BRANCHES.iter().find(|(module, _)| *module == name).ok_or_else(releases::unsupported)?;
    let family = branch(name).ok_or_else(releases::unsupported)?;
    Ok(Build { version: format!("{family}.0"), arch: "x64".into(), toolchain: (*toolchain).into() })
}

fn template(payload: &Path) -> String {
    let extensions = payload.join("ext");
    let installed = EXTENSIONS
        .lines()
        .filter(|line| {
            line.split_once('=').is_some_and(|(_, value)| {
                let name = value.split(';').next().unwrap_or_default().trim();
                extensions.join(format!("php_{name}.dll")).is_file()
            })
        })
        .collect::<Vec<_>>()
        .join("\n");
    INI.replace("; @extensions@", &installed)
}

fn seed_composer(root: &Path, module: &Path, data: &Path) -> Result<(), CommandError> {
    let composer = data.join("composer");
    fs::create_dir_all(composer.join("cache"))?;
    let modules = files::child_dir(root, "modules")?;
    // Reuse factory assets supplied by OSPanel, without reading any user's Composer profile.
    let source = names().find_map(|name| {
        let module = files::child_dir(&modules, name).ok()?;
        let metadata = files::child_dir(&module, "ospanel_data").ok()?;
        let profile = files::child_dir(&metadata, "default_data").ok()?;
        let composer = files::child_dir(&profile, "composer").ok()?;
        let phar = files::child(&composer, "composer.phar").ok()?;
        phar.is_file().then_some(phar)
    });
    if let Some(source) = source {
        fs::copy(source, composer.join("composer.phar"))?;
        fs::write(module.join("composer.bat"), crate::php_components::COMPOSER_LAUNCHER)?;
    }
    Ok(())
}

fn stage_package(root: &Path, stage: &Path, payload: &Path, release: &Release) -> Result<(), CommandError> {
    let factory = payload.join("ospanel_data");
    fs::create_dir(&factory)?;
    let profile = factory.join("default");
    fs::create_dir_all(profile.join("templates"))?;
    fs::write(profile.join("settings.ini"), SETTINGS)?;
    fs::write(profile.join("templates/php.ini"), template(payload))?;
    fs::write(
        factory.join("module.ini"),
        format!(
            concat!(
                "[main]\narchitecture = x64\ncategory = PHP\nfast_stop = yes\nipv6_support = yes\n",
                "license = https://www.php.net/license/3_01.txt\nlicense_type = PHP License 3.01\n",
                "min_windows_ver = 10.0.10240\nphp_engine = yes\ntimestamp = {}\nversion = {}\n",
                "\n[docs]\nEnglish = https://www.php.net/manual/en/\nRussian = https://www.php.net/manual/ru/\n",
            ),
            unix_now(),
            release.version
        ),
    )?;
    let factory_data = factory.join("default_data");
    seed_composer(root, payload, &factory_data)?;
    releases::save_receipt(payload, release)?;

    let config = stage.join("config");
    fs::create_dir_all(config.join("default"))?;
    fs::write(config.join("module.ini"), "[main]\nprofile = default\nenabled = 0\n")?;
    files::overlay(&profile, &config.join("default"))?;
    let data = stage.join("data/default");
    fs::create_dir_all(&data)?;
    files::overlay(&factory_data, &data)?;
    Ok(())
}

fn add_missing(
    parent: &Path,
    name: &str,
    staged: &Path,
    moves: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), CommandError> {
    let target = parent.join(name);
    if !exists(&target)? {
        moves.push((staged.to_path_buf(), target));
    } else if staged.is_dir() {
        let target = files::child_dir(parent, name)?;
        for entry in fs::read_dir(staged)? {
            let entry = entry?;
            add_missing(&target, &entry.file_name().to_string_lossy(), &entry.path(), moves)?;
        }
    } else if !files::child(parent, name)?.is_file() {
        return Err(CommandError::new("err.accessDenied"));
    }
    Ok(())
}

fn module_target(root: &Path, name: &str) -> Result<PathBuf, CommandError> {
    let target = files::child_dir(root, "modules")?.join(name);
    if exists(&target)? {
        return Err(CommandError::new("err.phpModulePresent").with("name", name));
    }
    Ok(target)
}

fn publish(root: &Path, name: &str, stage: &mut BackupStage, payload: PathBuf) -> Result<(), CommandError> {
    let target = module_target(root, name)?;
    let mut moves = Vec::new();
    for part in ["config", "data"] {
        if exists(&root.join(part))? {
            add_missing(&files::child_dir(root, part)?, name, &stage.path.join(part), &mut moves)?;
        } else {
            let parent = stage.path.join(format!("{part}-parent"));
            fs::create_dir(&parent)?;
            fs::rename(stage.path.join(part), parent.join(name))?;
            moves.push((parent, root.join(part)));
        }
    }
    // Keep the module invisible to OSPanel until its profile and data are in place.
    moves.push((payload, target));
    move_parts(&moves, stage, || Ok(()))
}

#[tauri::command]
pub async fn install_php_module(
    app: tauri::AppHandle,
    name: String,
    custom_path: Option<String>,
    on_progress: Channel<Progress>,
) -> Result<String, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let build = target_build(&name)?;
        let root = updates::root(custom_path.as_deref())?;
        let _guard = updates::mutation()?;
        module_target(&root, &name)?;
        updates::ensure_no_recovery(&root, &name)?;
        let progress = |phase| updates::progress(&on_progress, phase);
        progress("preparing");
        let settings = app.state::<crate::settings::SettingsStore>().load()?;
        let sources = update_sources::parse(settings.values.get(update_sources::KEY).map(String::as_str))?;
        let release = releases::Catalog::with_sources(true, sources)
            .php_install(&name, &build)?
            .ok_or_else(releases::unsupported)?;
        let mut stage = BackupStage::new(&root, ".php-install-")?;
        let zip = stage.path.join("php.zip");
        progress("download");
        releases::download(Kind::Php, &release, &zip, |received, total| {
            updates::download_progress(&on_progress, received, Some(total));
        })?;
        progress("preparing");
        let unpacked = stage.path.join("unpacked");
        releases::extract_candidate(Kind::Php, &zip, &unpacked)?;
        let payload = releases::payload(Kind::Php, &unpacked)?;
        releases::validate_candidate(Kind::Php, &payload, &build, &release)?;
        stage_package(&root, &stage.path, &payload, &release)?;
        progress("install");
        publish(&root, &name, &mut stage, payload)?;
        Ok(release.version)
    })
    .await
    .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release() -> Release {
        Release {
            version: "8.6.0".into(),
            display: "8.6.0".into(),
            url: String::new(),
            checksum: String::new(),
            identity: "test:archive".into(),
            revision: String::new(),
            size: None,
        }
    }

    #[test]
    fn installs_factory_files_and_only_fills_missing_user_files() {
        let installation = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(installation.path()).unwrap();
        fs::create_dir(root.join("modules")).unwrap();
        fs::create_dir_all(root.join("config/PHP-8.6/default")).unwrap();
        fs::write(root.join("config/PHP-8.6/module.ini"), "[main]\nprofile = custom\nenabled = 1\n").unwrap();
        fs::write(root.join("config/PHP-8.6/default/settings.ini"), "existing settings").unwrap();
        fs::create_dir_all(root.join("data/PHP-8.6/custom")).unwrap();
        fs::write(root.join("data/PHP-8.6/custom/keep.txt"), "existing data").unwrap();
        let mut stage = BackupStage::new(&root, ".php-install-test-").unwrap();
        let payload = stage.path.join("unpacked");
        fs::create_dir_all(payload.join("ext")).unwrap();
        fs::write(payload.join("ext/php_mbstring.dll"), "fixture").unwrap();
        fs::write(payload.join("ext/php_shmop.dll"), "fixture").unwrap();
        fs::write(payload.join("php-cgi.exe"), "fixture").unwrap();
        stage_package(&root, &stage.path, &payload, &release()).unwrap();
        publish(&root, "PHP-8.6", &mut stage, payload).unwrap();

        let module = root.join("modules/PHP-8.6");
        assert!(module.join("php-cgi.exe").is_file());
        assert_eq!(crate::offline::read_module_metadata(&module).unwrap().version.as_deref(), Some("8.6.0"));
        let ini = fs::read_to_string(root.join("config/PHP-8.6/default/templates/php.ini")).unwrap();
        assert_eq!(ini, fs::read_to_string(module.join("ospanel_data/default/templates/php.ini")).unwrap());
        assert!(ini.lines().any(|line| line.starts_with("extension ") && line.contains("= mbstring")));
        assert!(ini.contains(
            "; extension                            = shmop                  ; Shared memory operations"
        ));
        assert!(!ini.lines().any(|line| line.contains("= pcov ")));
        assert!(!ini.lines().any(|line| line.starts_with("zend_extension ")));
        assert!(ini.contains("session.cookie_samesite                = \"Lax\""));
        assert!(
            fs::read_to_string(root.join("config/PHP-8.6/module.ini")).unwrap().contains("profile = custom")
        );
        assert_eq!(
            fs::read_to_string(root.join("config/PHP-8.6/default/settings.ini")).unwrap(),
            "existing settings"
        );
        assert_eq!(fs::read_to_string(root.join("data/PHP-8.6/custom/keep.txt")).unwrap(), "existing data");
        assert!(root.join("data/PHP-8.6/default/composer/cache").is_dir());
        assert_eq!(module_target(&root, "PHP-8.6").unwrap_err().code, "err.phpModulePresent");
    }

    #[test]
    #[ignore = "Requires OSP_CONTROL_PHP_ARCHIVE pointing to the verified PHP 8.6.0 Windows x64 NTS ZIP"]
    fn installs_the_official_archive_and_loads_the_generated_profile() {
        let archive = PathBuf::from(std::env::var_os("OSP_CONTROL_PHP_ARCHIVE").unwrap());
        let installation = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(installation.path()).unwrap();
        fs::create_dir(root.join("modules")).unwrap();
        let mut stage = BackupStage::new(&root, ".php-install-test-").unwrap();
        let unpacked = stage.path.join("unpacked");
        releases::extract_candidate(Kind::Php, &archive, &unpacked).unwrap();
        let payload = releases::payload(Kind::Php, &unpacked).unwrap();
        let build = target_build("PHP-8.6").unwrap();
        let release = release();
        releases::validate_candidate(Kind::Php, &payload, &build, &release).unwrap();
        stage_package(&root, &stage.path, &payload, &release).unwrap();
        publish(&root, "PHP-8.6", &mut stage, payload).unwrap();

        let external = crate::paths::external_path(&root);
        let module = external.join("modules/PHP-8.6");
        let profile = external.join("config/PHP-8.6/default/templates/php.ini");
        let rendered = fs::read_to_string(profile)
            .unwrap()
            .replace("{root_dir}", &external.to_string_lossy().replace('\\', "/"))
            .replace("{module_name}", "PHP-8.6")
            .replace("{profile_name}", "default")
            .replace("{time_zone}", "UTC");
        let rendered_ini = external.join("php.ini");
        fs::write(&rendered_ini, rendered).unwrap();
        let output = crate::paths::hidden_command(module.join("php.exe"))
            .arg("-c")
            .arg(rendered_ini)
            .args(["-d", "display_startup_errors=1", "-m"])
            .env("PHP_INI_SCAN_DIR", "")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && output.stderr.is_empty() && !stdout.contains("Warning:"),
            "{}\n{stdout}",
            String::from_utf8_lossy(&output.stderr)
        );
        for extension in ["openssl", "mbstring", "pdo_mysql", "Zend OPcache"] {
            assert!(stdout.lines().any(|line| line == extension));
        }
    }
}
