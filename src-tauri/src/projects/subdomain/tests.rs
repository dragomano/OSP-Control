use super::*;
use crate::projects::deletion_preview;

const DOMAIN: &str = "shop.example.test";
const MAIN: &str = "[example.test]\r\nprimary_domain = on\r\nproject_root = {base_dir}\\www\r\nweb_root = {base_dir}\\www\r\n";
const SHOP: &str = "[shop.example.test]\r\nprimary_domain = off\r\nproject_root = {base_dir}\\store\r\nweb_root = {base_dir}\\store\r\n";
const OTHER: &str =
    "[news.example.test]\r\nproject_root = {base_dir}/news\r\nweb_root = {project_root}/public\r\n";

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    base: PathBuf,
    ini: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        let base = root.join("home/example.test");
        for dir in [".osp", "www", "store", "news/public"] {
            fs::create_dir_all(base.join(dir)).unwrap();
        }
        let ini = base.join(".osp/project.ini");
        fs::write(&ini, format!("{MAIN}{SHOP}")).unwrap();
        fs::write(base.join("store/index.html"), "shop").unwrap();
        fs::write(base.join("www/index.html"), "main site").unwrap();
        Self { _tmp: tmp, root, base, ini }
    }

    fn path(&self) -> &str {
        self.base.to_str().unwrap()
    }

    fn preview(&self) -> Result<String, CommandError> {
        let result = deletion_preview(&self.root, DOMAIN, self.path(), &[])?;
        let ProjectDeletionPreview::Subdomain { folder, revision } = result else {
            panic!("expected a subdomain preview");
        };
        assert_eq!(fs::canonicalize(folder).unwrap(), self.base.join("store"));
        Ok(revision)
    }

    fn remove(&self, revision: &str) -> Result<DeletedProject, CommandError> {
        remove(&self.root, DOMAIN, self.path(), &[], revision)
    }
}

#[test]
fn shared_panel_paths_select_a_subdomain_without_offering_the_parents_database() {
    let f = Fixture::new();
    let base = external_path(&f.base);
    let entry = |domain: &str, folder: &str| {
        serde_json::json!({
            "key": domain, "value": {"_children": [
                {"key": "base_dir", "value": {"_type": "UString", "_value": base}},
                {"key": "project_root", "value": {"_type": "UString", "_value": base.join(folder)}},
                {"key": "web_root", "value": {"_type": "UString", "_value": base.join(folder)}},
                {"key": "primary_domain", "value": {"_type": "Boolean", "_value": domain != DOMAIN}}
            ]}
        })
    };
    let response = serde_json::json!({"_children": [entry("example.test", "www"), entry(DOMAIN, "store")]});
    let registered = crate::panel_api::projects_from_json(&response, &f.root);
    assert_eq!(registered.len(), 2);
    let path = &registered[1].path;
    assert_eq!(path, &registered[0].path);
    fs::write(
        f.base.join(".osp/database.json"),
        r#"{"engine":"MySQL-8.4","name":"example_db","created":true,"profile":"default"}"#,
    )
    .unwrap();
    let preview = deletion_preview(&f.root, DOMAIN, path, &registered).unwrap();
    let payload = serde_json::to_value(&preview).unwrap();
    assert_eq!(payload["kind"], "subdomain");
    assert_eq!(payload["folder"], base.join("store").to_string_lossy().as_ref());
    assert!(payload.get("database").is_none());
    remove(&f.root, DOMAIN, path, &registered, payload["revision"].as_str().unwrap()).unwrap();
    assert_eq!(fs::read_to_string(&f.ini).unwrap(), MAIN);
    assert!(!f.base.join("store").exists());
    assert!(f.base.join("www/index.html").exists());
    assert!(f.base.join(".osp/database.json").exists());
    assert!(deletion_preview(&f.root, "example.test", path, &registered).is_err());
}

