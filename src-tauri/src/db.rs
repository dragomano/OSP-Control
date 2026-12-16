//! SQL dumps and routing for database profile archives in backups/.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::Path;
use std::process::{Command, Stdio};

use crate::backups::{
    BackupEntry, BackupKind, backup_target, backups_at, damaged_backup, parse_backup_id, publish_backup,
};
use crate::error::{CommandError, command_failed, spawn_failed};
use crate::panel_api::{api_json, dat_field, dat_string_value, profile_port};
use crate::paths::{external_path, hidden_command, is_valid_module_name, resolve_installation, unix_now};
use crate::update_files::{child, child_dir};

mod endpoint;
mod postgres;
pub(crate) use endpoint::configured_endpoint;

// --- Logical database dumps (MySQL/MariaDB/PostgreSQL) ---

// Engines we can dump (see KNOWN_MODULES).
#[derive(Clone, Copy)]
enum DbEngine {
    Mysql,
    Postgres,
}

fn db_engine(module: &str) -> Option<DbEngine> {
    if module.starts_with("MySQL") || module.starts_with("MariaDB") {
        Some(DbEngine::Mysql)
    } else if module.starts_with("Postgre") {
        Some(DbEngine::Postgres)
    } else {
        None
    }
}

fn module_state(node: &serde_json::Value) -> Option<(bool, String)> {
    // A stopped module may still have an active profile for offline maintenance.
    let handle = dat_field(node, "handle").and_then(|v| v.get("_value")).and_then(|v| v.as_i64());
    let enabled = dat_field(node, "enabled").and_then(|v| v.get("_value")).and_then(|v| v.as_bool());
    let profile = dat_field(node, "profile")?.get("_value")?.as_str()?;
    Some((handle.is_some_and(|h| h != -1) && enabled != Some(false), profile.to_owned()))
}

pub(crate) fn db_module_state(root: &Path, module: &str) -> Option<(bool, String)> {
    module_state(dat_field(&api_json(root, "/getmodules")?, module)?)
}

#[derive(Debug, PartialEq, Eq)]
struct DbTarget {
    profile: String,
    address: SocketAddr,
}

fn running_target(root: &Path, module: &str) -> Result<DbTarget, CommandError> {
    let stopped = || CommandError::new("err.dbNotRunning").with("module", module);
    let json = api_json(root, "/getmodules").ok_or_else(stopped)?;
    let node = dat_field(&json, module).ok_or_else(stopped)?;
    target_from_module(root, module, node)
}

fn target_from_module(root: &Path, module: &str, node: &serde_json::Value) -> Result<DbTarget, CommandError> {
    let invalid = || endpoint::invalid(module);
    let (running, profile) = module_state(node).ok_or_else(invalid)?;
    if !running {
        return Err(CommandError::new("err.dbNotRunning").with("module", module));
    }
    let address = configured_endpoint(root, module, &profile)?;
    // The generated file resolves OSPanel's "auto" IP. Explicit profile settings must agree.
    if let Some(profiles) = dat_field(node, "profiles") {
        let settings = dat_field(profiles, &profile).ok_or_else(invalid)?;
        if let Some(port) = dat_field(settings, "port")
            && profile_port(&dat_string_value(port)) != Some(address.port())
        {
            return Err(invalid());
        }
        if let Some(ip) = dat_field(settings, "ip") {
            let ip = dat_string_value(ip);
            if ip != "auto" && ip.parse().ok() != Some(address.ip()) {
                return Err(invalid());
            }
        }
    }
    Ok(DbTarget { profile, address })
}

// A key's value in an ini-like file: the first "key = value" line;
// comments (";"/"#" and a trailing "#") are dropped, quotes are stripped.
pub(crate) fn ini_first_value(text: &str, key: &str) -> Option<String> {
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        let Some((name, value)) = line.split_once('=') else {
            continue;
        };
        if !name.trim().eq_ignore_ascii_case(key) {
            continue;
        }
        let value = value.split('#').next().unwrap_or(value);
        let value = value.trim().trim_matches(|c| c == '"' || c == '\'');
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    None
}

