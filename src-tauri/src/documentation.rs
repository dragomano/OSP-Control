//! Serve the portable Rspress site in its own webview origin.

use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::http::{Method, Request, Response, StatusCode, header};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, UriSchemeContext, Url, WebviewUrl, WebviewWindowBuilder, Wry};

pub(crate) const SCHEME: &str = "osp-docs";
pub(crate) const WINDOW_LABEL: &str = "documentation";
const ORIGIN: &str = if cfg!(windows) { "http://osp-docs.localhost/" } else { "osp-docs://localhost/" };

// Rspress initializes its theme with inline scripts and Mermaid draws inline SVG styles.
const CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

pub(crate) fn guard_ipc(
    handler: impl Fn(tauri::ipc::Invoke<Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        // Tauri considers registered protocols local even when the window has no capabilities.
        if invoke.message.webview().label() == WINDOW_LABEL {
            invoke.resolver.reject("Documentation has no application commands");
            return true;
        }
        handler(invoke)
    }
}

pub(crate) fn content_type(file: &Path) -> Option<&'static str> {
    Some(match file.extension()?.to_str()? {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        _ => return None,
    })
}

fn site_root() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    if let Ok(root) = crate::update_files::child_dir(exe.parent()?, "docs") {
        if home_file(&root, "/").is_some() {
            return Some(root);
        }
    }
    #[cfg(debug_assertions)]
    {
        let root =
            fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../documentation/dist")).ok()?;
        return home_file(&root, "/").map(|_| root);
    }
    #[cfg(not(debug_assertions))]
    None
}

fn plain_file(root: &Path, name: &str) -> Option<PathBuf> {
    let file = fs::canonicalize(root.join(name)).ok()?;
    (file.starts_with(root) && file.is_file()).then_some(file)
}

// The packer leaves language and version entry points on disk for discovery.
fn home_file(root: &Path, home: &str) -> Option<PathBuf> {
    plain_file(root, &format!("{}index.html", home.strip_prefix('/')?))
}

fn read_bounded(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path).ok()?.take(limit + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

fn packed_asset(root: &Path, names: &[String]) -> Option<(&'static str, Vec<u8>)> {
    // Only numeric block IDs reach the filesystem. Offsets refer to decoded bytes.
    const MAX_BLOCK: usize = 4 * 1024 * 1024;
    let dir = crate::update_files::child_dir(root, "_packed").ok()?;
    let index = read_bounded(&plain_file(&dir, "index.json")?, 1024 * 1024)?;
    let files: HashMap<&str, [usize; 3]> = serde_json::from_slice(&index).ok()?;
    let (mime, &[block, start, len]) =
        names.iter().find_map(|name| Some((content_type(Path::new(name))?, files.get(name.as_str())?)))?;
    let end = start.checked_add(len)?;
    if end > MAX_BLOCK {
        return None;
    }
    let text = read_bounded(&plain_file(&dir, &format!("{block}.txt"))?, MAX_BLOCK as u64)?;
    let bytes = STANDARD.decode(text).ok()?;
    let mut data = Vec::new();
    brotli_decompressor::Decompressor::new(bytes.as_slice(), 4096)
        .take(MAX_BLOCK as u64 + 1)
        .read_to_end(&mut data)
        .ok()?;
    (data.len() <= MAX_BLOCK).then_some(())?;
    Some((mime, data.get(start..end)?.to_vec()))
}

fn site_asset(root: &Path, route: &str) -> Option<(&'static str, Vec<u8>)> {
    // Some archived titles are UTF-8 slugs. Validate decoded paths before lookup.
    let route = percent_encoding::percent_decode_str(route).decode_utf8().ok()?;
    let route = route.strip_prefix('/')?.trim_end_matches('/');
    if route.split('/').next()?.eq_ignore_ascii_case("_packed")
        || !route.chars().all(|c| c.is_alphanumeric() || "/._-".contains(c))
    {
        return None;
    }
    // Rspress emits both `<page>.html` and `<section>/index.html` for clean URLs.
    let names = if route.is_empty() {
        vec!["index.html".to_string()]
    } else {
        crate::update_files::relative(route).ok()?;
        vec![route.to_string(), format!("{route}.html"), format!("{route}/index.html")]
    };
    for name in &names {
        if let Some(file) = plain_file(root, name) {
            return Some((content_type(&file)?, fs::read(file).ok()?));
        }
    }
    packed_asset(root, &names)
}

pub(crate) fn serve(ctx: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let response = Response::builder().header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if ctx.webview_label() != WINDOW_LABEL || !matches!(*request.method(), Method::GET | Method::HEAD) {
        return response.status(StatusCode::FORBIDDEN).body(Vec::new()).unwrap();
    }
    let Some((mime, body)) = site_root().and_then(|root| site_asset(&root, request.uri().path())) else {
        return response.status(StatusCode::NOT_FOUND).body(Vec::new()).unwrap();
    };
    response
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_SECURITY_POLICY, CSP)
        .body(if request.method() == Method::HEAD { Vec::new() } else { body })
        .unwrap()
}

