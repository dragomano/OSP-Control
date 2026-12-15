//! Portable preferences. Read before every edit to retain hand-written TOML and unknown keys.

use crate::error::CommandError;
use serde::Serialize;
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::Manager;
use toml_edit::{Array, DocumentMut, Item, Table, value};

type Values = BTreeMap<String, String>;
const MENU_KEY: &str = "ospanel.menuTree";
const TAG_KEY: &str = "ospanel.projectTags";
const MAX_TAGS: usize = 12;
const MAX_TAG_LENGTH: usize = 32;
fn valid_tag_color(name: &str, color: &str) -> bool {
    !name.trim().is_empty()
        && name.chars().count() <= MAX_TAG_LENGTH
        && !name.chars().any(char::is_control)
        && color.len() == 7
        && color.starts_with('#')
        && color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
}
const FIELDS: &[(&str, &str, &str, &str)] = &[
    ("ospanel.lang", "interface", "language", "string"),
    ("ospanel.theme", "interface", "theme", "string"),
    ("ospanel.windowBackdrop", "interface", "window_backdrop", "string"),
    ("ospanel.colorTheme", "interface", "color_theme", "string"),
    ("ospanel.accent", "interface", "accent", "string"),
    ("ospanel.font", "interface", "font", "string"),
    ("ospanel.codeFont", "interface", "code_font", "string"),
    ("ospanel.scale", "interface", "scale", "integer"),
    ("ospanel.sidebar", "interface", "sidebar_collapsed", "bool"),
    ("ospanel.notify", "behavior", "notifications", "bool"),
    ("ospanel.githubStarDismissed", "behavior", "github_star_dismissed", "bool"),
    ("ospanel.autostartProjects", "behavior", "autostart_projects", "bool"),
    ("ospanel.autostartPanel", "behavior", "autostart_panel", "bool"),
    ("ospanel.closeToTray", "behavior", "close_to_tray", "bool"),
    ("ospanel.checkAppUpdates", "updates", "application", "bool"),
    ("ospanel.checkServiceUpdates", "updates", "modules", "bool"),
    ("ospanel.windowWidth", "window", "width", "integer"),
    ("ospanel.windowHeight", "window", "height", "integer"),
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    pub values: Values,
    pub migration_needed: bool,
}

pub(crate) struct SettingsStore {
    path: PathBuf,
    legacy: Option<PathBuf>,
    lock: Mutex<()>,
}

