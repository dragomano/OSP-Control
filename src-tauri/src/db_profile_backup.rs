//! Offline ZIP backups of the active MongoDB or PocketBase profile.
use crate::{
    backups::{BackupEntry, backup_target, backups_at, zip_add_dir, zip_error},
    database_update as database,
    error::CommandError,
    module_releases::{self as releases, Kind},
    module_updates, panel_api,
    paths::{is_valid_module_name, unix_now},
    update_files as files,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const METADATA: &str = "database-profile.json";
const DATA: &str = "profile";
const MAX_METADATA: u64 = 16_384;

pub(crate) fn kind(module: &str) -> Option<Kind> {
    match Kind::of(module).ok()? {
        kind @ (Kind::Mongo | Kind::PocketBase) => Some(kind),
        _ => None,
    }
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Metadata {
    format: u8,
    module: String,
    profile: String,
    version: String,
}

fn invalid_archive() -> CommandError {
    CommandError::new("err.dbProfileArchive")
}

fn read_metadata(path: &Path, module: &str) -> Result<Metadata, CommandError> {
    let mut zip = zip::ZipArchive::new(fs::File::open(path)?).map_err(|_| invalid_archive())?;
    let mut entry = zip.by_name(METADATA).map_err(|_| invalid_archive())?;
    if !entry.is_file() || entry.size() > MAX_METADATA {
        return Err(invalid_archive());
    }
    let mut bytes = Vec::new();
    entry.by_ref().take(MAX_METADATA + 1).read_to_end(&mut bytes)?;
    let result: Metadata = serde_json::from_slice(&bytes).map_err(|_| invalid_archive())?;
    if result.format != 1 || result.module != module || !is_valid_module_name(&result.profile) {
        return Err(invalid_archive());
    }
    Ok(result)
}

pub(crate) fn archive_profile(path: &Path, module: &str) -> Option<String> {
    read_metadata(path, module).ok().map(|metadata| metadata.profile)
}

struct Workspace {
    path: PathBuf,
    preserve: bool,
}

impl Workspace {
    fn new(backups: &Path) -> Result<Self, CommandError> {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let path = backups.join(format!(".db-profile-{}-{nonce}", std::process::id()));
        fs::create_dir(&path)?;
        Ok(Self { path, preserve: false })
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        if !self.preserve {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn profile_state(root: &Path, name: &str) -> Option<(String, bool)> {
    let service = panel_api::modules_from_api(root).into_iter().find(|service| service.name == name)?;
    let profile = service.profile.filter(|profile| is_valid_module_name(profile))?;
    match service.status.as_str() {
        "running" => Some((profile, true)),
        "stopped" => Some((profile, false)),
        _ => None,
    }
}

fn contains_files(path: &Path) -> Result<bool, CommandError> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() || contains_files(&entry.path())? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn data_initialized(kind: Kind, path: &Path) -> Result<bool, CommandError> {
    files::safe_tree(path)?;
    let (storage, marker) = match kind {
        Kind::Mongo => (path.to_path_buf(), "WiredTiger.wt"),
        Kind::PocketBase => (path.join("pb_data"), "data.db"),
        _ => unreachable!(),
    };
    if !storage.try_exists()? {
        return Ok(false);
    }
    let marker = storage.join(marker);
    if !marker.try_exists()? && !contains_files(&storage)? {
        return Ok(false);
    }
    let lock = path.join("mongod.lock");
    if !marker.is_file() || (kind == Kind::Mongo && lock.try_exists()? && fs::metadata(lock)?.len() > 0) {
        return Err(CommandError::new("err.updateDatabaseLayout"));
    }
    Ok(true)
}

struct Profile<'a> {
    root: &'a Path,
    kind: Kind,
    module: PathBuf,
    path: PathBuf,
    metadata: Metadata,
}

impl<'a> Profile<'a> {
    fn locate(root: &'a Path, kind: Kind, name: &str) -> Result<(Self, bool), CommandError> {
        let module = files::child_dir(&files::child_dir(root, "modules")?, name)?;
        let (profile, running) =
            profile_state(root, name).ok_or_else(|| CommandError::new("err.updateState"))?;
        let parent = files::child_dir(&files::child_dir(root, "data")?, name)?;
        let path = files::child_dir(&parent, &profile)?;
        let version = releases::identify(kind, &module)?.version;
        let metadata = Metadata { format: 1, module: name.into(), profile, version };
        Ok((Self { root, kind, module, path, metadata }, running))
    }

    fn ensure_offline(&self) -> Result<(), CommandError> {
        let name = &self.metadata.module;
        if !profile_state(self.root, name)
            .is_some_and(|(profile, running)| !running && profile == self.metadata.profile)
            || module_updates::processes(&self.module)?
        {
            return Err(CommandError::new("err.dbProfileStopped").with("module", name));
        }
        self.check_layout()?;
        if !data_initialized(self.kind, &self.path)? {
            return Err(CommandError::new("err.dbProfileUninitialized")
                .with("module", name)
                .with("profile", &self.metadata.profile));
        }
        Ok(())
    }

    fn check_layout(&self) -> Result<(), CommandError> {
        let name = &self.metadata.module;
        let profile = &self.metadata.profile;
        match self.kind {
            Kind::Mongo => database::mongo_config(self.root, name, &self.module, profile).map(|_| ()),
            Kind::PocketBase => database::pocketbase_layout(self.root, name, profile),
            _ => unreachable!(),
        }
    }

    fn restart(&self) -> Result<(), CommandError> {
        let name = &self.metadata.module;
        if database::active_profile(self.root, name)? != self.metadata.profile {
            return Err(CommandError::new("err.updateState"));
        }
        module_updates::command(self.root, name, true)?;
        database::verify(self.kind, self.root, name, &self.module, &self.metadata.version)?;
        if !profile_state(self.root, name)
            .is_some_and(|(profile, running)| running && profile == self.metadata.profile)
            || !module_updates::processes(&self.module)?
        {
            return Err(CommandError::new("err.updateState"));
        }
        Ok(())
    }

    fn save(&self, backups: &Path, stage: &Path, automatic: bool) -> Result<BackupEntry, CommandError> {
        self.ensure_offline()?;
        let expected = files::manifest(&self.path)?;
        let temporary = stage.join("backup.zip");
        let mut archive =
            zip::ZipWriter::new(fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?);
        archive.start_file(METADATA, zip::write::SimpleFileOptions::default()).map_err(zip_error)?;
        let json = serde_json::to_vec(&self.metadata).map_err(|_| invalid_archive())?;
        archive.write_all(&json)?;
        let count = zip_add_dir(&mut archive, &self.path, DATA, &[], 0)?;
        let archive = archive.finish().map_err(zip_error)?;
        archive.sync_all()?;
        let size_bytes = archive.metadata()?.len();
        drop(archive);

        self.ensure_offline()?;
        if files::manifest(&self.path)? != expected {
            return Err(CommandError::new("err.updateDatabaseLayout"));
        }
        let created_at = unix_now();
        let mut timestamp = created_at;
        let (id, target) = loop {
            let suffix = if automatic { "auto-db" } else { "db" };
            let id = format!("backup-{timestamp}-{suffix}-{}", self.metadata.module);
            let target = backups.join(format!("{id}.zip"));
            if !target.try_exists()? {
                break (id, target);
            }
            timestamp += 1;
        };
        fs::rename(temporary, target)?;
        Ok(BackupEntry {
            id,
            created_at,
            size_bytes,
            files: count,
            kind: "db".into(),
            subject: Some(self.metadata.module.clone()),
            profile: Some(self.metadata.profile.clone()),
        })
    }

    fn restore(&self, archive: &Path, backups: &Path, stage: &mut Workspace) -> Result<(), CommandError> {
        let metadata = read_metadata(archive, &self.metadata.module)?;
        if metadata != self.metadata {
            return Err(CommandError::new("err.dbProfileMismatch")
                .with("profile", metadata.profile)
                .with("version", metadata.version));
        }
        let extracted = stage.path.join("extracted");
        files::extract_selected(archive, &extracted, usize::MAX, u64::MAX, |path| path.starts_with(DATA))?;
        let candidate = files::child_dir(&extracted, DATA)?;
        if !data_initialized(self.kind, &candidate)? {
            return Err(invalid_archive());
        }
        let safety = self.save(backups, &stage.path, true)?;
        self.ensure_offline()?;

        // Replace the directory so files created after the backup cannot survive the restore.
        let previous = stage.path.join("previous");
        fs::rename(&self.path, &previous)?;
        if let Err(error) = fs::rename(&candidate, &self.path) {
            if fs::rename(&previous, &self.path).is_err() {
                stage.preserve = true;
                return Err(CommandError::new("err.dbProfileRestore").with("backup", safety.id));
            }
            return Err(error.into());
        }
        Ok(())
    }
}

fn save_with_restart(
    name: &str,
    was_running: bool,
    stop: impl FnOnce() -> Result<(), CommandError>,
    save: impl FnOnce() -> Result<BackupEntry, CommandError>,
    restart: impl FnOnce() -> Result<(), CommandError>,
) -> Result<BackupEntry, CommandError> {
    if !was_running {
        return save();
    }
    let saved = stop().and_then(move |()| save());
    match (saved, restart()) {
        (result, Ok(())) => result,
        (Ok(entry), Err(error)) => {
            Err(CommandError { code: "err.dbProfileRestartSaved".into(), params: error.params }
                .with("module", name)
                .with("backup", entry.id)
                .with("cause", error.code))
        }
        (Err(error), Err(restart)) => {
            let mut result = CommandError { code: "err.dbProfileRestartFailed".into(), params: error.params }
                .with("module", name)
                .with("cause", error.code)
                .with("rollbackCause", restart.code);
            for (key, value) in restart.params {
                result.params.insert(format!("rollback.{key}"), value);
            }
            Err(result)
        }
    }
}

pub(crate) fn create(kind: Kind, name: &str, custom: Option<&str>) -> Result<BackupEntry, CommandError> {
    let _guard = module_updates::mutation()?;
    let root = module_updates::root(custom)?;
    let (profile, running) = Profile::locate(&root, kind, name)?;
    let profile = &profile;
    profile.check_layout()?;
    let backups = backups_at(&root)?;
    let stage = Workspace::new(&backups)?;
    save_with_restart(
        name,
        running,
        || module_updates::stop_cleanly(&root, name, &profile.module, true),
        move || {
            let stage = stage;
            profile.save(&backups, &stage.path, false)
        },
        || profile.restart(),
    )
}

pub(crate) fn restore(kind: Kind, name: &str, id: &str, custom: Option<&str>) -> Result<(), CommandError> {
    let _guard = module_updates::mutation()?;
    let root = module_updates::root(custom)?;
    let (profile, _) = Profile::locate(&root, kind, name)?;
    profile.ensure_offline()?;
    let backups = backups_at(&root)?;
    let archive = backup_target(backups.join(format!("{id}.zip")), &backups, id)?;
    let mut stage = Workspace::new(&backups)?;
    profile.restore(&archive, &backups, &mut stage)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn identifies_new_profiles_before_the_first_database_start() {
        let fixture = Workspace::new(&std::env::temp_dir()).unwrap();
        assert!(!data_initialized(Kind::Mongo, &fixture.path).unwrap());
        assert!(!data_initialized(Kind::PocketBase, &fixture.path).unwrap());
        fs::create_dir_all(fixture.path.join("pb_data/storage")).unwrap();
        fs::create_dir(fixture.path.join("pb_hooks")).unwrap();
        fs::write(fixture.path.join("pb_hooks/example.pb.js"), b"// Example hook").unwrap();
        assert!(!data_initialized(Kind::PocketBase, &fixture.path).unwrap());
    }

    #[test]
    fn distinguishes_incomplete_storage_from_initialized_database_files() {
        let fixture = Workspace::new(&std::env::temp_dir()).unwrap();
        let mongo = fixture.path.join("mongo");
        let pocketbase = fixture.path.join("pocketbase");
        fs::create_dir(&mongo).unwrap();
        fs::create_dir_all(pocketbase.join("pb_data")).unwrap();
        fs::write(mongo.join("collection-example.wt"), b"synthetic collection").unwrap();
        fs::write(pocketbase.join("pb_data/data.db-wal"), b"synthetic WAL").unwrap();
        for (kind, path) in [(Kind::Mongo, &mongo), (Kind::PocketBase, &pocketbase)] {
            assert_eq!(data_initialized(kind, path).unwrap_err().code, "err.updateDatabaseLayout");
        }
        fs::write(mongo.join("WiredTiger.wt"), b"synthetic metadata").unwrap();
        fs::write(pocketbase.join("pb_data/data.db"), b"synthetic database").unwrap();
        assert!(data_initialized(Kind::Mongo, &mongo).unwrap());
        assert!(data_initialized(Kind::PocketBase, &pocketbase).unwrap());
        fs::write(mongo.join("mongod.lock"), b"123").unwrap();
        assert_eq!(data_initialized(Kind::Mongo, &mongo).unwrap_err().code, "err.updateDatabaseLayout");
    }

    fn entry() -> BackupEntry {
        BackupEntry {
            id: "backup-1-db-PocketBase".into(),
            created_at: 1,
            size_bytes: 1024,
            files: 2,
            kind: "db".into(),
            subject: Some("PocketBase".into()),
            profile: Some("default".into()),
        }
    }

    #[test]
    fn pauses_only_running_modules_and_restarts_after_saving() {
        for (running, expected) in [(true, &["stop", "save", "restart"][..]), (false, &["save"][..])] {
            let calls = RefCell::new(Vec::new());
            let backup = save_with_restart(
                "PocketBase",
                running,
                || {
                    calls.borrow_mut().push("stop");
                    Ok(())
                },
                || {
                    calls.borrow_mut().push("save");
                    Ok(entry())
                },
                || {
                    calls.borrow_mut().push("restart");
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(calls.into_inner(), expected);
            assert_eq!(backup.id, entry().id);
        }
    }

    #[test]
    fn attempts_restart_after_either_shutdown_or_archive_failure() {
        for clean_stop in [false, true] {
            let calls = RefCell::new(Vec::new());
            let error = save_with_restart(
                "MongoDB-8.0",
                true,
                || {
                    calls.borrow_mut().push("stop");
                    if clean_stop { Ok(()) } else { Err(CommandError::new("err.updateState")) }
                },
                || {
                    calls.borrow_mut().push("save");
                    Err(CommandError::new("err.ioFailed"))
                },
                || {
                    calls.borrow_mut().push("restart");
                    Ok(())
                },
            )
            .unwrap_err();
            if clean_stop {
                assert_eq!(calls.into_inner(), ["stop", "save", "restart"]);
                assert_eq!(error.code, "err.ioFailed");
            } else {
                assert_eq!(calls.into_inner(), ["stop", "restart"]);
                assert_eq!(error.code, "err.updateState");
            }
        }
    }

    #[test]
    fn distinguishes_a_saved_archive_from_a_failed_backup_when_restart_fails() {
        let restart = || Err(CommandError::new("err.updateState"));
        let saved = save_with_restart("PocketBase", true, || Ok(()), || Ok(entry()), restart).unwrap_err();
        assert_eq!(saved.code, "err.dbProfileRestartSaved");
        assert_eq!(saved.params["backup"], entry().id);
        let failed = save_with_restart(
            "PocketBase",
            true,
            || Ok(()),
            || Err(CommandError::new("err.ioFailed").with("detail", "synthetic I/O failure")),
            restart,
        )
        .unwrap_err();
        assert_eq!(failed.code, "err.dbProfileRestartFailed");
        assert_eq!(failed.params["cause"], "err.ioFailed");
        assert_eq!(failed.params["detail"], "synthetic I/O failure");
        assert_eq!(failed.params["rollbackCause"], "err.updateState");
    }
}

#[cfg(all(test, windows))]
pub(crate) fn check_windows_backup_round_trip(root: &Path, name: &str, profile: &Path) {
    use std::net::{SocketAddr, TcpListener, TcpStream};

    struct Stop(SocketAddr);
    impl Drop for Stop {
        fn drop(&mut self) {
            let _ = TcpStream::connect(self.0);
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let api = serde_json::json!({"_children": [{"key":"general", "value":{"_children":[
        {"key":"api_ip", "value":{"_value":"127.0.0.1"}},
        {"key":"api_port", "value":{"_value":address.port().to_string()}}
    ]}}]});
    fs::create_dir(root.join("system")).unwrap();
    fs::write(root.join("system/program.dat"), api.to_string()).unwrap();
    let modules = serde_json::json!({"_children":[{"key":name, "value":{"_children":[
        {"key":"enabled", "value":{"_value":false}},
        {"key":"handle", "value":{"_value":-1}},
        {"key":"profile", "value":{"_value":"default"}}
    ]}}]})
    .to_string();
    let custom = Some(root.to_string_lossy().into_owned());

    std::thread::scope(|scope| {
        scope.spawn(move || {
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{modules}",
                modules.len()
            );
            for connection in listener.incoming() {
                let mut stream = connection.unwrap();
                if stream.read(&mut [0; 1024]).unwrap() == 0 {
                    break;
                }
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let _stop = Stop(address);
        let create = || crate::db::create_backup(name.into(), custom.clone()).unwrap();
        let original = files::manifest(profile).unwrap();
        let backup = create();
        let second = create();
        assert_ne!(backup.id, second.id);
        assert_eq!(backup.profile.as_deref(), Some("default"));
        let mut listed = crate::backups::list_backups(custom.clone()).unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|entry| entry.profile.as_deref() == Some("default")));
        assert!(listed.iter().all(|entry| entry.files == backup.files));

        let marker = profile.join("after-backup.txt");
        fs::write(&marker, "synthetic change after backup").unwrap();
        let changed = files::manifest(profile).unwrap();
        let restore = |id: String| crate::db::restore_backup(id, custom.clone());
        let bad_id = format!("backup-1-db-{name}");
        let bad = root.join("backups").join(format!("{bad_id}.zip"));
        fs::write(&bad, b"not a ZIP").unwrap();
        assert_eq!(restore(bad_id).unwrap_err().code, "err.dbProfileArchive");
        assert_eq!(files::manifest(profile).unwrap(), changed);
        fs::remove_file(bad).unwrap();

        restore(backup.id).unwrap();
        assert_eq!(files::manifest(profile).unwrap(), original);
        listed = crate::backups::list_backups(custom.clone()).unwrap();
        assert_eq!(listed.len(), 3);
        let safety = listed.into_iter().find(|entry| entry.id.contains("-auto-db-")).unwrap();
        restore(safety.id).unwrap();
        assert_eq!(files::manifest(profile).unwrap(), changed);
        fs::remove_file(marker).unwrap();
        crate::backups::delete_backup(second.id, custom.clone()).unwrap();
        assert_eq!(files::manifest(profile).unwrap(), original);
        eprintln!("{name}: profile ZIP, restore and automatic safety archive verified");
    });
}
