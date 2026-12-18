//! Remove a single subdomain without deleting its shared project or database.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::{DeletedProject, Project, ProjectDeletionPreview, with_detached_directory};
use crate::error::CommandError;
use crate::paths::{external_path, normalize_project_domain};
use crate::project_workspace::{self, child, configured_directory};

#[cfg(test)]
mod tests;

struct Plan {
    parent: String,
    folder: PathBuf,
    original: String,
    updated: String,
    revision: String,
}

fn invalid() -> CommandError {
    CommandError::new("err.projectDeleteSubdomainLayout")
}

// Only explicit roots can establish ownership. An inherited value may change with panel defaults.
fn roots(base: &Path, fields: &BTreeMap<String, String>) -> Result<(PathBuf, PathBuf), CommandError> {
    let resolve = |key: &str, project: &Path| {
        fields
            .get(key)
            .filter(|s| !matches!(s.as_str(), "" | "auto"))
            .and_then(|value| configured_directory(base, project, value))
            .filter(|path| path.starts_with(base) && path != base)
            .ok_or_else(invalid)
    };
    let folder = resolve("project_root", base)?;
    let web = resolve("web_root", &folder)?;
    Ok((folder, web))
}

// The workspace parser has already checked every header, including duplicate and IDN names.
// Keep the original bytes of other sections rather than serializing the parsed maps.
fn without_section(content: &str, domain: &str) -> Result<String, CommandError> {
    let mut result = String::with_capacity(content.len());
    let body = content.trim_start_matches('\u{feff}');
    result.push_str(&content[..content.len() - body.len()]);
    let mut skip = false;
    for line in body.split_inclusive('\n') {
        if let Some(header) = line.trim_start().strip_prefix('[') {
            let (name, _) = header.split_once(']').ok_or_else(invalid)?;
            skip = normalize_project_domain(name)? == domain;
        }
        if !skip {
            result.push_str(line);
        }
    }
    Ok(result)
}

fn plan(root: &Path, domain: &str, base_dir: &str, registered: &[Project]) -> Result<Plan, CommandError> {
    let domain = normalize_project_domain(domain)?;
    let base = project_workspace::base(root, &domain, base_dir)?;
    let ini = child(&child(&base, ".osp")?, "project.ini")?;
    let original = project_workspace::read(&ini)?.ok_or_else(invalid)?;
    let mut sections = project_workspace::parse(&original)?;
    let fields = sections.remove(&domain).ok_or_else(invalid)?;
    let parent =
        sections.keys().find(|other| domain.ends_with(&format!(".{other}"))).cloned().ok_or_else(invalid)?;
    if base.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(&domain))
        || fields.get("primary_domain").is_some_and(|s| !matches!(s.as_str(), "" | "auto" | "off"))
    {
        return Err(invalid());
    }

    let (folder, web) = roots(&base, &fields)?;
    if !folder.is_dir()
        || !web.starts_with(&folder)
        || folder
            .strip_prefix(&base)
            .map_err(|_| invalid())?
            .components()
            .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
    {
        return Err(invalid());
    }
    // A different site's document root may be a child of this directory, or contain it.
    for other in sections.values() {
        let (project, web) = roots(&base, other)?;
        if [project, web].iter().any(|dir| dir.starts_with(&folder) || folder.starts_with(dir)) {
            return Err(invalid());
        }
    }
    let offline = registered.is_empty().then(|| crate::offline::scan_projects(root));
    for entry in offline.as_deref().unwrap_or(registered) {
        if entry.domain.eq_ignore_ascii_case(&domain) {
            if fs::canonicalize(&entry.path).ok().as_ref() != Some(&base) {
                return Err(invalid());
            }
        } else if let Ok(dir) = fs::canonicalize(&entry.path)
            && (dir.starts_with(&folder)
                || (dir == base && !sections.contains_key(&entry.domain.to_ascii_lowercase())))
        {
            return Err(invalid());
        }
    }

    let updated = without_section(&original, &domain)?;
    if project_workspace::parse(&updated)? != sections {
        return Err(invalid());
    }
    let mut digest = Sha256::new();
    digest.update(domain.as_bytes());
    digest.update([0]);
    digest.update(folder.as_os_str().as_encoded_bytes());
    digest.update([0]);
    digest.update(original.as_bytes());
    let revision = format!("{:x}", digest.finalize());
    Ok(Plan { parent, folder, original, updated, revision })
}

pub(super) fn preview(
    root: &Path,
    domain: &str,
    base_dir: &str,
    registered: &[Project],
) -> Result<ProjectDeletionPreview, CommandError> {
    let plan = plan(root, domain, base_dir, registered)?;
    Ok(ProjectDeletionPreview::Subdomain {
        folder: external_path(&plan.folder).to_string_lossy().into_owned(),
        revision: plan.revision,
    })
}

pub(super) fn remove(
    root: &Path,
    domain: &str,
    base_dir: &str,
    registered: &[Project],
    revision: &str,
) -> Result<DeletedProject, CommandError> {
    // The caller confirms a revision, never a path to remove. Derive the path again from disk.
    let plan = plan(root, domain, base_dir, registered)?;
    if plan.revision != revision {
        return Err(CommandError::new("err.projectDeleteSubdomainChanged"));
    }
    with_detached_directory(root, &plan.folder, &[], |_| {
        // Saving through a remaining domain keeps the editor's backup and stale-write checks.
        project_workspace::save(
            root,
            &plan.parent,
            base_dir,
            "project.ini",
            Some(&plan.original),
            &plan.updated,
        )?;
        Ok(())
    })
}