fn sql_command(root: &Path, module: &str, tool: &str, address: SocketAddr) -> Result<Command, CommandError> {
    let dir = child_dir(&child_dir(root, "modules")?, module)?;
    let executable = child_dir(&dir, "bin")
        .and_then(|bin| child(&bin, tool))
        .ok()
        .filter(|path| path.is_file())
        .ok_or_else(|| CommandError::new("err.dumpToolNotFound").with("module", module))?;
    let mut command = hidden_command(external_path(&executable));
    command.arg(format!("--host={}", address.ip())).arg(format!("--port={}", address.port()));
    if matches!(db_engine(module), Some(DbEngine::Postgres)) {
        // libpq can route to hostaddr even when the command line specifies a host.
        for key in ["PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGHOST", "PGPORT"] {
            command.env_remove(key);
        }
    }
    Ok(command)
}

// Logical DB dump: the utility's stdout is written to the future backup file. The dump
// is taken only from a running server (in a stream of consistent data —
// mysqldump --single-transaction), usually hundreds of megabytes instead of gigabytes.
fn make_db_dump(
    root: &Path,
    backups: &Path,
    module: &str,
    automatic: bool,
    address: SocketAddr,
) -> Result<BackupEntry, CommandError> {
    let engine =
        db_engine(module).ok_or_else(|| CommandError::new("err.dumpUnsupported").with("module", module))?;
    let tool = match engine {
        DbEngine::Mysql => "mysqldump.exe",
        DbEngine::Postgres => "pg_dumpall.exe",
    };
    let mut command = sql_command(root, module, tool, address)?;
    match engine {
        DbEngine::Mysql => {
            command.args([
                "--protocol=TCP",
                "--user=root",
                "--single-transaction",
                "--routines",
                "--triggers",
                "--events",
                "--all-databases",
                "--skip-compact",
                "--comments",
                "--dump-date",
            ]);
        }
        DbEngine::Postgres => {
            // pg_dumpall grabs all databases and roles in one file; --clean emits
            // DROP before CREATE — restoring overwrites the state.
            command.args(["--username=postgres", "--no-password", "--clean", "--if-exists"]);
        }
    }

    save_sql_dump(backups, module, automatic, unix_now(), move |file| {
        let output = command
            .stdout(Stdio::from(file))
            .stderr(Stdio::piped())
            .spawn()
            .and_then(|child| child.wait_with_output())
            .map_err(spawn_failed)?;
        if !output.status.success() {
            return Err(command_failed("err.dumpFailed", &output));
        }
        Ok(())
    })
}

fn verify_sql_dump(file: &mut fs::File, engine: DbEngine) -> Result<u64, CommandError> {
    // The native completion comment allows us to detect truncation without reading or importing the databases.
    let size = file.metadata()?.len();
    let mut tail = [0; 1024];
    let tail_len = size.min(tail.len() as u64) as usize;
    let tail = &mut tail[..tail_len];
    file.seek(SeekFrom::Start(size - tail.len() as u64))?;
    file.read_exact(tail)?;
    let mut lines =
        tail.rsplit(|byte| *byte == b'\n').map(|line| line.trim_ascii_end()).filter(|line| !line.is_empty());
    let last = lines.next().unwrap_or_default();
    let complete = tail.ends_with(b"\n")
        && match engine {
            DbEngine::Mysql => {
                last == b"-- Dump completed"
                    || last.strip_prefix(b"-- Dump completed on ").is_some_and(|date| !date.is_empty())
            }
            DbEngine::Postgres => {
                last == b"--" && lines.next() == Some(b"-- PostgreSQL database cluster dump complete")
            }
        };
    if !complete {
        return Err(damaged_backup());
    }
    file.rewind()?;
    file.read_exact(tail)?;
    let has_header = tail.split(|byte| *byte == b'\n').any(|line| match engine {
        DbEngine::Mysql => line.starts_with(b"-- MySQL dump ") || line.starts_with(b"-- MariaDB dump "),
        DbEngine::Postgres => line.trim_ascii_end() == b"-- PostgreSQL database cluster dump",
    });
    if !has_header {
        return Err(damaged_backup());
    }
    file.rewind()?;
    Ok(size)
}

pub(crate) fn open_sql_dump(path: &Path, module: &str) -> Result<fs::File, CommandError> {
    let engine = db_engine(module).ok_or_else(damaged_backup)?;
    let mut file = fs::File::open(path).map_err(|_| damaged_backup())?;
    verify_sql_dump(&mut file, engine).map_err(|_| damaged_backup())?;
    Ok(file)
}

