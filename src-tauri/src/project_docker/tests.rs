use super::*;
use serde_json::json;
use std::{
    process::Command,
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT_FIXTURE: AtomicUsize = AtomicUsize::new(0);
const DOMAIN: &str = "shop.test";

struct Fixture {
    root: PathBuf,
    project: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "osp-docker-{}-{}",
            std::process::id(),
            NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed),
        ));
        crate::paths::write_test_cli(&root);
        let project = root.join("home/shared");
        fs::create_dir_all(project.join("app/public files")).unwrap();
        let fixture =
            Self { root: fs::canonicalize(root).unwrap(), project: fs::canonicalize(project).unwrap() };
        fixture.file(
            "home/shared/.osp/project.ini",
            concat!(
                "[shop.test]\nhttp_engine=Nginx\nphp_engine=PHP-8.4\n",
                "project_root={base_dir}/app\nweb_root={project_root}/public files\n",
                "server_aliases=www.{host} *.preview.test\nhttp_port=8081\ntls_enabled=off\n",
                "environment=MySQL-8.4\n[other.test]\nhttp_engine=Apache\n",
            ),
        );
        fixture.file("home/shared/.osp/nginx/shop.test.conf", "include snippets/fallback_redirect.conf;\n");
        fixture.file("home/shared/.osp/database.json", r#"{"engine":"MySQL-8.4","name":"shop_db","username":"synthetic_user","password":"synthetic_password"}"#);
        fixture.file("home/shared/.env", "DB_PASSWORD=synthetic_application_password\n");
        fixture.file("modules/Nginx/ospanel_data/module.ini", "[main]\nversion=1.28.3\n");
        fixture.file("modules/PHP-8.4/ospanel_data/module.ini", "[main]\nversion=8.4.16\n");
        fixture.file("modules/MySQL-8.4/ospanel_data/module.ini", "[main]\nversion=8.4.8\n");
        fixture.file("modules/MariaDB-11.8/ospanel_data/module.ini", "[main]\nversion=11.8.6\n");
        fixture.file("config/PHP-8.4/module.ini", "profile=dev\n");
        fixture.file("config/PHP-8.4/dev/settings.ini", "[main]\n");
        fixture.file(
            "config/PHP-8.4/dev/templates/php.ini",
            concat!(
                "memory_limit = 512M\nextension=php_intl.dll\nextension=curl\nextension=php_pgsql.dll\n",
                "extension=\"C:\\synthetic_path;modules\\PHP_PDO_PGSQL.DLL\" ; inline comment\n",
                "extension=pdo_pgsql\nzend_extension=php_xdebug.dll\n",
                "  ; extension=php_pdo_mysql.dll\n;zend_extension=php_opcache.dll\n",
                "extension_dir=C:/synthetic_path\n",
            ),
        );
        fixture
    }

    fn file(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn plan(&self, options: &Options, live: Option<&Value>) -> Result<(Preview, PathBuf), CommandError> {
        plan(&self.root, DOMAIN, self.project.to_str().unwrap(), options, live, &[])
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn exports_shared_directory_settings_without_copying_credentials() {
    let fixture = Fixture::new();
    let (preview, _) = fixture.plan(&Options::default(), None).unwrap();
    assert_eq!(preview.web_root.as_deref(), Some("app/public files"));
    assert_eq!(preview.project_root, "app");
    assert_eq!(preview.web_server.image, "nginx:1.28.3");
    let php = preview.php.as_ref().unwrap();
    assert_eq!(php.image, "php:8.4.16-fpm");
    assert_eq!(php.profile.as_deref(), Some("dev"));
    assert_eq!(preview.aliases, ["*.preview.test", "www.shop.test"]);
    assert!(preview.warnings.iter().any(|warning| warning.code == "dockerExport.offline"));
    assert!(preview.warnings.iter().any(|warning| warning.code == "dockerExport.phpExtensions"));
    assert!(preview.files["nginx.conf"].contains("try_files $uri $uri/ /index.php?$query_string;"));
    assert!(preview.files["nginx.conf"].contains("root \"/app/app/public files\";"));
    assert_eq!(preview.php_extensions, ["curl", "intl", "pdo_pgsql", "pgsql", "xdebug"]);
    assert_eq!(
        preview.files["php-extensions.txt"],
        concat!(
            "# Compare with the output of docker compose run --rm --no-deps php php -m\n",
            "curl\nintl\npdo_pgsql\npgsql\nxdebug\n",
        )
    );
    assert_eq!(preview.files["php.ini"], "memory_limit = 512M\n");
    assert!(preview.files["compose.yaml"].contains("image: php:8.4.16-fpm"));
    assert!(preview.files["compose.yaml"].contains("./php.ini:/usr/local/etc/php/conf.d/osp-control.ini:ro"));
    assert!(!preview.files.contains_key("php.Dockerfile"));
    assert!(preview.files["compose.yaml"].contains("image: mysql:8.4.8"));
    assert!(preview.files[".env.example"].contains("OSP_DB_NAME=shop_db"));
    assert_eq!(preview.files[".gitignore"], ".env\n");
    let output = serde_json::to_string(&preview).unwrap();
    for value in ["synthetic_user", "synthetic_password", "synthetic_application_password", "synthetic_path"]
    {
        assert!(!output.contains(value));
    }
}

#[test]
fn reports_active_extension_values_that_do_not_identify_a_library() {
    let mut warnings = Vec::new();
    let (extensions, _) = php_config("extension=${LIBRARY}\n;extension=ignored.so\n", &mut warnings);
    assert!(extensions.is_empty());
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0].code, "dockerExport.phpExtensionUnresolved");
}

