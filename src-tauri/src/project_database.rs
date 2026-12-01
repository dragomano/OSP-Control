//! Database choices for new applications. Credentials stay outside the public directory.
use crate::{
    error::CommandError,
    paths::{external_path, hidden_command, is_valid_module_name},
    project_workspace::child,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Database {
    pub(crate) engine: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) username: String,
    #[serde(default)]
    pub(crate) password: String,
    #[serde(default)]
    created: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    profile: Option<String>,
}
fn error(code: &str) -> CommandError {
    CommandError::new(code)
}
pub(crate) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 63
        && name
            .bytes()
            .enumerate()
            .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit()))
}
pub(crate) fn engines(root: &Path) -> Vec<String> {
    let mut result = Vec::new();
    let Ok(modules) = child(root, "modules") else { return result };
    if let Ok(entries) = fs::read_dir(&modules) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_valid_module_name(&name)
                && (name.starts_with("MySQL-")
                    || name.starts_with("MariaDB-")
                    || name.starts_with("PostgreSQL-"))
                && child(&modules, &name).is_ok_and(|p| p.is_dir())
            {
                result.push(name);
            }
        }
    }
    result.sort();
    result
}
pub(crate) fn validate(db: &Database, families: &[&str], available: &[String]) -> Result<(), CommandError> {
    let family_allowed = |engine: &str| {
        engine.starts_with("MySQL-") && families.contains(&"mysql")
            || engine.starts_with("MariaDB-") && families.contains(&"mariadb")
            || engine.starts_with("PostgreSQL-") && families.contains(&"postgresql")
    };
    if db.created
        || db.profile.is_some()
        || !(db.engine == "none"
            || (db.engine == "sqlite" && families.contains(&"sqlite"))
            || (available.contains(&db.engine) && family_allowed(&db.engine)))
        || (db.engine != "none" && !valid_name(&db.name))
        || db.username.len() > 128
        || db.password.len() > 1024
        || db.username.chars().any(char::is_control)
        || db.password.chars().any(char::is_control)
        || (!matches!(db.engine.as_str(), "none" | "sqlite") && db.username.is_empty())
    {
        return Err(error("err.projectDatabaseInvalid"));
    }
    Ok(())
}
pub(crate) fn files(db: &Database) -> Result<Vec<(String, String)>, CommandError> {
    Ok(vec![
        (
            ".osp/database.json".into(),
            serde_json::to_string_pretty(db).map_err(|_| error("err.projectDatabaseInvalid"))?,
        ),
        (".osp/.gitignore".into(), "/database.json\n/database-created.json\n".into()),
    ])
}
pub(crate) fn read(project: &Path) -> Result<Option<Database>, CommandError> {
    let path = child(&child(project, ".osp")?, "database.json")?;
    if !path.exists() {
        return Ok(None);
    }
    if fs::metadata(&path)?.len() > 8192 {
        return Err(error("err.projectDatabaseInvalid"));
    }
    let db: Database =
        serde_json::from_slice(&fs::read(path)?).map_err(|_| error("err.projectDatabaseInvalid"))?;
    let mut input = db.clone();
    input.created = false;
    input.profile = None;
    validate(&input, &["sqlite", "mysql", "mariadb", "postgresql"], &[db.engine.clone()])?;
    if db.profile.as_ref().is_some_and(|profile| !db.created || !is_valid_module_name(profile)) {
        return Err(error("err.projectDatabaseInvalid"));
    }
    Ok(Some(db))
}
pub(crate) fn permitted_status_update(before: Option<&[u8]>, after: Option<&[u8]>) -> bool {
    let Some(mut before) = before.and_then(|b| serde_json::from_slice::<Database>(b).ok()) else {
        return false;
    };
    let Some(after) = after.and_then(|b| serde_json::from_slice::<Database>(b).ok()) else { return false };
    if before.created
        || !after.created
        || matches!(before.engine.as_str(), "none" | "sqlite")
        || after.profile.as_ref().is_some_and(|profile| !is_valid_module_name(profile))
    {
        return false;
    }
    before.created = true;
    before.profile.clone_from(&after.profile);
    before == after
}
#[derive(Debug)]
pub(crate) struct Connection {
    pub(crate) db: Database,
    pub(crate) host: String,
    pub(crate) port: u16,
}
fn quote_option(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}
fn client(
    root: &Path,
    stage: &Path,
    connection: &Connection,
    database: Option<&str>,
) -> Result<Command, CommandError> {
    let Connection { db, host, port } = connection;
    if !engines(root).contains(&db.engine) {
        return Err(error("err.projectDatabaseModule"));
    }
    let bin = child(&child(&child(root, "modules")?, &db.engine)?, "bin")?;
    let postgres = db.engine.starts_with("PostgreSQL-");
    let tool = child(
        &bin,
        if postgres {
            "psql.exe"
        } else if child(&bin, "mysql.exe")?.is_file() {
            "mysql.exe"
        } else {
            "mariadb.exe"
        },
    )?;
    if !tool.is_file() {
        return Err(error("err.projectDatabaseModule"));
    }
    let credentials = child(stage, "database-credentials")?;
    let text = if postgres {
        let escape = |s: &str| s.replace('\\', "\\\\").replace(':', "\\:");
        format!("{}:{port}:*:{}:{}\n", escape(host), escape(&db.username), escape(&db.password))
    } else {
        format!("[client]\nuser={}\npassword={}\n", quote_option(&db.username), quote_option(&db.password))
    };
    use std::io::Write;
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&credentials)?;
    file.write_all(text.as_bytes())?;
    drop(file);
    let mut command = hidden_command(external_path(&tool));
    if postgres {
        command
            .args(["--no-psqlrc", "--no-password", "--tuples-only", "--no-align", "--set=ON_ERROR_STOP=1"])
            .arg(format!("--dbname={}", database.unwrap_or("postgres")))
            .arg(format!("--username={}", db.username))
            .env("PGPASSFILE", external_path(&credentials));
        for key in [
            "PGPASSWORD",
            "PGSERVICE",
            "PGSERVICEFILE",
            "PGOPTIONS",
            "PGHOSTADDR",
            "PGHOST",
            "PGPORT",
            "PGDATABASE",
            "PGUSER",
        ] {
            command.env_remove(key);
        }
    } else {
        command
            .arg(format!("--defaults-file={}", external_path(&credentials).display()))
            .arg(format!("--user={}", db.username))
            .args(["--protocol=TCP", "--batch", "--skip-column-names"])
            .env_remove("MYSQL_PWD");
    }
    command.arg(format!("--host={host}")).arg(format!("--port={port}"));
    Ok(command)
}
fn query(
    root: &Path,
    stage: &Path,
    connection: &Connection,
    database: Option<&str>,
    sql: &str,
) -> Result<String, CommandError> {
    let mut command = client(root, stage, connection, database)?;
    command
        .arg(if connection.db.engine.starts_with("PostgreSQL-") { "--command" } else { "--execute" })
        .arg(sql);
    let result = crate::module_releases::run(&mut command);
    let _ = fs::remove_file(child(stage, "database-credentials")?);
    // Never return client output: it may repeat connection credentials or SQL values.
    result
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        .map_err(|_| error("err.projectDatabaseConnect"))
}

