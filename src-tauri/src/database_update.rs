//! Offline snapshots for OSPanel's database profiles; startup checks use no credentials.
use crate::{
    db,
    error::CommandError,
    module_releases::{self as releases, Kind},
    paths, update_files as files,
};
use std::{
    fs,
    io::Read,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

fn layout_error() -> CommandError {
    CommandError::new("err.updateDatabaseLayout")
}

const POCKETBASE_LAUNCHER: &str = concat!(
    r#""{root_dir}/modules/{module_name}/pocketbase.exe" serve --http {ip}:{port} "#,
    r#"--dir "{root_dir}/data/{module_name}/{profile_name}/pb_data" "#,
    r#"--publicDir "{root_dir}/data/{module_name}/{profile_name}/pb_public" "#,
    r#"--hooksDir "{root_dir}/data/{module_name}/{profile_name}/pb_hooks" "#,
    r#"--migrationsDir "{root_dir}/data/{module_name}/{profile_name}/pb_migrations""#
);

fn config_paths(text: &str, check: impl Fn(&str, &str) -> bool) -> Result<(), CommandError> {
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with(['#', ';']) || line.is_empty() || line.starts_with('[') {
            continue;
        }
        let (key, value) = line.split_once('=').unwrap_or((line, ""));
        let key = key.trim().to_ascii_lowercase().replace('-', "_");
        if key.starts_with("!include")
            || ["include", "include_dir", "include_if_exists"].contains(&key.as_str())
        {
            return Err(layout_error());
        }
        let value = value.trim();
        let value = if let Some(quote) = value.chars().next().filter(|c| ['\'', '"'].contains(c)) {
            value[1..].split(quote).next().unwrap_or("")
        } else {
            value.split(['#', ';']).next().unwrap_or("").trim()
        };
        if !check(&key, value) {
            return Err(layout_error());
        }
    }
    Ok(())
}

fn inside(path: &str, parent: &Path) -> bool {
    let path = PathBuf::from(path.replace("\\\\", "\\"));
    path.is_absolute() && fs::canonicalize(path).is_ok_and(|path| path.starts_with(parent))
}

pub(crate) fn active_profile(root: &Path, name: &str) -> Result<String, CommandError> {
    db::db_module_state(root, name)
        .map(|(_, profile)| profile)
        .filter(|profile| paths::is_valid_module_name(profile))
        .ok_or_else(layout_error)
}

pub(crate) fn pocketbase_layout(root: &Path, name: &str, active: &str) -> Result<(), CommandError> {
    let config = files::child_dir(&files::child_dir(&files::child_dir(root, "config")?, name)?, active)?;
    let settings = fs::read_to_string(files::child(&config, "settings.ini")?)?;
    if !pocketbase_launcher(&settings) {
        return Err(layout_error());
    }
    Ok(())
}

fn pocketbase_launcher(settings: &str) -> bool {
    // OSPanel embeds the configured paths in the launcher. Verify the paths before backing up profiles.
    let mut commands = settings.lines().filter_map(|line| {
        let (key, value) = line.split_once('=')?;
        key.trim().eq_ignore_ascii_case("start_command").then_some(value.trim())
    });
    let Some(command) = commands.next() else { return false };
    let command = command.strip_suffix("{query_log_level}").unwrap_or(command).replace('\\', "/");
    commands.next().is_none() && command.split_whitespace().eq(POCKETBASE_LAUNCHER.split_whitespace())
}

pub(crate) fn mongo_config(
    root: &Path,
    name: &str,
    module: &Path,
    active: &str,
) -> Result<SocketAddr, CommandError> {
    let profile = files::child_dir(&files::child_dir(&files::child_dir(root, "data")?, name)?, active)?;
    let config = files::child(&files::child_dir(module, "bin")?, "mongod.conf")?;
    mongo_endpoint(&fs::read_to_string(config)?, &profile)
}