fn invalid() -> CommandError {
    CommandError::new("err.settingsInvalid")
}
fn array(strings: &[String]) -> Item {
    let mut result = Array::new();
    for s in strings {
        result.push(s);
    }
    value(result)
}
fn put(parent: &mut Item, key: &str, mut next: Item) {
    // Keep the value's leading whitespace and trailing comment when replacing it.
    if let (Some(old), Some(new)) = (parent.get(key).and_then(Item::as_value), next.as_value_mut()) {
        *new.decor_mut() = old.decor().clone();
    }
    parent[key] = next;
}
fn section(doc: &mut DocumentMut, name: &str) -> Result<(), CommandError> {
    if doc.get(name).is_none() {
        doc[name] = Item::Table(Table::new());
    }
    if !doc[name].is_table() {
        return Err(invalid());
    }
    Ok(())
}
fn remove_empty_project_sections(doc: &mut DocumentMut) -> Result<bool, CommandError> {
    let Some(projects) = doc.get_mut("projects") else {
        return Ok(false);
    };
    let projects = projects.as_table_mut().ok_or_else(invalid)?;
    let empty = projects
        .iter()
        .filter_map(|(domain, item)| {
            item.as_table().filter(|table| table.is_empty()).map(|_| domain.to_owned())
        })
        .collect::<Vec<_>>();
    let mut changed = !empty.is_empty();
    for domain in empty {
        projects.remove(&domain);
    }
    if projects.is_empty() {
        doc.remove("projects");
        changed = true;
    }
    Ok(changed)
}
fn strings(item: &Item) -> Result<Vec<String>, CommandError> {
    item.as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|v| v.as_str().map(str::to_owned).ok_or_else(invalid))
        .collect()
}
fn valid_dimension(v: &str, minimum: i64, maximum: i64) -> bool {
    v.parse::<i64>().is_ok_and(|n| (minimum..=maximum).contains(&n))
}
fn valid_scalar(key: &str, v: &str) -> bool {
    match key {
        "ospanel.lang" => crate::paths::is_valid_lang(v),
        "ospanel.theme" => ["system", "dark", "light"].contains(&v),
        "ospanel.windowBackdrop" => ["solid", "mica", "acrylic"].contains(&v),
        "ospanel.colorTheme" => {
            !v.is_empty()
                && v.len() <= 64
                && v.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        }
        "ospanel.accent" => ["orange", "blue", "green", "purple", "red", "pink"].contains(&v),
        "ospanel.font" => ["dm-sans", "segoe", "arial", "tahoma", "verdana", "consolas"].contains(&v),
        "ospanel.codeFont" => crate::code_fonts::valid_family_name(v),
        "ospanel.scale" => v.parse::<i64>().is_ok_and(|n| (80..=130).contains(&n)),
        "ospanel.windowWidth" => valid_dimension(v, 980, 100_000),
        "ospanel.windowHeight" => valid_dimension(v, 680, 100_000),
        _ => ["0", "1"].contains(&v),
    }
}
fn set_value(doc: &mut DocumentMut, key: &str, text: &str) -> Result<(), CommandError> {
    if let Some((_, group, field, kind)) = FIELDS.iter().find(|(k, ..)| *k == key) {
        if !valid_scalar(key, text) {
            return Err(invalid());
        }
        section(doc, group)?;
        let next = match *kind {
            "integer" => value(text.parse::<i64>().map_err(|_| invalid())?),
            "bool" => value(text == "1"),
            _ => value(text),
        };
        put(&mut doc[group], field, next);
    } else if key == "ospanel.path" {
        if text.trim().is_empty() || text.chars().any(char::is_control) {
            return Err(invalid());
        }
        section(doc, "panel")?;
        put(&mut doc["panel"], "path", value(text));
    } else if key == crate::update_sources::KEY {
        let sources = crate::update_sources::parse(Some(text))?;
        section(doc, "update_sources")?;
        for (family, urls) in sources {
            put(&mut doc["update_sources"], &family, array(&urls));
        }
    } else if key == crate::backups::EXCLUSIONS_KEY {
        let folders: Vec<String> = serde_json::from_str(text).map_err(|_| invalid())?;
        crate::backups::validate_exclusions(&folders)?;
        section(doc, "backups")?;
        put(&mut doc["backups"], "excluded_folders", array(&folders));
    } else if key == crate::node_package_manager::HIDDEN_KEY {
        let managers: Vec<String> = serde_json::from_str(text).map_err(|_| invalid())?;
        if !crate::node_package_manager::valid_hidden(&managers) {
            return Err(invalid());
        }
        section(doc, "node")?;
        put(&mut doc["node"], "hidden_package_managers", array(&managers));
    } else if key == MENU_KEY {
        let collapsed: Vec<String> = serde_json::from_str(text).map_err(|_| invalid())?;
        section(doc, "menu")?;
        put(&mut doc["menu"], "collapsed_categories", array(&collapsed));
    } else if key == TAG_KEY {
        let parsed: serde_json::Value = serde_json::from_str(text).map_err(|_| invalid())?;
        if parsed["version"] != 1 {
            return Err(invalid());
        }
        let projects = parsed["projects"].as_object().ok_or_else(invalid)?;
        section(doc, "projects")?;
        let existing = doc["projects"]
            .as_table()
            .ok_or_else(invalid)?
            .iter()
            .map(|(domain, _)| domain.to_owned())
            .collect::<Vec<_>>();
        for domain in existing {
            if !projects.contains_key(&domain) {
                doc["projects"][&domain].as_table_mut().ok_or_else(invalid)?.remove("tags");
            }
        }
        let mut used_tags = std::collections::BTreeSet::new();
        for (domain, tags) in projects {
            if domain.is_empty() || domain.len() > 253 || domain.chars().any(char::is_control) {
                return Err(invalid());
            }
            let tags = tags
                .as_array()
                .ok_or_else(invalid)?
                .iter()
                .map(|v| v.as_str().map(str::to_owned).ok_or_else(invalid))
                .collect::<Result<Vec<_>, _>>()?;
            if tags.len() > MAX_TAGS
                || tags.iter().any(|t| {
                    t.is_empty() || t.chars().count() > MAX_TAG_LENGTH || t.chars().any(char::is_control)
                })
            {
                return Err(invalid());
            }
            if tags.is_empty() {
                if let Some(project) = doc["projects"].get_mut(domain) {
                    project.as_table_mut().ok_or_else(invalid)?.remove("tags");
                }
                continue;
            }
            if doc["projects"].get(domain).is_none() {
                doc["projects"][domain] = Item::Table(Table::new());
            }
            used_tags.extend(tags.iter().map(|tag| tag.to_lowercase()));
            put(&mut doc["projects"][domain], "tags", array(&tags));
        }
        remove_empty_project_sections(doc)?;
        // Tag-only edits retain colors for tags that are still in use.
        if let Some(colors) = parsed.get("colors") {
            let colors = colors.as_object().ok_or_else(invalid)?;
            section(doc, "project_tag_colors")?;
            let existing = doc["project_tag_colors"]
                .as_table()
                .ok_or_else(invalid)?
                .iter()
                .map(|(name, _)| name.to_owned())
                .collect::<Vec<_>>();
            for name in existing {
                if !colors.contains_key(&name) {
                    doc["project_tag_colors"].as_table_mut().ok_or_else(invalid)?.remove(&name);
                }
            }
            for (name, color) in colors {
                let color = color.as_str().ok_or_else(invalid)?;
                if !valid_tag_color(name, color) {
                    return Err(invalid());
                }
                put(&mut doc["project_tag_colors"], name, value(color));
            }
        }
        if let Some(palette) = doc.get_mut("project_tag_colors") {
            let palette = palette.as_table_mut().ok_or_else(invalid)?;
            palette.retain(|name, _| used_tags.contains(&name.to_lowercase()));
            if palette.is_empty() {
                doc.remove("project_tag_colors");
            }
        }
    } else {
        return Err(invalid());
    }
    Ok(())
}