pub(crate) fn require_empty(root: &Path, stage: &Path, connection: &Connection) -> Result<(), CommandError> {
    let db = &connection.db;
    let (database, sql) = if db.engine.starts_with("PostgreSQL-") {
        (Some(db.name.as_str()), "SELECT 1 FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') LIMIT 1;".into())
    } else {
        (None, format!("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = '{}' LIMIT 1;", db.name))
    };
    if query(root, stage, connection, database, &sql)?.is_empty() {
        return Ok(());
    }
    Err(error("err.installDatabaseNotEmpty").with("name", &db.name))
}
fn ensure_database(
    db: &Database,
    mut execute: impl FnMut(&str) -> Result<String, CommandError>,
) -> Result<(), CommandError> {
    let pg = db.engine.starts_with("PostgreSQL-");
    let exists = execute(&if pg {
        format!("SELECT 1 FROM pg_database WHERE datname = '{}';", db.name)
    } else {
        format!("SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '{}';", db.name)
    })?;
    if !db.created && !exists.is_empty() {
        return Err(error("err.projectDatabaseExists").with("name", &db.name));
    }
    if exists.is_empty() {
        execute(&if pg {
            format!("CREATE DATABASE \"{}\";", db.name)
        } else {
            format!("CREATE DATABASE `{}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;", db.name)
        })?;
    }
    Ok(())
}
pub(crate) fn provision(
    root: &Path,
    project: &Path,
    stage: &Path,
) -> Result<Option<Connection>, CommandError> {
    let Some(mut db) = read(project)? else { return Ok(None) };
    if db.engine == "none" {
        return Ok(None);
    }
    if db.engine == "sqlite" {
        return Ok(Some(Connection { db, host: String::new(), port: 0 }));
    }
    let (mut connection, profile) = running_connection(root, &db)?;
    ensure_database(&db, |sql| query(root, stage, &connection, None, sql))?;
    if !db.created {
        if read(project)?.as_ref() != Some(&db) {
            return Err(error("err.projectWorkspaceConflict"));
        }
        db.created = true;
        db.profile = Some(profile);
        let osp = child(project, ".osp")?;
        let path = child(&osp, "database.json")?;
        let temp = child(&osp, "database-created.json")?;
        use std::io::Write;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(
            serde_json::to_string_pretty(&db).map_err(|_| error("err.projectDatabaseInvalid"))?.as_bytes(),
        )?;
        file.sync_all()?;
        drop(file);
        fs::rename(temp, path)?;
    }
    connection.db = db;
    Ok(Some(connection))
}
// Resolves the listening endpoint of a running database module from its own config.
pub(crate) fn module_endpoint(
    root: &Path,
    db: &Database,
    profile: &str,
) -> Result<crate::db::DbEndpoint, CommandError> {
    let pg = db.engine.starts_with("PostgreSQL-");
    let config = if pg {
        let profile = if is_valid_module_name(profile) { profile } else { "default" };
        child(&child(&child(&child(root, "data")?, &db.engine)?, profile)?, "postgresql.conf")?
    } else {
        child(&child(&child(root, "modules")?, &db.engine)?, "my.ini")?
    };
    let text = fs::read_to_string(config).map_err(|_| error("err.projectDatabaseModule"))?;
    let host = crate::db::ini_first_value(&text, if pg { "listen_addresses" } else { "bind_address" })
        .ok_or_else(|| error("err.projectDatabaseInvalid"))?;
    let port = crate::db::ini_first_value(&text, "port")
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|p| *p != 0)
        .ok_or_else(|| error("err.projectDatabaseInvalid"))?;
    let endpoint = crate::db::DbEndpoint { host: crate::db::normalize_bind_host(&host, pg), port };
    if endpoint.host != "localhost"
        && !endpoint.host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
    {
        return Err(error("err.projectDatabaseInvalid"));
    }
    Ok(endpoint)
}

