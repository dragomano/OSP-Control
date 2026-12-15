//! Project names can be owned by a folder, a project.ini section or a server alias.
use super::{SAVE_LOCK, child, conflict, globals, invalid, sections_at};
use crate::{
    error::CommandError,
    panel_api::{api_json, dat_field, dat_node_map, dat_string_value},
    paths::normalize_project_domain,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

fn occupied(domain: &str) -> CommandError {
    CommandError::new("err.projectExists").with("domain", domain)
}

fn expand_aliases(domain: &str, value: &str) -> Vec<String> {
    value
        .split_whitespace()
        .map(|alias| {
            let alias = alias.trim_matches(['"', '\'']).to_lowercase().replace("{host}", domain);
            let (prefix, host) = alias.strip_prefix("*.").map_or(("", alias.as_str()), |host| ("*.", host));
            match normalize_project_domain(host) {
                Ok(host) => format!("{prefix}{host}"),
                Err(_) => alias,
            }
        })
        .collect()
}

pub(super) fn aliases(domain: &str, fields: &BTreeMap<String, String>) -> Vec<String> {
    fields.get("server_aliases").map(|value| expand_aliases(domain, value)).unwrap_or_default()
}

fn matches(owner: &str, candidate: &str) -> bool {
    owner == candidate
        || owner
            .strip_prefix("*.")
            .is_some_and(|suffix| candidate.strip_suffix(suffix).is_some_and(|prefix| prefix.ends_with('.')))
}

fn defaults(root: &Path) -> String {
    globals(root)
        .and_then(|data| dat_field(dat_field(&data, "projects")?, "server_aliases").map(dat_string_value))
        .filter(|value| !value.trim().eq_ignore_ascii_case("auto"))
        .unwrap_or_else(|| "www.{host}".into())
}

// Check the saved state even while the panel is stopped or has not yet reloaded its projects.
pub(super) fn check_disk(
    home: &Path,
    except: Option<&Path>,
    candidates: &BTreeSet<String>,
) -> Result<(), CommandError> {
    let root = home.parent().ok_or_else(invalid)?;
    for candidate in candidates {
        if root.join("modules").join(candidate).exists() || root.join("addons").join(candidate).exists() {
            return Err(occupied(candidate));
        }
    }
    if !home.try_exists()? {
        return Ok(());
    }
    let defaults = defaults(root);
    let check = |owner: &str| {
        if let Some(candidate) = candidates.iter().find(|candidate| matches(owner, candidate)) {
            return Err(occupied(candidate));
        }
        Ok(())
    };
    for entry in fs::read_dir(home)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let folder = entry.file_name();
        let folder = folder.to_str().ok_or_else(invalid)?;
        let dir = child(home, folder)?;
        if except == Some(dir.as_path()) {
            continue;
        }
        let folder = normalize_project_domain(folder).ok();
        if let Some(domain) = &folder {
            check(domain)?;
        }
        let mut sections = sections_at(&dir)?;
        // A standalone project without project.ini uses the panel defaults.
        if sections.is_empty()
            && let Some(domain) = folder
        {
            sections.insert(domain, BTreeMap::new());
        }
        for (domain, fields) in sections {
            check(&domain)?;
            let value = fields
                .get("server_aliases")
                .filter(|value| !value.eq_ignore_ascii_case("auto"))
                .unwrap_or(&defaults);
            for alias in expand_aliases(&domain, value) {
                check(&alias)?;
            }
        }
    }
    Ok(())
}

fn check_registered(snapshot: &serde_json::Value, domain: &str) -> Result<(), CommandError> {
    for (name, project) in dat_node_map(snapshot).unwrap_or_default() {
        let Ok(name) = normalize_project_domain(name) else { continue };
        if name == domain
            || dat_field(project, "server_aliases").is_some_and(|value| {
                expand_aliases(&name, &dat_string_value(value)).iter().any(|alias| matches(alias, domain))
            })
        {
            return Err(occupied(domain));
        }
    }
    Ok(())
}

pub(crate) fn check_target(
    home: &Path,
    domain: &str,
    except: Option<&Path>,
) -> Result<PathBuf, CommandError> {
    let target = child(home, domain)?;
    if target.try_exists()? {
        return Err(occupied(domain));
    }
    check_disk(home, except, &BTreeSet::from([domain.into()]))?;
    Ok(target)
}

pub(crate) fn check_new_project(root: &Path, domain: &str) -> Result<(), CommandError> {
    check_target(&child(root, "home")?, domain, None)?;
    if let Some(snapshot) = api_json(root, "/getprojects") {
        check_registered(&snapshot, domain)?;
    }
    Ok(())
}

// A starter or Compose import can take time. Serialize the final check and rename
// with workspace saves, excluding only the staging tree that we are publishing.
pub(crate) fn publish(home: &Path, stage: &Path, domain: &str) -> Result<(), CommandError> {
    let _lock = SAVE_LOCK.lock().map_err(|_| conflict())?;
    let target = check_target(home, domain, Some(stage))?;
    fs::rename(stage, target)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_projects_use_inherited_aliases_unless_overridden() {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let home = root.join("home");
        let shared = home.join("shared/.osp");
        fs::create_dir_all(&shared).unwrap();
        fs::create_dir(home.join("plain.test")).unwrap();
        fs::write(
            shared.join("project.ini"),
            concat!(
                "[shop.test]\nserver_aliases = auto\n",
                "[other.test]\nserver_aliases = \"*.preview.test\" # ignored.test\n",
                "[empty.test]\nserver_aliases =\n",
            ),
        )
        .unwrap();
        let check = |name: &str| check_disk(&home, None, &BTreeSet::from([name.into()]));
        assert_eq!(check("www.shop.test").unwrap_err().code, "err.projectExists");
        fs::create_dir(root.join("system")).unwrap();
        fs::write(
            root.join("system/program.dat"),
            serde_json::json!({"_children": [
                {"key":"projects","value":{"_children":[
                    {"key":"server_aliases","value":{"_value":"web.{host}"}}
                ]}}
            ]})
            .to_string(),
        )
        .unwrap();
        for name in ["web.shop.test", "web.plain.test", "a.b.preview.test"] {
            assert_eq!(check(name).unwrap_err().params["domain"], name);
        }
        for name in [
            "www.shop.test",
            "web.other.test",
            "web.empty.test",
            "preview.test",
            "notpreview.test",
            "ignored.test",
        ] {
            check(name).unwrap();
        }
    }

    #[test]
    fn active_panel_domains_and_aliases_are_checked_even_if_absent_on_disk() {
        let snapshot = serde_json::json!({"_children":[
            {"key":"CAFÉ.test","value":{"_children":[
                {"key":"server_aliases","value":{"_value":"api.{host} LIVE.test"}}
            ]}}
        ]});
        for domain in ["xn--caf-dma.test", "api.xn--caf-dma.test", "live.test"] {
            assert_eq!(check_registered(&snapshot, domain).unwrap_err().params["domain"], domain);
        }
        check_registered(&snapshot, "other.test").unwrap();
    }
}
