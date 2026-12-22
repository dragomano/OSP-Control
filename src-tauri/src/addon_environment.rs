//! Select a system SDK without replacing the add-on's portable files.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use crate::{
    error::CommandError, offline::ini_sections, paths::external_path, update_files::replace_package_metadata,
};

const START: &str = "; OSP Control: system SDK";
const END: &str = "; OSP Control: end system SDK";
const SAVED: &str = "; OSP Control: portable: ";
pub(crate) const SYSTEM_ONLY: &str = "; OSP Control: system-only add-on\n";
pub(crate) const PANEL_CONSOLE: &str = concat!(
    "comment = ::\r\n",
    "destination = {root_dir}\\data\\cli\\env_{addon_name}.bat\r\n",
    "directory_separator = \\\r\n",
    "enabled = on\r\n",
    "encoding = UTF8\r\n",
    "source_dir = {root_dir}\\system\\templates\r\n",
);

fn section_name(line: &str) -> Option<&str> {
    Some(line.trim_start_matches('\u{feff}').trim().strip_prefix('[')?.strip_suffix(']')?.trim())
}

fn assignment(line: &str) -> Option<(&str, &str)> {
    let start = line.trim_start();
    if start.starts_with([';', '#', '[']) {
        return None;
    }
    line.split_once('=')
}

pub(crate) fn align_metadata(content: &str) -> String {
    let mut aligned = String::with_capacity(content.len());
    for raw in content.split_inclusive('\n') {
        let line = raw.trim_end_matches(['\r', '\n']);
        if let Some((key, value)) = assignment(line) {
            // OSPanel's bundled add-ons put '=' in column 26.
            aligned.push_str(&format!("{:<24} = {}", key.trim(), value.trim_start_matches([' ', '\t'])));
            aligned.push_str(&raw[line.len()..]);
        } else {
            aligned.push_str(raw);
        }
    }
    aligned
}

pub(crate) fn add_metadata_defaults(content: &str, section: &str, defaults: &str) -> String {
    let sections = ini_sections(content);
    let values = sections.iter().find(|(name, _)| name.trim().eq_ignore_ascii_case(section));
    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let mut missing = String::new();
    for line in defaults.lines() {
        if let Some((key, _)) = assignment(line)
            && values.is_none_or(|(_, values)| !values.contains_key(&key.trim().to_ascii_lowercase()))
        {
            missing.push_str(line);
            missing.push_str(newline);
        }
    }
    if missing.is_empty() {
        return content.to_owned();
    }
    let mut updated = content.to_owned();
    let mut start = 0;
    for line in content.split_inclusive('\n') {
        start += line.len();
        if section_name(line).is_some_and(|name| name.eq_ignore_ascii_case(section)) {
            if !line.ends_with('\n') {
                updated.insert_str(start, newline);
                start += newline.len();
            }
            updated.insert_str(start, &missing);
            return updated;
        }
    }
    updated.push_str(&format!("{newline}[{section}]{newline}{missing}"));
    updated
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RuntimeAddon {
    Go,
    Python,
    Rust,
}

impl RuntimeAddon {
    pub(crate) const ALL: [Self; 3] = [Self::Go, Self::Python, Self::Rust];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Go => "Go",
            Self::Python => "Python",
            Self::Rust => "Rust",
        }
    }

    pub(crate) fn available(self, root: &Path) -> bool {
        match self {
            Self::Go => crate::go_versions::configured(root),
            Self::Python => crate::python_addon::configured(root),
            Self::Rust => crate::rust_addon::configured(root),
        }
        .unwrap_or(false)
    }
}

pub(crate) fn enabled_environment(content: &str) -> Option<BTreeMap<String, String>> {
    let sections = ini_sections(content);
    let (_, main) = sections.iter().find(|(section, _)| section.eq_ignore_ascii_case("main"))?;
    if !main.get("enabled").is_some_and(|value| matches!(value.as_str(), "on" | "1")) {
        return None;
    }
    sections
        .into_iter()
        .find(|(section, _)| section.eq_ignore_ascii_case("environment"))
        .map(|(_, fields)| fields)
}

pub(crate) fn system_bin(fields: &BTreeMap<String, String>) -> Option<PathBuf> {
    let path = Path::new(fields.get("path")?.split(';').next()?);
    path_value(path).ok()?;
    fs::canonicalize(path).ok().filter(|path| path.is_dir())
}

fn invalid() -> CommandError {
    CommandError::new("err.systemRuntimeUnavailable")
}

pub(crate) fn is_system(content: &str) -> bool {
    content.lines().any(|line| line == START)
}

pub(crate) fn path_value(path: &Path) -> Result<String, CommandError> {
    let path = external_path(path);
    let value = path.to_str().filter(|value| !value.is_empty()).ok_or_else(invalid)?;
    // The panel substitutes these values into cmd.exe environment scripts.
    if !path.is_absolute() || value.chars().any(|c| c.is_control() || "\"%!^&|<>;={}[]#".contains(c)) {
        return Err(invalid());
    }
    Ok(value.into())
}

fn restore(content: &str) -> Result<String, CommandError> {
    let mut restored = String::with_capacity(content.len());
    let mut managed = false;
    for raw in content.split_inclusive('\n') {
        match raw.trim_end_matches(['\r', '\n']) {
            START if !managed => managed = true,
            END if managed => managed = false,
            START | END => return Err(invalid()),
            _ if managed => (),
            _ => restored.push_str(raw.strip_prefix(SAVED).unwrap_or(raw)),
        }
    }
    if managed {
        return Err(invalid());
    }
    Ok(restored)
}