fn mongo_endpoint(text: &str, profile: &Path) -> Result<SocketAddr, CommandError> {
    let mut keys = std::collections::BTreeSet::new();
    let mut path = None;
    let mut port = 27017;
    let mut ip = Some(Ipv4Addr::LOCALHOST.into());
    // OSPanel writes a flat YAML config with dotted names. Reject other layouts before stopping.
    for line in text.trim_start_matches('\u{feff}').lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let (key, value) = line.split_once(':').ok_or_else(layout_error)?;
        let key = key.trim_end();
        if key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_'))
            || !keys.insert(key)
            || matches!(key.split('.').next(), Some("replication" | "sharding"))
        {
            return Err(layout_error());
        }
        let value = value.trim_start();
        let value = if value.starts_with(['"', '\'']) {
            let (value, tail) =
                value[1..].split_once(value.as_bytes()[0] as char).ok_or_else(layout_error)?;
            if !tail.trim().is_empty() && !tail.trim_start().starts_with('#') {
                return Err(layout_error());
            }
            value
        } else {
            value.split('#').next().unwrap_or("").trim()
        };
        match key {
            "storage.dbPath" => path = Some(value),
            "net.port" => {
                port = value.parse::<u16>().ok().filter(|port| *port > 0).ok_or_else(layout_error)?
            }
            "net.bindIp" => {
                ip = value.split(',').find_map(|host| match host.trim() {
                    "localhost" | "0.0.0.0" => Some(Ipv4Addr::LOCALHOST.into()),
                    "::" => Some(Ipv6Addr::LOCALHOST.into()),
                    ip => ip.parse::<IpAddr>().ok().filter(IpAddr::is_loopback),
                })
            }
            _ => {}
        }
    }
    if !path.is_some_and(|path| {
        Path::new(path).is_absolute() && fs::canonicalize(path).is_ok_and(|path| path == profile)
    }) {
        return Err(layout_error());
    }
    Ok(SocketAddr::new(ip.ok_or_else(layout_error)?, port))
}

pub(crate) fn snapshot(
    kind: Kind,
    root: &Path,
    name: &str,
    module: &Path,
    active: &str,
    backup: &Path,
) -> Result<(), CommandError> {
    let data = files::child_dir(&files::child_dir(root, "data")?, name)?;
    files::safe_tree(&data)?;
    let profile = files::child_dir(&data, active)?;
    if kind == Kind::PocketBase {
        pocketbase_layout(root, name, active)?;
    } else if kind == Kind::Mongo {
        mongo_config(root, name, module, active)?;
        for entry in fs::read_dir(&data)? {
            let lock = entry?.path().join("mongod.lock");
            if lock.try_exists()? && fs::metadata(lock)?.len() != 0 {
                return Err(layout_error());
            }
        }
    } else if kind == Kind::Postgres {
        for entry in fs::read_dir(&data)? {
            let cluster = entry?.path();
            if !cluster.is_dir() || !cluster.join("PG_VERSION").is_file() {
                continue;
            }
            if cluster.join("postmaster.pid").try_exists()? {
                return Err(layout_error());
            }
            for file in ["postgresql.conf", "postgresql.auto.conf"] {
                let path = cluster.join(file);
                if path.try_exists()? {
                    config_paths(&fs::read_to_string(path)?, |key, value| {
                        key != "data_directory"
                            || value.is_empty()
                            || fs::canonicalize(value).is_ok_and(|path| path == cluster)
                    })?;
                }
            }
            let dir = paths::external_path(module);
            let output = releases::run(
                paths::hidden_command(dir.join("bin/pg_controldata.exe"))
                    .arg(paths::external_path(&cluster))
                    .current_dir(&dir)
                    .env("LC_ALL", "C"),
            )?;
            if !String::from_utf8_lossy(&output.stdout).lines().any(|line| {
                line.split_once(':').is_some_and(|(key, val)| {
                    key.trim() == "Database cluster state" && val.trim() == "shut down"
                })
            }) {
                return Err(layout_error());
            }
        }
    } else {
        let ini = files::child(module, "my.ini")?;
        let text = fs::read_to_string(ini)?;
        let mut datadir = false;
        // Validate all repeated datadir entries, including client/tool sections.
        config_paths(&text, |key, value| match key {
            "datadir" | "innodb_data_home_dir" | "innodb_log_group_home_dir" | "innodb_undo_directory" => {
                value.is_empty() || value == "." || inside(value, &profile)
            }
            "innodb_directories" => value.is_empty(),
            "innodb_fast_shutdown" => value != "2",
            _ => true,
        })?;
        if let Some(path) = db::ini_first_value(&text, "datadir") {
            datadir = inside(&path, &profile);
        }
        if !datadir {
            return Err(layout_error());
        }
    }
    let expected = files::manifest(&data)?;
    if expected.keys().any(|path| path.to_ascii_lowercase().ends_with(".isl")) {
        return Err(layout_error());
    }
    let target = backup.join("database");
    fs::create_dir(&target)?;
    files::overlay(&data, &target)?;
    if files::manifest(&target)? != expected {
        return Err(layout_error());
    }
    Ok(())
}

