//! Locating the installation, path/URL validation and small fs+time helpers shared by commands.

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::error::{CommandError, spawn_failed};

// Detection only: prefer the conventional location when several installations exist.
fn candidate_paths() -> Vec<PathBuf> {
    let mut paths = vec![
        PathBuf::from(r"C:\OSPanel"),
        PathBuf::from(r"C:\OSPanel6"),
        PathBuf::from(r"D:\OSPanel"),
        PathBuf::from(r"D:\OSPanel6"),
    ];
    if let Ok(program_data) = std::env::var("PROGRAMDATA") {
        paths.push(PathBuf::from(program_data).join("OSPanel"));
    }
    paths
}

pub(crate) fn is_installation(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(root) = fs::canonicalize(path) else { return false };
    fs::canonicalize(root.join("bin/osp.bat")).is_ok_and(|cli| cli.starts_with(&root) && cli.is_file())
}

fn resolve_from(
    custom_path: Option<&str>,
    candidates: impl FnOnce() -> Vec<PathBuf>,
) -> Result<PathBuf, CommandError> {
    if let Some(path) = custom_path {
        let path = PathBuf::from(path);
        return is_installation(&path)
            .then_some(path)
            .ok_or_else(|| CommandError::new("err.invalidOsPanelPath"));
    }
    candidates()
        .into_iter()
        .find(|path| is_installation(path))
        .ok_or_else(|| CommandError::new("err.ospanelNotFound"))
}

pub(crate) fn resolve_installation(custom_path: Option<&str>) -> Result<PathBuf, CommandError> {
    resolve_from(custom_path, candidate_paths)
}

#[tauri::command]
pub async fn validate_ospanel_path(custom_path: String) -> Result<(), CommandError> {
    resolve_installation(Some(&custom_path)).map(|_| ())
}

pub(crate) fn now_iso() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| format!("unix:{}", duration.as_secs()))
        .unwrap_or_else(|_| "unknown".into())
}

pub(crate) fn within_installation(canonical: &Path, custom_path: Option<&str>) -> bool {
    resolve_installation(custom_path)
        .ok()
        .and_then(|root| fs::canonicalize(root).ok())
        .is_some_and(|root| canonical.starts_with(root))
}

// Construct a child command without opening a console window on Windows.
// Callers remain responsible for validating the program and its arguments.
pub(crate) fn hidden_command<S: AsRef<OsStr>>(program: S) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

// Keep canonical paths for filesystem checks. External CLIs may interpret verbatim paths as relative.
pub(crate) fn external_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let mut components = path.components();
        let prefix = match components.next() {
            Some(Component::Prefix(prefix)) => prefix.kind(),
            _ => return path.to_path_buf(),
        };
        let mut result = match prefix {
            Prefix::VerbatimDisk(drive) => PathBuf::from(format!("{}:\\", drive as char)),
            Prefix::VerbatimUNC(server, share) => {
                let mut path = PathBuf::from(r"\\");
                path.push(server);
                path.push(share);
                path
            }
            _ => return path.to_path_buf(),
        };
        for component in components {
            if component != Component::RootDir {
                result.push(component.as_os_str());
            }
        }
        result
    }
    #[cfg(not(windows))]
    path.to_path_buf()
}

pub(crate) fn explorer_open(target: &Path) -> Result<(), CommandError> {
    Command::new("explorer").arg(target).spawn().map_err(spawn_failed)?;
    Ok(())
}

pub(crate) fn is_valid_lang(code: &str) -> bool {
    (2..=8).contains(&code.len())
        && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && code.chars().any(|c| c.is_ascii_alphabetic())
}

pub(crate) fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub(crate) fn modified_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(crate) fn dir_stats(path: &Path) -> (u64, u64) {
    let mut size = 0;
    let mut files = 0;

    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            let child = entry.path();
            if child.is_dir() {
                let (s, f) = dir_stats(&child);
                size += s;
                files += f;
            } else if let Ok(meta) = entry.metadata() {
                size += meta.len();
                files += 1;
            }
        }
    }

    (size, files)
}

pub(crate) fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<u64> {
    fs::create_dir_all(dst)?;

    let mut copied = 0;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copied += copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to)?;
            copied += 1;
        }
    }

    Ok(copied)
}

// A single path component (a module directory in modules/, a project folder in home/):
// ASCII letters/digits, hyphen, underscore, dot; no ".." and no leading dot, so the path
// cannot "escape". The limits differ: module names are short, domains may be longer.
fn is_safe_component(value: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&value.len())
        && !value.starts_with('.')
        && !value.contains("..")
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

pub(crate) fn is_valid_module_name(name: &str) -> bool {
    is_safe_component(name, 100)
}

// A domain is a directory name in home/: ASCII letters, digits, dot, hyphen, underscore only.
pub(crate) fn is_valid_domain(domain: &str) -> bool {
    is_safe_component(domain, 255)
}