fn with_values(content: &str, section: &str, values: &[(&str, &str)]) -> Result<String, CommandError> {
    let mut lines = content.split_inclusive('\n');
    let mut result = String::with_capacity(content.len());
    let mut found = false;
    for line in lines.by_ref() {
        result.push_str(line);
        if section_name(line).is_some_and(|name| name.eq_ignore_ascii_case(section)) {
            found = true;
            break;
        }
    }
    if !found || !result.ends_with('\n') {
        return Err(invalid());
    }
    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    result.push_str(&format!("{START}{newline}"));
    for (key, value) in values {
        let original_key = lines
            .clone()
            .take_while(|line| section_name(line).is_none())
            .filter_map(assignment)
            .map(|(key, _)| key)
            .find(|existing| existing.trim().eq_ignore_ascii_case(key));
        if let Some(original_key) = original_key {
            result.push_str(&format!("{original_key}= {value}{newline}"));
        } else {
            result.push_str(&format!("{key} = {value}{newline}"));
        }
    }
    result.push_str(&format!("{END}{newline}"));
    let mut lines = lines.peekable();
    while lines.peek().is_some_and(|line| section_name(line).is_none()) {
        let line = lines.next().unwrap();
        let replaced = !line.trim_start().starts_with([';', '#'])
            && line
                .split_once('=')
                .is_some_and(|(key, _)| values.iter().any(|(name, _)| key.trim().eq_ignore_ascii_case(name)));
        if replaced {
            result.push_str(SAVED);
        }
        result.push_str(line);
    }
    for line in lines {
        if section_name(line).is_some_and(|name| name.eq_ignore_ascii_case(section)) {
            return Err(invalid());
        }
        result.push_str(line);
    }
    Ok(result)
}

pub(crate) fn use_system(
    ini: &Path,
    fallback: &str,
    bin: &Path,
    portable_bin: &str,
    values: &[(&str, &str)],
) -> Result<(), CommandError> {
    let base = match fs::read_to_string(ini) {
        Ok(content) => restore(&content)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => fallback.into(),
        Err(error) => return Err(error.into()),
    };
    let fields = ini_sections(&base)
        .into_iter()
        .find(|(section, _)| section.eq_ignore_ascii_case("environment"))
        .map(|(_, fields)| fields)
        .ok_or_else(invalid)?;
    let path = std::iter::once(path_value(bin)?)
        .chain(
            fields
                .get("path")
                .map(String::as_str)
                .unwrap_or("%PATH%")
                .split(';')
                .filter(|part| !part.trim().eq_ignore_ascii_case(portable_bin))
                .map(str::to_owned),
        )
        .collect::<Vec<_>>()
        .join(";");
    let mut values = values.to_vec();
    values.push(("PATH", &path));
    let content = with_values(&base, "environment", &values)?;
    let content = if base.starts_with(SYSTEM_ONLY) {
        with_values(&content, "main", &[("enabled", "on")])?
    } else {
        content
    };
    replace_package_metadata(ini, &content)
}

pub(crate) fn use_portable(ini: &Path, available: bool) -> Result<(), CommandError> {
    let original = fs::read_to_string(ini)?;
    let mut restored = restore(&original)?;
    if available && let Some(portable) = restored.strip_prefix(SYSTEM_ONLY) {
        restored = portable
            .lines()
            .filter_map(assignment)
            .find(|(key, _)| key.trim().eq_ignore_ascii_case("enabled"))
            .filter(|(_, value)| value.trim() == "off")
            .map_or_else(
                || portable.to_owned(),
                |(key, value)| portable.replacen(&format!("{key}={value}"), &format!("{key}= on"), 1),
            );
    }
    if restored != original {
        replace_package_metadata(ini, &restored)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_portable_values_in_place_and_keeps_other_edits() {
        let original = concat!(
            "\u{feff}[main]\r\n",
            "enabled = off\r\n",
            "[Environment]\r\n",
            "    PATH = portable;%PATH%\r\n",
            "GOCACHE = workspace\r\n",
            "GoRoot = portable"
        );
        let active =
            with_values(original, "environment", &[("PATH", "system;%PATH%"), ("GOROOT", "system")]).unwrap();
        let active = with_values(&active, "main", &[("enabled", "on")]).unwrap();
        assert!(is_system(&active));
        let sections = ini_sections(&active);
        assert_eq!(sections[0].1["enabled"], "on");
        assert_eq!(sections[1].1["path"], "system;%PATH%");
        assert_eq!(sections[1].1["goroot"], "system");
        assert_eq!(restore(&active).unwrap(), original);
        assert_eq!(
            restore(&active.replace("GOCACHE = workspace", "GOCACHE = cache")).unwrap(),
            original.replace("GOCACHE = workspace", "GOCACHE = cache"),
        );
    }

    #[test]
    fn switches_an_aligned_system_only_addon_back_to_portable() {
        let dir = tempfile::tempdir().unwrap();
        let ini = dir.path().join("addon.ini");
        let base = align_metadata(&format!(
            "{SYSTEM_ONLY}[main]\r\nenabled = off\r\n[environment]\r\nPATH = portable;%PATH%\r\n"
        ));
        let active = with_values(&base, "main", &[("enabled", "on")]).unwrap();
        let active = with_values(&active, "environment", &[("PATH", "system;%PATH%")]).unwrap();
        assert!(active.lines().filter_map(assignment).all(|(key, _)| key.len() == 25));
        fs::write(&ini, active).unwrap();
        use_portable(&ini, true).unwrap();
        let restored = fs::read_to_string(ini).unwrap();
        assert_eq!(enabled_environment(&restored).unwrap()["path"], "portable;%PATH%");
        assert!(restored.lines().filter_map(assignment).all(|(key, _)| key.len() == 25));
    }
}