fn save_sql_dump(
    backups: &Path,
    module: &str,
    automatic: bool,
    created_at: u64,
    write: impl FnOnce(fs::File) -> Result<(), CommandError>,
) -> Result<BackupEntry, CommandError> {
    let (file, temporary) = tempfile::NamedTempFile::new_in(backups)?.into_parts();
    write(file)?;
    let mut file = fs::OpenOptions::new().read(true).write(true).open(&temporary)?;
    file.sync_all()?;
    let engine = db_engine(module).ok_or_else(damaged_backup)?;
    let size_bytes = verify_sql_dump(&mut file, engine)?;
    drop(file);
    let suffix = if automatic { "-auto-db" } else { "-db" };
    let id = publish_backup(backups, temporary, created_at, &format!("{suffix}-{module}"), "sql")?;
    Ok(BackupEntry {
        id,
        created_at,
        size_bytes,
        files: 1,
        kind: BackupKind::Db(module.into()).as_str().into(),
        subject: Some(module.into()),
        profile: None,
        damaged: false,
    })
}

#[tauri::command]
pub async fn create_db_backup(
    module: String,
    custom_path: Option<String>,
) -> Result<BackupEntry, CommandError> {
    tauri::async_runtime::spawn_blocking(move || create_backup(module, custom_path))
        .await
        .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

pub(crate) fn create_backup(
    module: String,
    custom_path: Option<String>,
) -> Result<BackupEntry, CommandError> {
    if !is_valid_module_name(&module) {
        return Err(CommandError::new("err.invalidModuleName"));
    }
    if let Some(kind) = crate::db_profile_backup::kind(&module) {
        return crate::db_profile_backup::create(kind, &module, custom_path.as_deref());
    }
    if db_engine(&module).is_none() {
        return Err(CommandError::new("err.dumpUnsupported").with("module", module));
    }

    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let target = running_target(&root, &module)?;
    let backups = backups_at(&root)?;
    make_db_dump(&root, &backups, &module, false, target.address)
}

#[tauri::command]
pub async fn restore_db_backup(id: String, custom_path: Option<String>) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || restore_backup(id, custom_path))
        .await
        .map_err(|error| CommandError::new("err.ioFailed").with("detail", error.to_string()))?
}

pub(crate) fn restore_backup(id: String, custom_path: Option<String>) -> Result<(), CommandError> {
    let Some((_, _, kind)) = parse_backup_id(&id) else {
        return Err(CommandError::new("err.invalidBackupId"));
    };
    let BackupKind::Db(module) = kind else {
        return Err(CommandError::new("err.operationNotAllowed"));
    };
    if let Some(kind) = crate::db_profile_backup::kind(&module) {
        return crate::db_profile_backup::restore(kind, &module, &id, custom_path.as_deref());
    }
    let engine = db_engine(&module)
        .ok_or_else(|| CommandError::new("err.dumpUnsupported").with("module", module.as_str()))?;

    let root = fs::canonicalize(resolve_installation(custom_path.as_deref())?)?;
    let backups = backups_at(&root)?;
    let dump = backup_target(backups.join(format!("{id}.sql")), &backups, &id)?;
    let input = open_sql_dump(&dump, &module)?;
    restore_checked(
        &module,
        || running_target(&root, &module),
        |address| make_db_dump(&root, &backups, &module, true, address).map(|backup| backup.id),
        |address, safety_id| import_sql(&root, &module, engine, input, address, safety_id),
    )
}

fn restore_checked(
    module: &str,
    mut resolve: impl FnMut() -> Result<DbTarget, CommandError>,
    save: impl FnOnce(SocketAddr) -> Result<String, CommandError>,
    import: impl FnOnce(SocketAddr, &str) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let target = resolve()?;
    let safety_id = save(target.address)?;
    // Dumping all databases can take minutes. Never follow a profile switch into the import.
    if !resolve().is_ok_and(|current| current == target) {
        return Err(CommandError::new("err.dbTargetChanged").with("module", module));
    }
    import(target.address, &safety_id)
}