// Creates the database of a scaffold project during creation (no installer follows).
// Fails before any project file is written when the module is stopped or unreachable.
pub(crate) fn create_database(root: &Path, db: &mut Database) -> Result<(), CommandError> {
    let (connection, profile) = running_connection(root, db)?;
    // Client credentials never stay on disk: the stage is removed right after the run.
    let stage = std::env::temp_dir().join(format!(
        "osp-db-create-{}-{}",
        std::process::id(),
        crate::paths::unix_now()
    ));
    fs::create_dir(&stage)?;
    let result = ensure_database(db, |sql| query(root, &stage, &connection, None, sql));
    let _ = fs::remove_dir_all(&stage);
    result?;
    db.created = true;
    db.profile = Some(profile);
    Ok(())
}

fn active_profile(root: &Path, engine: &str) -> (bool, String) {
    let (running, profile) = crate::db::db_module_state(root, engine).unwrap_or_default();
    (running, if is_valid_module_name(&profile) { profile } else { "default".into() })
}

fn running_connection(root: &Path, db: &Database) -> Result<(Connection, String), CommandError> {
    let (running, profile) = active_profile(root, &db.engine);
    if !running {
        return Err(error("err.projectDatabaseStopped").with("module", &db.engine));
    }
    if db.profile.as_ref().is_some_and(|expected| expected != &profile) {
        return Err(error("err.projectDatabaseProfile")
            .with("module", &db.engine)
            .with("profile", db.profile.as_deref().unwrap_or_default()));
    }
    let endpoint = module_endpoint(root, db, &profile)?;
    Ok((Connection { db: db.clone(), host: endpoint.host, port: endpoint.port }, profile))
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
pub(crate) struct DeletionTarget {
    pub(crate) engine: String,
    pub(crate) name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) profile: Option<String>,
}