pub(crate) fn verify(
    kind: Kind,
    root: &Path,
    name: &str,
    module: &Path,
    version: &str,
) -> Result<(), CommandError> {
    if kind == Kind::PocketBase {
        pocketbase_layout(root, name, &active_profile(root, name)?)?;
        let endpoint = crate::module_health::profile(root, name)?.endpoint()?;
        let client = pocketbase_probe_client()?;
        return wait_ready(|| pocketbase_ready(&client, endpoint));
    }
    if kind == Kind::Mongo {
        let endpoint = mongo_config(root, name, module, &active_profile(root, name)?)?;
        return wait_ready(|| TcpStream::connect_timeout(&endpoint, Duration::from_secs(2)).is_ok());
    }
    let db::DbEndpoint { host, port } = db::db_endpoint(root, name);
    let ip = host.parse::<std::net::IpAddr>().map_err(|_| CommandError::new("err.updateState"))?;
    if !ip.is_loopback() {
        return Err(CommandError::new("err.updateState"));
    }
    let dir = paths::external_path(module);
    wait_ready(|| {
        if kind == Kind::Postgres {
            releases::run(
                paths::hidden_command(dir.join("bin/pg_isready.exe"))
                    .args([
                        "-h",
                        &host,
                        "-p",
                        &port.to_string(),
                        "-d",
                        "postgres",
                        "-U",
                        "postgres",
                        "-t",
                        "2",
                    ])
                    .env_remove("PGSERVICE")
                    .env_remove("PGPASSWORD")
                    .current_dir(&dir),
            )
            .is_ok()
        } else {
            mysql_ready(SocketAddr::new(ip, port), version)
        }
    })
}

fn pocketbase_probe_client() -> Result<reqwest::blocking::Client, CommandError> {
    reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|_| CommandError::new("err.updateState"))
}

fn pocketbase_ready(client: &reqwest::blocking::Client, endpoint: SocketAddr) -> bool {
    let Ok(response) = client.get(format!("http://{endpoint}/api/health")).send() else {
        return false;
    };
    if response.status() != reqwest::StatusCode::OK {
        return false;
    }
    let mut body = Vec::new();
    response.take(4097).read_to_end(&mut body).is_ok()
        && body.len() <= 4096
        && serde_json::from_slice::<serde_json::Value>(&body)
            .is_ok_and(|body| body["code"].as_u64() == Some(200))
}