fn version_number(value: &str) -> Option<[u32; 3]> {
    let value = value.trim();
    let mut parts = value.strip_prefix(['v', 'V']).unwrap_or(value).split('.');
    let mut number = || {
        let part = parts.next()?;
        if !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let version = [number()?, number()?, number()?];
    parts.next().is_none().then_some(version)
}

fn archive_home(root: &Path, locale: &str, installed: &str) -> Option<String> {
    let installed = version_number(installed)?;
    let archives: Vec<_> = fs::read_dir(root)
        .ok()?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name();
            let name = name.to_str()?;
            if !name.starts_with('v') || !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let version = version_number(name)?;
            let home = format!("/{name}/{locale}");
            (version[0] == installed[0] && home_file(root, &home).is_some()).then_some((version, home))
        })
        .collect();
    // Newer releases are covered by the current wiki. Between archived releases, use the most
    // recent documentation that does not describe a newer release than the installed panel.
    if archives.iter().all(|(version, _)| *version < installed) {
        return None;
    }
    archives
        .into_iter()
        .filter(|(version, _)| *version <= installed)
        .max_by_key(|(version, _)| *version)
        .map(|(_, home)| home)
}

fn entry_route(root: &Path, lang: &str, version: Option<&str>, topic: Option<&str>) -> Option<String> {
    let russian = matches!(lang.to_ascii_lowercase().split(['-', '_']).next(), Some("ru" | "uk" | "be"));
    let locale = if russian { "ru/" } else { "" };
    let home = version
        .and_then(|version| archive_home(root, locale, version))
        .unwrap_or_else(|| format!("/{locale}"));
    home_file(root, &home)?;
    let (pages, anchor): (&[&str], Option<&str>) = match topic {
        Some("installation") => (&["start/installation"], None),
        Some("vpn") => (
            &["start/installation"],
            Some(if russian { "настройка-vpnпрокси" } else { "vpnproxy-configuration" }),
        ),
        Some("sysprep") => (
            &["start/first-launch", "start/installation"],
            Some(if russian {
                "подготовка-системы-при-необходимости"
            } else {
                "preparing-the-system-if-necessary"
            }),
        ),
        Some("ssl") => (&["creating-projects"], Some("importing-the-root-ssl-certificate")),
        Some("projectsCli") => (&["console/environment"], Some("changing-the-environment")),
        Some("modules") => (&["modules/connecting", "modules/"], None),
        Some("xdebug") => (&["faq/how-to-enable-the-xdebug-extension", "modules/php-extensions"], None),
        _ => return Some(home),
    };
    for page in pages {
        let mut route = format!("{home}{page}");
        if let Some((_, body)) = site_asset(root, &route) {
            // Some archived pages omit a subsection or use a different heading.
            if let Some(anchor) = anchor {
                let id = format!(" id=\"{anchor}\"");
                if std::str::from_utf8(&body).is_ok_and(|html| html.contains(&id)) {
                    route.push('#');
                    route.push_str(anchor);
                }
            }
            return Some(route);
        }
    }
    Some(home)
}

fn same_origin(url: &Url, origin: &Url) -> bool {
    url.scheme() == origin.scheme() && url.host_str() == origin.host_str() && url.port() == origin.port()
}

fn open_external(url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        let url = url.to_string();
        tauri::async_runtime::spawn_blocking(move || crate::shell::open_in_browser(url));
    }
}

