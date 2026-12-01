//! Language dictionaries from locales/ and the embedded English fallback.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::CommandError;
use crate::paths::is_valid_lang;

pub(crate) const LOCALE_EN: &str = include_str!("../resources/locales/en.json");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocaleInfo {
    code: String,
    name: String,
}

// Extracts the language name from the dictionary content (the lang.name key).
fn locale_name_from_content(raw: &str) -> Option<String> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let value = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    let name = value.get("lang.name")?.as_str()?.trim();
    if name.is_empty() { None } else { Some(name.to_string()) }
}

// The locales folder next to the exe — the place the user edits dictionaries in.
#[cfg(not(test))]
fn locales_dir() -> Option<PathBuf> {
    Some(std::env::current_exe().ok()?.parent()?.join("locales"))
}

#[cfg(test)]
fn locales_dir() -> Option<PathBuf> {
    Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/locales"))
}

// The content of locales/<code>.json (without the BOM), if the file is readable.
fn locale_file_content_in(dir: &Path, code: &str) -> Option<String> {
    let path = crate::project_workspace::child(dir, &format!("{code}.json")).ok()?;
    let content = fs::read_to_string(path).ok()?;
    Some(content.strip_prefix('\u{feff}').unwrap_or(&content).to_string())
}

fn read_locale_in(dir: Option<&Path>, lang: &str) -> Result<Option<String>, CommandError> {
    if !is_valid_lang(lang) {
        return Err(CommandError::new("err.invalidLangCode"));
    }
    Ok(dir.and_then(|dir| locale_file_content_in(dir, lang)))
}

// A single dictionary line — needed for the tray icon labels.
fn locale_key_string_in(dir: Option<&Path>, lang: &str, key: &str) -> String {
    let lookup = |raw: &str| {
        serde_json::from_str::<serde_json::Value>(raw)
            .ok()
            .and_then(|value| value.get(key)?.as_str().map(str::to_string))
    };
    read_locale_in(dir, lang)
        .ok()
        .flatten()
        .as_deref()
        .and_then(lookup)
        .or_else(|| lookup(LOCALE_EN))
        .unwrap_or_else(|| key.to_string())
}

pub(crate) fn locale_key_string(lang: &str, key: &str) -> String {
    locale_key_string_in(locales_dir().as_deref(), lang, key)
}

#[tauri::command]
pub fn read_locale(lang: String) -> Result<Option<String>, CommandError> {
    read_locale_in(locales_dir().as_deref(), &lang)
}

fn list_locales_in(dir: Option<&Path>) -> Vec<LocaleInfo> {
    let mut list = Vec::new();
    if let Some(dir) = dir {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let file_name = entry.file_name().to_string_lossy().into_owned();
                let Some(code) = file_name.strip_suffix(".json") else { continue };
                if !is_valid_lang(code) {
                    continue;
                }
                let Some(content) = locale_file_content_in(dir, code) else { continue };
                let Some(name) = locale_name_from_content(&content) else { continue };
                list.push(LocaleInfo { code: code.to_string(), name });
            }
        }
    }

    if !list.iter().any(|item| item.code == "en") {
        list.push(LocaleInfo {
            code: "en".into(),
            name: locale_name_from_content(LOCALE_EN).unwrap_or_else(|| "EN".into()),
        });
    }
    list.sort_by_key(|a| a.name.to_lowercase());
    list
}