// Canonical project identity for API names, new directories and domain-based commands.
pub(crate) fn normalize_project_domain(input: &str) -> Result<String, CommandError> {
    let input = input.trim();
    let invalid = || CommandError::new("err.invalidDomain");
    if input.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || (c.is_ascii() && !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | '.'))
    }) {
        return Err(invalid());
    }
    // UTS #46 validates existing A-labels too, so malformed punycode cannot reach disk.
    let domain = idna::domain_to_ascii(input).map_err(|_| invalid())?;
    if !is_valid_domain(&domain)
        || domain.len() > 253
        || !domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && label.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
        })
        || [
            "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
            "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
        ]
        .contains(&domain.split('.').next().unwrap_or_default())
    {
        return Err(invalid());
    }
    Ok(domain)
}

#[cfg(test)]
pub(crate) fn write_test_cli(root: &Path) {
    fs::create_dir_all(root.join("bin")).unwrap();
    fs::write(root.join("bin/osp.bat"), b"@rem Test installation\r\n").unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(windows)]
    fn external_program_paths_preserve_drive_unc_and_unicode_names_without_verbatim_prefixes() {
        for (source, expected) in [
            (r"\\?\D:\Panel Folder\modules\Nginx", r"D:\Panel Folder\modules\Nginx"),
            (r"\\?\UNC\server\share\Panel Folder\Apache", r"\\server\share\Panel Folder\Apache"),
            (r"D:\Panel Folder\modules\Caddy", r"D:\Panel Folder\modules\Caddy"),
        ] {
            assert_eq!(external_path(Path::new(source)), PathBuf::from(expected));
        }
        let name = format!("Panel {}", char::from_u32(0x0416).unwrap());
        assert_eq!(
            external_path(Path::new(&format!(r"\\?\D:\{name}"))),
            PathBuf::from(format!(r"D:\{name}"))
        );
    }

    #[test]
    fn the_conventional_location_is_the_default_candidate() {
        assert_eq!(candidate_paths().first(), Some(&PathBuf::from(r"C:\OSPanel")));
    }

    #[test]
    fn detection_skips_partial_installations_and_never_replaces_a_custom_path() {
        let temp = tempfile::tempdir().unwrap();
        let selected = temp.path().join("selected");
        let other = temp.path().join("other");
        write_test_cli(&other);
        let candidates = || vec![selected.clone(), other.clone()];
        let custom = selected.to_str();
        assert_eq!(resolve_from(None, candidates).unwrap(), other);
        assert_eq!(resolve_from(custom, candidates).unwrap_err().code, "err.invalidOsPanelPath");

        fs::create_dir_all(selected.join("home")).unwrap();
        fs::create_dir_all(selected.join("modules")).unwrap();
        fs::create_dir_all(selected.join("bin/osp.bat")).unwrap();
        assert_eq!(resolve_from(None, candidates).unwrap(), other);
        assert_eq!(resolve_from(custom, candidates).unwrap_err().code, "err.invalidOsPanelPath");
        assert_eq!(resolve_from(None, Vec::new).unwrap_err().code, "err.ospanelNotFound");
    }

    #[cfg(windows)]
    #[test]
    fn a_bin_junction_into_another_installation_is_not_a_valid_marker() {
        let temp = tempfile::tempdir().unwrap();
        let selected = temp.path().join("selected");
        let other = temp.path().join("other");
        fs::create_dir(&selected).unwrap();
        write_test_cli(&other);
        let link = selected.join("bin");
        let output = hidden_command("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(other.join("bin"))
            .output()
            .unwrap();
        assert!(output.status.success());
        assert!(!is_installation(&selected));
        fs::remove_dir(link).unwrap();
    }

    #[test]
    fn only_the_selected_installation_allows_file_access() {
        let temp = tempfile::tempdir().unwrap();
        let selected = temp.path().join("selected");
        let other = temp.path().join("other");
        write_test_cli(&selected);
        write_test_cli(&other);
        let custom = selected.to_str();
        assert_eq!(resolve_from(custom, || vec![other.clone()]).unwrap(), selected);
        let file = fs::canonicalize(selected.join("bin/osp.bat")).unwrap();
        assert!(within_installation(&file, custom));
        assert!(!within_installation(&fs::canonicalize(&other).unwrap(), custom));

        fs::remove_file(file).unwrap();
        assert!(!within_installation(&fs::canonicalize(&selected).unwrap(), custom));
        assert_eq!(crate::backups::backups_root(custom).unwrap_err().code, "err.invalidOsPanelPath");
        assert!(!selected.join("backups").exists());
    }

    #[test]
    fn domain_validation_rejects_traversal() {
        assert!(is_valid_domain("example.test"));
        assert!(is_valid_domain("my-shop.test"));
        assert!(!is_valid_domain("..\\Apache"));
        assert!(!is_valid_domain(".hidden"));
        assert!(!is_valid_domain(""));
        assert!(!is_valid_domain("сайт.лок"));
    }
}
