use super::{
    Preview,
    web::{Engine, Site},
};
use std::{collections::BTreeMap, fmt::Write};

pub(super) const HTTP_PORT_ENV: &str = "OSP_HTTP_PORT=0\n";

pub(super) fn container_root(relative: &str) -> String {
    if relative == "." { "/app".into() } else { format!("/app/{relative}") }
}

pub(super) fn quoted(value: String) -> String {
    serde_json::Value::String(value).to_string()
}

pub(super) fn web_service(engine: Engine, preview: &Preview) -> String {
    let config = engine.config();
    let mut compose = format!("services:\n  web:\n    image: {}\n", preview.web_server.image,);
    if matches!(engine, Engine::Apache) {
        compose.push_str(
            "    command: [\"httpd-foreground\", \"-c\", \"Include conf/extra/osp-project.conf\"]\n",
        );
    }
    let _ = write!(
        compose,
        r#"    ports:
      - "127.0.0.1:${{OSP_HTTP_PORT:-0}}:80"
    volumes:
      - ./{file}:{target}:ro
"#,
        file = config.file,
        target = config.target
    );
    if let Some(relative) = &preview.web_root {
        let source = quoted(if relative == "." { "../..".into() } else { format!("../../{relative}") });
        let target = quoted(container_root(relative));
        let _ = write!(
            compose,
            r#"      - type: bind
        source: {source}
        target: {target}
        read_only: true
        bind:
          create_host_path: false
"#
        );
    }
    compose
}

pub(super) fn bundle(
    domain: &str,
    engine: Engine,
    preview: &Preview,
    site: Site<'_>,
    compose: String,
    env: String,
) -> BTreeMap<&'static str, String> {
    BTreeMap::from([
        (".env.example", env),
        (".gitignore", ".env\n".into()),
        ("compose.yaml", compose),
        (engine.config().file, engine.content(domain, preview, site)),
    ])
}

pub(super) fn files(
    domain: &str,
    engine: Engine,
    preview: &Preview,
    relative_web_root: &str,
    ini: &str,
    front_controller: bool,
) -> BTreeMap<&'static str, String> {
    let web_root = container_root(relative_web_root);
    let mut compose = web_service(engine, preview);
    let mut env = HTTP_PORT_ENV.to_owned();
    let site = Site::Files { root: &web_root, php: preview.php.is_some(), front_controller };
    let Some(php) = &preview.php else { return bundle(domain, engine, preview, site, compose, env) };
    let project_root = quoted(container_root(&preview.project_root));
    let _ = write!(
        compose,
        r#"    depends_on:
      - php
  php:
    image: {php_image}
    working_dir: {project_root}
    volumes:
      - ../..:/app
"#,
        php_image = php.image,
    );
    if !ini.is_empty() {
        compose.push_str("      - ./php.ini:/usr/local/etc/php/conf.d/osp-control.ini:ro\n");
    }
    if let Some(database) = &preview.database {
        let is_mariadb = database.module.image.starts_with("mariadb:");
        let prefix = if is_mariadb { "MARIADB" } else { "MYSQL" };
        let healthcheck = if is_mariadb {
            r#"["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]"#
        } else {
            r#"["CMD", "mysqladmin", "ping", "--protocol=tcp", "-h", "127.0.0.1", "--silent"]"#
        };
        compose.push_str(&format!(
            r#"    environment:
      DB_HOST: db
      DB_PORT: "3306"
      DB_DATABASE: "${{OSP_DB_NAME:?Set OSP_DB_NAME in .env}}"
      DB_USERNAME: "${{OSP_DB_USER:?Set OSP_DB_USER in .env}}"
      DB_PASSWORD: "${{OSP_DB_PASSWORD:?Set OSP_DB_PASSWORD in .env}}"
    depends_on:
      db:
        condition: service_healthy
  db:
    image: {}
    environment:
      {prefix}_DATABASE: "${{OSP_DB_NAME:?Set OSP_DB_NAME in .env}}"
      {prefix}_USER: "${{OSP_DB_USER:?Set OSP_DB_USER in .env}}"
      {prefix}_PASSWORD: "${{OSP_DB_PASSWORD:?Set OSP_DB_PASSWORD in .env}}"
      {prefix}_ROOT_PASSWORD: "${{OSP_DB_ROOT_PASSWORD:?Set OSP_DB_ROOT_PASSWORD in .env}}"
    volumes:
      - db-data:/var/lib/mysql
    healthcheck:
      test: {healthcheck}
      interval: 5s
      timeout: 5s
      retries: 20
      start_period: 30s
volumes:
  db-data:
"#,
            database.module.image,
        ));
        env.push_str(&format!(
            "OSP_DB_NAME={}\nOSP_DB_USER=app\nOSP_DB_PASSWORD=\nOSP_DB_ROOT_PASSWORD=\n",
            database.name.as_deref().unwrap_or(""),
        ));
    }
    let mut files = bundle(domain, engine, preview, site, compose, env);
    if !ini.is_empty() {
        files.insert("php.ini", ini.into());
    }
    if !preview.php_extensions.is_empty() {
        files.insert(
            "php-extensions.txt",
            format!(
                "# Compare with the output of docker compose run --rm --no-deps php php -m\n{}\n",
                preview.php_extensions.join("\n")
            ),
        );
    }
    files
}