#[tauri::command]
pub fn list_locales() -> Vec<LocaleInfo> {
    list_locales_in(locales_dir().as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    // A throwaway locales folder per test: the pid keeps parallel runs apart.
    fn temp_locales_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("osp-ui-locales-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_locale_display_name_from_json_content() {
        assert_eq!(
            locale_name_from_content(r#"{"lang.name":"Esperanto","lang.code":"eo"}"#),
            Some("Esperanto".to_string())
        );
        // With a BOM
        assert_eq!(
            locale_name_from_content("\u{feff}{\"lang.name\":\"Esperanto\"}"),
            Some("Esperanto".to_string())
        );
        // Empty or blank values are dropped
        assert_eq!(locale_name_from_content(r#"{"lang.name":"   "}"#), None);
        assert_eq!(locale_name_from_content(r#"{"other":"key"}"#), None);
        assert_eq!(locale_name_from_content(r#"{"lang.name":123}"#), None);
        assert_eq!(locale_name_from_content("invalid json"), None);
    }

    #[test]
    fn missing_locales_folder_lists_only_english() {
        let list = list_locales_in(None);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].code, "en");
        assert_eq!(list[0].name, "English");
    }

    // The command is the security boundary for the language code: traversal, separators
    // and non-ASCII names never reach the file system.
    #[test]
    fn read_locale_command_rejects_invalid_lang_codes() {
        for code in ["", "a", "123", "ru RU", "ru/../x", "де", "verylongcode", "-_-"] {
            let error = read_locale(code.to_string()).unwrap_err();
            assert_eq!(error.code, "err.invalidLangCode", "must reject {code:?}");
        }
        // A legitimate code passes validation.
        assert!(read_locale("ru".to_string()).is_ok());
    }

    #[test]
    fn read_locale_reads_the_file_and_reports_absence_after_deletion() {
        let dir = temp_locales_dir("read");
        fs::write(dir.join("ru.json"), "\u{feff}{\"lang.name\":\"Русский\",\"hi\":\"Файл\"}").unwrap();
        let from_file = read_locale_in(Some(&dir), "ru").unwrap().unwrap();
        assert!(from_file.contains("\"hi\":\"Файл\""), "the file must win: {from_file}");
        assert!(!from_file.contains('\u{feff}'), "the BOM must be stripped");
        fs::remove_file(dir.join("ru.json")).unwrap();
        assert!(read_locale_in(Some(&dir), "ru").unwrap().is_none());
        assert!(read_locale_in(Some(&dir.join("missing")), "ru").unwrap().is_none());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn list_locales_scans_the_folder_and_skips_unusable_files() {
        let dir = temp_locales_dir("list");
        fs::write(dir.join("de.json"), "{\"lang.name\":\"Deutsch\",\"hi\":\"Hallo\"}").unwrap();
        fs::write(dir.join("en.json"), "{\"lang.name\":\"English (custom)\"}").unwrap();
        fs::write(dir.join("ru.json"), "{\"lang.name\":\"Русский\"}").unwrap();
        fs::write(dir.join("broken.json"), "{oops").unwrap();
        fs::write(dir.join("noname.json"), "{\"hi\":\"Hallo\"}").unwrap();
        fs::write(dir.join("d!.json"), "{\"lang.name\":\"Bad\"}").unwrap();

        let list = list_locales_in(Some(&dir));
        let codes: Vec<&str> = list.iter().map(|item| item.code.as_str()).collect();
        assert_eq!(codes, ["de", "en", "ru"], "picked up, sorted by name, no duplicates or junk");

        let name = |code: &str| list.iter().find(|item| item.code == code).unwrap().name.clone();
        assert_eq!(name("de"), "Deutsch");
        assert_eq!(name("ru"), "Русский");
        assert_eq!(name("en"), "English (custom)");

        fs::remove_file(dir.join("ru.json")).unwrap();
        fs::remove_file(dir.join("en.json")).unwrap();
        let list = list_locales_in(Some(&dir));
        assert_eq!(list.iter().map(|item| item.code.as_str()).collect::<Vec<_>>(), ["de", "en"]);
        assert_eq!(list[1].name, "English");

        fs::remove_dir_all(&dir).unwrap();
    }

    // Tray labels: the user file answers first, a missing key degrades to the key
    // itself, an unknown language falls back to the English base dictionary.
    #[test]
    fn locale_key_string_reads_the_file_and_falls_back_to_the_key() {
        let dir = temp_locales_dir("keystring");
        fs::write(dir.join("de.json"), "{\"lang.name\":\"Deutsch\",\"tray.show\":\"Fenster zeigen\"}")
            .unwrap();
        assert_eq!(locale_key_string_in(Some(&dir), "de", "tray.show"), "Fenster zeigen");
        assert_eq!(locale_key_string_in(Some(&dir), "de", "tray.quit"), "Quit");
        assert_eq!(locale_key_string_in(Some(&dir), "de", "tray.missing"), "tray.missing");
        assert_eq!(locale_key_string_in(Some(&dir), "fr", "tray.show"), "Show window");

        fs::remove_dir_all(&dir).unwrap();
    }
}
