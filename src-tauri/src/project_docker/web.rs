use super::{Preview, module_family, render::quoted};
use std::fmt::Write;

#[derive(Clone, Copy)]
pub(super) enum Engine {
    Nginx,
    Apache,
    Caddy,
}

pub(super) struct Config {
    pub(super) snippets: &'static str,
    pub(super) repository: &'static str,
    pub(super) default_tag: &'static str,
    pub(super) file: &'static str,
    pub(super) target: &'static str,
}

impl Engine {
    pub(super) fn detect(name: &str) -> Option<Self> {
        [("Nginx", Self::Nginx), ("Apache", Self::Apache), ("Caddy", Self::Caddy)]
            .into_iter()
            .find_map(|(family, engine)| module_family(name, family).then_some(engine))
    }

    pub(super) fn config(self) -> Config {
        match self {
            Self::Nginx => Config {
                snippets: "nginx",
                repository: "nginx",
                default_tag: "stable",
                file: "nginx.conf",
                target: "/etc/nginx/conf.d/default.conf",
            },
            Self::Apache => Config {
                snippets: "apache",
                repository: "httpd",
                default_tag: "2.4",
                file: "apache.conf",
                target: "/usr/local/apache2/conf/extra/osp-project.conf",
            },
            Self::Caddy => Config {
                snippets: "caddy",
                repository: "caddy",
                default_tag: "2",
                file: "Caddyfile",
                target: "/etc/caddy/Caddyfile",
            },
        }
    }

    pub(super) fn content(self, domain: &str, preview: &Preview, site: Site<'_>) -> String {
        match self {
            Self::Nginx => nginx(domain, &preview.aliases, site),
            Self::Apache => apache(domain, &preview.aliases, site),
            Self::Caddy => caddy(domain, &preview.aliases, site),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum Site<'a> {
    Files { root: &'a str, php: bool, front_controller: bool },
    Proxy(u16),
}

const SCRIPT_EXTENSIONS: &str = "php[0-9]*|phtml|phar|phps";

fn nginx(domain: &str, aliases: &[String], site: Site<'_>) -> String {
    let names =
        std::iter::once(domain).chain(aliases.iter().map(String::as_str)).collect::<Vec<_>>().join(" ");
    let mut config = String::new();
    if matches!(site, Site::Proxy(_)) {
        config.push_str(
            "map $http_upgrade $osp_connection_upgrade {\n    default upgrade;\n    '' close;\n}\n\n",
        );
    }
    let _ = writeln!(config, "server {{\n    listen 80 default_server;\n    server_name {names};");
    match site {
        Site::Proxy(port) => {
            let _ = write!(
                config,
                r#"
    location / {{
        proxy_pass http://app:{port};
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $osp_connection_upgrade;
    }}
"#
            );
        }
        Site::Files { root, php, front_controller } => {
            let index = if php { "index.php index.html index.htm" } else { "index.html index.htm" };
            let fallback = if front_controller { "/index.php?$query_string" } else { "=404" };
            let _ = write!(
                config,
                r#"    root {root};
    index {index};
    disable_symlinks on from=$document_root;

    location ~ (^|/)\. {{ return 404; }}

    location / {{
        try_files $uri $uri/ {fallback};
    }}

    location ~* \.(?:{SCRIPT_EXTENSIONS})(?:/|$) {{
"#,
                root = quoted(root.into())
            );
            if php {
                config.push_str(
                    r#"        if ($uri !~ \.php$) { return 404; }
        try_files $uri =404;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        fastcgi_pass php:9000;
"#,
                );
            } else {
                config.push_str("        return 404;\n");
            }
            config.push_str("    }\n");
        }
    }
    config.push_str("}\n");
    config
}

fn apache(domain: &str, aliases: &[String], site: Site<'_>) -> String {
    let mut config = match site {
        Site::Proxy(_) => concat!(
            "LoadModule proxy_module modules/mod_proxy.so\n",
            "LoadModule proxy_http_module modules/mod_proxy_http.so\n",
        ),
        Site::Files { php: true, .. } => concat!(
            "LoadModule proxy_module modules/mod_proxy.so\n",
            "LoadModule proxy_fcgi_module modules/mod_proxy_fcgi.so\n",
            "LoadModule rewrite_module modules/mod_rewrite.so\n",
        ),
        Site::Files { php: false, .. } => "",
    }
    .to_string();
    let _ = writeln!(config, "<VirtualHost *:80>\n    ServerName {domain}");
    if !aliases.is_empty() {
        let _ = writeln!(config, "    ServerAlias {}", aliases.join(" "));
    }
    match site {
        Site::Proxy(port) => {
            let _ = write!(
                config,
                "    ProxyPreserveHost On\n    ProxyPass / http://app:{port}/ upgrade=websocket\n    ProxyPassReverse / http://app:{port}/\n"
            );
        }
        Site::Files { root, php, .. } => {
            let root = quoted(root.into());
            let options = if php { "-Indexes +FollowSymLinks" } else { "-Indexes -FollowSymLinks" };
            let index = if php { "index.php index.html index.htm" } else { "index.html index.htm" };
            let overrides = if php { "All" } else { "None" };
            let _ = write!(
                config,
                r#"    DocumentRoot {root}
    <Directory {root}>
        Require all granted
        Options {options}
        DirectoryIndex {index}
        AllowOverride {overrides}
    </Directory>
    <LocationMatch "(^|/)\.">
        Require all denied
    </LocationMatch>
"#
            );
            if php {
                config.push_str(
                    r#"    <FilesMatch "\.php$">
        SetHandler "proxy:fcgi://php:9000"
    </FilesMatch>
"#,
                );
            }
            let except_php = if php { "(?!php$)" } else { "" };
            let _ = write!(
                config,
                r#"    <FilesMatch "\.{except_php}(?i:{SCRIPT_EXTENSIONS})$">
        Require all denied
    </FilesMatch>
"#
            );
        }
    }
    config.push_str("</VirtualHost>\n");
    config
}

fn caddy(domain: &str, aliases: &[String], site: Site<'_>) -> String {
    let names = std::iter::once(domain)
        .chain(aliases.iter().map(String::as_str))
        .map(|host| format!("http://{host}"))
        .collect::<Vec<_>>()
        .join(", ");
    let mut config = format!("{names}, http:// {{\n");
    match site {
        Site::Proxy(port) => {
            let _ = writeln!(config, "    reverse_proxy app:{port}");
        }
        Site::Files { root, php, .. } => {
            let root = quoted(root.into());
            let _ = write!(
                config,
                r#"    root * {root}
    @private path_regexp private (^|/)\.
    respond @private 404
    @scripts {{
        path_regexp scripts (?i)\.(?:{SCRIPT_EXTENSIONS})(?:/|$)
"#
            );
            if php {
                config.push_str("        not path *.php *.php/*\n");
            }
            config.push_str("    }\n    respond @scripts 404\n");
            if php {
                config.push_str("    php_fastcgi php:9000\n");
            }
            config.push_str("    file_server {\n        index index.html index.htm\n    }\n");
        }
    }
    config.push_str("}\n");
    config
}