fn values(doc: &DocumentMut) -> Result<Values, CommandError> {
    if doc.get("schema_version").is_some_and(|v| v.as_integer() != Some(1)) {
        return Err(invalid());
    }
    let mut result = Values::new();
    for (key, group, field, kind) in FIELDS {
        if let Some(parent) = doc.get(group) {
            if !parent.is_table() {
                return Err(invalid());
            }
            if let Some(item) = parent.get(field) {
                let text = match *kind {
                    "integer" => item.as_integer().ok_or_else(invalid)?.to_string(),
                    "bool" => if item.as_bool().ok_or_else(invalid)? { "1" } else { "0" }.into(),
                    _ => item.as_str().ok_or_else(invalid)?.into(),
                };
                if !valid_scalar(key, &text) {
                    return Err(invalid());
                }
                result.insert((*key).into(), text);
            }
        }
    }
    if let Some(panel) = doc.get("panel") {
        if !panel.is_table() {
            return Err(invalid());
        }
        if let Some(item) = panel.get("path") {
            let path = item.as_str().ok_or_else(invalid)?;
            if path.trim().is_empty() || path.chars().any(char::is_control) {
                return Err(invalid());
            }
            result.insert("ospanel.path".into(), path.into());
        }
    }
    if let Some(sources) = doc.get("update_sources") {
        if !sources.is_table() {
            return Err(invalid());
        }
        let mut saved = BTreeMap::new();
        for family in crate::update_sources::FAMILIES {
            if let Some(item) = sources.get(family) {
                saved.insert(family, strings(item)?);
            }
        }
        let text = serde_json::to_string(&saved).map_err(|_| invalid())?;
        let sources = crate::update_sources::parse(Some(&text))?;
        result.insert(
            crate::update_sources::KEY.into(),
            serde_json::to_string(&sources).map_err(|_| invalid())?,
        );
    }
    if let Some(backups) = doc.get("backups") {
        if !backups.is_table() {
            return Err(invalid());
        }
        if let Some(item) = backups.get("excluded_folders") {
            let folders = strings(item)?;
            crate::backups::validate_exclusions(&folders)?;
            result.insert(
                crate::backups::EXCLUSIONS_KEY.into(),
                serde_json::to_string(&folders).map_err(|_| invalid())?,
            );
        }
    }
    if let Some(item) = doc.get("node").and_then(|node| node.get("hidden_package_managers")) {
        let managers = strings(item)?;
        if !crate::node_package_manager::valid_hidden(&managers) {
            return Err(invalid());
        }
        result.insert(
            crate::node_package_manager::HIDDEN_KEY.into(),
            serde_json::to_string(&managers).map_err(|_| invalid())?,
        );
    }
    if let Some(menu) = doc.get("menu") {
        if !menu.is_table() {
            return Err(invalid());
        }
        if let Some(collapsed) = menu.get("collapsed_categories") {
            result
                .insert(MENU_KEY.into(), serde_json::to_string(&strings(collapsed)?).map_err(|_| invalid())?);
        }
    }
    let mut colors = BTreeMap::new();
    if let Some(palette) = doc.get("project_tag_colors") {
        for (name, item) in palette.as_table().ok_or_else(invalid)?.iter() {
            let color = item.as_str().ok_or_else(invalid)?;
            if !valid_tag_color(name, color) {
                return Err(invalid());
            }
            colors.insert(name, color);
        }
    }
    let mut tags = BTreeMap::new();
    if let Some(projects) = doc.get("projects") {
        for (domain, project) in projects.as_table().ok_or_else(invalid)?.iter() {
            if !project.is_table() {
                return Err(invalid());
            }
            if let Some(list) = project.get("tags") {
                let list = strings(list)?;
                if list.len() > MAX_TAGS
                    || list.iter().any(|t| {
                        t.is_empty() || t.chars().count() > MAX_TAG_LENGTH || t.chars().any(char::is_control)
                    })
                {
                    return Err(invalid());
                }
                tags.insert(domain, list);
            }
        }
    }
    if doc.get("projects").is_some() || doc.get("project_tag_colors").is_some() {
        result.insert(
            TAG_KEY.into(),
            serde_json::json!({"version":1,"projects":tags,"colors":colors}).to_string(),
        );
    }
    Ok(result)
}