#[test]
fn deletes_only_the_confirmed_subdomain_and_backs_up_the_shared_ini() {
    let f = Fixture::new();
    let original = format!("\u{feff}; settings\r\n{MAIN}\r\n{SHOP}{OTHER}");
    fs::write(&f.ini, &original).unwrap();
    fs::write(f.base.join(".osp/database.json"), "shared metadata").unwrap();
    fs::write(f.base.join("news/public/index.html"), "news").unwrap();
    assert_eq!(
        deletion_preview(&f.root, "example.test", f.path(), &[]).unwrap_err().code,
        "err.projectDeleteLayout"
    );
    let revision = f.preview().unwrap();
    assert!(f.base.join("store/index.html").exists());
    assert_eq!(fs::read_to_string(&f.ini).unwrap(), original);
    assert!(f.remove(&revision).unwrap().cleanup_path.is_none());
    assert!(!f.base.join("store").exists());
    assert_eq!(fs::read_to_string(&f.ini).unwrap(), original.replace(SHOP, ""));
    for (file, text) in [
        ("www/index.html", "main site"),
        ("news/public/index.html", "news"),
        (".osp/database.json", "shared metadata"),
    ] {
        assert_eq!(fs::read_to_string(f.base.join(file)).unwrap(), text);
    }
    let backup = fs::read_dir(f.root.join("backups/project-settings"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("original.bak");
    assert_eq!(fs::read_to_string(backup).unwrap(), original);
}

#[test]
fn removing_first_section_preserves_bom_and_remaining_header_comments() {
    let f = Fixture::new();
    let first = SHOP.replace("[shop.example.test]", "[SHOP.EXAMPLE.TEST] ; shop");
    let last = MAIN.replace("[example.test]", "[example.test] # main");
    fs::write(&f.ini, format!("\u{feff}{first}{last}")).unwrap();
    f.remove(&f.preview().unwrap()).unwrap();
    assert_eq!(fs::read_to_string(f.ini).unwrap(), format!("\u{feff}{last}"));
}

#[test]
fn rejects_shared_overlapping_ambiguous_and_escaping_roots() {
    let f = Fixture::new();
    for content in [
        format!("{MAIN}{}", SHOP.replace("store", "www")),
        format!("{MAIN}{}", SHOP.replace("\\store", "")),
        format!("{MAIN}{}", SHOP.replace("store", ".osp")),
        format!("{MAIN}{}", SHOP.replace("store", "..\\other")),
        format!("{MAIN}{}", SHOP.replace("primary_domain = off", "primary_domain = on")),
        format!("{MAIN}{}", SHOP.replacen("store", "news", 1)),
        format!("{MAIN}{}", SHOP.replace("project_root = {base_dir}\\store", "project_root = auto")),
        format!("{MAIN}{SHOP}{}", OTHER.replace("/news", "/store/nested")),
        format!("{MAIN}{SHOP}{}", OTHER.replace("{project_root}/public", "{base_dir}/store/public")),
        SHOP.to_string(),
    ] {
        fs::write(&f.ini, &content).unwrap();
        assert!(f.preview().is_err(), "{content}");
        assert!(f.remove("unconfirmed").is_err());
        assert_eq!(fs::read_to_string(&f.ini).unwrap(), content);
        assert!(f.base.join("store/index.html").is_file());
        assert!(f.base.join("www/index.html").is_file());
    }
}

#[test]
fn rejects_changed_ini_and_conflicting_registered_paths_after_confirmation() {
    let f = Fixture::new();
    let revision = f.preview().unwrap();
    let mut registered = crate::offline::scan_projects(&f.root);
    registered[0].domain = "other.test".into();
    registered[0].path = f.base.join("store").to_string_lossy().into_owned();
    assert!(remove(&f.root, DOMAIN, f.path(), &registered, &revision).is_err());
    let updated = format!("{MAIN}{SHOP}; changed externally\r\n");
    fs::write(&f.ini, &updated).unwrap();
    assert_eq!(f.remove(&revision).unwrap_err().code, "err.projectDeleteSubdomainChanged");
    assert!(f.base.join("store/index.html").is_file());
    assert_eq!(fs::read_to_string(f.ini).unwrap(), updated);
}

#[test]
fn restores_the_detached_folder_if_the_configuration_backup_fails() {
    let f = Fixture::new();
    let revision = f.preview().unwrap();
    fs::write(f.root.join("backups"), "not a directory").unwrap();
    assert!(f.remove(&revision).is_err());
    assert_eq!(fs::read_to_string(f.base.join("store/index.html")).unwrap(), "shop");
    assert_eq!(fs::read_to_string(f.ini).unwrap(), format!("{MAIN}{SHOP}"));
}

#[cfg(windows)]
#[test]
fn refuses_a_junction_in_place_of_the_subdomain_directory() {
    let f = Fixture::new();
    let revision = f.preview().unwrap();
    let store = f.base.join("store");
    let saved = f.base.join("saved");
    fs::rename(&store, &saved).unwrap();
    let output = crate::paths::hidden_command("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(external_path(&store))
        .arg(external_path(&saved))
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(f.remove(&revision).is_err());
    fs::remove_dir(&store).unwrap();
    assert_eq!(fs::read_to_string(saved.join("index.html")).unwrap(), "shop");
    assert_eq!(fs::read_to_string(f.ini).unwrap(), format!("{MAIN}{SHOP}"));
}
