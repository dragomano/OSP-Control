//! Official Windows ZIP catalogs for OSPanel database modules.
use super::*;

const MARIADB: &str = "https://mariadb.org/mariadb/all-releases/";
const POSTGRES: &str = "https://www.enterprisedb.com/download-postgresql-binaries";
const MYSQL: &str = "https://dev.mysql.com/downloads/mysql/";
const MONGODB: &str = "https://www.mongodb.com/try/download/community-edition/releases";
const MONGODB_FEED: &str = "https://downloads.mongodb.org/current.json";
const POCKETBASE: &str = "https://ganigeorgiev.com/pocketbase/pocketbase/releases";
const POCKETBASE_FEED: &str = "https://ganigeorgiev.com/api/collections/releases/records";

pub(super) fn branch(kind: Kind, name: &str) -> Option<&str> {
    let suffix = name.strip_prefix(match kind {
        Kind::Mysql => "MySQL-",
        Kind::Mariadb => "MariaDB-",
        Kind::Postgres => "PostgreSQL-",
        Kind::Mongo => "MongoDB-",
        _ => return None,
    })?;
    let series = series(kind, &format!("{suffix}.0"))?;
    (series == suffix).then_some(suffix)
}

// MySQL security updates append an update component to an unchanged three-part version.
pub(super) fn update_component(value: &str) -> Option<(&str, u32)> {
    let (base, update) = value.rsplit_once('.')?;
    let update = update.parse::<u32>().ok()?;
    php::version(base).is_some().then_some((base, update))
}

fn rank(kind: Kind, value: &str) -> Option<((u32, u32, u32), u32)> {
    let (base, update) = match kind {
        Kind::Mysql => update_component(value).unwrap_or((value, 0)),
        _ => (value, 0),
    };
    Some((version(kind, base)?, update))
}

fn version(kind: Kind, value: &str) -> Option<(u32, u32, u32)> {
    if kind == Kind::Postgres
        && let Some((major, minor)) = value.split_once('.')
        && !minor.contains('.')
    {
        let (major, minor, _) = php::version(&format!("{major}.{minor}.0"))?;
        return (major >= 10).then_some((major, minor, 0));
    }
    let base = match kind {
        Kind::Mysql => update_component(value).map_or(value, |(base, _)| base),
        _ => value,
    };
    let v = php::version(base)?;
    (kind != Kind::Postgres || v.0 < 10).then_some(v)
}

fn series(kind: Kind, value: &str) -> Option<String> {
    let (major, minor, _) = version(kind, value)?;
    // PostgreSQL changed its major-version numbering in version 10.
    Some(if kind == Kind::Postgres && major >= 10 { major.to_string() } else { format!("{major}.{minor}") })
}

pub(super) fn matches_module(kind: Kind, name: &str, installed: &str) -> bool {
    if kind == Kind::PocketBase {
        return name == "PocketBase" && php::version(installed).is_some();
    }
    branch(kind, name).is_some_and(|name| series(kind, installed).as_deref() == Some(name))
}

pub(super) fn is_upgrade(kind: Kind, old: &str, new: &str) -> bool {
    let Some(((old, old_update), (new, new_update))) = rank(kind, old).zip(rank(kind, new)) else {
        return false;
    };
    (new > old
        && new.0 == old.0
        && (new.1 == old.1
            || (kind == Kind::Postgres && old.0 >= 10)
            || (kind == Kind::PocketBase && old.0 == 0)))
        || (new == old && new_update > old_update)
}

// MySQL binaries report only the three-part base of a security update.
pub(super) fn binary_version(kind: Kind, declared: &str) -> &str {
    match kind {
        Kind::Mysql => update_component(declared).map_or(declared, |(base, _)| base),
        _ => declared,
    }
}

pub(super) fn security_update(installed: &str, release: &str) -> bool {
    update_component(release).is_some_and(|(base, _)| base == installed)
}

// Releases that the mirrors no longer carry stay in the MariaDB archive; the digest still comes from the REST API.
pub(super) fn archive_url(kind: Kind, url: &reqwest::Url) -> Option<reqwest::Url> {
    if kind != Kind::Mariadb || url.host_str() != Some("mirror.mariadb.org") {
        return None;
    }
    let mut archive = url.clone();
    archive.set_host(Some("archive.mariadb.org")).ok()?;
    Some(archive)
}

