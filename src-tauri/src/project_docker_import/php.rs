use std::{collections::BTreeSet, fs, io::Read, path::Path};

use semver_php::Semver;
use serde_json::Value;

use crate::{offline::read_module_metadata, php_releases, project_workspace::child};

#[derive(Default)]
pub(super) struct Requirements {
    required: BTreeSet<String>,
    conflicting: BTreeSet<String>,
}

impl Requirements {
    pub(super) fn read<'a>(directories: impl IntoIterator<Item = &'a Path>) -> Self {
        let mut result = Self::default();
        for dir in directories {
            let Some(manifest) = read_json(dir, "composer.json") else { continue };
            result.add_package(&manifest);
            Self::add_constraint(&mut result.required, &manifest, "require-dev");
            if let Some(lock) = read_json(dir, "composer.lock") {
                for key in ["packages", "packages-dev"] {
                    for package in lock[key].as_array().into_iter().flatten() {
                        result.add_package(package);
                    }
                }
            }
        }
        result
    }

    fn add_package(&mut self, package: &Value) {
        Self::add_constraint(&mut self.required, package, "require");
        if let Some(constraint) = package["conflict"]["php"].as_str() {
            self.conflicting.insert(constraint.into());
        }
    }

    fn add_constraint(required: &mut BTreeSet<String>, package: &Value, group: &str) {
        if let Some(constraint) = package[group]["php"].as_str().filter(|value| *value != "*") {
            required.insert(constraint.into());
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.required.is_empty() && self.conflicting.is_empty()
    }

    pub(super) fn accepts(&self, root: &Path, module: &str) -> bool {
        if self.is_empty() {
            return true;
        }
        installed_version(root, module).is_some_and(|version| {
            self.required
                .iter()
                .all(|constraint| Semver::satisfies(&version, constraint).is_ok_and(|matches| matches))
                && self
                    .conflicting
                    .iter()
                    .all(|constraint| Semver::satisfies(&version, constraint).is_ok_and(|matches| !matches))
        })
    }
}

fn read_json(dir: &Path, name: &str) -> Option<Value> {
    const LIMIT: u64 = 8 * 1024 * 1024;
    let path = child(dir, name).ok()?;
    if !path.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path).ok()?.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > LIMIT {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?.trim_start_matches('\u{feff}');
    serde_json::from_str(text).ok()
}

fn installed_version(root: &Path, name: &str) -> Option<String> {
    let dir = child(&child(root, "modules").ok()?, name).ok()?;
    read_module_metadata(&dir)
        .and_then(|metadata| metadata.version)
        .filter(|version| php_releases::package_version(version).is_some())
        .or_else(|| {
            if !child(&dir, "php.exe").ok()?.is_file() {
                return None;
            }
            php_releases::identify(&dir).ok().map(|build| build.version)
        })
}
