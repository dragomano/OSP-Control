use std::{fs, path::Path};

// The frontend already embeds the full dictionary. Native code only needs the
// language name and fallback labels for the shared scaffold placeholders.
fn native_english(out: &Path) {
    const FILE: &str = "resources/locales/en.json";
    println!("cargo:rerun-if-changed={FILE}");
    let dict: serde_json::Value = serde_json::from_slice(&fs::read(FILE).unwrap()).unwrap();
    let name = dict["_meta"]["name"].as_str().expect("missing English locale name");
    let labels = [
        ("__OVERVIEW__", "nav.overview"),
        ("__TASKS__", "workspace.tab.tasks"),
        ("__CONFIGURE_LATER__", "projectDb.later"),
    ]
    .map(|(token, key)| {
        let label = dict[key].as_str().filter(|s| !s.trim().is_empty()).expect(key);
        (token, key, label)
    });
    fs::write(
        out.join("native_english.rs"),
        format!(
            "const ENGLISH_NAME: &str = {name:?};\n\
             pub(crate) const STARTER_LABELS: &[(&str, &str, &str)] = &{labels:?};\n"
        ),
    )
    .unwrap();
}

fn main() {
    fn collect(dir: &Path, root: &Path, assets: &mut Vec<(String, String)>) {
        let mut entries: Vec<_> = fs::read_dir(dir).unwrap().map(Result::unwrap).collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            if path.is_dir() {
                collect(&path, root, assets);
            } else {
                let name = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                let absolute = fs::canonicalize(&path).unwrap();
                assets.push((name, absolute.to_string_lossy().into_owned()));
            }
        }
    }
    let root = Path::new("resources/builtin-starters");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut assets = Vec::new();
    collect(root, root, &mut assets);
    let mut source = String::from("const BUILTIN_ASSETS: &[(&str, &str)] = &[\n");
    for (name, path) in assets {
        // The directory mtime alone misses edits deep in the tree.
        println!("cargo:rerun-if-changed={path}");
        source.push_str(&format!("({name:?}, include_str!({path:?})),\n"));
    }
    source.push_str("];\n");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("starter_assets.rs"), source).unwrap();
    native_english(&out);
    tauri_build::build();
}