pub(crate) enum ProjectDatabase {
    Server(Database),
    Sqlite { name: String, file: PathBuf },
}

impl ProjectDatabase {
    pub(crate) fn deletion_target(&self, root: &Path) -> DeletionTarget {
        match self {
            Self::Server(db) => DeletionTarget {
                engine: db.engine.clone(),
                name: db.name.clone(),
                profile: Some(db.profile.clone().unwrap_or_else(|| active_profile(root, &db.engine).1)),
            },
            Self::Sqlite { name, .. } => {
                DeletionTarget { engine: "sqlite".into(), name: name.clone(), profile: None }
            }
        }
    }
}

pub(crate) fn for_deletion(project: &Path) -> Result<Option<ProjectDatabase>, CommandError> {
    let db = read(project)?;
    if let Some(db) = &db {
        if db.engine != "sqlite" {
            return Ok((db.engine != "none" && db.created).then(|| ProjectDatabase::Server(db.clone())));
        }
    }
    sqlite_for_deletion(project, db.as_ref(), crate::project_starters::available_documents())
}

fn sqlite_for_deletion(
    project: &Path,
    db: Option<&Database>,
    documents: impl IntoIterator<Item = crate::project_starters::Document>,
) -> Result<Option<ProjectDatabase>, CommandError> {
    let name = db.map_or("database", |db| db.name.as_str());
    let mut file = None;
    for doc in documents {
        let Some(install) = doc.manifest.install else { continue };
        if (db.is_none() && !install.sqlite_fallback)
            || crate::starter_install::state(project, &doc.manifest.id).as_deref() != Some("installed")
        {
            continue;
        }
        let dir = crate::starter_install::chain_dir(project, install.sqlite_dir.as_deref().unwrap_or("var"))?;
        let candidate = child(&dir, &format!("{name}.sqlite"))?;
        if !candidate.is_file() {
            continue;
        }
        let relative = candidate.strip_prefix(project).map_err(|_| error("err.accessDenied"))?;
        if file.as_deref().is_some_and(|path| path != relative) {
            return Err(error("err.projectDatabaseInvalid"));
        }
        file = Some(relative.to_path_buf());
    }
    Ok(file.map(|file| ProjectDatabase::Sqlite { name: name.into(), file }))
}

fn drop_sql(db: &Database) -> Result<String, CommandError> {
    let postgres = db.engine.starts_with("PostgreSQL-");
    let reserved: &[&str] = if postgres {
        &["postgres", "template0", "template1"]
    } else {
        &["information_schema", "mysql", "performance_schema", "sys"]
    };
    if !db.created || !valid_name(&db.name) || reserved.iter().any(|name| db.name.eq_ignore_ascii_case(name))
    {
        return Err(error("err.projectDatabaseInvalid"));
    }
    Ok(if postgres {
        format!("DROP DATABASE IF EXISTS \"{}\";", db.name)
    } else {
        format!("DROP DATABASE IF EXISTS `{}`;", db.name)
    })
}

fn verify_drop_ownership(root: &Path, db: &Database, profile: &str) -> Result<(), CommandError> {
    let ownership = || error("err.projectDeleteDatabaseOwnership").with("name", &db.name);
    // Older metadata has no profile; an active name alone cannot identify the original database.
    if db.profile.is_none() {
        let data = child(&child(root, "data")?, &db.engine)?;
        let profiles = fs::read_dir(data).map_err(|_| ownership())?;
        let mut found = false;
        for entry in profiles {
            let entry = entry?;
            if entry.path().is_dir() {
                if !entry.file_name().to_string_lossy().eq_ignore_ascii_case(profile) {
                    return Err(ownership());
                }
                found = true;
            }
        }
        if !found {
            return Err(ownership());
        }
    }

    // The deleting project has already been moved out of home.
    let home = child(root, "home")?;
    for entry in fs::read_dir(&home)? {
        let entry = entry?;
        let Some(name) = entry.file_name().into_string().ok() else { continue };
        if !crate::paths::is_valid_domain(&name) {
            continue;
        }
        if let Some(other) = child(&home, &name).ok().and_then(|path| read(&path).ok().flatten()) {
            if other.created
                && other.engine == db.engine
                && other.name.eq_ignore_ascii_case(&db.name)
                && other
                    .profile
                    .as_deref()
                    .is_none_or(|other_profile| other_profile.eq_ignore_ascii_case(profile))
            {
                return Err(ownership());
            }
        }
    }
    Ok(())
}