#[test]
fn previews_applied_and_saved_settings_and_allows_a_different_database() {
    let fixture = Fixture::new();
    let live = json!({"_children":[{"key":DOMAIN,"value":{"_children":[
        {"key":"http_port","value":{"_value":"8082"}},
        {"key":"tls_enabled","value":{"_value":true}}
    ]}}]});
    let (applied, _) = fixture.plan(&Options::default(), Some(&live)).unwrap();
    assert!(applied.files["compose.yaml"].contains("127.0.0.1:${OSP_HTTP_PORT:-0}:80"));
    assert_eq!(applied.https_port, Some(443));
    assert!(applied.warnings.iter().any(|warning| warning.code == "dockerExport.pending"));
    let options = Options { source: Source::Saved, database: Some("MariaDB-11.8".into()) };
    let (saved, _) = fixture.plan(&options, Some(&live)).unwrap();
    assert!(saved.files["compose.yaml"].contains("127.0.0.1:${OSP_HTTP_PORT:-0}:80"));
    assert_eq!(saved.https_port, None);
    assert!(saved.files["compose.yaml"].contains("image: mariadb:11.8.6"));
    assert!(saved.files["compose.yaml"].contains("MARIADB_ROOT_PASSWORD:"));
    assert!(saved.files[".env.example"].contains("OSP_DB_NAME=\n"));
    assert_eq!(saved.files["php-extensions.txt"], applied.files["php-extensions.txt"]);
    assert_ne!(saved.revision, applied.revision);
}