pub(super) fn archive_version(kind: Kind, file: &str) -> Option<(&str, u32)> {
    let (value, revision) = match kind {
        Kind::Mysql => (file.strip_prefix("mysql-")?.strip_suffix("-winx64.zip")?, 0),
        Kind::Mariadb => (file.strip_prefix("mariadb-")?.strip_suffix("-winx64.zip")?, 0),
        Kind::PocketBase => (file.strip_prefix("pocketbase_")?.strip_suffix("_windows_amd64.zip")?, 0),
        Kind::Mongo => (
            [
                "mongodb-windows-x86_64-",
                "mongodb-win32-x86_64-2012plus-",
                "mongodb-win32-x86_64-2008plus-ssl-",
            ]
            .into_iter()
            .find_map(|prefix| file.strip_prefix(prefix))?
            .strip_suffix(".zip")?,
            0,
        ),
        Kind::Postgres => {
            let (v, revision) = file
                .strip_prefix("postgresql-")?
                .strip_suffix("-windows-x64-binaries.zip")?
                .rsplit_once('-')?;
            (v, revision.parse().ok()?)
        }
        _ => return None,
    };
    version(kind, value)?;
    Some((value, revision))
}

pub(super) fn identify(kind: Kind, command: &mut std::process::Command) -> Result<Build, CommandError> {
    if matches!(kind, Kind::Mysql | Kind::Mariadb) {
        command.arg("--no-defaults");
    }
    let output = run(command.arg("--version"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let version_text = if kind == Kind::Mongo {
        stdout.lines().find_map(|line| line.strip_prefix("db version v"))
    } else if kind == Kind::PocketBase {
        stdout.lines().find_map(|line| {
            line.strip_prefix("pocketbase.exe version ").or_else(|| line.strip_prefix("pocketbase version "))
        })
    } else if kind == Kind::Postgres {
        stdout.split_once("(PostgreSQL) ").map(|(_, version)| version)
    } else if (kind == Kind::Mariadb) == stdout.contains("MariaDB") {
        stdout.split_once("Ver ").map(|(_, version)| version)
    } else {
        None
    };
    let version = version_text.and_then(|text| text.split_whitespace().next()).ok_or_else(unsupported)?;
    let version = match kind {
        Kind::Mariadb => version.strip_suffix("-MariaDB").unwrap_or(version),
        Kind::Mysql => version.strip_suffix("-log").unwrap_or(version),
        _ => version,
    };
    self::version(kind, version).ok_or_else(unsupported)?;
    Ok(Build { version: version.to_string(), arch: "x64".into(), toolchain: String::new() })
}

pub(super) fn official(
    kind: Kind,
    url: &reqwest::Url,
    build: &Build,
    force: bool,
) -> Option<Result<Option<Release>, CommandError>> {
    let source = url.as_str().trim_end_matches('/');
    match kind {
        Kind::Mariadb if source == MARIADB.trim_end_matches('/') => Some(mariadb(build, force)),
        Kind::Postgres if source == POSTGRES => Some(postgres(build, force)),
        Kind::Mysql if source == MYSQL.trim_end_matches('/') => Some(mysql(build, force)),
        Kind::Mongo if matches!(source, MONGODB | MONGODB_FEED) => Some(
            metadata(MONGODB_FEED, force)
                .and_then(|body| serde_json::from_slice(&body).map_err(|_| catalog_error()))
                .and_then(|json| mongodb(&json, build)),
        ),
        Kind::PocketBase if source == POCKETBASE => Some(pocketbase(build, force)),
        _ => None,
    }
}

fn pocketbase(build: &Build, force: bool) -> Result<Option<Release>, CommandError> {
    let (major, minor, _) = version(Kind::PocketBase, &build.version).ok_or_else(unsupported)?;
    let scope = if major == 0 { "0".to_string() } else { format!("{major}.{minor}") };
    let mut url = reqwest::Url::parse(POCKETBASE_FEED).map_err(|_| catalog_error())?;
    url.query_pairs_mut().extend_pairs([
        ("perPage", "100"),
        ("skipTotal", "1"),
        ("sort", "-semver"),
        ("fields", "tag,files"),
        (
            "filter",
            &format!(
                r#"channel.repository.name="pocketbase" && channel.repository.project.name="pocketbase" && tag~"v{scope}.""#
            ),
        ),
    ]);
    let json: serde_json::Value =
        serde_json::from_slice(&metadata(url.as_str(), force)?).map_err(|_| catalog_error())?;
    let entries = json["items"].as_array().ok_or_else(catalog_error)?;
    let best = entries
        .iter()
        .filter_map(|entry| {
            let tag = entry["tag"].as_str()?;
            let version = tag.strip_prefix('v')?;
            if !is_upgrade(Kind::PocketBase, &build.version, version) {
                return None;
            }
            let name = format!("pocketbase_{version}_windows_amd64.zip");
            let files = entry["files"].as_array()?;
            files.iter().any(|file| file.as_str() == Some(&name)).then_some((tag, version, name, files))
        })
        .max_by_key(|(_, version, _, _)| php::version(version));
    let Some((tag, version, name, files)) = best else { return Ok(None) };
    if !files.iter().any(|file| file.as_str() == Some("checksums.txt")) {
        return Err(CommandError::new("err.updateChecksumMissing"));
    }
    let base = format!("https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/{tag}");
    let body = metadata(&format!("{base}/checksums.txt"), force)?;
    let hash = sources::checksum(std::str::from_utf8(&body).map_err(|_| catalog_error())?, &name, false)?;
    Ok(Some(release(
        version.into(),
        version.into(),
        format!("{base}/{name}"),
        hash,
        String::new(),
        name,
        None,
    )))
}

fn mongodb(json: &serde_json::Value, build: &Build) -> Result<Option<Release>, CommandError> {
    let entries = json["versions"].as_array().ok_or_else(catalog_error)?;
    let mut best: Option<Release> = None;
    for entry in entries {
        let Some(version) = entry["version"].as_str() else { continue };
        if entry["development_release"].as_bool() != Some(false)
            || !is_upgrade(Kind::Mongo, &build.version, version)
            || best.as_ref().is_some_and(|best| php::version(&best.version) >= php::version(version))
        {
            continue;
        }
        let packages = entry["downloads"].as_array().ok_or_else(catalog_error)?;
        let file = format!("mongodb-windows-x86_64-{version}.zip");
        let url = format!("https://fastdl.mongodb.org/windows/{file}");
        let Some(archive) = packages.iter().find_map(|package| {
            let archive = &package["archive"];
            (package["target"].as_str() == Some("windows")
                && package["arch"].as_str() == Some("x86_64")
                && package["edition"].as_str() == Some("base")
                && archive["url"].as_str() == Some(&url))
            .then_some(archive)
        }) else {
            continue;
        };
        let sum = sha256(archive["sha256"].as_str().unwrap_or(""))?;
        best = Some(release(version.into(), version.into(), url, sum, String::new(), file, None));
    }
    Ok(best)
}

fn mariadb(build: &Build, force: bool) -> Result<Option<Release>, CommandError> {
    let series = series(Kind::Mariadb, &build.version).ok_or_else(unsupported)?;
    let base = format!("https://downloads.mariadb.org/rest-api/mariadb/{series}");
    // The "latest" view exists only for series that are still supported.
    let body = match fetch(&format!("{base}/latest/?os=windows"), force)? {
        Some(body) => body,
        None => metadata(&format!("{base}/?os=windows"), force)?,
    };
    let json: serde_json::Value = serde_json::from_slice(&body).map_err(|_| catalog_error())?;
    mariadb_release(&json, build)
}

fn mariadb_release(json: &serde_json::Value, build: &Build) -> Result<Option<Release>, CommandError> {
    let releases = json["releases"].as_object().ok_or_else(catalog_error)?;
    let mut best = None;
    for entry in releases.values() {
        let Some(files) = entry["files"].as_array() else { continue };
        for package in files {
            let Some(file) = package["file_name"].as_str() else { continue };
            let Some((v, _)) = archive_version(Kind::Mariadb, file) else { continue };
            if entry["release_id"].as_str() != Some(v)
                || !is_upgrade(Kind::Mariadb, &build.version, v)
                || best.as_ref().is_some_and(|r: &Release| {
                    version(Kind::Mariadb, &r.version) >= version(Kind::Mariadb, v)
                })
            {
                continue;
            }
            let sum = sha256(package["checksum"]["sha256sum"].as_str().unwrap_or(""))?;
            // Use the HTTPS mirror selector and verify its response against the REST API digest.
            let url = format!("https://mirror.mariadb.org/mariadb-{v}/winx64-packages/{file}");
            best = Some(release(v.into(), v.into(), url, sum, String::new(), file.into(), None));
        }
    }
    Ok(best)
}

fn postgres(build: &Build, force: bool) -> Result<Option<Release>, CommandError> {
    let html = String::from_utf8(metadata(POSTGRES, force)?).map_err(|_| catalog_error())?;
    let Some((declared, href)) = postgres_links(&html, build).into_iter().next() else { return Ok(None) };
    let url = update_sources::source_url(&href).ok_or_else(catalog_error)?;
    let target = if url.host_str() == Some("sbp.enterprisedb.com")
        && url.path() == "/getfile.jsp"
        && url
            .query()
            .and_then(|q| q.strip_prefix("fileid="))
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
    {
        status(client(&url)?.head(url).timeout(Duration::from_secs(30)).send().map_err(network)?)?
            .url()
            .clone()
    } else {
        url
    };
    if target.host_str() != Some("get.enterprisedb.com") || target.query().is_some() {
        return Err(catalog_error());
    }
    let file = target.path().strip_prefix("/postgresql/").ok_or_else(catalog_error)?;
    let (v, revision) = archive_version(Kind::Postgres, file).ok_or_else(catalog_error)?;
    if v != declared {
        return Err(catalog_error());
    }
    let hash =
        String::from_utf8(metadata(&format!("{target}.sha256"), force)?).map_err(|_| catalog_error())?;
    let sum = sources::checksum(&hash, file, true)?;
    Ok(Some(release(v.into(), v.into(), target.to_string(), sum, revision.to_string(), file.into(), None)))
}

fn postgres_links<'a>(html: &'a str, build: &Build) -> Vec<(&'a str, String)> {
    let mut links = Vec::new();
    for section in html.split("Binaries from installer").skip(1) {
        let label = section.split("<a ").next().unwrap_or("");
        let Some(v) = label.split_once("Version").map(|(_, text)| {
            text.trim_start()
                .trim_start_matches("<!-- -->")
                .trim_start()
                .split(|c: char| !c.is_ascii_digit() && c != '.')
                .next()
                .unwrap_or("")
        }) else {
            continue;
        };
        if !is_upgrade(Kind::Postgres, &build.version, v) {
            continue;
        }
        for anchor in section.split("<a ").skip(1).filter_map(|a| a.split_once("</a>").map(|(a, _)| a)) {
            if !anchor.contains("alt=\"Windows x86-64\"") {
                continue;
            }
            for href in hrefs(&format!("<a {anchor}</a>")) {
                links.push((v, href));
            }
        }
    }
    links.sort_by_key(|(v, _)| std::cmp::Reverse(version(Kind::Postgres, v)));
    links
}

fn mysql(build: &Build, force: bool) -> Result<Option<Release>, CommandError> {
    let series = series(Kind::Mysql, &build.version).ok_or_else(unsupported)?;
    let archived = series == "5.7";
    let catalog = if archived {
        // 5.7.44 is the final Community Server release in the 5.7 series.
        "https://downloads.mysql.com/archives/community/?version=5.7.44&os=3".into()
    } else {
        format!("{MYSQL}?os=3&version={series}")
    };
    let html = String::from_utf8(metadata(&catalog, force)?).map_err(|_| catalog_error())?;
    mysql_catalog(&html, build, &series, archived)
}

fn mysql_catalog(
    html: &str,
    build: &Build,
    series: &str,
    archived: bool,
) -> Result<Option<Release>, CommandError> {
    let mut found_series = false;
    let mut result: Option<Release> = None;
    // Oracle places the filename and digest in adjacent cells in the package details row.
    for row in html.split("<tr").filter_map(|r| r.split_once("</tr>").map(|(r, _)| r)) {
        let Some((_, tail)) = row.split_once(">(mysql-") else { continue };
        let Some((name, tail)) = tail.split_once(")</td>") else { continue };
        let file = format!("mysql-{name}");
        let Some((v, _)) = archive_version(Kind::Mysql, &file) else { continue };
        if self::series(Kind::Mysql, v).as_deref() != Some(series) {
            continue;
        }
        found_series = true;
        if !is_upgrade(Kind::Mysql, &build.version, v)
            || result.as_ref().is_some_and(|best| rank(Kind::Mysql, &best.version) >= rank(Kind::Mysql, v))
        {
            continue;
        }
        let sum = tail
            .split_once("class=\"md5\">")
            .and_then(|(_, rest)| rest.split_once("</code>"))
            .map(|(sum, _)| sum)
            .filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| CommandError::new("err.updateChecksumMissing"))?;
        let path =
            if archived { format!("archives/mysql-{series}") } else { format!("Downloads/MySQL-{series}") };
        let url = format!("https://cdn.mysql.com/{path}/{file}");
        result = Some(release(
            v.into(),
            v.into(),
            url,
            format!("md5-{}", sum.to_ascii_lowercase()),
            String::new(),
            file.clone(),
            None,
        ));
    }
    if found_series { Ok(result) } else { Err(catalog_error()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(version: &str) -> Build {
        Build { version: version.into(), arch: "x64".into(), toolchain: String::new() }
    }

    #[test]
    fn database_updates_stay_in_the_installed_ospanel_module() {
        assert!(matches_module(Kind::Mysql, "MySQL-8.4", "8.4.7"));
        assert!(matches_module(Kind::PocketBase, "PocketBase", "0.36.1"));
        assert!(matches_module(Kind::Postgres, "PostgreSQL-17", "17.7"));
        assert!(!matches_module(Kind::Mysql, "MySQL-8.0", "8.4.7"));
        assert!(Kind::of("MySQL-8.4/other").is_err());
        assert!(Kind::of("PostgreSQL-17.2").is_err());
        for (kind, old, new, other) in [
            (Kind::Mysql, "8.0.44", "8.0.46", "9.0.0"),
            (Kind::Mysql, "8.4.7", "8.4.13", "8.8.2"),
            (Kind::Mariadb, "11.4.9", "11.4.14", "11.8.10"),
            (Kind::Postgres, "17.7", "17.12", "18.7"),
            (Kind::Postgres, "9.6.10", "9.6.24", "10.23"),
            (Kind::Mongo, "8.0.17", "8.0.38", "8.2.12"),
            (Kind::PocketBase, "0.36.1", "0.36.9", "1.0.0"),
            (Kind::PocketBase, "0.36.1", "0.42.3", "0.43.0-rc.1"),
            (Kind::PocketBase, "1.2.1", "1.2.9", "1.3.0"),
        ] {
            assert!(is_upgrade(kind, old, new));
            assert!(!is_upgrade(kind, old, old));
            assert!(!is_upgrade(kind, new, old));
            assert!(!is_upgrade(kind, old, other));
        }
    }

    #[test]
    fn only_pocketbase_zero_series_changes_require_confirmation() {
        assert!(requires_confirmation(Kind::PocketBase, "0.36.1", "0.42.3"));
        assert!(!requires_confirmation(Kind::PocketBase, "0.42.2", "0.42.3"));
        assert!(!requires_confirmation(Kind::PocketBase, "0.42.3", "0.36.1"));
        assert!(!requires_confirmation(Kind::Postgres, "17.7", "17.8"));
    }

    #[test]
    fn mongodb_feed_selects_only_stable_community_windows_zips_on_the_same_series() {
        let entry = |version: &str, edition: &str, development: bool, url: String| {
            serde_json::json!({
                "version": version,
                "development_release": development,
                "downloads": [{"target": "windows", "arch": "x86_64", "edition": edition,
                    "archive": {"url": url, "sha256": "a".repeat(64)}}]
            })
        };
        let url = |version: &str| {
            format!("https://fastdl.mongodb.org/windows/mongodb-windows-x86_64-{version}.zip")
        };
        let feed = serde_json::json!({"versions": [
            entry("9.0.8", "base", false, url("9.0.8")),
            entry("8.2.12", "base", false, url("8.2.12")),
            entry("8.0.50", "base", true, url("8.0.50")),
            entry("8.0.49", "enterprise", false, url("8.0.49")),
            entry("8.0.48", "base", false, "https://example.test/mongodb-windows-x86_64-8.0.48.zip".into()),
            entry("8.0.38", "base", false, url("8.0.38")),
            entry("8.0.20", "base", false, url("8.0.20")),
        ]});
        let selected = mongodb(&feed, &build("8.0.17")).unwrap().unwrap();
        assert_eq!(selected.version, "8.0.38");
        assert_eq!(selected.url, url("8.0.38"));
        assert_eq!(selected.checksum, "a".repeat(64));
        assert!(mongodb(&feed, &build("8.0.38")).unwrap().is_none());
    }

    #[test]
    fn mysql_catalog_uses_only_the_exact_windows_zip_row_and_its_digest() {
        let html = r#"
          <tr><td>(mysql-9.0.1-winx64.zip)</td><td><code class="md5">bad</code></td></tr>
          <tr><td>(mysql-8.4.12-winx64-debug-test.zip)</td><td><code class="md5">bad</code></td></tr>
          <tr><td>(mysql-8.4.13-winx64.zip)</td><td><code class="md5">0123456789abcdef0123456789abcdef</code></td></tr>
          <tr><td>(mysql-8.4.12-winx64.zip)</td><td><code class="md5">00000000000000000000000000000000</code></td></tr>
        "#;
        let current = mysql_catalog(html, &build("8.4.7"), "8.4", false).unwrap().unwrap();
        assert_eq!(current.version, "8.4.13");
        assert_eq!(current.checksum, "md5-0123456789abcdef0123456789abcdef");
        assert!(current.url.ends_with("/MySQL-8.4/mysql-8.4.13-winx64.zip"));
        assert!(mysql_catalog(html, &build("8.4.13"), "8.4", false).unwrap().is_none());
    }

    #[test]
    fn mysql_security_updates_rank_above_their_three_part_release() {
        for (old, new) in [
            ("8.4.13", "8.4.13.1"),
            ("8.4.13.1", "8.4.13.2"),
            ("8.4.13.2", "8.4.14"),
            ("8.4.13.1", "8.4.14.0"),
        ] {
            assert!(is_upgrade(Kind::Mysql, old, new), "{old} -> {new}");
            assert!(!is_upgrade(Kind::Mysql, new, old), "{new} -> {old}");
        }
        for (old, new) in [("8.4.13.1", "8.4.13.1"), ("8.0.13.1", "8.4.13")] {
            assert!(!is_upgrade(Kind::Mysql, old, new), "{old} -> {new}");
        }
        assert!(matches_module(Kind::Mysql, "MySQL-8.4", "8.4.13.1"));
        assert_eq!(binary_version(Kind::Mysql, "8.4.13.1"), "8.4.13");
        assert_eq!(binary_version(Kind::Mysql, "8.4.13"), "8.4.13");
        assert_eq!(binary_version(Kind::Mariadb, "11.4.13.1"), "11.4.13.1");
        assert!(security_update("8.4.13", "8.4.13.1"));
        assert!(!security_update("8.4.13.1", "8.4.13.1"));
        assert!(!security_update("8.4.12", "8.4.13.1"));
    }

    #[test]
    fn mysql_catalog_reads_the_four_part_zip_row_of_a_security_update() {
        let html = include_str!("../tests/fixtures/mysql-catalog-2026-12-16.html");
        let release = mysql_catalog(html, &build("8.4.13"), "8.4", false).unwrap().unwrap();
        assert_eq!(release.version, "8.4.13.1");
        assert_eq!(release.checksum, "md5-d05e97a33b1bb0f49d88f09447bc3f9c");
        assert_eq!(release.url, "https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.13.1-winx64.zip");
        assert!(mysql_catalog(html, &build("8.4.13.1"), "8.4", false).unwrap().is_none());
        assert!(mysql_catalog(html, &build("8.4.7"), "8.4", false).is_ok());
        assert!(mysql_catalog(html, &build("8.0.44"), "8.0", false).is_err());
    }

    #[test]
    fn mysql_catalog_orders_mixed_three_and_four_part_rows_by_version() {
        let html = r#"
          <tr><td>(mysql-8.4.13-winx64.zip)</td><td><code class="md5">00000000000000000000000000000001</code></td></tr>
          <tr><td>(mysql-8.4.13.1-winx64.zip)</td><td><code class="md5">00000000000000000000000000000002</code></td></tr>
          <tr><td>(mysql-8.4.14-winx64.zip)</td><td><code class="md5">00000000000000000000000000000003</code></td></tr>
          <tr><td>(mysql-8.4.14.2-winx64.zip)</td><td><code class="md5">00000000000000000000000000000004</code></td></tr>
          <tr><td>(mysql-8.5.1-winx64.zip)</td><td><code class="md5">00000000000000000000000000000005</code></td></tr>
        "#;
        for (installed, expected) in [
            ("8.4.7", "8.4.14.2"),
            ("8.4.13", "8.4.14.2"),
            ("8.4.13.1", "8.4.14.2"),
            ("8.4.14", "8.4.14.2"),
            ("8.4.14.2", ""),
            ("8.4.15", ""),
        ] {
            let release = mysql_catalog(html, &build(installed), "8.4", false).unwrap();
            assert_eq!(release.as_ref().map_or("", |r| r.version.as_str()), expected, "{installed}");
        }
        assert_eq!(mysql_catalog(html, &build("8.5.0"), "8.5", false).unwrap().unwrap().version, "8.5.1");
    }

    #[test]
    fn mariadb_full_series_list_selects_the_newer_windows_zip_of_the_installed_series() {
        let entry = |release: &str, files: serde_json::Value| serde_json::json!({"release_id": release, "files": files});
        let archive = |release: &str| serde_json::json!({"file_name": format!("mariadb-{release}-winx64.zip"), "checksum": {"sha256sum": "a".repeat(64)}});
        let json = serde_json::json!({"releases": {
            "10.4.0": entry("10.4.0", serde_json::json!([])),
            "10.4.34": entry("10.4.34", serde_json::json!([archive("10.4.33"), archive("10.4.34"),
                {"file_name": "mariadb-10.4.34-winx64.zip.sha256sum"}])),
            "10.4.33": entry("10.4.33", serde_json::json!([archive("10.4.33")])),
            "10.6.28": entry("10.6.28", serde_json::json!([archive("10.6.28")])),
            "10.4.35": entry("other", serde_json::json!([archive("10.4.35")])),
        }});
        let release = mariadb_release(&json, &build("10.4.33")).unwrap().unwrap();
        assert_eq!(release.version, "10.4.34");
        assert_eq!(release.checksum, "a".repeat(64));
        assert_eq!(
            release.url,
            "https://mirror.mariadb.org/mariadb-10.4.34/winx64-packages/mariadb-10.4.34-winx64.zip"
        );
        assert!(mariadb_release(&json, &build("10.4.34")).unwrap().is_none());
        assert!(mariadb_release(&json, &build("10.4.35")).unwrap().is_none());
    }

    #[test]
    fn only_mirror_urls_of_mariadb_releases_move_to_the_archive() {
        let mirror = "https://mirror.mariadb.org/mariadb-10.4.34/winx64-packages/mariadb-10.4.34-winx64.zip";
        let archived = archive_url(Kind::Mariadb, &reqwest::Url::parse(mirror).unwrap()).unwrap();
        assert_eq!(
            archived.as_str(),
            "https://archive.mariadb.org/mariadb-10.4.34/winx64-packages/mariadb-10.4.34-winx64.zip"
        );
        assert!(archive_url(Kind::Mariadb, &archived).is_none());
        for kind in [Kind::Postgres, Kind::Mongo, Kind::Mysql, Kind::Php] {
            assert!(archive_url(kind, &reqwest::Url::parse(mirror).unwrap()).is_none());
        }
    }

    #[test]
    #[ignore = "Requires HTTPS access and downloads a MariaDB ZIP that the mirrors no longer carry"]
    fn archived_mariadb_release_downloads_with_its_rest_api_digest() {
        let release = mariadb(&build("10.5.28"), true).unwrap().unwrap();
        assert_eq!(release.version, "10.5.29");
        assert!(archive_url(Kind::Mariadb, &reqwest::Url::parse(&release.url).unwrap()).is_some());
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let target =
            std::env::temp_dir().join(format!("osp-mariadb-archive-{}-{nonce}.zip", std::process::id()));
        download(Kind::Mariadb, &release, &target, |_, _| {}).unwrap();
        assert!(fs::metadata(&target).unwrap().len() > 1_000_000);
        fs::remove_file(target).unwrap();
    }

    #[test]
    fn edb_catalog_only_selects_newer_windows_x64_rows_in_the_same_major() {
        let html = r#"
          Binaries from installer<span>Version <!-- -->18.7</span>
          <a href="https://example.test/18"><img alt="Windows x86-64"></a>
          Binaries from installer<span>Version <!-- -->17.12</span>
          <a href="https://example.test/17-linux"><img alt="Linux x86-64"></a>
          <a href="https://example.test/17-windows"><img alt="Windows x86-64"></a>
          Binaries from installer<span>Version <!-- -->17.1</span>
          <a href="https://example.test/17-old"><img alt="Windows x86-64"></a>
        "#;
        assert_eq!(
            postgres_links(html, &build("17.7")),
            [("17.12", "https://example.test/17-windows".into())]
        );
    }

    #[test]
    #[ignore = "Requires HTTPS access to the official database catalogs"]
    fn official_database_catalogs_resolve_compatible_windows_archives() {
        for (kind, source, old) in [
            (Kind::Mariadb, MARIADB, "11.4.9"),
            (Kind::Mariadb, MARIADB, "10.4.33"),
            (Kind::Postgres, POSTGRES, "17.7"),
            (Kind::Mysql, MYSQL, "8.4.7"),
            (Kind::Mysql, MYSQL, "8.0.44"),
            (Kind::Mysql, MYSQL, "5.7.43"),
        ] {
            let url = update_sources::source_url(source).unwrap();
            let release = official(kind, &url, &build(old), true)
                .unwrap()
                .unwrap_or_else(|e| panic!("{old}: {e:?}"))
                .unwrap();
            assert!(is_upgrade(kind, old, &release.version));
            eprintln!("{kind:?} {old} -> {} from {}", release.version, release.url);
        }
    }

    #[test]
    #[ignore = "Requires HTTPS access to the official MongoDB catalog"]
    fn official_mongodb_feed_resolves_windows_archive() {
        let url = update_sources::source_url(MONGODB).unwrap();
        let old = build("8.0.17");
        let selected = official(Kind::Mongo, &url, &old, true).unwrap().unwrap().unwrap();
        assert!(is_upgrade(Kind::Mongo, &old.version, &selected.version));
        let file = selected.url.rsplit('/').next().unwrap();
        let body = metadata(&format!("{}.sha256", selected.url), true).unwrap();
        let sum = sources::checksum(std::str::from_utf8(&body).unwrap(), file, true).unwrap();
        assert_eq!(sum, selected.checksum);
        eprintln!("MongoDB {} -> {} from {}", old.version, selected.version, selected.url);
    }

    #[test]
    #[ignore = "Requires HTTPS access to the current PocketBase release catalog"]
    fn official_pocketbase_source_resolves_upgrades_across_zero_series() {
        let mut catalog = Catalog::new(true);
        for version in ["0.36.1", "0.42.2"] {
            let old = build(version);
            let selected = catalog.select("PocketBase", &old, Path::new(".")).unwrap().unwrap();
            assert!(is_upgrade(Kind::PocketBase, &old.version, &selected.version));
            assert_eq!(reqwest::Url::parse(&selected.url).unwrap().host_str(), Some("ganigeorgiev.com"));
            if version == "0.36.1" {
                assert!(requires_confirmation(Kind::PocketBase, &old.version, &selected.version));
                assert!(php::version(&selected.version).unwrap() >= (0, 42, 3));
            }
            assert!(selected.url.ends_with(&format!("pocketbase_{}_windows_amd64.zip", selected.version)));
            assert_eq!(selected.checksum.len(), 64);
            eprintln!("PocketBase {} -> {} from {}", old.version, selected.version, selected.url);
        }
    }
}
