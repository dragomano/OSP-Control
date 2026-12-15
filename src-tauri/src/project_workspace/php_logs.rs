//! PHP error logs declared by the domain's document root and its subdirectories.

use super::{
    application_path, base, child, configured_directory, is_public_directory, name, php_files, php_roots,
    read, sections_at,
};
use crate::error::CommandError;
use serde::Serialize;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

pub(crate) const SOURCE_PREFIX: &str = "project-php/";

pub(crate) struct ProjectLogSource {
    pub(crate) name: String,
    pub(crate) label: String,
    pub(crate) path: String,
    pub(crate) origin: PhpLogOrigin,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct PhpLogOrigin {
    pub(crate) domain: String,
    pub(crate) folder: String,
    pub(crate) files: Vec<String>,
}

fn error_log_value(ini: &str) -> Option<&str> {
    let value = ini.trim_start_matches('\u{feff}').lines().rev().find_map(|line| {
        let (key, value) = line.split_once('=')?;
        (key.trim() == "error_log").then(|| value.trim())
    })?;
    if let Some(quoted) = value.strip_prefix('"') {
        let (path, rest) = quoted.split_once('"')?;
        let rest = rest.trim_start();
        (rest.is_empty() || rest.starts_with(';')).then_some(path)
    } else {
        Some(value.split(';').next()?.trim_end())
    }
}

fn normal_component(part: &str) -> bool {
    !matches!(part, "" | "." | "..")
        && !part.contains(['\\', '/', ':', '|', '"'])
        && !part.chars().any(char::is_control)
}

fn log_target(dir: &Path, ini: &Path) -> Option<PathBuf> {
    let ini = read(ini).ok()??;
    let value = error_log_value(&ini)?.replace('\\', "/");
    // Relative PHP log paths depend on the request's working directory.
    if !Path::new(&value).is_absolute() || value.contains("${") || value.chars().any(char::is_control) {
        return None;
    }
    let log = configured_directory(dir, dir, &value)?;
    (is_public_directory(dir, &log)
        && log.is_file()
        && log.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("log")))
    .then_some(log)
}

fn targets(dir: &Path, web: &Path) -> BTreeMap<String, Vec<String>> {
    let mut targets: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (ini, log) in php_files(dir, web).into_iter().filter_map(|ini| {
        if !ini.split('/').all(normal_component) {
            return None;
        }
        let log = log_target(dir, &application_path(dir, &ini).ok()?)?;
        let relative = log.strip_prefix(dir).ok()?.to_str()?.replace('\\', "/");
        relative.split('/').all(normal_component).then_some((ini, relative))
    }) {
        targets.entry(log).or_default().push(ini);
    }
    targets
}

fn log_source(folder: &str, domain: &str, log: &str, files: &[String]) -> ProjectLogSource {
    ProjectLogSource {
        name: format!("{SOURCE_PREFIX}{folder}/{domain}/{}|{log}", files[0]),
        label: format!("{domain} {log}"),
        path: format!("home/{folder}/{log}"),
        origin: PhpLogOrigin { domain: domain.into(), folder: folder.into(), files: files.to_vec() },
    }
}

pub(crate) fn sources(root: &Path) -> Vec<ProjectLogSource> {
    let mut sources = Vec::new();
    let Ok(home) = child(root, "home") else { return sources };
    let Ok(entries) = fs::read_dir(&home) else { return sources };
    for entry in entries.flatten() {
        let folder = entry.file_name();
        let Some(folder) = folder.to_str().filter(|folder| normal_component(folder)) else { continue };
        let Ok(dir) = child(&home, folder) else { continue };
        if !dir.is_dir() {
            continue;
        }
        let Ok(sections) = sections_at(&dir) else { continue };
        let fallback = if sections.is_empty() {
            let Ok(domain) = name(folder) else { continue };
            domain
        } else {
            String::new()
        };
        let mut by_root = BTreeMap::new();
        for (domain, web) in php_roots(root, &dir, &fallback, &sections) {
            let logs = by_root.entry(web.clone()).or_insert_with(|| targets(&dir, &web));
            sources.extend(logs.iter().map(|(log, files)| log_source(folder, &domain, log, files)));
        }
    }
    sources
}

fn configured_log(root: &Path, dir: &Path, domain: &str, ini: &str) -> Option<PathBuf> {
    if ini.rsplit('/').next() != Some(".user.ini") || !ini.split('/').all(normal_component) {
        return None;
    }
    let roots = php_roots(root, dir, domain, &sections_at(dir).ok()?);
    let path = application_path(dir, ini).ok()?;
    if !path.starts_with(roots.get(domain)?) || !is_public_directory(dir, &path) {
        return None;
    }
    log_target(dir, &path)
}

pub(crate) fn source_for_file(
    root: &Path,
    domain: &str,
    base_dir: &str,
    ini: &str,
) -> Result<Option<ProjectLogSource>, CommandError> {
    let domain = name(domain)?;
    let dir = base(root, &domain, base_dir)?;
    Ok((|| {
        let folder = dir.file_name()?.to_str().filter(|folder| normal_component(folder))?;
        let log = configured_log(root, &dir, &domain, ini)?;
        let relative = log.strip_prefix(&dir).ok()?.to_str()?.replace('\\', "/");
        if !relative.split('/').all(normal_component) {
            return None;
        }
        Some(log_source(folder, &domain, &relative, &[ini.into()]))
    })())
}

pub(crate) fn resolve(root: &Path, source: &str) -> Option<PathBuf> {
    let mut source = source.strip_prefix(SOURCE_PREFIX)?.splitn(3, '/');
    let folder = source.next().filter(|folder| normal_component(folder))?;
    let domain = source.next()?;
    let (ini, log) = source.next()?.split_once('|')?;
    let dir = child(&child(root, "home").ok()?, folder).ok()?;
    let dir = base(root, domain, dir.to_str()?).ok()?;
    // Recheck the declaration and destination in case either changed after listing the source.
    let target = configured_log(root, &dir, domain, ini)?;
    (target.strip_prefix(&dir).ok()?.to_str()?.replace('\\', "/") == log).then_some(target)
}