#[tauri::command]
pub(crate) async fn open_documentation(
    app: AppHandle,
    lang: String,
    version: Option<String>,
    topic: Option<String>,
    title: String,
) -> bool {
    // Windows must create the window from an async command. Serialize concurrent clicks.
    static OPEN: Mutex<()> = Mutex::new(());
    let Ok(_opening) = OPEN.lock() else { return false };
    let Some(root) = site_root() else { return false };
    let origin = Url::parse(ORIGIN).unwrap();
    let Some(route) = entry_route(&root, &lang, version.as_deref(), topic.as_deref()) else { return false };
    let url = origin.join(&route).unwrap();
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        return window
            .navigate(url)
            .and_then(|_| window.set_title(&title))
            .and_then(|_| window.unminimize())
            .and_then(|_| window.set_focus())
            .is_ok();
    }
    let popup_origin = origin.clone();
    WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::CustomProtocol(url))
        .title(title)
        .inner_size(1160.0, 780.0)
        .min_inner_size(640.0, 480.0)
        .center()
        .on_navigation(move |url| {
            let local = same_origin(url, &origin);
            if !local {
                open_external(url);
            }
            local
        })
        .on_new_window(move |url, _| {
            if !same_origin(&url, &popup_origin) {
                open_external(&url);
            }
            NewWindowResponse::Deny
        })
        .build()
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Site(PathBuf);

    impl Site {
        fn new(pages: &[(&str, &str)]) -> Self {
            let nonce =
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let root = std::env::temp_dir().join(format!("osp-docs-{}-{nonce}", std::process::id()));
            fs::create_dir(&root).unwrap();
            for (path, html) in pages {
                let page = root.join(path);
                fs::create_dir_all(page.parent().unwrap()).unwrap();
                fs::write(page, html).unwrap();
            }
            Self(fs::canonicalize(root).unwrap())
        }
    }

    impl Drop for Site {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn serves_packed_pages_and_resolves_anchors_without_extracting_the_site() {
        // A single Brotli stream with three adjacent assets, produced by node:zlib.
        let site = Site::new(&[
            ("v6.4.6/index.html", "archive"),
            (
                "_packed/index.json",
                r#"{
                "static/a.js":[0,0,6],
                "v6.4.6/start/installation.html":[0,6,40],
                "modules/index.html":[0,46,6],
                "faq/résumé.html":[0,46,6]
            }"#,
            ),
            ("_packed/0.txt", "GzMAABSh0vVkMSmykE0SssQnGBvYgAOHMMBsEDvKhrTOBPYSzJQ/SHTt0R+am3bzJQE="),
        ]);
        let page = "/v6.4.6/start/installation";
        let (mime, bytes) = site_asset(&site.0, page).unwrap();
        assert_eq!(mime, "text/html; charset=utf-8");
        assert_eq!(bytes, br#"<h2 id="vpnproxy-configuration">VPN</h2>"#);
        assert_eq!(site_asset(&site.0, "/static/a.js").unwrap().1, b"first|");
        assert_eq!(site_asset(&site.0, "/modules/").unwrap().1, b"|third");
        assert_eq!(site_asset(&site.0, "/faq/r%C3%A9sum%C3%A9").unwrap().1, b"|third");
        assert_eq!(
            entry_route(&site.0, "en", Some("6.4.6"), Some("vpn")).unwrap(),
            format!("{page}#vpnproxy-configuration")
        );
        assert!(!site.0.join("v6.4.6/start").exists());
    }

    #[test]
    fn rejects_invalid_packed_ranges_blocks_and_private_paths() {
        let site = Site::new(&[
            ("index.html", "home"),
            (
                "_packed/index.json",
                r#"{
                "bad.js":[0,0,1], "missing.json":[1,0,5], "huge.css":[0,1,4194304],
                "short.html":[2,0,12], "bad.exe":[2,0,1], "../escape.js":[2,0,1]
            }"#,
            ),
            ("_packed/0.txt", "!"),
            ("_packed/2.txt", "CwKAaGVsbG8D"),
        ]);
        for route in [
            "/bad.js",
            "/missing.json",
            "/huge.css",
            "/short",
            "/bad.exe",
            "/../escape.js",
            "/%2e%2e/escape.js",
            "/%FF.js",
            "/%5fpacked/index.json",
            "/_packed/index.json",
            "/_PACKED/2.txt",
        ] {
            assert!(site_asset(&site.0, route).is_none(), "{route}");
        }
        assert_eq!(site_asset(&site.0, "/").unwrap().1, b"home");
    }

    #[test]
    fn resolves_archives_from_installed_versions_and_uses_latest_when_needed() {
        let site = Site::new(&[
            ("index.html", "latest"),
            ("ru/index.html", "latest"),
            ("v6.4.2/index.html", "archive"),
            ("v6.4.2/ru/index.html", "archive"),
            ("v6.4.10/ru/index.html", "archive"),
            ("v6.9.0/ru/start/installation.html", "missing home"),
        ]);
        for (lang, version, expected) in [
            ("en", Some("6.4.2"), "/v6.4.2/"),
            ("uk-UA", Some("v6.4.10"), "/v6.4.10/ru/"),
            ("be", Some("6.4.9"), "/v6.4.2/ru/"),
            ("ru", Some("6.4.11"), "/ru/"),
            ("ru", Some("6.0.0"), "/ru/"),
            ("ru", Some("unknown"), "/ru/"),
            ("ru", None, "/ru/"),
        ] {
            assert_eq!(entry_route(&site.0, lang, version, None).as_deref(), Some(expected));
        }
    }

    #[test]
    fn opens_topics_and_uses_available_sections_within_the_selected_archive() {
        let site = Site::new(&[
            ("ru/index.html", "latest"),
            ("ru/faq/how-to-enable-the-xdebug-extension.html", "latest topic"),
            ("v6.0.0/ru/index.html", "archive"),
            ("v6.0.0/ru/modules/php-extensions.html", "archive section"),
            ("v6.0.0/ru/start/installation.html", "old installation"),
            ("v6.4.6/ru/index.html", "archive"),
            ("v6.4.6/ru/start/installation.html", "<h4 id=\"настройка-vpnпрокси\">VPN</h4>"),
        ]);
        for (version, topic, expected) in [
            ("6.0.0", "xdebug", "/v6.0.0/ru/modules/php-extensions"),
            ("6.0.0", "ssl", "/v6.0.0/ru/"),
            ("6.0.0", "vpn", "/v6.0.0/ru/start/installation"),
            ("6.4.6", "vpn", "/v6.4.6/ru/start/installation#настройка-vpnпрокси"),
        ] {
            assert_eq!(entry_route(&site.0, "ru", Some(version), Some(topic)).as_deref(), Some(expected));
        }
    }
}