fn wait_ready(mut ready: impl FnMut() -> bool) -> Result<(), CommandError> {
    let deadline = Instant::now() + Duration::from_secs(120);
    while Instant::now() < deadline {
        if ready() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    Err(CommandError::new("err.updateState"))
}

fn mysql_ready(endpoint: SocketAddr, version: &str) -> bool {
    (|| -> Option<bool> {
        let timeout = Duration::from_secs(2);
        let mut stream = TcpStream::connect_timeout(&endpoint, timeout).ok()?;
        stream.set_read_timeout(Some(timeout)).ok()?;
        let mut header = [0; 4];
        stream.read_exact(&mut header).ok()?;
        let size = usize::from(header[0]) | (usize::from(header[1]) << 8) | (usize::from(header[2]) << 16);
        if !(2..=1024).contains(&size) || header[3] != 0 {
            return None;
        }
        let mut packet = vec![0; size];
        stream.read_exact(&mut packet).ok()?;
        let end = packet[1..].iter().position(|b| *b == 0)? + 1;
        let reported = std::str::from_utf8(&packet[1..end]).ok()?;
        let reported = reported.strip_prefix("5.5.5-").unwrap_or(reported);
        Some(packet[0] == 10 && reported.split('-').next() == Some(version))
    })() == Some(true)
}

#[cfg(test)]
#[test]
fn pocketbase_rejects_launchers_with_unbacked_paths() {
    let config =
        format!("[main]\nstart_command = {} {{query_log_level}}\n", POCKETBASE_LAUNCHER.replace('/', "\\"));
    assert!(pocketbase_launcher(&config));
    assert!(!pocketbase_launcher(&config.replace("\\pb_data", "\\elsewhere")));
    assert!(!pocketbase_launcher(&format!("{config}start_command = other.exe")));
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{
        net::TcpListener,
        process::{Child, Command, Stdio},
    };

    struct Server(Child);

    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    #[ignore = "Requires installed PocketBase binaries and a downloaded Windows ZIP"]
    fn real_windows_pocketbase_update_preserves_records_and_profile() {
        let installed = PathBuf::from(std::env::var_os("OSP_CONTROL_POCKETBASE_TEST_EXE").unwrap());
        let archive = PathBuf::from(std::env::var_os("OSP_CONTROL_POCKETBASE_ZIP").unwrap());
        let temporary = fs::canonicalize(std::env::temp_dir()).unwrap();
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = temporary.join(format!("osp pocketbase update {} {nonce}", std::process::id()));
        let name = "PocketBase";
        let module = root.join("modules").join(name);
        let config = root.join("config").join(name).join("default");
        let profile = root.join("data").join(name).join("default");
        let migrations = profile.join("pb_migrations");
        let public = profile.join("pb_public");
        let hooks = profile.join("pb_hooks");
        let backup = root.join("backup");
        for directory in [&module, &config, &migrations, &public, &hooks, &backup] {
            fs::create_dir_all(directory).unwrap();
        }
        fs::write(config.join("settings.ini"), format!("[main]\nstart_command = {POCKETBASE_LAUNCHER}\n"))
            .unwrap();
        fs::write(public.join("marker.txt"), "synthetic profile asset").unwrap();
        fs::write(hooks.join("test.pb.js"), "// Synthetic profile hook.").unwrap();
        fs::write(
            migrations.join("1700000000_test.js"),
            r#"
            migrate((app) => {
                const collection = new Collection({
                    type: "base", name: "saved", listRule: "", fields: [{type: "text", name: "value"}]
                });
                app.save(collection);
                return app.save(new Record(collection, {value: "keep me"}));
            });
        "#,
        )
        .unwrap();
        let kind = Kind::PocketBase;
        let executable = module.join(kind.executable());
        fs::copy(installed, &executable).unwrap();
        let command = || {
            let mut cmd = paths::hidden_command(paths::external_path(&executable));
            cmd.current_dir(paths::external_path(&module))
                .arg("--dir")
                .arg(paths::external_path(&profile.join("pb_data")))
                .arg("--publicDir")
                .arg(paths::external_path(&public))
                .arg("--hooksDir")
                .arg(paths::external_path(&hooks))
                .arg("--migrationsDir")
                .arg(paths::external_path(&migrations));
            cmd
        };
        let old = releases::identify(kind, &module).unwrap();
        let staging = root.join("staging");
        releases::extract_candidate(kind, &archive, &staging).unwrap();
        let payload = releases::payload(kind, &staging).unwrap();
        let next = releases::identify(kind, &payload).unwrap();
        let release = releases::Release {
            version: next.version.clone(),
            display: next.version.clone(),
            url: String::new(),
            checksum: String::new(),
            identity: String::new(),
            revision: String::new(),
            size: None,
        };
        assert_eq!(releases::validate_candidate(kind, &payload, &old, &release).unwrap(), next);
        releases::run(command().args(["migrate", "up"])).unwrap();
        releases::run(command().args([
            "superuser",
            "create",
            "admin@example.test",
            &format!("Fixture-{nonce}"),
        ]))
        .unwrap();
        crate::db_profile_backup::check_windows_backup_round_trip(&root, name, &profile);
        snapshot(kind, &root, name, &module, "default", &backup).unwrap();
        let expected = files::manifest(&profile).unwrap();
        assert!(profile.join("pb_data/data.db").is_file());
        releases::install_files(kind, &payload, &module).unwrap();
        assert_eq!(files::manifest(&profile).unwrap(), expected);
        assert_eq!(files::manifest(&backup.join("database/default")).unwrap(), expected);
        assert_eq!(releases::identify(kind, &module).unwrap(), next);

        let endpoint = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let server = Server(
            command()
                .args(["serve", "--http", &endpoint.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let client = pocketbase_probe_client().unwrap();
        wait_ready(|| pocketbase_ready(&client, endpoint)).unwrap();
        let response = client
            .get(format!("http://{endpoint}/api/collections/saved/records"))
            .send()
            .unwrap()
            .error_for_status()
            .unwrap()
            .bytes()
            .unwrap();
        let records: serde_json::Value = serde_json::from_slice(&response).unwrap();
        assert_eq!(records["items"][0]["value"], "keep me");
        let marker = client
            .get(format!("http://{endpoint}/marker.txt"))
            .send()
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .unwrap();
        assert_eq!(marker, "synthetic profile asset");
        drop(server);
        eprintln!(
            "{name}: {} -> {}, existing record, profile assets and backup verified",
            old.version, next.version
        );
        let root = fs::canonicalize(root).unwrap();
        assert_eq!(root.parent(), Some(temporary.as_path()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "Requires an installed MongoDB 8.0 binary, MongoDB Shell and a downloaded Windows ZIP"]
    fn real_windows_mongodb_update_preserves_documents() {
        let installed = PathBuf::from(std::env::var_os("OSP_CONTROL_MONGO_TEST_BINARIES").unwrap());
        let shell = PathBuf::from(std::env::var_os("OSP_CONTROL_MONGO_TEST_SHELL").unwrap());
        let archive = PathBuf::from(std::env::var_os("OSP_CONTROL_MONGO_ZIP").unwrap());
        let temporary = fs::canonicalize(std::env::temp_dir()).unwrap();
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = temporary.join(format!("osp mongo update {} {nonce}", std::process::id()));
        let name = "MongoDB-8.0";
        let module = root.join("modules").join(name);
        let profile = root.join("data").join(name).join("default");
        let backup = root.join("backup");
        for directory in [module.join("bin"), profile.clone(), backup.clone()] {
            fs::create_dir_all(directory).unwrap();
        }
        let executable = module.join(Kind::Mongo.executable());
        fs::copy(installed.join(Kind::Mongo.executable()), &executable).unwrap();
        let shell_copy = root.join("mongosh.exe");
        fs::copy(shell, &shell_copy).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let conf_path = module.join("bin/mongod.conf");
        let conf = format!(
            "net.port: {}\nnet.bindIp: 127.0.0.1\nstorage.dbPath: \"{}\"\n",
            endpoint.port(),
            paths::external_path(&profile).to_string_lossy().replace('\\', "/")
        );
        fs::write(&conf_path, &conf).unwrap();
        assert_eq!(mongo_config(&root, name, &module, "default").unwrap(), endpoint);
        let staging = root.join("staging");
        releases::extract_candidate(Kind::Mongo, &archive, &staging).unwrap();
        let payload = releases::payload(Kind::Mongo, &staging).unwrap();
        assert!(!payload.join("bin/mongod.pdb").exists());
        let old = releases::identify(Kind::Mongo, &module).unwrap();
        let next = releases::identify(Kind::Mongo, &payload).unwrap();
        let uri =
            format!("mongodb://{endpoint}/update_test?directConnection=true&serverSelectionTimeoutMS=3000");
        let shell = |script: &str| {
            releases::run(
                paths::hidden_command(paths::external_path(&shell_copy))
                    .args([&uri, "--quiet", "--norc", "--eval", script])
                    .env("HOME", paths::external_path(&root))
                    .env("USERPROFILE", paths::external_path(&root))
                    .env("APPDATA", paths::external_path(&root))
                    .env("LOCALAPPDATA", paths::external_path(&root))
                    .env("MONGOSH_DISABLE_TELEMETRY", "1"),
            )
        };
        let start = || {
            let log = fs::File::create(root.join("test-server.log")).unwrap();
            let server = Server(
                paths::hidden_command(paths::external_path(&executable))
                    .arg("--config")
                    .arg(paths::external_path(&conf_path))
                    .stdin(Stdio::null())
                    .stdout(log.try_clone().unwrap())
                    .stderr(log)
                    .spawn()
                    .unwrap(),
            );
            wait_ready(|| TcpStream::connect_timeout(&endpoint, Duration::from_secs(1)).is_ok())
                .expect("MongoDB did not accept connections on the isolated test port");
            server
        };
        let stop = |mut server: Server| {
            let _ = shell("db.adminCommand({shutdown: 1})");
            wait_ready(|| server.0.try_wait().unwrap().is_some()).unwrap();
            assert!(server.0.wait().unwrap().success());
        };
        drop(listener);
        let server = start();
        shell("db.saved.insertOne({_id: 1, value: 'keep me'});").unwrap();
        stop(server);
        crate::db_profile_backup::check_windows_backup_round_trip(&root, name, &profile);
        snapshot(Kind::Mongo, &root, name, &module, "default", &backup).unwrap();
        let before = files::manifest(&profile).unwrap();
        releases::install_files(Kind::Mongo, &payload, &module).unwrap();
        assert_eq!(files::manifest(&profile).unwrap(), before);
        assert_eq!(files::manifest(&backup.join("database/default")).unwrap(), before);
        assert_eq!(fs::read_to_string(&conf_path).unwrap(), conf);
        assert_eq!(releases::identify(Kind::Mongo, &module).unwrap(), next);
        let server = start();
        let out = shell("print(db.version() + ' ' + db.saved.findOne({_id: 1}).value)").unwrap();
        assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), format!("{} keep me", next.version));
        stop(server);
        eprintln!("{name}: {} -> {}, existing document and backup verified", old.version, next.version);
        let root = fs::canonicalize(root).unwrap();
        assert_eq!(root.parent(), Some(temporary.as_path()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "Requires the local engine binaries and three separately downloaded Windows ZIPs"]
    fn real_windows_database_updates_preserve_existing_tables() {
        let installed = PathBuf::from(std::env::var_os("OSP_CONTROL_DB_TEST_BINARIES").unwrap());
        let temporary = fs::canonicalize(std::env::temp_dir()).unwrap();
        for (kind, name, var, version) in [
            (Kind::Mysql, "MySQL-8.4", "OSP_CONTROL_MYSQL_ZIP", "8.4.13"),
            (Kind::Mariadb, "MariaDB-11.4", "OSP_CONTROL_MARIADB_ZIP", "11.4.14"),
            (Kind::Postgres, "PostgreSQL-17", "OSP_CONTROL_POSTGRES_ZIP", "17.12"),
        ] {
            let nonce =
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let root = temporary.join(format!("osp database update {} {nonce}", std::process::id()));
            fs::create_dir(&root).unwrap();
            let module = root.join("modules").join(name);
            let data = root.join("data").join(name).join("default");
            fs::create_dir_all(&module).unwrap();
            fs::create_dir_all(&data).unwrap();
            for name_part in ["bin", "lib", "share"] {
                let dst = module.join(name_part);
                fs::create_dir(&dst).unwrap();
                files::overlay(&installed.join(name).join(name_part), &dst).unwrap();
            }
            let archive = PathBuf::from(std::env::var_os(var).unwrap());
            let staging = root.join("staging");
            releases::extract_candidate(kind, &archive, &staging).unwrap();
            let payload = releases::payload(kind, &staging).unwrap();
            let old = releases::identify(kind, &module).unwrap().version;
            assert_eq!(releases::identify(kind, &payload).unwrap().version, version);
            let ini = format!("[mysqld]\ndatadir = \"{}\"\n", paths::external_path(&data).display());
            fs::write(module.join("my.ini"), &ini).unwrap();
            let basedir = format!("--basedir={}", paths::external_path(&module).display());
            let datadir = format!("--datadir={}", paths::external_path(&data).display());
            let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            let port = port.to_string();
            let exe = |file: &str| -> Command {
                let dir = paths::external_path(&module);
                let mut command = paths::hidden_command(dir.join(file));
                command.current_dir(dir).env_remove("PGPASSWORD").env_remove("MYSQL_PWD");
                command
            };
            let data_arg = paths::external_path(&data);
            let run = |command: &mut Command| {
                let out = releases::run(command).unwrap();
                String::from_utf8(out.stdout).unwrap()
            };
            match kind {
                Kind::Mysql => {
                    run(exe(kind.executable()).args([
                        "--no-defaults",
                        "--initialize-insecure",
                        "--console",
                        &basedir,
                        &datadir,
                    ]));
                }
                Kind::Mariadb => {
                    run(exe("bin/mysql_install_db.exe").arg(&datadir));
                }
                Kind::Postgres => {
                    run(exe("bin/initdb.exe").args(["-U", "postgres", "-A", "trust", "-D"]).arg(&data_arg));
                }
                _ => unreachable!(),
            }
            let log = root.join("test-server.log");
            let start = || {
                let mut command = exe(kind.executable());
                if kind == Kind::Postgres {
                    command.args(["-p", &port, "-h", "127.0.0.1", "-D"]).arg(&data_arg);
                } else {
                    command.args([
                        "--no-defaults",
                        "--standalone",
                        "--console",
                        &basedir,
                        &datadir,
                        "--bind-address=127.0.0.1",
                        &format!("--port={port}"),
                        "--innodb-fast-shutdown=0",
                    ]);
                    if kind == Kind::Mysql {
                        command.arg("--mysqlx=OFF");
                    }
                }
                let output = fs::File::create(&log).unwrap();
                Server(
                    command
                        .stdin(Stdio::null())
                        .stdout(output.try_clone().unwrap())
                        .stderr(output)
                        .spawn()
                        .unwrap(),
                )
            };
            let run_server = |version: &str| {
                let mut server = start();
                let deadline = Instant::now() + Duration::from_secs(60);
                loop {
                    let ready = if kind == Kind::Postgres {
                        releases::run(exe("bin/pg_isready.exe").args([
                            "-h",
                            "127.0.0.1",
                            "-p",
                            &port,
                            "-t",
                            "1",
                        ]))
                        .is_ok()
                    } else {
                        mysql_ready(format!("127.0.0.1:{port}").parse().unwrap(), version)
                    };
                    if ready {
                        return server;
                    }
                    assert!(
                        server.0.try_wait().unwrap().is_none() && Instant::now() < deadline,
                        "{name}: {}",
                        fs::read_to_string(&log).unwrap_or_default()
                    );
                    std::thread::sleep(Duration::from_millis(250));
                }
            };
            let sql = |database: &str, query: &str| {
                if kind == Kind::Postgres {
                    run(exe("bin/psql.exe").args([
                        "-X",
                        "-A",
                        "-t",
                        "-F",
                        "\t",
                        "-v",
                        "ON_ERROR_STOP=1",
                        "-h",
                        "127.0.0.1",
                        "-p",
                        &port,
                        "-U",
                        "postgres",
                        "-d",
                        database,
                        "-c",
                        query,
                    ]))
                } else {
                    let mut cmd = exe("bin/mysql.exe");
                    cmd.arg("--no-defaults");
                    if kind == Kind::Mariadb {
                        cmd.arg("--skip-ssl");
                    }
                    cmd.args([
                        "--protocol=tcp",
                        "-h",
                        "127.0.0.1",
                        "-P",
                        &port,
                        "-u",
                        "root",
                        "--batch",
                        "--skip-column-names",
                        "-e",
                        query,
                    ]);
                    if !database.is_empty() {
                        cmd.arg(database);
                    }
                    run(&mut cmd)
                }
            };
            let stop = |mut server: Server| {
                if kind == Kind::Postgres {
                    run(exe("bin/pg_ctl.exe").args(["stop", "-w", "-m", "fast", "-D"]).arg(&data_arg));
                } else {
                    let mut cmd = exe("bin/mysqladmin.exe");
                    cmd.arg("--no-defaults");
                    if kind == Kind::Mariadb {
                        cmd.arg("--skip-ssl");
                    }
                    run(cmd.args([
                        "--protocol=tcp",
                        "-h",
                        "127.0.0.1",
                        "-P",
                        &port,
                        "-u",
                        "root",
                        "shutdown",
                    ]));
                }
                assert!(server.0.wait().unwrap().success());
            };
            let server = run_server(&old);
            sql(if kind == Kind::Postgres { "postgres" } else { "" }, "CREATE DATABASE update_test");
            sql(
                "update_test",
                "CREATE TABLE saved (id INT PRIMARY KEY, note VARCHAR(32)); INSERT INTO saved VALUES (1, 'keep me')",
            );
            stop(server);
            let root = fs::canonicalize(&root).unwrap();
            let backup = root.join("backup");
            fs::create_dir(&backup).unwrap();
            snapshot(kind, &root, name, &module, "default", &backup).unwrap();
            let before = files::manifest(&data).unwrap();
            releases::install_files(kind, &payload, &module).unwrap();
            assert_eq!(files::manifest(&data).unwrap(), before);
            assert_eq!(files::manifest(&backup.join("database/default")).unwrap(), before);
            assert_eq!(fs::read_to_string(module.join("my.ini")).unwrap(), ini);
            assert_eq!(releases::identify(kind, &module).unwrap().version, version);
            let server = run_server(version);
            assert!(sql("update_test", "SELECT version()").contains(version));
            assert_eq!(sql("update_test", "SELECT id, note FROM saved").trim(), "1\tkeep me");
            stop(server);
            eprintln!("{name}: {old} -> {version}, existing table and backup verified");
            assert_eq!(root.parent(), Some(temporary.as_path()));
            fs::remove_dir_all(root).unwrap();
        }
    }
}