#[test]
fn desktop_commands_export_apache_with_php_and_sqlite_in_both_modes() {
    use std::{
        io::{BufRead, BufReader},
        net::{Ipv4Addr, TcpListener},
        time::Duration,
    };

    let fixture = Fixture::new();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    fixture.file(
        "system/program.dat",
        &json!({"_children":[
            {"key":"general","value":{"_children":[
                {"key":"api_ip","value":{"_value":"127.0.0.1"}},
                {"key":"api_port","value":{"_value":listener.local_addr().unwrap().port()}}
            ]}},
            {"key":"projects","value":{"_children":[
                {"key":"http_engine","value":{"_value":"Apache"}},
                {"key":"php_engine","value":{"_value":"PHP-8.4"}}
            ]}}
        ]})
        .to_string(),
    );
    fixture.file("home/shared/.osp/project.ini", "[shop.test]\nhttp_engine=auto\nphp_engine=auto\nweb_root={base_dir}/app/public files\nhttp_port=8081\nenvironment=MySQL-8.4\n");
    fixture.file("home/shared/.osp/apache/shop.test.conf", "DirectoryIndex index.php\n");
    fixture.file("home/shared/.osp/database.json", r#"{"engine":"sqlite","name":"shop_db","created":false}"#);
    let server = std::thread::spawn(move || {
        for _ in 0..6 {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let body = if line.starts_with("GET /getprojects ") {
                json!({"_children":[{"key":DOMAIN,"value":{"_children":[
                    {"key":"http_engine","value":{"_value":"Apache"}},
                    {"key":"php_engine","value":{"_value":"PHP-8.4"}},
                    {"key":"http_port","value":{"_value":8082}}
                ]}}]})
            } else {
                assert!(line.starts_with("GET /getmodules "));
                json!({"_children":[]})
            }
            .to_string();
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
            }
            write!(stream, "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    let root = fixture.root.to_string_lossy().into_owned();
    let dir = fixture.project.to_string_lossy().into_owned();
    let (saved, applied, exported) = tauri::async_runtime::block_on(async {
        let preview = |source| {
            preview_project_docker(
                DOMAIN.into(),
                dir.clone(),
                Some(root.clone()),
                Options { source, database: None },
            )
        };
        let saved = preview(Source::Saved).await.unwrap();
        let applied = preview(Source::Applied).await.unwrap();
        let exported = export_project_docker(
            DOMAIN.into(),
            dir.clone(),
            Some(root.clone()),
            Options::default(),
            applied.revision.clone(),
            None,
        )
        .await
        .unwrap();
        (saved, applied, exported)
    });
    server.join().unwrap();
    assert_eq!(saved.files["compose.yaml"], applied.files["compose.yaml"]);
    for preview in [&saved, &applied] {
        assert_eq!(serde_json::to_value(preview).unwrap()["webServer"]["image"], "httpd:2.4");
        assert!(preview.files["compose.yaml"].contains("./apache.conf:"));
        assert!(preview.files["compose.yaml"].contains("127.0.0.1:${OSP_HTTP_PORT:-0}:80"));
        assert_eq!(preview.files[".env.example"], "OSP_HTTP_PORT=0\n");
        assert!(preview.files["apache.conf"].contains("proxy:fcgi://php:9000"));
        assert!(preview.files["apache.conf"].contains("DocumentRoot \"/app/app/public files\""));
        assert!(preview.database.is_none());
        assert!(preview.warnings.iter().any(|warning| warning.code == "dockerExport.sqlite"));
        assert!(preview.warnings.iter().any(|warning| {
            warning.code == "dockerExport.webRules"
                && warning.params["source"] == ".osp/apache/shop.test.conf"
        }));
    }
    assert!(Path::new(&exported).join("apache.conf").is_file());
    assert_eq!(
        fs::read_to_string(Path::new(&exported).join("php-extensions.txt")).unwrap(),
        applied.files["php-extensions.txt"],
    );
    assert!(Path::new(&exported).join("php.ini").is_file());
}

#[test]
fn previews_static_sites_before_build_without_creating_the_public_directory() {
    let fixture = Fixture::new();
    for (server, config) in [("Nginx", "nginx.conf"), ("Apache", "apache.conf"), ("Caddy", "Caddyfile")] {
        fixture.file(
            "home/shared/.osp/project.ini",
            &format!(
                "[shop.test]\nhttp_engine={server}\nphp_engine=off\nweb_root={{base_dir}}/app/build/site\n",
            ),
        );
        let (preview, _) = fixture.plan(&Options::default(), None).unwrap();
        assert_eq!(preview.web_root.as_deref(), Some("app/build/site"));
        assert!(preview.php.is_none() && preview.node.is_none() && preview.database.is_none());
        assert!(preview.files.contains_key(config));
        assert!(preview.files["compose.yaml"].contains("source: \"../../app/build/site\""));
        assert!(preview.files["compose.yaml"].contains("create_host_path: false"));
        assert!(preview.warnings.iter().any(|warning| warning.code == "dockerExport.staticIndex"));
        assert!(!fixture.project.join("app/build").exists());
    }
}

#[test]
fn rejects_paths_outside_the_project_and_unsupported_backends() {
    let fixture = Fixture::new();
    fixture.file(
        "home/shared/.osp/project.ini",
        "[shop.test]\nhttp_engine=Nginx\nphp_engine=PHP-8.4\nweb_root={base_dir}/..\n",
    );
    assert_eq!(fixture.plan(&Options::default(), None).err().unwrap().code, "err.dockerExportPath");
    fixture.file(
        "home/shared/.osp/project.ini",
        "[shop.test]\nhttp_engine=Apache\nphp_engine=off\nweb_root={base_dir}/../missing/site\n",
    );
    assert_eq!(fixture.plan(&Options::default(), None).err().unwrap().code, "err.dockerExportPath");
    fixture.file(
        "home/shared/.osp/project.ini",
        "[shop.test]\nhttp_engine=Nginx\nphp_engine=PHP-8.4\nbackend_enabled=on\n",
    );
    assert_eq!(fixture.plan(&Options::default(), None).err().unwrap().code, "err.dockerExportProxy");
}

#[test]
fn rejects_stale_previews_and_never_replaces_an_existing_export() {
    let fixture = Fixture::new();
    let (preview, destination) = fixture.plan(&Options::default(), None).unwrap();
    assert_eq!(
        save(preview, &destination, "stale", BTreeMap::from([("compose.yaml".into(), "edited".into())]))
            .unwrap_err()
            .code,
        "err.dockerExportChanged"
    );
    assert!(!destination.exists());
    let (preview, _) = fixture.plan(&Options::default(), None).unwrap();
    let revision = preview.revision.clone();
    save(preview, &destination, &revision, BTreeMap::new()).unwrap();
    assert!(destination.join("compose.yaml").is_file());
    fs::write(destination.join("compose.yaml"), "# local edit\n").unwrap();
    let (preview, _) = fixture.plan(&Options::default(), None).unwrap();
    assert_eq!(
        save(preview, &destination, &revision, BTreeMap::new()).unwrap_err().code,
        "err.dockerExportExists"
    );
    assert_eq!(fs::read_to_string(destination.join("compose.yaml")).unwrap(), "# local edit\n");
}

#[test]
fn export_applies_only_preview_file_edits_before_writing_any_files() {
    let fixture = Fixture::new();
    for (file, text, expected_error) in [
        ("../outside.txt", "outside".into(), "err.dockerExportFileUnknown"),
        ("nginx.conf", "invalid\0text".into(), "err.dockerExportFileEdit"),
        ("compose.yaml", "x".repeat(MAX_FILE as usize + 1), "err.dockerExportFileEdit"),
    ] {
        let (preview, destination) = fixture.plan(&Options::default(), None).unwrap();
        let revision = preview.revision.clone();
        let edits = BTreeMap::from([(".env.example".into(), String::new()), (file.into(), text)]);
        assert_eq!(save(preview, &destination, &revision, edits).unwrap_err().code, expected_error);
        assert!(!destination.parent().unwrap().exists());
    }

    let (preview, destination) = fixture.plan(&Options::default(), None).unwrap();
    let revision = preview.revision.clone();
    let generated_nginx = preview.files["nginx.conf"].clone();
    let edited_compose = "# Edited manually\nservices: {}\n";
    let edits = BTreeMap::from([
        ("compose.yaml".into(), edited_compose.into()),
        (".env.example".into(), String::new()),
    ]);
    save(preview, &destination, &revision, edits).unwrap();
    assert_eq!(fs::read_to_string(destination.join("compose.yaml")).unwrap(), edited_compose);
    assert_eq!(fs::read_to_string(destination.join("nginx.conf")).unwrap(), generated_nginx);
    assert_eq!(fs::read_to_string(destination.join(".env.example")).unwrap(), "");
}

#[test]
#[ignore = "requires the Docker Compose CLI"]
fn docker_compose_accepts_both_database_configs() {
    let smoke = std::env::var_os("OSP_CONTROL_DOCKER_SMOKE").is_some();
    for engine in ["MySQL-8.4", "MariaDB-11.8", ""] {
        let fixture = Fixture::new();
        if smoke {
            fixture.file("modules/PHP-8.4/ospanel_data/module.ini", "[main]\nversion=8.4\n");
        }
        let options = Options { source: Source::Saved, database: Some(engine.into()) };
        let (preview, destination) = fixture.plan(&options, None).unwrap();
        let revision = preview.revision.clone();
        save(preview, &destination, &revision, BTreeMap::new()).unwrap();
        fs::write(
            destination.join(".env"),
            concat!(
                "OSP_DB_NAME=shop_db\nOSP_DB_USER=app\n",
                "OSP_DB_PASSWORD=synthetic_app_password\nOSP_DB_ROOT_PASSWORD=synthetic_root_password\n",
            ),
        )
        .unwrap();
        let result = Command::new("docker")
            .args(["compose", "config", "--quiet"])
            .current_dir(external_path(&destination))
            .status()
            .unwrap();
        assert!(result.success(), "Compose validation failed for {engine:?}");
        if smoke && !engine.is_empty() {
            smoke_test(&fixture, &destination);
        }
    }
}

fn smoke_test(fixture: &Fixture, destination: &Path) {
    fixture.file(
        "home/shared/app/public files/index.php",
        "<?php echo implode(':', [ini_get('memory_limit'), getenv('DB_HOST'), getenv('DB_PORT'), getenv('DB_DATABASE')]);\n",
    );
    let export = external_path(destination);
    let port = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
        .to_string();
    let project = format!("osp-docker-test-{}-{}", std::process::id(), NEXT_FIXTURE.load(Ordering::Relaxed));
    let compose = |args: &[&str]| {
        Command::new("docker")
            .args(["compose", "-p", &project])
            .args(args)
            .current_dir(&export)
            .env("OSP_HTTP_PORT", &port)
            .output()
            .unwrap()
    };
    let result = compose(&["up", "--wait", "--wait-timeout", "120"]);
    let response = result.status.success().then(|| {
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap()
            .get(format!("http://127.0.0.1:{port}/rewritten"))
            .header("Host", DOMAIN)
            .send()
            .and_then(|response| response.error_for_status()?.text())
    });
    let cleanup = compose(&["down", "--volumes"]);
    assert!(cleanup.status.success(), "{}", String::from_utf8_lossy(&cleanup.stderr));
    assert!(
        result.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(response.unwrap().unwrap(), "512M:db:3306:shop_db");
}

#[test]
#[ignore = "requires Docker Compose and the web server images"]
fn docker_serves_exports_on_automatic_loopback_ports() {
    use std::net::{Ipv4Addr, SocketAddrV4, TcpListener};

    let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let occupied_port = occupied.local_addr().unwrap().port();
    for server in ["Apache", "Caddy", "Nginx"] {
        for (runtime, settings) in [
            ("php", "php_engine=PHP-8.4\n"),
            (
                "node",
                "node_engine=Node-22.17.0\nbackend_enabled=on\nbackend_port=3000\napp_start_command=node server.mjs\n",
            ),
            ("static", "php_engine=off\n"),
        ] {
            let fixture = Fixture::new();
            fixture.file("home/shared/.osp/project.ini", &format!(
                "[shop.test]\nhttp_engine={server}\nhttp_port={occupied_port}\nproject_root={{base_dir}}/app\nweb_root={{project_root}}/public files\n{settings}",
            ));
            fixture.file("modules/PHP-8.4/ospanel_data/module.ini", "[main]\nversion=8.4\n");
            fixture.file("config/PHP-8.4/dev/templates/php.ini", "");
            fixture.file(
                "home/shared/.osp/database.json",
                r#"{"engine":"sqlite","name":"shop_db","created":false}"#,
            );
            fixture.file("home/shared/app/public files/.env", "SYNTHETIC=hidden\n");
            if runtime == "php" {
                fixture.file(
                    "home/shared/app/public files/index.php",
                    "<?php echo (new PDO('sqlite::memory:'))->query('SELECT 42')->fetchColumn();",
                );
            } else if runtime == "node" {
                fixture.file("home/shared/app/server.mjs", "import { createServer } from 'node:http'; createServer((_, res) => res.end('42')).listen(+process.env.PORT, process.env.HOST);");
            } else {
                fixture.file("home/shared/app/public files/index.html", "42");
                fixture.file("home/shared/app/public files/private.php", "<?php echo 'hidden';");
            }
            let (preview, destination) = fixture.plan(&Options::default(), None).unwrap();
            let revision = preview.revision.clone();
            save(preview, &destination, &revision, BTreeMap::new()).unwrap();
            let export = external_path(&destination);
            if runtime == "php" {
                fs::copy(destination.join(".env.example"), destination.join(".env")).unwrap();
            }
            let name = format!("osp-docker-{}-{}-{runtime}", std::process::id(), server.to_lowercase());
            let compose = |args: &[&str]| {
                Command::new("docker")
                    .args(["compose", "-p", &name])
                    .args(args)
                    .current_dir(&export)
                    .env_remove("OSP_HTTP_PORT")
                    .output()
                    .unwrap()
            };
            let validation = compose(&["config", "--quiet"]);
            assert!(validation.status.success(), "{name}: {}", String::from_utf8_lossy(&validation.stderr));

            let up = compose(&["up", "--build", "--wait", "--wait-timeout", "60"]);
            let published = compose(&["port", "web", "80"]);
            let address = String::from_utf8_lossy(&published.stdout);
            let client = reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(std::time::Duration::from_secs(5))
                .build()
                .unwrap();
            let request = |path: &str| client.get(format!("http://{}{path}", address.trim())).send();
            let body = request("/").and_then(|response| response.error_for_status()?.text());
            let private = (runtime != "node").then(|| request("/.env").map(|response| response.status()));
            let php_source =
                (runtime == "static").then(|| request("/private.php").map(|response| response.status()));
            let logs = compose(&["logs", "--no-color"]);
            let cleanup = compose(&["down", "--volumes", "--rmi", "local"]);
            assert!(cleanup.status.success(), "{name}: {}", String::from_utf8_lossy(&cleanup.stderr));
            assert!(
                up.status.success(),
                "{name}: {}\n{}",
                String::from_utf8_lossy(&up.stderr),
                String::from_utf8_lossy(&logs.stdout)
            );
            assert!(published.status.success(), "{name}: {}", String::from_utf8_lossy(&published.stderr));
            let address: SocketAddrV4 = address.trim().parse().unwrap();
            assert_eq!(*address.ip(), Ipv4Addr::LOCALHOST, "{name}");
            assert_ne!(address.port(), occupied_port, "{name}");
            assert_eq!(
                body.as_deref().ok(),
                Some("42"),
                "{name}: {body:?}\n{}",
                String::from_utf8_lossy(&logs.stdout)
            );
            for status in [private, php_source].into_iter().flatten() {
                assert!(status.unwrap().is_client_error(), "{name}: private file is accessible");
            }
        }
    }
}

fn node_fixture(command: &str) -> Fixture {
    let fixture = Fixture::new();
    fixture.file(
        "home/shared/.osp/project.ini",
        &format!(
            "[shop.test]\nhttp_engine=Nginx\nnode_engine=Node-22.17.0\nproject_root={{base_dir}}/app\nweb_root={{base_dir}}/missing\n\
             backend_enabled=on\nbackend_ip=127.0.2.3\nbackend_port=4876\nhttp_port=8081\ntls_enabled=off\napp_start_command={command}\n",
        ),
    );
    fixture.file("home/shared/app/server.mjs", "console.log('synthetic');\n");
    fixture
}

#[test]
fn node_proxy_preserves_the_working_directory_command_and_internal_port() {
    let fixture = node_fixture("node.exe --watch server.mjs");
    let (preview, _) = fixture.plan(&Options::default(), None).unwrap();
    let node = preview.node.as_ref().unwrap();
    assert_eq!(node.module.image, "node:22.17.0");
    assert_eq!(node.backend_port, 4876);
    assert_eq!(node.command.as_deref().unwrap(), ["node", "--watch", "./server.mjs"]);
    assert!(node.package_manager.is_none());
    assert!(preview.php.is_none() && preview.database.is_none() && preview.web_root.is_none());
    assert!(preview.database_choices.is_empty());
    assert_eq!(preview.files[".gitignore"], ".env\n");
    let compose = &preview.files["compose.yaml"];
    assert!(compose.contains(r#"working_dir: "/app/app""#));
    assert!(compose.contains(r#"PORT: "4876""#));
    assert!(compose.contains("condition: service_healthy"));
    assert_eq!(compose.matches("    ports:\n").count(), 1);
    let nginx = &preview.files["nginx.conf"];
    assert!(nginx.contains("proxy_pass http://app:4876;"));
    assert!(nginx.contains("proxy_set_header Upgrade $http_upgrade;"));
    assert!(nginx.contains("proxy_set_header X-Forwarded-Host $http_host;"));
}

#[test]
fn node_export_uses_pinned_package_tools_and_the_package_lock() {
    let fixture = node_fixture("");
    fixture.file(
        "home/shared/app/package.json",
        r#"{
        "packageManager":"pnpm@10.20.0+sha512.synthetic",
        "scripts":{"dev":"vite"},
        "devDependencies":{"vite":"8.4.0"}
    }"#,
    );
    fixture.file("home/shared/app/pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    let (preview, _) = fixture.plan(&Options::default(), None).unwrap();
    let node = preview.node.as_ref().unwrap();
    assert_eq!(node.package_manager, Some("pnpm"));
    assert_eq!(
        node.command.as_deref().unwrap(),
        ["pnpm", "run", "dev", "--host", "0.0.0.0", "--port", "4876", "--strictPort"]
    );
    assert!(preview.files["node.Dockerfile"].contains("pnpm@10.20.0"));
    assert!(!preview.files["node.Dockerfile"].contains("sha512"));
    let compose = &preview.files["compose.yaml"];
    assert!(compose.contains("target: \"/app/app/node_modules\""));
    assert!(compose.contains("nocopy: true"));
    assert!(compose.contains("__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: shop.test"));
    assert!(preview.warnings.iter().any(|warning| {
        warning.code == "dockerExport.nodeInstall"
            && warning.params["command"]
                == "docker compose run --rm --build app pnpm install --frozen-lockfile"
    }));
}

#[test]
fn node_export_reports_windows_commands_and_rejects_external_backends() {
    let fixture = node_fixture("cmd /c set TOKEN=synthetic_secret && node server.mjs");
    let (preview, _) = fixture.plan(&Options::default(), None).unwrap();
    assert!(preview.node.as_ref().unwrap().command.is_none());
    assert!(preview.warnings.iter().any(|warning| warning.code == "dockerExport.nodeCommandManual"));
    assert!(!serde_json::to_string(&preview).unwrap().contains("synthetic_secret"));
    let live = json!({"_children":[{"key":DOMAIN,"value":{"_children":[
        {"key":"backend_ip","value":{"_value":"192.0.2.5"}}
    ]}}]});
    assert_eq!(
        fixture.plan(&Options::default(), Some(&live)).err().unwrap().code,
        "err.dockerExportNodeBackend"
    );
}

#[test]
#[ignore = "requires the Docker Compose CLI"]
fn docker_compose_accepts_node_proxy_config() {
    let fixture = node_fixture("node server.mjs");
    fixture.file("home/shared/app/server.mjs", r#"
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
const server = createServer((request, response) => {
  response.end([request.url, request.headers.host, request.headers['x-forwarded-proto']].join('|'));
});
server.on('upgrade', (request, socket) => {
  const key = request.headers['sec-websocket-key'];
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
});
server.listen(Number(process.env.PORT), process.env.HOST);
"#);
    let (preview, destination) = fixture.plan(&Options::default(), None).unwrap();
    let revision = preview.revision.clone();
    save(preview, &destination, &revision, BTreeMap::new()).unwrap();
    let export = external_path(&destination);
    let port = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
        .to_string();
    let project = format!("osp-docker-node-test-{}", std::process::id());
    let compose = |args: &[&str]| {
        Command::new("docker")
            .args(["compose", "-p", &project])
            .args(args)
            .current_dir(&export)
            .env("OSP_HTTP_PORT", &port)
            .output()
            .unwrap()
    };
    let config = compose(&["config", "--format", "json"]);
    assert!(config.status.success(), "{}", String::from_utf8_lossy(&config.stderr));
    let config: Value = serde_json::from_slice(&config.stdout).unwrap();
    assert_eq!(config["services"]["web"]["ports"][0]["published"], port);
    if std::env::var_os("OSP_CONTROL_DOCKER_SMOKE").is_none() {
        return;
    }
    let result = compose(&["up", "--wait", "--wait-timeout", "90"]);
    let check = result.status.success().then(|| verify_node_proxy(&port));
    let cleanup = compose(&["down", "--volumes"]);
    assert!(cleanup.status.success(), "{}", String::from_utf8_lossy(&cleanup.stderr));
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    check.unwrap().unwrap();
}

fn verify_node_proxy(port: &str) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{BufRead, BufReader};
    use std::net::TcpStream;
    use std::time::Duration;

    let response = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()?
        .get(format!("http://127.0.0.1:{port}/api?q=example"))
        .header("Host", DOMAIN)
        .send()?
        .error_for_status()?
        .text()?;
    if response != "/api?q=example|shop.test|http" {
        return Err("Nginx did not preserve the request path, host and scheme".into());
    }
    let mut socket = TcpStream::connect(format!("127.0.0.1:{port}"))?;
    socket.set_read_timeout(Some(Duration::from_secs(10)))?;
    socket.write_all(
        concat!(
            "GET /socket HTTP/1.1\r\nHost: shop.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n",
            "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
        )
        .as_bytes(),
    )?;
    let mut status = String::new();
    BufReader::new(socket).read_line(&mut status)?;
    if !status.starts_with("HTTP/1.1 101 ") {
        return Err(format!("Unexpected response to WebSocket upgrade {status:?}").into());
    }
    Ok(())
}