impl SettingsStore {
    pub fn for_app(app: &tauri::AppHandle) -> Result<Self, CommandError> {
        let exe = std::env::current_exe()?;
        let path = exe.parent().ok_or_else(invalid)?.join("settings.toml");
        let legacy = app.path().app_config_dir().ok().map(|dir| dir.join("settings.json"));
        Ok(Self { path, legacy, lock: Mutex::new(()) })
    }
    fn read(&self) -> Result<Option<DocumentMut>, CommandError> {
        let text = match fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if text.len() > 8 * 1024 * 1024 {
            return Err(invalid());
        }
        let doc = text.parse::<DocumentMut>().map_err(|_| invalid())?;
        values(&doc)?;
        Ok(Some(doc))
    }
    fn legacy_values(&self) -> Result<Values, CommandError> {
        let Some(path) = &self.legacy else {
            return Ok(Values::new());
        };
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Values::new()),
            Err(e) => return Err(e.into()),
        };
        let legacy: serde_json::Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
        let mut result = Values::new();
        if let Some(v) = legacy["close_to_tray"].as_bool() {
            result.insert("ospanel.closeToTray".into(), if v { "1" } else { "0" }.into());
        }
        if let Some(v) = legacy["lang"].as_str().filter(|v| crate::paths::is_valid_lang(v)) {
            result.insert("ospanel.lang".into(), v.into());
        }
        Ok(result)
    }
    pub fn load(&self) -> Result<Snapshot, CommandError> {
        let _guard = self.lock.lock().map_err(|_| invalid())?;
        let mut doc = self.read().map_err(|e| self.error(e))?;
        if let Some(document) = doc.as_mut() {
            if remove_empty_project_sections(document)? {
                // Best effort: a read-only file must not prevent the app from loading.
                let _ = self.write(&document.to_string());
            }
        }
        Ok(Snapshot {
            values: match &doc {
                Some(doc) => values(doc)?,
                None => self.legacy_values().map_err(|e| self.error(e))?,
            },
            migration_needed: doc.is_none(),
        })
    }
    fn error(&self, e: CommandError) -> CommandError {
        CommandError::new(if e.code == "err.settingsInvalid" {
            "err.settingsInvalid"
        } else {
            "err.settingsSaveFailed"
        })
        .with("path", self.path.display().to_string())
    }
    pub fn save(&self, updates: Values, migration: bool) -> Result<Snapshot, CommandError> {
        let _guard = self.lock.lock().map_err(|_| invalid())?;
        let existing = self.read().map_err(|e| self.error(e))?;
        if migration && existing.is_some() {
            return Ok(Snapshot { values: values(&existing.unwrap())?, migration_needed: false });
        }
        let before = existing.as_ref().map(ToString::to_string);
        let mut doc = existing.unwrap_or_default();
        let mut updates = updates;
        if migration {
            for (key, value) in self.legacy_values().map_err(|e| self.error(e))? {
                updates.entry(key).or_insert(value);
            }
        }
        for (key, text) in updates {
            if values(&doc)?.get(&key) == Some(&text) {
                continue;
            }
            if migration {
                let mut candidate = doc.clone();
                if set_value(&mut candidate, &key, &text).is_ok() {
                    doc = candidate;
                }
            } else {
                set_value(&mut doc, &key, &text).map_err(|e| self.error(e))?;
            }
        }
        let snapshot = values(&doc).map_err(|e| self.error(e))?;
        if before.as_deref() != Some(&doc.to_string()) && (before.is_some() || !snapshot.is_empty()) {
            if doc.get("schema_version").is_none() {
                doc["schema_version"] = value(1);
            }
            self.write(&doc.to_string()).map_err(|e| self.error(e))?;
            if migration {
                if let Some(path) = &self.legacy {
                    if path.exists() {
                        let _ = fs::rename(path, path.with_extension("json.migrated"));
                    }
                }
            }
        }
        Ok(Snapshot { values: snapshot, migration_needed: false })
    }
    // Persists the window's inner size (in logical pixels) so a manual resize can
    // be restored on the next launch. Both keys are validated like any other
    // setting before being written.
    pub(crate) fn save_window_size(&self, width: f64, height: f64) -> Result<(), CommandError> {
        let updates = [
            ("ospanel.windowWidth".into(), format!("{}", width.round() as i64)),
            ("ospanel.windowHeight".into(), format!("{}", height.round() as i64)),
        ]
        .into();
        self.save(updates, false).map(|_| ())
    }
    fn write(&self, text: &str) -> Result<(), CommandError> {
        // A unique, exclusively created sibling prevents partial writes and stale-temp collisions.
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| invalid())?
            .as_nanos();
        let temporary = self.path.with_extension(format!("toml.{}.{}.tmp", std::process::id(), nonce));
        let backup_temp = temporary.with_extension("bak.tmp");
        let result = (|| {
            let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
            drop(f);
            if self.path.exists() {
                let mut original = fs::File::open(&self.path)?;
                let mut backup = fs::OpenOptions::new().write(true).create_new(true).open(&backup_temp)?;
                std::io::copy(&mut original, &mut backup)?;
                backup.sync_all()?;
                drop(backup);
                replace(&backup_temp, &self.path.with_extension("toml.bak"))?;
            }
            replace(&temporary, &self.path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
            let _ = fs::remove_file(backup_temp);
        }
        result
    }
}

fn replace(source: &Path, target: &Path) -> Result<(), CommandError> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            Win32::Storage::FileSystem::{MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW},
            core::PCWSTR,
        };
        let a: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let b: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            MoveFileExW(
                PCWSTR(a.as_ptr()),
                PCWSTR(b.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(|_| CommandError::new("err.settingsSaveFailed"))?;
        }
    }
    #[cfg(not(windows))]
    fs::rename(source, target)?;
    Ok(())
}