fn import_sql(
    root: &Path,
    module: &str,
    engine: DbEngine,
    mut input: fs::File,
    address: SocketAddr,
    safety_id: &str,
) -> Result<(), CommandError> {
    verify_sql_dump(&mut input, engine).map_err(|_| damaged_backup())?;
    let tool = match engine {
        DbEngine::Mysql => "mysql.exe",
        DbEngine::Postgres => "psql.exe",
    };
    let mut command = sql_command(root, module, tool, address)?;
    if matches!(engine, DbEngine::Postgres) {
        return postgres::restore(command, input, safety_id);
    }
    command.stdin(Stdio::from(input)).stderr(Stdio::piped()).args(["--protocol=TCP", "--user=root"]);
    let output = command.spawn().and_then(|child| child.wait_with_output()).map_err(spawn_failed)?;
    if !output.status.success() {
        return Err(command_failed("err.importFailed", &output));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ini_values_read_non_listener_settings() {
        let ini = "[settings]\nprofile = 'testing' # active profile\n";
        assert_eq!(ini_first_value(ini, "profile").as_deref(), Some("testing"));
        assert_eq!(ini_first_value(ini, "missing"), None);
    }

    fn module_node(profile: &str, ip: &str, port: u16) -> serde_json::Value {
        serde_json::json!({"_children":[
            {"key":"handle","value":{"_value":42}},
            {"key":"profile","value":{"_value":profile}},
            {"key":"profiles","value":{"_children":[
                {"key":"test","value":{"_children":[
                    {"key":"ip","value":{"_value":ip}},
                    {"key":"port","value":{"_value":port}}
                ]}}
            ]}}
        ]})
    }

    #[test]
    fn active_profile_and_server_configuration_must_agree() {
        let root = tempfile::tempdir().unwrap();
        let module = "MySQL-8.4";
        let dir = root.path().join("modules").join(module);
        fs::create_dir_all(&dir).unwrap();
        let resolve =
            |profile, ip, port| target_from_module(root.path(), module, &module_node(profile, ip, port));
        assert_eq!(resolve("test", "auto", 4306).unwrap_err().code, "err.dbEndpoint");
        fs::write(dir.join("my.ini"), "[mysqld]\nbind_address=127.0.1.30\nport=4306").unwrap();
        let target = resolve("test", "auto", 4306).unwrap();
        assert_eq!(target.address, "127.0.1.30:4306".parse().unwrap());
        assert_eq!(target, resolve("test", "127.0.1.30", 4306).unwrap());
        assert!(resolve("test", "127.0.1.31", 4306).is_err());
        assert!(resolve("test", "auto", 3306).is_err());
        assert!(resolve("other", "auto", 4306).is_err());
        assert!(resolve("", "auto", 4306).is_err());
        let mut stopped = module_node("test", "auto", 4306);
        stopped["_children"][0]["value"]["_value"] = (-1).into();
        assert_eq!(target_from_module(root.path(), module, &stopped).unwrap_err().code, "err.dbNotRunning");
    }

    #[test]
    fn dump_and_import_commands_pin_the_verified_address_without_running_tools() {
        let root = tempfile::tempdir().unwrap();
        for (module, tools) in
            [("PostgreSQL-17", ["pg_dumpall.exe", "psql.exe"]), ("MySQL-8.4", ["mysqldump.exe", "mysql.exe"])]
        {
            let bin = root.path().join("modules").join(module).join("bin");
            fs::create_dir_all(&bin).unwrap();
            for tool in tools {
                fs::write(bin.join(tool), b"fixture").unwrap();
                let command =
                    sql_command(root.path(), module, tool, "127.0.1.30:4321".parse().unwrap()).unwrap();
                assert_eq!(command.get_args().collect::<Vec<_>>(), ["--host=127.0.1.30", "--port=4321"]);
                if module == "PostgreSQL-17" {
                    for key in ["PGHOSTADDR", "PGSERVICE"] {
                        assert!(command.get_envs().any(|(name, value)| name == key && value.is_none()));
                    }
                }
            }
        }
    }

    #[test]
    fn same_second_sql_dumps_keep_each_version_and_clean_up_only_the_failed_attempt() {
        use std::io::Write;

        let root = tempfile::tempdir().unwrap();
        crate::paths::write_test_cli(root.path());
        let custom = Some(root.path().to_string_lossy().into_owned());
        let backups = crate::backups::backups_root(custom.as_deref()).unwrap();
        for automatic in [false, true] {
            let dump = |sql: &[u8], fail: bool| {
                save_sql_dump(&backups, "PostgreSQL-17", automatic, 1700000000, |mut file| {
                    file.write_all(sql)?;
                    if fail {
                        return Err(CommandError::new("err.dumpFailed"));
                    }
                    Ok(())
                })
            };
            let sql = |value| {
                format!(
                    "-- PostgreSQL database cluster dump\n\nSELECT {value};\n\n--\n-- PostgreSQL database cluster dump complete\n--\n\n"
                )
            };
            let first_sql = sql(1);
            let second_sql = sql(2);
            let first = dump(first_sql.as_bytes(), false).unwrap();
            let second = dump(second_sql.as_bytes(), false).unwrap();
            assert_ne!(first.id, second.id);
            assert_eq!(first.created_at, second.created_at);
            assert_eq!(dump(b"partial", true).unwrap_err().code, "err.dumpFailed");
            for (entry, content) in [(&first, first_sql), (&second, second_sql)] {
                let (_, auto, kind) = parse_backup_id(&entry.id).unwrap();
                assert_eq!(auto, automatic);
                assert_eq!(kind, BackupKind::Db("PostgreSQL-17".into()));
                assert_eq!(fs::read_to_string(backups.join(format!("{}.sql", entry.id))).unwrap(), content);
            }
            assert_eq!(crate::backups::list_backups(custom.clone()).unwrap().len(), 2);
            crate::backups::delete_backup(second.id, custom.clone()).unwrap();
            assert_eq!(crate::backups::list_backups(custom.clone()).unwrap()[0].id, first.id);
            crate::backups::delete_backup(first.id, custom.clone()).unwrap();
            assert_eq!(fs::read_dir(&backups).unwrap().count(), 0);
        }
    }

    #[test]
    fn incomplete_sql_dumps_are_neither_published_nor_restorable() {
        use std::io::Write;

        let root = tempfile::tempdir().unwrap();
        crate::paths::write_test_cli(root.path());
        let custom = Some(root.path().to_string_lossy().into_owned());
        let backups = crate::backups::backups_root(custom.as_deref()).unwrap();
        let cases = [
            (
                "PostgreSQL-17",
                "--\r\n-- PostgreSQL database cluster dump\r\n--\r\n",
                "--\r\n-- PostgreSQL database cluster dump complete\r\n--\r\n",
            ),
            ("MySQL-8.4", "-- MySQL dump 10.13\n--\n", "-- Dump completed on 2026-01-01  1:02:03\n"),
            (
                "MariaDB-11.4",
                "/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n--\n",
                "-- Dump completed\n",
            ),
        ];
        for (module, header, footer) in cases {
            let body = "SELECT 1;\n".repeat(200);
            let valid = format!("{header}{body}{footer}");
            let truncated = format!("{header}{body}");
            let save = |sql: &str| {
                save_sql_dump(&backups, module, false, 1700000000, |mut file| {
                    file.write_all(sql.as_bytes())?;
                    Ok(())
                })
            };
            let published = save(&valid).unwrap();
            for damaged in ["", footer, &truncated, &valid[..valid.len() - 2]] {
                assert_eq!(save(damaged).unwrap_err().code, "err.backupDamaged");
            }
            assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
            assert_eq!(crate::backups::list_backups(custom.clone()).unwrap()[0].files, 1);

            let path = backups.join(format!("{}.sql", published.id));
            fs::write(&path, truncated).unwrap();
            let listed = crate::backups::list_backups(custom.clone()).unwrap();
            assert!(listed[0].damaged);
            assert_eq!(listed[0].files, 0);
            let error = restore_backup(published.id.clone(), custom.clone()).unwrap_err();
            assert_eq!(error.code, "err.backupDamaged");
            assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
            crate::backups::delete_backup(published.id, custom.clone()).unwrap();
        }
    }

    #[test]
    fn restore_never_imports_after_a_profile_address_port_or_state_change() {
        let target = |profile: &str, address: &str| {
            Ok(DbTarget { profile: profile.into(), address: address.parse().unwrap() })
        };
        for after in [
            target("other", "127.0.1.30:4306"),
            target("test", "127.0.1.31:4306"),
            target("test", "127.0.1.30:3306"),
            Err(CommandError::new("err.dbNotRunning")),
            Err(CommandError::new("err.dbEndpoint")),
        ] {
            let mut responses = [target("test", "127.0.1.30:4306"), after].into_iter();
            let mut saved = false;
            let result = restore_checked(
                "MySQL-8.4",
                || responses.next().unwrap(),
                |address| {
                    assert_eq!(address, "127.0.1.30:4306".parse().unwrap());
                    saved = true;
                    Ok("backup-1700000000-auto-db-MySQL-8.4".into())
                },
                |_, _| panic!("import after target change"),
            );
            assert!(saved);
            assert_eq!(result.unwrap_err().code, "err.dbTargetChanged");
        }
    }

    #[test]
    fn restore_rechecks_the_profile_after_the_backup_and_uses_the_same_address() {
        let root = tempfile::tempdir().unwrap();
        let module = "PostgreSQL-17";
        let profile = root.path().join("data").join(module).join("test");
        fs::create_dir_all(&profile).unwrap();
        let config = profile.join("postgresql.conf");
        let resolve = || target_from_module(root.path(), module, &module_node("test", "auto", 5544));
        let failure = restore_checked(
            module,
            resolve,
            |_| panic!("dump with no configuration"),
            |_, _| panic!("import with no configuration"),
        );
        assert_eq!(failure.unwrap_err().code, "err.dbEndpoint");
        fs::write(&config, "listen_addresses='127.0.1.49'\nport=5544").unwrap();
        let failed_dump = restore_checked(
            module,
            resolve,
            |_| Err(CommandError::new("err.dumpFailed")),
            |_, _| panic!("import after failed safety backup"),
        );
        assert_eq!(failed_dump.unwrap_err().code, "err.dumpFailed");
        let expected = "127.0.1.49:5544".parse().unwrap();
        let mut imported = false;
        restore_checked(
            module,
            resolve,
            |address| {
                assert_eq!(address, expected);
                Ok("backup-1700000001-auto-db-PostgreSQL-17".into())
            },
            |address, safety_id| {
                assert_eq!(address, expected);
                assert_eq!(safety_id, "backup-1700000001-auto-db-PostgreSQL-17");
                imported = true;
                Ok(())
            },
        )
        .unwrap();
        assert!(imported);
        let failure = restore_checked(
            module,
            resolve,
            |_| {
                fs::remove_file(&config).unwrap();
                Ok("backup-1700000002-auto-db-PostgreSQL-17".into())
            },
            |_, _| panic!("import without rechecking the server configuration"),
        );
        assert_eq!(failure.unwrap_err().code, "err.dbTargetChanged");
    }

    // DB commands: name whitelist, supported engine, running module.
    // The API is raised on a dead address (127.0.0.1:1) so the test does not depend
    // on a panel actually running on the machine.
    #[test]
    fn db_backup_guards_module_engine_and_running_state() {
        let root = std::env::temp_dir().join(format!("osp-ui-bkdb-{}", std::process::id()));
        crate::paths::write_test_cli(&root);
        fs::create_dir_all(root.join("system")).unwrap();
        fs::write(
            root.join("system").join("program.dat"),
            r#"{"_type":"Empty","_strict":true,"_children":[
                {"key":"general","value":{"_type":"Empty","_children":[
                    {"key":"api_ip","value":{"_type":"UString","_value":"127.0.0.1"}},
                    {"key":"api_port","value":{"_type":"UString","_value":"1"}}
                ]}}
            ]}"#,
        )
        .unwrap();
        let custom = Some(root.to_string_lossy().into_owned());

        let bad_name = create_backup("..\\evil".into(), custom.clone()).unwrap_err();
        assert_eq!(bad_name.code, "err.invalidModuleName");

        let unsupported = create_backup("Redis".into(), custom.clone()).unwrap_err();
        assert_eq!(unsupported.code, "err.dumpUnsupported");

        let stopped = create_backup("MySQL-8.0".into(), custom.clone()).unwrap_err();
        assert_eq!(stopped.code, "err.dbNotRunning");

        // A config backup cannot be restored by the DB command and vice versa.
        let wrong = restore_backup("backup-1700000000".into(), custom.clone()).unwrap_err();
        assert_eq!(wrong.code, "err.operationNotAllowed");
        let trash = restore_backup("trash".into(), custom.clone()).unwrap_err();
        assert_eq!(trash.code, "err.invalidBackupId");

        fs::remove_dir_all(&root).unwrap();
    }
}