pub(crate) fn drop_database(
    root: &Path,
    stage: &Path,
    db: &Database,
    target: &DeletionTarget,
) -> Result<(), CommandError> {
    let sql = drop_sql(db)?;
    let (connection, profile) = running_connection(root, db).map_err(|err| {
        if err.code == "err.projectDatabaseStopped" {
            error("err.projectDatabaseDropStopped").with("module", &db.engine)
        } else {
            err
        }
    })?;
    if target.profile.as_deref() != Some(profile.as_str()) {
        return Err(error("err.projectDeleteDatabaseChanged"));
    }
    verify_drop_ownership(root, db, &profile)?;
    query(root, stage, &connection, None, &sql).map_err(|err| {
        if err.code == "err.projectDatabaseConnect" {
            error("err.projectDatabaseDropFailed").with("name", &db.name)
        } else {
            err
        }
    })?;
    Ok(())
}

fn env_value(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"").replace('$', "\\$"))
}

pub(crate) fn env_set(content: &str, key: &str, value: &str) -> String {
    let mut found = false;
    let mut lines: Vec<String> = content
        .lines()
        .map(|line| {
            if line.split_once('=').is_some_and(|(name, _)| name.trim() == key) {
                found = true;
                format!("{key}={}", env_value(value))
            } else {
                line.to_string()
            }
        })
        .collect();
    if !found {
        lines.push(format!("{key}={}", env_value(value)));
    }
    lines.join("\n") + "\n"
}
pub(crate) fn php_string(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn database_identifiers_and_compatibility_are_restricted() {
        for name in ["", "1site", "site-name", "site';DROP DATABASE x", "../outside", "site\n"] {
            assert!(!valid_name(name));
        }
        let mut db = Database {
            engine: "sqlite".into(),
            name: "site_test".into(),
            username: "".into(),
            password: "".into(),
            created: false,
            profile: None,
        };
        assert!(validate(&db, &["sqlite", "mysql"], &[]).is_ok());
        assert!(validate(&db, &["mysql"], &[]).is_err());
        db.engine = "PostgreSQL-17".into();
        db.username = "postgres".into();
        assert!(validate(&db, &["mysql"], &[db.engine.clone()]).is_err());
        assert!(validate(&db, &["sqlite", "mysql", "mariadb", "postgresql"], &[db.engine.clone()]).is_ok());
        db.created = true;
        assert!(validate(&db, &["sqlite", "mysql", "mariadb", "postgresql"], &[db.engine.clone()]).is_err());
    }
    #[test]
    fn credentials_are_escaped_in_configuration_files() {
        assert_eq!(php_string("a'\\b"), "'a\\'\\\\b'");
        assert_eq!(
            env_set("DB_PASSWORD=old\nOTHER=kept\n", "DB_PASSWORD", "a\"$\\b"),
            "DB_PASSWORD=\"a\\\"\\$\\\\b\"\nOTHER=kept\n"
        );
        assert_eq!(quote_option("a\"\\b"), "\"a\\\"\\\\b\"");
    }
    #[test]
    fn existing_database_is_never_reused_without_installer_ownership() {
        let mut db: Database =
            serde_json::from_str(r#"{"engine":"MySQL-8.4","name":"site_test","username":"root"}"#).unwrap();
        let mut calls = Vec::new();
        let error = ensure_database(&db, |sql| {
            calls.push(sql.to_string());
            Ok("1".into())
        })
        .unwrap_err();
        assert_eq!(error.code, "err.projectDatabaseExists");
        assert_eq!(calls.len(), 1);
        db.created = true;
        ensure_database(&db, |_| Ok("1".into())).unwrap();
        db.created = false;
        calls.clear();
        ensure_database(&db, |sql| {
            calls.push(sql.to_string());
            Ok(String::new())
        })
        .unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls[1].starts_with("CREATE DATABASE `site_test`"));
        assert!(!calls[1].contains("IF NOT EXISTS"));
        db.engine = "PostgreSQL-17".into();
        calls.clear();
        ensure_database(&db, |sql| {
            calls.push(sql.to_string());
            Ok(String::new())
        })
        .unwrap();
        assert_eq!(calls[1], "CREATE DATABASE \"site_test\";");
    }

    #[test]
    fn drop_queries_quote_only_valid_non_system_databases_created_for_the_project() {
        let mut db: Database =
            serde_json::from_str(r#"{"engine":"MySQL-8.4","name":"sample_db","username":"demo"}"#).unwrap();
        assert!(drop_sql(&db).is_err());
        db.created = true;
        assert_eq!(drop_sql(&db).unwrap(), "DROP DATABASE IF EXISTS `sample_db`;");
        db.engine = "MariaDB-11.8".into();
        assert_eq!(drop_sql(&db).unwrap(), "DROP DATABASE IF EXISTS `sample_db`;");
        db.engine = "PostgreSQL-17".into();
        assert_eq!(drop_sql(&db).unwrap(), "DROP DATABASE IF EXISTS \"sample_db\";");
        for name in ["Template1", "sample_db\";"] {
            db.name = name.into();
            assert!(drop_sql(&db).is_err());
        }
    }

    #[test]
    fn sqlite_detection_uses_the_installed_starters_declared_directory() {
        let root = std::env::temp_dir().join(format!(
            "osp-sqlite-deletion-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(root.join(".osp")).unwrap();
        fs::create_dir(root.join("example-storage")).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let mut doc = crate::project_starters::defaults()
            .unwrap()
            .into_iter()
            .find(|doc| doc.manifest.id == "laravel")
            .unwrap();
        doc.manifest.id = "example-starter".into();
        doc.manifest.install.as_mut().unwrap().sqlite_dir = Some("example-storage".into());
        let locale = crate::project_starter_locale::StarterLocale::new("en").unwrap();
        let marker =
            crate::project_starter_locale::installed_marker(locale.marker("fixture").unwrap().as_bytes())
                .unwrap();
        fs::write(root.join(".osp/example-starter.json"), marker).unwrap();
        fs::write(root.join("example-storage/database.sqlite"), []).unwrap();

        let db = sqlite_for_deletion(&root, None, [doc]).unwrap().unwrap();
        assert!(
            matches!(db, ProjectDatabase::Sqlite { file, .. } if file == Path::new("example-storage").join("database.sqlite"))
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn database_client_keeps_passwords_out_of_arguments_and_connection_configuration() {
        let root = std::env::temp_dir().join(format!(
            "osp-db-client-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(root.join("modules/MySQL-8.4/bin")).unwrap();
        fs::write(root.join("modules/MySQL-8.4/bin/mysql.exe"), []).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let db: Database = serde_json::from_str(
            r#"{"engine":"MySQL-8.4","name":"site_test","username":"root","password":"synthetic-secret"}"#,
        )
        .unwrap();
        let connection = Connection { db, host: "127.0.1.20".into(), port: 3306 };
        let command = client(&root, &root, &connection, None).unwrap();
        assert!(!command.get_args().any(|a| a.to_string_lossy().contains("synthetic-secret")));
        assert!(
            fs::read_to_string(root.join("database-credentials"))
                .unwrap()
                .contains("password=\"synthetic-secret\"")
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn metadata_update_allows_only_the_installer_creation_flag() {
        let before = br#"{"engine":"MySQL-8.4","name":"site_test","username":"root"}"#;
        let mut after: serde_json::Value = serde_json::from_slice(before).unwrap();
        after["created"] = true.into();
        assert!(permitted_status_update(Some(before), Some(&serde_json::to_vec(&after).unwrap())));
        after["name"] = "changed".into();
        assert!(!permitted_status_update(Some(before), Some(&serde_json::to_vec(&after).unwrap())));
        assert!(!permitted_status_update(None, Some(before)));
    }
}