#[tauri::command]
pub fn load_settings(store: tauri::State<'_, SettingsStore>) -> Result<Snapshot, CommandError> {
    store.load()
}
#[tauri::command]
pub fn save_settings(
    store: tauri::State<'_, SettingsStore>,
    updates: Values,
) -> Result<Snapshot, CommandError> {
    store.save(updates, false)
}
#[tauri::command]
pub fn migrate_settings(
    store: tauri::State<'_, SettingsStore>,
    legacy: Values,
) -> Result<Snapshot, CommandError> {
    store.save(legacy, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {
        root: PathBuf,
        store: SettingsStore,
    }
    impl Fixture {
        fn new() -> Self {
            let nonce =
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let root = std::env::temp_dir().join(format!("osp-settings-{}-{nonce}", std::process::id()));
            fs::create_dir_all(&root).unwrap();
            let store = SettingsStore {
                path: root.join("settings.toml"),
                legacy: Some(root.join("settings.json")),
                lock: Mutex::new(()),
            };
            Self { root, store }
        }
        fn save(&self, key: &str, text: &str) -> Snapshot {
            self.store.save([(key.into(), text.into())].into(), false).unwrap()
        }
        fn text(&self) -> String {
            fs::read_to_string(&self.store.path).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    #[test]
    fn backup_exclusions_round_trip_and_keep_explicit_empty() {
        let f = Fixture::new();
        assert_eq!(crate::backups::saved_exclusions(&f.store).unwrap(), ["node_modules", "vendor"]);
        f.save(crate::backups::EXCLUSIONS_KEY, r#"[".git","test/xxx","yyyy/blablabla"]"#);
        assert!(f.text().contains(r#"excluded_folders = [".git", "test/xxx", "yyyy/blablabla"]"#));
        assert_eq!(
            crate::backups::saved_exclusions(&f.store).unwrap(),
            [".git", "test/xxx", "yyyy/blablabla"]
        );
        f.save(crate::backups::EXCLUSIONS_KEY, "[]");
        assert!(crate::backups::saved_exclusions(&f.store).unwrap().is_empty());
        assert_eq!(f.store.load().unwrap().values[crate::backups::EXCLUSIONS_KEY], "[]");
        let before = f.text();
        for text in [
            "null",
            "[1]",
            r#"["../cache"]"#,
            r#"["cache/./logs"]"#,
            r#"["/cache"]"#,
            r#"["C:/cache"]"#,
            r#"["cache//logs"]"#,
            r#"["cache/"]"#,
            r#"["cache/NUL"]"#,
            r#"["cache","CACHE"]"#,
            r#"["test/xxx","TEST/XXX"]"#,
        ] {
            assert!(
                f.store.save([(crate::backups::EXCLUSIONS_KEY.into(), text.into())].into(), false).is_err()
            );
            assert_eq!(f.text(), before);
        }
    }

    #[test]
    fn color_theme_round_trips_and_rejects_unsafe_ids() {
        let f = Fixture::new();
        for id in ["default", "custom", "night", "my-palette-2"] {
            f.save("ospanel.colorTheme", id);
            assert_eq!(f.store.load().unwrap().values["ospanel.colorTheme"], id);
        }
        for id in ["", "../night", "night\n", "Night", "theme with spaces"] {
            assert!(f.store.save([("ospanel.colorTheme".into(), id.into())].into(), false).is_err());
        }
    }

    #[test]
    fn code_font_round_trips_independently_of_the_interface_font() {
        let f = Fixture::new();
        f.save("ospanel.font", "segoe");
        for family in ["Intel One Mono", "Example Mono", ""] {
            f.save("ospanel.codeFont", family);
            let values = f.store.load().unwrap().values;
            assert_eq!(values["ospanel.codeFont"], family);
            assert_eq!(values["ospanel.font"], "segoe");
        }
        assert!(f.store.save([("ospanel.codeFont".into(), "broken\nname".into())].into(), false).is_err());
    }

    #[test]
    fn window_backdrop_round_trips_as_an_interface_setting() {
        let f = Fixture::new();
        f.save("ospanel.theme", "dark");
        for backdrop in ["acrylic", "mica", "solid"] {
            f.save("ospanel.windowBackdrop", backdrop);
            let values = f.store.load().unwrap().values;
            assert_eq!(values["ospanel.windowBackdrop"], backdrop);
            assert_eq!(values["ospanel.theme"], "dark");
        }
        let invalid = [("ospanel.windowBackdrop".into(), "blur".into())].into();
        assert!(f.store.save(invalid, false).is_err());
    }

    #[test]
    fn fresh_launch_and_empty_migration_do_not_create_files() {
        let f = Fixture::new();
        assert!(f.store.load().unwrap().values.is_empty());
        f.store.save(Values::new(), true).unwrap();
        assert_eq!(fs::read_dir(&f.root).unwrap().count(), 0);
        f.save("ospanel.theme", "dark");
        assert_eq!(f.store.load().unwrap().values["ospanel.theme"], "dark");
        assert_eq!(f.text().parse::<DocumentMut>().unwrap()["schema_version"].as_integer(), Some(1));
    }
    #[test]
    fn persists_ordered_source_lists_without_overwriting_other_settings_or_comments() {
        let f = Fixture::new();
        fs::write(&f.store.path, "[update_sources]\n# Keep priority\nphp = ['https://old.example/'] # custom\nunknown = 'keep'\n[interface]\ntheme = 'dark'\n").unwrap();
        let text = r#"{"php":["https://second.example/","https://first.example/"],"apache":[]}"#;
        let snapshot = f.save(crate::update_sources::KEY, text);
        let sources =
            crate::update_sources::parse(Some(&snapshot.values[crate::update_sources::KEY])).unwrap();
        assert_eq!(sources["php"], ["https://second.example/", "https://first.example/"]);
        assert!(sources["apache"].is_empty());
        assert!(f.text().contains("# custom"));
        assert!(f.text().contains("unknown = 'keep'"));
        assert_eq!(snapshot.values["ospanel.theme"], "dark");
    }
    #[test]
    fn preserves_comments_unknown_keys_and_unmodified_formatting() {
        let f = Fixture::new();
        let before = "# User preferences\nschema_version = 1\n\n[interface]\ntheme   = 'dark' # favourite\nfont = 'segoe'\n\n[custom]\nanswer = 42 # leave this\n";
        fs::write(&f.store.path, before).unwrap();
        f.save("ospanel.theme", "dark");
        assert_eq!(f.text(), before);
        assert!(!f.store.path.with_extension("toml.bak").exists());
        f.save("ospanel.theme", "light");
        assert!(f.text().contains("# User preferences"));
        assert!(f.text().contains("# favourite"));
        assert!(f.text().contains("font = 'segoe'"));
        assert!(f.text().contains("answer = 42 # leave this"));
        assert_eq!(fs::read_to_string(f.store.path.with_extension("toml.bak")).unwrap(), before);
    }
    #[test]
    fn invalid_and_future_files_are_never_overwritten() {
        let f = Fixture::new();
        for raw in [
            "[broken",
            "schema_version = 2",
            "[interface]\nscale = 'big'",
            "[behavior]\nclose_to_tray = 1",
            "[panel]\npath = 1",
            "[menu]\ncollapsed_categories = 'x'",
            "[projects]\nadminer = 1",
        ] {
            fs::write(&f.store.path, raw).unwrap();
            assert_eq!(f.store.load().unwrap_err().code, "err.settingsInvalid");
            assert!(f.store.save([("ospanel.theme".into(), "dark".into())].into(), false).is_err());
            assert_eq!(f.text(), raw);
        }
    }
    #[test]
    fn migration_merges_native_and_webview_data_once() {
        let f = Fixture::new();
        fs::write(f.store.legacy.as_ref().unwrap(), r#"{"lang":"ru","close_to_tray":true}"#).unwrap();
        assert_eq!(f.store.load().unwrap().values["ospanel.closeToTray"], "1");
        let tags = r#"{"version":1,"projects":{"api.test":["Laravel","Клиент"]}}"#;
        let old = [
            ("ospanel.lang", "en"),
            ("ospanel.theme", "light"),
            ("ospanel.path", r"X:\TestPanel"),
            ("ospanel.projectTags", tags),
            ("ospanel.menuTree", r#"["Development"]"#),
            ("ospanel.demoMenu", "ignored"),
        ]
        .map(|(k, v)| (k.into(), v.into()))
        .into();
        let snapshot = f.store.save(old, true).unwrap();
        assert_eq!(snapshot.values["ospanel.lang"], "en");
        assert_eq!(snapshot.values["ospanel.closeToTray"], "1");
        assert_eq!(snapshot.values["ospanel.path"], r"X:\TestPanel");
        assert!(snapshot.values["ospanel.projectTags"].contains("Laravel"));
        assert_eq!(snapshot.values["ospanel.menuTree"], r#"["Development"]"#);
        assert!(!snapshot.values.contains_key("ospanel.demoMenu"));
        assert!(!f.store.legacy.as_ref().unwrap().exists());
        assert!(f.root.join("settings.json.migrated").exists());
        let text = f.text();
        assert!(text.contains("[panel]"));
        assert!(text.contains("[menu]"));
        assert!(text.contains("[projects."));
        assert!(!text.contains("[installations"));
        let before = f.text();
        f.store.save([("ospanel.lang".into(), "es".into())].into(), true).unwrap();
        assert_eq!(f.text(), before);
    }
    #[test]
    fn tag_colors_survive_save_response_reload_and_unrelated_edits() {
        let f = Fixture::new();
        let metadata = serde_json::json!({
            "version": 1, "projects": {"shop.test": ["Client", "Mixed"]},
            "colors": {"client": "#12a4ce", "mixed": "#Ab19EF"}
        });
        let snapshot = f.save(TAG_KEY, &metadata.to_string());
        assert_eq!(serde_json::from_str::<serde_json::Value>(&snapshot.values[TAG_KEY]).unwrap(), metadata);
        f.save("ospanel.theme", "light");
        let reopened = SettingsStore { path: f.store.path.clone(), legacy: None, lock: Mutex::new(()) };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&reopened.load().unwrap().values[TAG_KEY]).unwrap(),
            metadata
        );
        let cleared = serde_json::json!({"version": 1, "projects": {}, "colors": {}});
        let snapshot = f.save(TAG_KEY, &cleared.to_string());
        assert!(!snapshot.values.contains_key(TAG_KEY));
        assert!(!f.text().contains("[projects"));
        assert!(!reopened.load().unwrap().values.contains_key(TAG_KEY));
    }

    #[test]
    fn tag_colors_validate_hex_values_and_preserve_colors_during_tag_edits() {
        let f = Fixture::new();
        f.save(
            TAG_KEY,
            r##"{"version":1,"projects":{"shop.test":["Client"]},"colors":{"client":"#12a4ce"}}"##,
        );
        f.save(TAG_KEY, r#"{"version":1,"projects":{"shop.test":["Client"]}}"#);
        let saved: serde_json::Value =
            serde_json::from_str(&f.store.load().unwrap().values[TAG_KEY]).unwrap();
        assert_eq!(saved["colors"]["client"], "#12a4ce");
        let before = f.text();
        for colors in [
            serde_json::json!({"client": "invalid"}),
            serde_json::json!({"client": "blue"}),
            serde_json::json!({"client": "green"}),
            serde_json::json!({"client": "orange"}),
            serde_json::json!({"client": "purple"}),
            serde_json::json!({"client": "pink"}),
            serde_json::json!({"client": "gray"}),
            serde_json::json!({"client": "#abc"}),
            serde_json::json!({"client": "#12345g"}),
            serde_json::json!({"": "blue"}),
            serde_json::json!([]),
        ] {
            let metadata = serde_json::json!({"version":1,"projects":{},"colors":colors});
            assert!(f.store.save([(TAG_KEY.into(), metadata.to_string())].into(), false).is_err());
            assert_eq!(f.text(), before);
        }
    }

    #[test]
    fn unused_tag_colors_are_removed_only_after_the_last_reference() {
        for include_colors in [false, true] {
            let f = Fixture::new();
            fs::write(&f.store.path, "schema_version=1\n[projects.'shop.test']\ntags=['Client']\nnote='Keep'\n[projects.'api.test']\ntags=['CLIENT']\n[project_tag_colors]\nclient='#12a4ce'\nunused='#cc4488'\n").unwrap();
            let mut metadata = serde_json::json!({"version":1,"projects":{"api.test":["CLIENT"]}});
            if include_colors {
                metadata["colors"] = serde_json::json!({"client":"#12a4ce","unused":"#cc4488"});
            }
            let snapshot = f.save(TAG_KEY, &metadata.to_string());
            let saved: serde_json::Value = serde_json::from_str(&snapshot.values[TAG_KEY]).unwrap();
            assert_eq!(saved["colors"], serde_json::json!({"client":"#12a4ce"}));
            assert!(!f.text().contains("unused"));
            metadata["projects"] = serde_json::json!({});
            let snapshot = f.save(TAG_KEY, &metadata.to_string());
            let saved: serde_json::Value = serde_json::from_str(&snapshot.values[TAG_KEY]).unwrap();
            assert_eq!(saved["colors"], serde_json::json!({}));
            assert!(!f.text().contains("project_tag_colors"));
            assert!(f.text().contains("note='Keep'"));
            assert_eq!(f.store.load().unwrap().values[TAG_KEY], snapshot.values[TAG_KEY]);
        }
    }

    #[test]
    fn empty_project_sections_are_removed_after_tags() {
        let f = Fixture::new();
        fs::write(
            &f.store.path,
            "schema_version=1\n[projects.'shop.test']\ntags=['Old']\n\n[projects.'api.test']\n\n[projects.'keep.test']\ntags=['Old']\nnote='Keep'\n",
        )
        .unwrap();
        f.save(TAG_KEY, r#"{"version":1,"projects":{"keep.test":["New"]}}"#);
        assert!(!f.text().contains("[projects.'shop.test']"));
        assert!(!f.text().contains("[projects.'api.test']"));
        assert!(f.text().contains("[projects.'keep.test']"));
        assert!(f.text().contains("tags=[\"New\"]"));
        assert!(f.text().contains("note='Keep'"));
    }

    #[test]
    fn empty_projects_table_is_removed_when_no_project_settings_remain() {
        let f = Fixture::new();
        fs::write(&f.store.path, "schema_version=1\n[projects.'shop.test']\ntags=['Old']\n").unwrap();
        let snapshot = f.save(TAG_KEY, r#"{"version":1,"projects":{}}"#);
        assert!(!snapshot.values.contains_key(TAG_KEY));
        assert!(!f.text().contains("[projects"));
        assert!(!f.store.load().unwrap().values.contains_key(TAG_KEY));
    }

    #[test]
    fn empty_tag_lists_do_not_keep_empty_project_sections() {
        let f = Fixture::new();
        fs::write(&f.store.path, "schema_version=1\n[projects.'shop.test']\ntags=['Old']\n").unwrap();
        let snapshot = f.save(TAG_KEY, r#"{"version":1,"projects":{"shop.test":[]}}"#);
        assert!(!snapshot.values.contains_key(TAG_KEY));
        assert!(!f.text().contains("[projects"));
    }

    #[test]
    fn loading_settings_removes_empty_project_sections() {
        let f = Fixture::new();
        fs::write(
            &f.store.path,
            "schema_version=1\n[projects.'empty.test']\n\n[projects.'keep.test']\ntags=['Old']\nnote='Keep'\n",
        )
        .unwrap();
        let snapshot = f.store.load().unwrap();
        assert!(snapshot.values["ospanel.projectTags"].contains("Old"));
        assert!(!f.text().contains("[projects.'empty.test']"));
        assert!(f.text().contains("[projects.'keep.test']"));
        assert!(f.text().contains("note='Keep'"));
    }

    #[test]
    fn path_change_keeps_project_tags() {
        let f = Fixture::new();
        f.save("ospanel.path", r"X:\TestPanel");
        f.save("ospanel.projectTags", r#"{"version":1,"projects":{"shop.test":["Клиент"]}}"#);
        let snapshot = f.save("ospanel.path", r"E:\MovedPanel");
        assert_eq!(snapshot.values["ospanel.path"], r"E:\MovedPanel");
        assert!(snapshot.values["ospanel.projectTags"].contains("Клиент"));
    }
    #[test]
    fn panel_autostart_persists_as_bool() {
        let f = Fixture::new();
        f.save("ospanel.autostartPanel", "1");
        let snapshot = f.store.load().unwrap();
        assert_eq!(snapshot.values["ospanel.autostartPanel"], "1");
        assert!(f.text().contains("autostart_panel = true"));
    }

    #[test]
    fn github_star_dismissal_persists_alongside_notification_preferences() {
        let f = Fixture::new();
        let initial = f.save("ospanel.notify", "1");
        assert!(!initial.values.contains_key("ospanel.githubStarDismissed"));
        f.save("ospanel.githubStarDismissed", "1");
        let snapshot = f.store.load().unwrap();
        assert_eq!(snapshot.values["ospanel.githubStarDismissed"], "1");
        assert_eq!(snapshot.values["ospanel.notify"], "1");
        assert!(f.text().contains("github_star_dismissed = true"));
    }

    #[test]
    fn menu_preferences_and_panel_path_use_their_own_sections() {
        let f = Fixture::new();
        fs::write(&f.store.path, "schema_version=1\n# Hand written\n[custom]\nanswer = 42\n").unwrap();
        f.save("ospanel.menuTree", r#"["Development","Tools"]"#);
        assert_eq!(f.store.load().unwrap().values["ospanel.menuTree"], r#"["Development","Tools"]"#);
        let text = f.text();
        assert!(text.contains("[menu]"));
        assert!(text.contains("collapsed_categories"));
        assert!(text.contains("# Hand written"));
        assert!(text.contains("answer = 42"));
        assert!(!text.contains("[panel]"));
        assert!(!text.contains("[projects"));
        f.save("ospanel.path", r"X:\TestPanel");
        assert_eq!(f.store.load().unwrap().values["ospanel.path"], r"X:\TestPanel");
        assert!(f.text().contains("[panel]"));
        assert!(!f.text().contains("[installations"));
    }
    #[test]
    fn tag_update_retains_project_notes_and_unrelated_metadata() {
        let f = Fixture::new();
        fs::write(&f.store.path, "schema_version=1\n[panel]\npath='X:\\TestPanel'\n[projects.'shop.test']\n# important\ntags=['Old'] # tags comment\nnote='Keep'\n").unwrap();
        f.save("ospanel.projectTags", r#"{"version":1,"projects":{"shop.test":["New"]}}"#);
        assert!(f.text().contains("# important"));
        assert!(f.text().contains("# tags comment"));
        assert!(f.text().contains("note='Keep'"));
        f.save("ospanel.projectTags", r#"{"version":1,"projects":{}}"#);
        assert!(f.text().contains("note='Keep'"));
    }
    #[test]
    fn failed_backup_or_invalid_update_leaves_original_intact() {
        let f = Fixture::new();
        f.save("ospanel.theme", "dark");
        let before = f.text();
        fs::create_dir(f.store.path.with_extension("toml.bak")).unwrap();
        assert!(f.store.save([("ospanel.theme".into(), "light".into())].into(), false).is_err());
        assert!(f.store.save([("ospanel.theme".into(), "unknown".into())].into(), false).is_err());
        assert_eq!(f.text(), before);
        assert_eq!(fs::read_dir(&f.root).unwrap().count(), 2);
    }
    #[test]
    fn concurrent_saves_are_serialized_and_reread_manual_changes() {
        let f = Fixture::new();
        std::thread::scope(|s| {
            s.spawn(|| {
                f.save("ospanel.theme", "light");
            });
            s.spawn(|| {
                f.save("ospanel.lang", "uk");
            });
        });
        let mut text = f.text();
        text.push_str("\n[manual]\nanswer = 42\n");
        fs::write(&f.store.path, text).unwrap();
        f.save("ospanel.scale", "110");
        let snapshot = f.store.load().unwrap();
        assert_eq!(snapshot.values["ospanel.lang"], "uk");
        assert_eq!(snapshot.values["ospanel.theme"], "light");
        assert!(f.text().contains("answer = 42"));
    }

    #[test]
    fn replacing_settings_and_backup_does_not_modify_external_hard_links() {
        let f = Fixture::new();
        let external = f.root.join("external.toml");
        fs::write(&external, "schema_version=1\n[interface]\ntheme='dark'\n").unwrap();
        fs::hard_link(&external, &f.store.path).unwrap();
        fs::hard_link(&external, f.store.path.with_extension("toml.bak")).unwrap();
        let before = fs::read_to_string(&external).unwrap();
        f.save("ospanel.theme", "light");
        f.save("ospanel.scale", "110");
        assert_eq!(fs::read_to_string(&external).unwrap(), before);
    }

    #[test]
    fn window_size_is_persisted_validated_and_read_back() {
        let f = Fixture::new();
        f.store.save_window_size(1440.0, 900.0).unwrap();
        let snapshot = f.store.load().unwrap();
        assert_eq!(snapshot.values["ospanel.windowWidth"], "1440");
        assert_eq!(snapshot.values["ospanel.windowHeight"], "900");
        assert!(f.text().contains("[window]"));
        // A width below the minimum is rejected and the file is left untouched.
        let before = f.text();
        assert!(f.store.save([("ospanel.windowWidth".into(), "10".into())].into(), false).is_err());
        assert_eq!(f.text(), before);
    }
}
