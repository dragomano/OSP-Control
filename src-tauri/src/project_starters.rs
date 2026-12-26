//! Editable starter packages beside the executable. File contents are data, never executed here.
use crate::{error::CommandError, project_workspace::child, update_files::safe_tree};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

static MUTATION: Mutex<()> = Mutex::new(());
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILES: usize = 256;
include!(concat!(env!("OUT_DIR"), "/starter_assets.rs"));

pub(crate) fn invalid() -> CommandError {
    CommandError::new("err.projectTemplateInvalid")
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum Text {
    Plain(String),
    Localized(BTreeMap<String, String>),
}
impl Default for Text {
    fn default() -> Self {
        Self::Plain(String::new())
    }
}
impl Text {
    // Resolves a localized value: the requested language, then English, then the first
    // non-empty translation — the same order the frontend uses for starter texts.
    pub(crate) fn resolve(&self, language: &str) -> String {
        match self {
            Text::Plain(s) => s.clone(),
            Text::Localized(map) => map
                .get(language)
                .or_else(|| map.get("en"))
                .or_else(|| map.values().find(|s| !s.trim().is_empty()))
                .cloned()
                .unwrap_or_default(),
        }
    }
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatabaseOptions {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    pub engines: Vec<String>,
    pub default_engine: String,
    // Starter-owned database hints; the core only falls back to neutral wording.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sqlite_hint: Option<Text>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing: Option<Text>,
}
impl DatabaseOptions {
    fn valid(&self) -> bool {
        self.engines
            .iter()
            .all(|engine| matches!(engine.as_str(), "sqlite" | "mysql" | "mariadb" | "postgresql"))
            && (self.engines.contains(&self.default_engine)
                || self.default_engine == "none" && !self.required)
            && (!self.required || self.enabled)
            && self.sqlite_hint.as_ref().is_none_or(text_valid)
            && self.missing.as_ref().is_none_or(text_valid)
    }
}
// The optional one-click installer declared by the starter author. Every text and
// command lives here; the application core only knows that an install section
// means "show the button" — never the wording or the composer package.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composer_name: Option<String>,
    #[serde(default)]
    pub files: Vec<String>,
}
// The archive engine: download (optionally resolving {version} from a release
// catalog), verify, extract and move a directory of the archive into the app.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallRelease {
    pub url: String,
    // Key path to the version string inside the catalog JSON ("offers" → [0] → "current").
    #[serde(default)]
    pub path: Vec<String>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallExtract {
    pub from_dir: String,
    pub to: String,
    #[serde(default)]
    pub required_files: Vec<String>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallArchive {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release: Option<InstallRelease>,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checksum_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    // Pinned SHA-256 digests for archives whose URL includes {phpVersion}.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub sha256_by_php_version: BTreeMap<String, String>,
    #[serde(default)]
    pub max_archive_bytes: u64,
    pub extract: InstallExtract,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallConfigFile {
    // A template asset of the starter package, rendered with the database
    // placeholders (PHP-escaped) and the randomHex values (raw hex).
    pub template: String,
    pub to: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupFieldKind {
    Text,
    Identifier,
    Email,
    Password,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetupField {
    pub id: String,
    pub label: Text,
    pub kind: SetupFieldKind,
    pub min_length: usize,
    pub max_length: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<usize>,
}

// Optional setup when the project has a saved database. Only package-authored
// arguments reach PHP; the entered values go into a private JSON request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallSetup {
    pub database_hint: Text,
    pub done: Text,
    pub invalid_input: Text,
    pub fields: Vec<SetupField>,
    pub drivers: BTreeMap<String, String>,
    // Resolve the command's first entry from the starter package and run it in staging.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub package_script: bool,
    pub command: Vec<String>,
    pub request: serde_json::Value,
    pub result_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeAction {
    pub id: String,
    pub label_key: String,
    pub script: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_dir: Option<String>,
    #[serde(default)]
    pub console: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeTools {
    pub min_version: (u32, u32),
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_patch: Option<u32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub even_majors_only: bool,
    pub dependency: String,
    pub config_files: Vec<String>,
    pub port_label: Text,
    pub runtime_hint: Text,
    pub actions: Vec<NodeAction>,
}

impl NodeTools {
    pub(crate) fn version<'a>(&self, engine: &'a str) -> Option<&'a str> {
        let version = engine.strip_prefix("Node-")?;
        let mut parts = version.split('.');
        let major = parts.next()?.parse::<u32>().ok()?;
        let minor = parts.next()?.parse::<u32>().ok()?;
        let patch = parts.next().and_then(|part| part.parse::<u32>().ok());
        let compatible = (!self.even_majors_only || major % 2 == 0)
            && ((major, minor) > self.min_version
                || ((major, minor) == self.min_version
                    && self.min_patch.is_none_or(|minimum| patch.is_some_and(|patch| patch >= minimum))));
        compatible.then_some(version)
    }

    pub(crate) fn runtime_required(&self) -> CommandError {
        let (major, minor) = self.min_version;
        let patch = self.min_patch.map(|patch| format!(".{patch}")).unwrap_or_default();
        CommandError::new("err.projectTemplateModule")
            .with("module", format!("Node.js {major}.{minor}{patch}+"))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComposerProjectVariants {
    #[serde(default)]
    pub label: Text,
    #[serde(default)]
    pub base_label: Text,
    pub items: Vec<ComposerProjectVariant>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComposerProjectVariant {
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub label: Text,
    #[serde(default)]
    pub hint: Text,
}

impl ComposerProjectVariant {
    pub(crate) fn selection(&self) -> String {
        match &self.version {
            Some(version) => format!("{}:{version}", self.package),
            None => self.package.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeScaffold {
    pub initializer: String,
    pub output_dir: String,
    pub label: Text,
    pub templates: Vec<NodeScaffoldTemplate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initializer_flags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_template: Option<NodeScaffoldCustomTemplate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<NodeScaffoldOptions>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct NodeScaffoldCustomTemplate {
    pub label: Text,
    pub hint: Text,
    pub invalid: Text,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeScaffoldOptions {
    pub label: Text,
    pub command: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub flags: Vec<String>,
    pub items: Vec<NodeScaffoldOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct NodeScaffoldOption {
    pub id: String,
    pub label: Text,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeScaffoldTemplate {
    pub id: String,
    pub label: Text,
    pub preset: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub packages: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallConfig {
    pub title: Text,
    #[serde(default)]
    pub pending: Text,
    pub button: Text,
    #[serde(default)]
    pub hint: Text,
    #[serde(default)]
    pub unsaved: Text,
    #[serde(default)]
    pub done: Text,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<Text>,
    #[serde(default)]
    pub backup: Text,
    #[serde(default)]
    pub phases: BTreeMap<String, Text>,
    // Exactly one engine: Composer, an archive download or a package initializer.
    #[serde(default)]
    pub create_project: String,
    // PHP module versions supported by the Composer application.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub php_versions: BTreeSet<String>,
    // Minimum PHP module version for an installer without a version allowlist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub php_min_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive: Option<InstallArchive>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_scaffold: Option<NodeScaffold>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_variants: Option<ComposerProjectVariants>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_build_script: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pnpm_allowed_builds: Vec<String>,
    #[serde(default)]
    pub scripts: bool,
    #[serde(default)]
    pub then: Vec<Vec<String>>,
    // What a successful run must have produced.
    #[serde(default)]
    pub payload: InstallPayload,
    // Environment file: read env_source (default ".env"), apply env plus the
    // engine-specific map, write ".env". Placeholders: {url}, {dbUrl},
    // {dbConnection}, {dbHost}, {dbPort}, {dbName}, {dbUsername}, {dbPassword},
    // {sqliteFile}.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_source: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub env_sqlite: BTreeMap<String, String>,
    #[serde(default)]
    pub env_server: BTreeMap<String, String>,
    // Where the SQLite file lives inside the project; fallback treats a scaffold
    // without database metadata as SQLite with the default name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sqlite_dir: Option<String>,
    #[serde(default)]
    pub sqlite_fallback: bool,
    // Files copied from the scaffold into the installed application (create_new).
    #[serde(default)]
    pub keep: Vec<String>,
    // Console steps run with the module's PHP inside the application; the
    // console_with_db set runs only when a database connection is available.
    #[serde(default)]
    pub console: Vec<Vec<String>>,
    #[serde(default)]
    pub console_with_db: Vec<Vec<String>>,
    // Per-placeholder random hex (for example application salts), generated locally.
    #[serde(default)]
    pub random_hex: BTreeMap<String, u32>,
    // Configuration files rendered from package templates when a database is
    // configured (config files without credentials are written before installation).
    #[serde(default)]
    pub config_files: Vec<InstallConfigFile>,
    // Patch assets map literal text in staged files to rendered replacement text.
    #[serde(default)]
    pub config_patches: Vec<InstallConfigFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<InstallSetup>,
}

fn php_module_version(version: &str) -> Option<(u8, u8)> {
    let (major, minor) = version.split_once('.')?;
    [major, minor]
        .iter()
        .all(|part| (1..=2).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit()))
        .then_some((major.parse().ok()?, minor.parse().ok()?))
}

impl InstallConfig {
    fn supported_php_versions(&self) -> impl Iterator<Item = &str> {
        self.php_versions
            .iter()
            .chain(self.archive.iter().flat_map(|archive| archive.sha256_by_php_version.keys()))
            .map(String::as_str)
    }

    pub(crate) fn supports_php(&self, module: &str) -> bool {
        let version = module.strip_prefix("PHP-");
        if let Some(minimum) = self.php_min_version.as_deref().and_then(php_module_version) {
            return version.and_then(php_module_version).is_some_and(|version| version >= minimum);
        }
        let mut supported = self.supported_php_versions().peekable();
        supported.peek().is_none() || supported.any(|candidate| Some(candidate) == version)
    }

    pub(crate) fn require_php(&self, module: &str) -> Result<(), CommandError> {
        if self.supports_php(module) {
            return Ok(());
        }
        let modules = match &self.php_min_version {
            Some(minimum) => format!("PHP-{minimum}+"),
            None => self
                .supported_php_versions()
                .map(|version| format!("PHP-{version}"))
                .collect::<Vec<_>>()
                .join(" / "),
        };
        Err(CommandError::new("err.projectTemplateModule").with("module", modules))
    }

    pub(crate) fn placeholder(&self, web_dir: &str) -> String {
        let index = if self.node_scaffold.is_some() { "index.html" } else { "index.php" };
        format!("{web_dir}/{index}")
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScaffoldExample {
    pub(crate) id: String,
    label: Text,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<Text>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    next_step: Option<Text>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) database: Option<DatabaseOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) installer: Option<ExampleInstaller>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExampleInstaller {
    pub(crate) title: Text,
    pub(crate) button: Text,
    pub(crate) ready: Text,
    pub(crate) recipe: String,
    pub(crate) directory: String,
    pub(crate) executable: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) environment_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) arguments: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) build_arguments: Vec<String>,
    pub(crate) web_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) previous_web_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) health_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) tool: Option<ExampleTool>,
    pub(crate) settings: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExampleTool {
    pub(crate) install_button: Text,
    pub(crate) update_button: Text,
    pub(crate) recipe: String,
    pub(crate) executable: String,
    pub(crate) version_prefix: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Manifest {
    pub schema_version: u32,
    pub id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domain_aliases: Vec<String>,
    #[serde(default)]
    pub order: u32,
    pub name: Text,
    #[serde(default)]
    pub description: Text,
    #[serde(default)]
    pub next_step: Text,
    pub http_preference: String,
    pub php: bool,
    pub node: bool,
    #[serde(default)]
    pub inherit_engines: bool,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub required_addons: BTreeSet<crate::addon_environment::RuntimeAddon>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub examples: Vec<ScaffoldExample>,
    // Manifest-driven one-click installer; absent means the starter has no button.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<InstallConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_tools: Option<NodeTools>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub node_tools_disabled: bool,
    pub readme_path: Option<String>,
    pub database: DatabaseOptions,
    pub project_root: String,
    pub web_root: Option<String>,
    #[serde(default)]
    pub settings: BTreeMap<String, String>,
    #[serde(default)]
    pub directories: Vec<String>,
    // Editable configuration files relative to the base directory or a configured root.
    #[serde(default)]
    pub application_files: Vec<String>,
    // Starter-owned page texts: __KEY__ tokens in the package files resolve here first,
    // so no starter-specific strings live in the application locale dictionaries.
    #[serde(default)]
    pub messages: BTreeMap<String, Text>,
    // Optional toast shown after a project is created from this starter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_message: Option<Text>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl Manifest {
    // Root of the installed application relative to {base_dir}. An empty string means the project root.
    pub(crate) fn application_dir(&self) -> Option<String> {
        if self.project_root == "{base_dir}" {
            return Some(String::new());
        }
        let directory = self.project_root.strip_prefix("{base_dir}\\")?.replace('\\', "/");
        relative(&directory).then_some(directory)
    }

    // Public web path relative to the project root, derived from web_root.
    pub(crate) fn install_web_path(&self) -> Option<String> {
        let application = self.application_dir()?;
        let web = self.web_root.as_deref()?.strip_prefix("{base_dir}\\")?.replace('\\', "/");
        let inside = if application.is_empty() {
            web.as_str()
        } else {
            web.strip_prefix(&format!("{application}/"))?
        };
        let lower = web.to_ascii_lowercase();
        (relative(&web)
            && relative(inside)
            && lower != ".osp"
            && !lower.starts_with(".osp/"))
        .then_some(web)
    }

    pub(crate) fn install_placeholder(&self) -> Option<String> {
        let install = self.install.as_ref()?;
        let web = self.install_web_path()?;
        Some(install.placeholder(&web))
    }

    pub(crate) fn project_environment(&self, database_engine: Option<&str>, port: u16) -> Option<String> {
        let setting =
            self.settings.get("environment").map(|value| value.replace("{port}", &port.to_string()));
        if self.required_addons.is_empty() && database_engine.is_none() {
            return setting;
        }
        let mut entries = Vec::<&str>::new();
        for entry in setting
            .as_deref()
            .unwrap_or_default()
            .split_ascii_whitespace()
            .chain(self.required_addons.iter().map(|addon| addon.name()))
            .chain(database_engine)
        {
            if !entries.iter().any(|existing| existing.eq_ignore_ascii_case(entry)) {
                entries.push(entry);
            }
        }
        Some(entries.join(" "))
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Document {
    pub manifest: Manifest,
    pub assets: BTreeMap<String, String>,
    #[serde(default)]
    pub revision: Option<String>,
    #[serde(default)]
    pub builtin: bool,
}

impl Document {
    pub(crate) fn example_recipe(&self, installer: &ExampleInstaller) -> Option<&str> {
        self.vetted_example_script(&installer.recipe, "/install.ps1")
    }

    pub(crate) fn example_tool_recipe(&self, tool: &ExampleTool) -> Option<&str> {
        self.vetted_example_script(&tool.recipe, "/tool.ps1")
    }

    fn vetted_example_script(&self, path: &str, suffix: &str) -> Option<&str> {
        let recipe = self.assets.get(path)?;
        // Editable starters may reuse vetted bundled recipes, never supply executable script text.
        BUILTIN_ASSETS
            .iter()
            .any(|(path, content)| {
                path.ends_with(suffix) && path.contains("/examples/") && *content == recipe
            })
            .then_some(recipe.as_str())
    }

    pub(crate) fn use_example(&mut self, id: Option<&str>) -> Result<(), CommandError> {
        let Some(id) = id else { return Ok(()) };
        let position =
            self.manifest.examples.iter().position(|example| example.id == id).ok_or_else(invalid)?;
        if position > 0 {
            let prefix = format!("examples/{id}/");
            self.assets = std::mem::take(&mut self.assets)
                .into_iter()
                .filter_map(|(path, content)| {
                    if let Some(relative) = path.strip_prefix(&prefix) {
                        (relative.starts_with("files/") || relative.starts_with("docs/"))
                            .then_some((relative.into(), content))
                    } else if !["docs/", "examples/", "files/"].iter().any(|prefix| path.starts_with(prefix))
                    {
                        Some((path, content))
                    } else {
                        None
                    }
                })
                .collect();
        }
        Ok(())
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub id: String,
    pub document: Option<Document>,
    pub error: Option<CommandError>,
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 48
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

fn npm_package_name(name: &str) -> bool {
    let valid_part = |part: &str| {
        part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_.".contains(&b))
    };
    name.len() <= 214
        && match name.strip_prefix('@') {
            Some(scoped) => scoped.split_once('/').is_some_and(|(scope, package)| {
                valid_part(scope) && valid_part(package)
            }),
            None => valid_part(name),
        }
}

fn node_cli_flag(value: &str) -> bool {
    value.strip_prefix("--").is_some_and(valid_id)
}
pub(crate) fn relative(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 240
        && path.split('/').all(|part| {
            let stem = part.split('.').next().unwrap_or_default().to_ascii_uppercase();
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.ends_with(['.', ' '])
                && !part.chars().any(|c| c.is_control() || "\\:<>\"|?*".contains(c))
                && ![
                    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
                    "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
                ]
                .contains(&stem.as_str())
        })
}
fn composer_package(name: &str) -> bool {
    let alphanumeric = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    name.len() <= 128
        && name.split_once('/').is_some_and(|(vendor, package)| {
            [vendor, package].into_iter().all(|part| {
                part.bytes().next().is_some_and(alphanumeric)
                    && part.bytes().last().is_some_and(alphanumeric)
                    && part.bytes().all(|b| alphanumeric(b) || matches!(b, b'.' | b'_' | b'-'))
            })
        })
}

fn composer_project_version(version: &str) -> bool {
    version.len() <= 128
        && version.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && version.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
}

fn composer_constraint(constraint: &str) -> bool {
    constraint.len() <= 64
        && constraint
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'~' | b'^'))
        && constraint
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'*' | b'~' | b'^'))
}

fn composer_create_project(value: &str) -> bool {
    // Plain create-project values keep the previous character whitelist for existing custom starters,
    // but an option-like leading dash is not a package name.
    value.len() <= 128
        && match value.split_once(':') {
            Some((package, constraint)) => composer_package(package) && composer_constraint(constraint),
            None => {
                !value.starts_with('-')
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'/' | b'_' | b'-'))
            }
        }
}

fn text_valid(text: &Text) -> bool {
    match text {
        Text::Plain(s) => s.len() <= 16000,
        Text::Localized(map) => map.len() <= 64 && map.values().all(|s| s.len() <= 16000),
    }
}

pub(crate) fn validate(doc: &Document) -> Result<(), CommandError> {
    let m = &doc.manifest;
    let message_key_valid = |k: &str| {
        k.len() <= 64
            && k.chars().next().is_some_and(|c| c.is_ascii_uppercase())
            && k.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    };
    let env_map_valid = |map: &BTreeMap<String, String>| {
        map.len() <= 64
            && map.keys().all(|k| {
                k.len() <= 64
                    && k.split('.').all(|segment| {
                        !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    })
            })
            && map.values().all(|v| v.len() <= 16000 && !v.chars().any(char::is_control))
    };
    let url_valid = |url: &str| {
        url.starts_with("https://")
            && url.len() <= 512
            && url.chars().all(|c| c.is_ascii() && !c.is_control())
    };
    let sha256_valid = |digest: &str| digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit());
    let install_valid = |install: &InstallConfig| {
        let has_composer = !install.create_project.is_empty();
        let engines = [has_composer, install.archive.is_some(), install.node_scaffold.is_some()];
        engines.into_iter().filter(|enabled| *enabled).count() == 1
            && (install.php_versions.is_empty() || (has_composer && m.php && !m.inherit_engines))
            && install.php_versions.len() <= 16
            && install.php_versions.iter().all(|version| php_module_version(version).is_some())
            && install.php_min_version.as_deref().is_none_or(|minimum| {
                php_module_version(minimum).is_some()
                    && m.php
                    && !m.inherit_engines
                    && install.node_scaffold.is_none()
                    && install.supported_php_versions().next().is_none()
            })
            && (install.create_project.is_empty() || composer_create_project(&install.create_project))
            && install.node_build_script.as_deref().is_none_or(valid_id)
            && (install.pnpm_allowed_builds.is_empty() || install.node_build_script.is_some())
            && install.pnpm_allowed_builds.len() <= 64
            && install.pnpm_allowed_builds.iter().all(|name| npm_package_name(name))
            && install.project_variants.as_ref().is_none_or(|variants| {
                let mut selections = BTreeSet::new();
                has_composer
                    && text_valid(&variants.label)
                    && text_valid(&variants.base_label)
                    && variants.items.len() <= 64
                    && variants.items.iter().all(|item| {
                        composer_package(&item.package)
                            && item.repository.as_deref().is_none_or(|url| {
                                url_valid(url)
                                    && reqwest::Url::parse(url).is_ok_and(|url| {
                                        url.has_host()
                                            && url.username().is_empty()
                                            && url.password().is_none()
                                    })
                            })
                            && item.version.as_deref().is_none_or(composer_project_version)
                            && text_valid(&item.label)
                            && text_valid(&item.hint)
                            && selections.insert(item.selection())
                    })
            })
            && install.node_scaffold.as_ref().is_none_or(|scaffold| {
                let mut ids = BTreeSet::new();
                let npm_name = |name: &str| {
                    if let Some((scope, name)) = name.strip_prefix('@').and_then(|name| name.split_once('/'))
                    {
                        valid_id(scope) && valid_id(name)
                    } else {
                        valid_id(name)
                    }
                };
                m.node
                    && !m.php
                    && !m.database.enabled
                    && m.node_tools.is_some()
                    && install.node_build_script.is_some()
                    && install.setup.is_none()
                    && valid_id(&scaffold.initializer)
                    && valid_id(&scaffold.output_dir)
                    && m.directories.contains(&scaffold.output_dir)
                    && text_valid(&scaffold.label)
                    && scaffold.initializer_flags.as_ref().is_none_or(|flags| {
                        flags.len() <= 16 && flags.iter().all(|flag| node_cli_flag(flag))
                    })
                    && scaffold.custom_template.as_ref().is_none_or(|custom| {
                        [&custom.label, &custom.hint, &custom.invalid].into_iter().all(text_valid)
                    })
                    && scaffold.options.as_ref().is_none_or(|options| {
                        let mut ids = BTreeSet::new();
                        text_valid(&options.label)
                            && (1..=16).contains(&options.command.len())
                            && valid_id(&options.command[0])
                            && options.command[1..].iter().all(|arg| valid_id(arg) || node_cli_flag(arg))
                            && options.flags.len() <= 16
                            && options.flags.iter().all(|flag| node_cli_flag(flag))
                            && (1..=32).contains(&options.items.len())
                            && options.items.iter().all(|item| {
                                npm_package_name(&item.id) && ids.insert(&item.id) && text_valid(&item.label)
                            })
                    })
                    && (1..=64).contains(&scaffold.templates.len())
                    && scaffold.templates.iter().all(|item| {
                        valid_id(&item.id)
                            && ids.insert(&item.id)
                            && valid_id(&item.preset)
                            && text_valid(&item.label)
                            && item.packages.len() <= 16
                            && item.packages.iter().all(|name| npm_name(name))
                            && item.files.len() <= 16
                            && item.files.iter().all(|(destination, asset)| {
                                relative(destination)
                                    && !destination
                                        .split('/')
                                        .next()
                                        .unwrap_or("")
                                        .eq_ignore_ascii_case(".osp")
                                    && !destination.eq_ignore_ascii_case("package.json")
                                    && asset.starts_with("overlays/")
                                    && doc.assets.contains_key(asset)
                            })
                    })
            })
            && install.then.len() <= 16
            && install.then.iter().all(|args| {
                !args.is_empty()
                    && args.len() <= 32
                    && args
                        .iter()
                        .all(|a| !a.is_empty() && a.len() <= 512 && !a.chars().any(char::is_control))
            })
            && install.payload.files.len() <= MAX_FILES
            && install.payload.files.iter().all(|f| relative(f))
            && install.payload.composer_name.as_deref().is_none_or(|n| {
                !n.is_empty()
                    && n.len() <= 128
                    && n.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'/' | b'_' | b'-'))
            })
            && text_valid(&install.title)
            && text_valid(&install.pending)
            && text_valid(&install.button)
            && text_valid(&install.hint)
            && text_valid(&install.unsaved)
            && text_valid(&install.done)
            && install.log.as_ref().is_none_or(text_valid)
            && text_valid(&install.backup)
            && install.phases.len() <= 8
            && install.phases.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "preparing"
                        | "installing"
                        | "publishing"
                        | "database"
                        | "configuring"
                        | "downloading"
                        | "extracting"
                )
            })
            && install.phases.values().all(|v| text_valid(v))
            && install.env.len() <= 64
            && install.env_sqlite.len() <= 64
            && install.env_server.len() <= 64
            && env_map_valid(&install.env)
            && env_map_valid(&install.env_sqlite)
            && env_map_valid(&install.env_server)
            && install.env_source.as_deref().is_none_or(|s| relative(s))
            && install.sqlite_dir.as_deref().is_none_or(|s| relative(s))
            && install.keep.len() <= MAX_FILES
            && install.keep.iter().all(|f| relative(f))
            && install.console.len() <= 16
            && install.console_with_db.len() <= 16
            && install.console.iter().chain(install.console_with_db.iter()).all(|args| {
                !args.is_empty()
                    && args.len() <= 32
                    && args
                        .iter()
                        .all(|a| !a.is_empty() && a.len() <= 512 && !a.chars().any(char::is_control))
            })
            && install.random_hex.len() <= 32
            && install.random_hex.iter().all(|(k, b)| {
                !k.is_empty()
                    && k.len() <= 64
                    && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    && (8..=128).contains(b)
            })
            && install.config_files.len() <= 8
            && install
                .config_files
                .iter()
                .all(|f| relative(&f.template) && relative(&f.to) && doc.assets.contains_key(&f.template))
            && install.config_patches.len() <= 8
            && install.config_patches.iter().all(|f| {
                relative(&f.template)
                    && relative(&f.to)
                    && doc.assets.get(&f.template).is_some_and(|asset| {
                        serde_json::from_str::<BTreeMap<String, String>>(asset).is_ok_and(|replacements| {
                            !replacements.is_empty()
                                && replacements.len() <= 32
                                && !replacements.contains_key("")
                        })
                    })
            })
            && install.setup.as_ref().is_none_or(|setup| {
                let mut ids = BTreeSet::new();
                m.database.enabled
                    && !m.database.engines.is_empty()
                    && m.database.engines.iter().all(|family| setup.drivers.contains_key(family))
                    && setup.drivers.len() <= 4
                    && setup.drivers.values().all(|v| valid_id(v))
                    && text_valid(&setup.database_hint)
                    && text_valid(&setup.done)
                    && text_valid(&setup.invalid_input)
                    && (1..=16).contains(&setup.fields.len())
                    && setup.fields.iter().all(|field| {
                        valid_id(&field.id)
                            && ids.insert(field.id.as_str())
                            && text_valid(&field.label)
                            && (1..=4096).contains(&field.max_length)
                            && (1..=field.max_length).contains(&field.min_length)
                            && field.max_bytes.is_none_or(|max| (field.min_length..=16384).contains(&max))
                    })
                    && (2..=32).contains(&setup.command.len())
                    && relative(&setup.command[0])
                    && !setup.command[0].starts_with('-')
                    && (!setup.package_script || doc.assets.contains_key(&setup.command[0]))
                    && setup
                        .command
                        .iter()
                        .all(|arg| !arg.is_empty() && arg.len() <= 512 && !arg.chars().any(char::is_control))
                    && setup.command.iter().filter(|arg| *arg == "{file}").count() == 1
                    && setup.request.is_object()
                    && setup.request.to_string().len() <= 16000
                    && relative(&setup.result_file)
            })
            && install.archive.as_ref().is_none_or(|a| {
                url_valid(&a.url)
                    && a.checksum_url.as_deref().is_none_or(url_valid)
                    && a.sha256.as_deref().is_none_or(|digest| {
                        sha256_valid(digest)
                            && a.release.is_none()
                            && a.checksum_url.is_none()
                            && a.sha256_by_php_version.is_empty()
                    })
                    && a.url.contains("{phpVersion}") != a.sha256_by_php_version.is_empty()
                    && (a.sha256_by_php_version.is_empty()
                        || (a.release.is_none() && a.checksum_url.is_none()))
                    && a.sha256_by_php_version.len() <= 16
                    && a.sha256_by_php_version.iter().all(|(version, digest)| {
                        php_module_version(version).is_some() && sha256_valid(digest)
                    })
                    && (1_000..=1_000_000_000).contains(&a.max_archive_bytes)
                    && (a.extract.from_dir.is_empty() || relative(&a.extract.from_dir))
                    && (a.extract.to == "." || relative(&a.extract.to))
                    && a.extract.required_files.len() <= MAX_FILES
                    && a.extract.required_files.iter().all(|f| relative(f))
                    && a.release.as_ref().is_none_or(|r| {
                        url_valid(&r.url)
                            && r.path.len() <= 8
                            && r.path.iter().all(|k| {
                                !k.is_empty()
                                    && k.len() <= 48
                                    && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                            })
                    })
                    && a.url.contains("{version}") == a.release.is_some()
                    && a.checksum_url
                        .as_deref()
                        .is_none_or(|u| u.contains("{version}") == a.release.is_some())
            })
    };
    let group_a = !valid_id(&m.id)
        || m.domain_aliases.iter().any(|alias| !valid_id(alias))
        || m.schema_version != 1
        || !text_valid(&m.name)
        || !text_valid(&m.description)
        || !text_valid(&m.next_step)
        || !matches!(m.http_preference.as_str(), "any" | "apache" | "nginx" | "caddy");
    let invalid_node_tools = m.node_tools.as_ref().is_some_and(|tools| {
        let mut ids = BTreeSet::new();
        !m.node
            || m.node_tools_disabled
            || !valid_id(&tools.dependency)
            || tools.config_files.len() > MAX_FILES
            || tools.config_files.iter().any(|path| !relative(path))
            || !text_valid(&tools.port_label)
            || !text_valid(&tools.runtime_hint)
            || !(1..=16).contains(&tools.actions.len())
            || tools.actions.iter().any(|action| {
                !valid_id(&action.id)
                    || !ids.insert(action.id.as_str())
                    || !valid_id(&action.script)
                    || action.script.starts_with('-')
                    || !m.messages.contains_key(&action.label_key)
                    || action.output_dir.as_ref().is_some_and(|path| !relative(path))
            })
    });
    let group_b = m.install.as_ref().is_some_and(|install| {
        let application = m.application_dir();
        let web_path = m.install_web_path();
        (install.node_scaffold.is_none() && (!m.php || m.node))
            || application.is_none()
            || application.as_deref().is_some_and(|directory| {
                directory.split('/').next().is_some_and(|part| part.eq_ignore_ascii_case(".osp"))
            })
            || (install.node_scaffold.is_some() && application.as_deref() != Some(""))
            || application.as_deref().is_some_and(|directory| {
                !directory.is_empty()
                    && !m.directories.iter().any(|item| item == directory.split('/').next().unwrap())
            })
            || web_path.is_none()
            || install
                .node_scaffold
                .as_ref()
                .is_some_and(|scaffold| web_path.as_deref() != Some(scaffold.output_dir.as_str()))
    }) || !m.database.valid();
    let group_c = invalid_node_tools || m.install.as_ref().is_some_and(|install| !install_valid(install));
    let group_d = m.directories.len() > MAX_FILES
        || m.directories.iter().any(|s| !relative(s))
        || m.application_files.len() > MAX_FILES
        || m.application_files.iter().any(|s| !relative(s))
        || m.readme_path.as_deref().is_some_and(|s| !relative(s))
        || m.messages.len() > MAX_FILES
        || m.messages.keys().any(|k| !message_key_valid(k))
        || m.messages.values().any(|v| !text_valid(v))
        || m.created_message.as_ref().is_some_and(|v| !text_valid(v))
        || [&m.project_root]
            .into_iter()
            .chain(m.web_root.iter())
            .any(|s| s.chars().any(char::is_control) || s.contains(['[', ']']))
        || m.settings.iter().any(|(k, v)| {
            k.is_empty()
                || !k.bytes().all(|b| b.is_ascii_lowercase() || b == b'_' || b.is_ascii_digit())
                || matches!(
                    k.as_str(),
                    "http_engine" | "php_engine" | "node_engine" | "project_root" | "web_root"
                )
                || v.chars().any(char::is_control)
        })
        || doc.assets.len() > MAX_FILES
        || doc.assets.iter().map(|(p, s)| p.len() + s.len()).sum::<usize>() > MAX_BYTES;
    if group_a || group_b || group_c || group_d {
        return Err(invalid());
    }
    let mut examples = BTreeSet::new();
    if m.examples.len() > 16
        || m.examples.iter().enumerate().any(|(index, example)| {
            !valid_id(&example.id)
                || !examples.insert(example.id.as_str())
                || !text_valid(&example.label)
                || example.description.as_ref().is_some_and(|text| !text_valid(text))
                || example.next_step.as_ref().is_some_and(|text| !text_valid(text))
                || example.database.as_ref().is_some_and(|database| !database.valid())
                || example.installer.as_ref().is_some_and(|install| {
                    !text_valid(&install.title)
                        || !text_valid(&install.button)
                        || !text_valid(&install.ready)
                        || !valid_id(&install.directory)
                        || !relative(&install.directory)
                        || !relative(&install.executable)
                        || !install.executable.ends_with(".exe")
                        || install.environment_directory.as_ref().is_some_and(|path| {
                            !relative(path)
                                || path.contains('/')
                                || path.eq_ignore_ascii_case(&install.directory)
                        })
                        || install.arguments.len() > 16
                        || install.build_arguments.len() > 16
                        || install.arguments.iter().chain(&install.build_arguments).any(|arg| {
                            arg.len() > 512 || arg.chars().any(char::is_control)
                        })
                        || !relative(&install.web_root)
                        || install.previous_web_root.as_ref().is_some_and(|path| !relative(path))
                        || install.health_path.as_ref().is_some_and(|path| {
                            path != "/" && !path.strip_prefix('/').is_some_and(|part| {
                                relative(part)
                                    && part
                                        .bytes()
                                        .all(|byte| byte.is_ascii_alphanumeric() || b"/-_.~".contains(&byte))
                            })
                        })
                        || install.tool.as_ref().is_some_and(|tool| {
                            !text_valid(&tool.install_button)
                                || !text_valid(&tool.update_button)
                                || !relative(&tool.executable)
                                || !tool.executable.ends_with(".exe")
                                || tool.version_prefix.trim().is_empty()
                                || tool.version_prefix.len() > 64
                                || tool.version_prefix.chars().any(char::is_control)
                                || doc.example_tool_recipe(tool).is_none()
                        })
                        || doc.example_recipe(install).is_none()
                        || m.install.is_some()
                        || !install.settings.get("backend_enabled").is_some_and(|on| on == "on")
                        || !install.settings.get("backend_ip").is_some_and(|ip| ip == "127.0.0.1")
                        || !install.settings.get("backend_port").is_some_and(|port| port == "{port}")
                        || install.settings.iter().any(|(key, value)| {
                            !matches!(
                                key.as_str(),
                                "backend_enabled" | "backend_ip" | "backend_port" | "app_start_command"
                            ) || value.chars().any(char::is_control)
                        })
                })
                || index > 0
                    && !doc
                        .assets
                        .keys()
                        .any(|path| path.starts_with(&format!("examples/{}/files/", example.id)))
                || index > 0
                    && m.install.is_some()
                    && m.install_placeholder().is_none_or(|path| {
                        !doc.assets.contains_key(&format!("examples/{}/files/{path}", example.id))
                    })
        })
    {
        return Err(invalid());
    }
    let mut names = BTreeSet::new();
    for path in doc.assets.keys() {
        if !relative(path) || path == "starter.json" || !names.insert(path.to_ascii_lowercase()) {
            return Err(invalid());
        }
        let output = path
            .strip_prefix("examples/")
            .and_then(|asset| asset.split_once('/'))
            .filter(|(id, _)| examples.contains(id))
            .map_or(path.as_str(), |(_, asset)| asset);
        if let Some(output) = output.strip_prefix("files/") {
            // The .osp directory is app-owned: project settings, database metadata and
            // installer markers are never shipped inside a starter package.
            if output.eq_ignore_ascii_case(".osp/project.ini")
                || output.eq_ignore_ascii_case(".osp/database.json")
                || output.to_ascii_lowercase().starts_with(".osp/")
                    && output.to_ascii_lowercase().ends_with(".json")
            {
                return Err(invalid());
            }
        }
    }
    if m.install.is_some()
        && m.install_placeholder()
            .is_none_or(|path| !doc.assets.contains_key(&format!("files/{path}")))
    {
        return Err(invalid());
    }
    Ok(())
}
fn digest(doc: &Document) -> String {
    let bytes = serde_json::to_vec(&(&doc.manifest, &doc.assets)).unwrap_or_default();
    format!("{:x}", Sha256::digest(bytes))
}
#[cfg(not(test))]
pub(crate) fn directory() -> Result<PathBuf, CommandError> {
    Ok(std::env::current_exe()?.parent().ok_or_else(invalid)?.join("starters"))
}

#[cfg(test)]
pub(crate) fn directory() -> Result<PathBuf, CommandError> {
    // Cargo places the test executable in deps/, away from the portable resources.
    Ok(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/starters"))
}

pub(crate) fn builtins() -> Result<Vec<Document>, CommandError> {
    let mut packages: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for (path, content) in BUILTIN_ASSETS {
        let (id, path) = path.split_once('/').ok_or_else(invalid)?;
        packages.entry(id.into()).or_default().insert(path.into(), (*content).into());
    }
    packages
        .into_iter()
        .map(|(id, mut assets)| {
            let manifest = serde_json::from_str(&assets.remove("starter.json").ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
            let doc = Document { manifest, assets, revision: None, builtin: true };
            if doc.manifest.id != id {
                return Err(invalid());
            }
            validate(&doc)?;
            Ok(doc)
        })
        .collect()
}
fn builtin_id(id: &str) -> bool {
    BUILTIN_ASSETS.iter().any(|(path, _)| path.strip_suffix("/starter.json") == Some(id))
}
fn read_at(dir: &Path, id: &str) -> Result<Document, CommandError> {
    if !valid_id(id) {
        return Err(invalid());
    }
    let base = child(dir, id)?;
    if !base.is_dir() {
        return Err(invalid());
    }
    safe_tree(&base)?;
    let mut assets = BTreeMap::new();
    fn walk(
        base: &Path,
        dir: &Path,
        assets: &mut BTreeMap<String, String>,
        remaining: &mut usize,
    ) -> Result<(), CommandError> {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.is_dir() {
                walk(base, &path, assets, remaining)?;
            } else {
                if assets.len() >= MAX_FILES || fs::metadata(&path)?.len() > *remaining as u64 {
                    return Err(invalid());
                }
                let text = fs::read_to_string(&path)?;
                *remaining = remaining.checked_sub(text.len()).ok_or_else(invalid)?;
                let name =
                    path.strip_prefix(base).map_err(|_| invalid())?.to_string_lossy().replace('\\', "/");
                assets.insert(name, text);
            }
        }
        Ok(())
    }
    walk(&base, &base, &mut assets, &mut MAX_BYTES.clone())?;
    let raw = assets.remove("starter.json").ok_or_else(invalid)?;
    let manifest: Manifest =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| invalid())?;
    if manifest.id != id {
        return Err(invalid());
    }
    let mut doc = Document { manifest, assets, revision: None, builtin: false };
    validate(&doc)?;
    doc.revision = Some(digest(&doc));
    Ok(doc)
}
pub(crate) fn load(id: &str) -> Result<Document, CommandError> {
    load_at(&directory()?, id)
}
fn load_at(dir: &Path, id: &str) -> Result<Document, CommandError> {
    if builtin_id(id) {
        return builtins()?.into_iter().find(|d| d.manifest.id == id).ok_or_else(invalid);
    }
    read_at(dir, id)
}
pub(crate) fn list() -> Result<Vec<Entry>, CommandError> {
    list_at(&directory()?)
}
fn list_at(dir: &Path) -> Result<Vec<Entry>, CommandError> {
    match fs::symlink_metadata(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        result => {
            result?;
        }
    }
    safe_tree(dir)?;
    let mut list = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if !entry.path().is_dir() || !valid_id(&id) || builtin_id(&id) {
            continue;
        }
        let (document, error) = match read_at(dir, &id) {
            Ok(doc) => (Some(doc), None),
            Err(e) => (None, Some(e)),
        };
        list.push(Entry { id, document, error });
    }
    list.sort_by_key(|e| (e.document.as_ref().map(|d| d.manifest.order).unwrap_or(u32::MAX), e.id.clone()));
    Ok(list)
}

pub(crate) fn available_documents() -> impl Iterator<Item = Document> {
    builtins()
        .unwrap_or_default()
        .into_iter()
        .chain(list().unwrap_or_default().into_iter().filter_map(|entry| entry.document))
}
pub(crate) fn project_node_tools() -> BTreeMap<String, NodeTools> {
    available_documents().filter_map(|doc| Some((doc.manifest.id, doc.manifest.node_tools?))).collect()
}
#[tauri::command]
pub(crate) fn list_project_starters() -> Result<Vec<Entry>, CommandError> {
    list()
}
#[tauri::command]
pub(crate) fn read_project_starter(id: String) -> Result<Document, CommandError> {
    load(&id)
}
fn ensure_dir() -> Result<PathBuf, CommandError> {
    let dir = directory()?;
    if !dir.exists() {
        fs::create_dir(&dir)?;
    }
    safe_tree(&dir)?;
    Ok(fs::canonicalize(dir)?)
}
fn save_at(dir: &Path, doc: &Document) -> Result<Document, CommandError> {
    validate(doc)?;
    let id = &doc.manifest.id;
    if builtin_id(&id) {
        return Err(invalid());
    }
    let target = child(dir, id)?;
    if target.exists() {
        let current = read_at(dir, id)?;
        if current.revision != doc.revision || doc.revision.is_none() {
            return Err(CommandError::new("err.projectWorkspaceConflict"));
        }
    } else if doc.revision.is_some() {
        return Err(CommandError::new("err.projectWorkspaceConflict"));
    }
    let nonce =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| invalid())?.as_nanos();
    let stage = dir.join(format!(".starter-stage-{}-{nonce}", std::process::id()));
    let backup = dir.join(format!(".starter-backup-{}-{nonce}", std::process::id()));
    fs::create_dir(&stage)?;
    let result = (|| {
        let mut assets = doc.assets.clone();
        assets.insert(
            "starter.json".into(),
            serde_json::to_string_pretty(&doc.manifest).map_err(|_| invalid())? + "\n",
        );
        for (name, content) in assets {
            let path = stage.join(name);
            fs::create_dir_all(path.parent().ok_or_else(invalid)?)?;
            let mut out = fs::OpenOptions::new().write(true).create_new(true).open(path)?;
            out.write_all(content.as_bytes())?;
            out.sync_all()?;
        }
        safe_tree(&stage)?;
        if target.exists() {
            safe_tree(&target)?;
            fs::rename(&target, &backup)?;
        }
        if let Err(error) = fs::rename(&stage, &target) {
            if backup.exists() {
                fs::rename(&backup, &target)?;
            }
            return Err(error.into());
        }
        if backup.exists() {
            fs::remove_dir_all(&backup)?;
        }
        read_at(dir, id)
    })();
    if stage.exists() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}
#[tauri::command]
pub(crate) fn save_project_starter(starter: Document) -> Result<Document, CommandError> {
    let _guard = MUTATION.lock().map_err(|_| invalid())?;
    save_at(&ensure_dir()?, &starter)
}
#[tauri::command]
pub(crate) fn delete_project_starter(id: String, revision: String) -> Result<(), CommandError> {
    let _guard = MUTATION.lock().map_err(|_| invalid())?;
    if builtin_id(&id) {
        return Err(invalid());
    }
    let dir = ensure_dir()?;
    if read_at(&dir, &id)?.revision.as_deref() != Some(revision.as_str()) {
        return Err(CommandError::new("err.projectWorkspaceConflict"));
    }
    fs::remove_dir_all(child(&dir, &id)?)?;
    Ok(())
}
#[tauri::command]
pub(crate) fn open_project_starters_folder() -> Result<(), CommandError> {
    crate::paths::hidden_command("explorer.exe").arg(crate::paths::external_path(&ensure_dir()?)).spawn()?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn defaults() -> Result<Vec<Document>, CommandError> {
    list()?
        .into_iter()
        .map(|entry| {
            let mut doc = entry.document.ok_or_else(|| entry.error.unwrap_or_else(invalid))?;
            doc.revision = None;
            Ok(doc)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new(tag: &str) -> Self {
            let nonce =
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let path =
                std::env::temp_dir().join(format!("osp-starters-{tag}-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(fs::canonicalize(path).unwrap())
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sample(id: &str) -> Document {
        let mut doc = load("php").unwrap();
        doc.manifest.id = id.into();
        doc.builtin = false;
        doc
    }

    fn has_null(value: &serde_json::Value) -> bool {
        match value {
            serde_json::Value::Null => true,
            serde_json::Value::Array(items) => items.iter().any(has_null),
            serde_json::Value::Object(map) => map.values().any(has_null),
            _ => false,
        }
    }

    #[test]
    fn shipped_packages_validate_and_omit_absent_optional_sections() {
        for doc in builtins().unwrap().into_iter().chain(defaults().unwrap()) {
            validate(&doc).unwrap();
            let manifest = serde_json::to_value(&doc).unwrap()["manifest"].clone();
            // The editor reads an absent section as "disabled"; a null value made
            // starters without a one-click install crash when opened.
            assert_eq!(
                manifest.get("install").is_some(),
                doc.manifest.install.is_some(),
                "{}",
                doc.manifest.id
            );
            assert!(!manifest.get("install").is_some_and(has_null), "{}", doc.manifest.id);
            if doc.manifest.install.as_ref().is_some_and(|install| install.log.is_none()) {
                assert!(manifest["install"].get("log").is_none(), "{}", doc.manifest.id);
            }
        }
    }

    #[test]
    fn composer_create_project_accepts_safe_version_constraints_and_derives_webroot() {
        let mut doc = load("cakephp").unwrap();
        let install = doc.manifest.install.as_ref().unwrap();
        assert_eq!(install.create_project, "cakephp/app:~5.4");
        assert!(install.scripts);
        assert!(install.supports_php("PHP-8.2") && install.supports_php("PHP-8.5"));
        assert!(!install.supports_php("PHP-8.1"));
        assert_eq!(doc.manifest.install_web_path().as_deref(), Some("webroot"));
        assert_eq!(doc.manifest.install_placeholder().as_deref(), Some("webroot/index.php"));
        validate(&doc).unwrap();

        for valid in ["vendor/package", "vendor/package:~5.4", "vendor/package:^5.4", "vendor/package:5.4.*"]
        {
            doc.manifest.install.as_mut().unwrap().create_project = valid.into();
            validate(&doc).unwrap();
        }
        for invalid in [
            "vendor/package:",
            "vendor/package:~5.4; echo",
            "vendor/package:5.4 || 5.5",
            "--no-scripts",
            "vendor/package:>5.4",
        ] {
            doc.manifest.install.as_mut().unwrap().create_project = invalid.into();
            assert!(validate(&doc).is_err(), "{invalid:?}");
        }

        let mut doc = load("cakephp").unwrap();
        doc.manifest.web_root = Some("{base_dir}\\.osp".into());
        assert!(validate(&doc).is_err());
        let mut doc = load("hyde").unwrap();
        assert_eq!(doc.manifest.install_web_path().as_deref(), Some("application/public"));
        assert_eq!(
            doc.manifest.install_placeholder().as_deref(),
            Some("application/public/index.php")
        );
        doc.manifest.web_root = Some("{base_dir}\\public".into());
        assert!(validate(&doc).is_err());
        let mut doc = load("vite").unwrap();
        doc.manifest.web_root = Some("{base_dir}\\public".into());
        assert!(validate(&doc).is_err());
    }

    #[test]
    fn composer_starters_can_declare_php_module_versions() {
        let mut doc = load("yii3").unwrap();
        doc.manifest.id = "example-app".into();
        doc.manifest.install.as_mut().unwrap().php_versions = ["8.4".into(), "8.5".into()].into();
        validate(&doc).unwrap();
        let install = doc.manifest.install.as_ref().unwrap();
        assert!(install.supports_php("PHP-8.4"));
        assert!(install.supports_php("PHP-8.5"));
        let error = install.require_php("PHP-8.6").unwrap_err();
        assert_eq!(error.code, "err.projectTemplateModule");
        assert_eq!(error.params["module"], "PHP-8.4 / PHP-8.5");

        doc.manifest.install.as_mut().unwrap().php_versions.insert("8.*".into());
        assert!(validate(&doc).is_err());
    }

    #[test]
    fn installer_environment_accepts_dotted_keys_without_allowing_extra_assignments() {
        let mut doc = load("yii3").unwrap();
        doc.manifest.id = "example-app".into();
        doc.manifest.install.as_mut().unwrap().env.insert("service.baseUrl".into(), "{url}".into());
        validate(&doc).unwrap();
        for key in ["", "service..url", ".url", "service.", "service=url", "service\nurl"] {
            let mut invalid = doc.clone();
            invalid.manifest.install.as_mut().unwrap().env.insert(key.into(), "{url}".into());
            assert!(validate(&invalid).is_err(), "{key:?}");
        }
    }

    #[test]
    fn identifiers_reject_reserved_names_and_unsafe_paths() {
        for id in ["", "Empty", "a b", "x/y", "x\\y", "a".repeat(49).as_str(), ".hidden"] {
            assert!(!valid_id(id), "{id:?}");
        }
        assert!(valid_id("php") && valid_id("my-template_2") && valid_id("1x"));
        for path in ["", "..", "../x", "a/../../b", "a\\b", "C:/x", "CON.txt", "x.", "x ", "a//b"] {
            assert!(!relative(path), "{path:?}");
        }
        assert!(relative("files/public/index.php") && relative(".htaccess") && relative("docs/ru.md"));
    }

    #[test]
    fn manifests_reject_unknown_schema_engines_and_protected_outputs() {
        let mut doc = sample("custom");
        assert!(validate(&doc).is_ok());
        doc.manifest.schema_version = 2;
        assert!(validate(&doc).is_err());
        doc = sample("custom");
        doc.manifest.http_preference = "iis".into();
        assert!(validate(&doc).is_err());
        doc = sample("custom");
        doc.manifest.database.engines.push("oracle".into());
        assert!(validate(&doc).is_err());
        doc = sample("custom");
        doc.assets.insert("files/.osp/project.ini".into(), "x".into());
        assert!(validate(&doc).is_err());
        doc = sample("custom");
        doc.assets.insert("files/../escape".into(), "x".into());
        assert!(validate(&doc).is_err());
        doc = sample("custom");
        // Any UTF-8 payload is data; only duplicate case-insensitive names are rejected here.
        doc.assets.insert("Files/x.txt".into(), "a".into());
        doc.assets.insert("files/x.txt".into(), "b".into());
        assert!(validate(&doc).is_err());
    }

    #[test]
    fn disabled_node_tools_do_not_reappear_on_read() {
        let dir = Dir::new("node-tools");
        let mut doc = defaults().unwrap().into_iter().find(|d| d.manifest.node_tools.is_some()).unwrap();
        doc.manifest.node_tools = None;
        doc.manifest.node_tools_disabled = true;
        let doc = save_at(&dir.0, &doc).unwrap();
        assert!(read_at(&dir.0, &doc.manifest.id).unwrap().manifest.node_tools.is_none());
    }

    #[test]
    fn domain_aliases_are_validated_and_preserved_in_a_custom_package() {
        let dir = Dir::new("domain-aliases");
        let mut doc = sample("example-kit");
        doc.manifest.domain_aliases = vec!["exk".into(), "example-app".into()];
        let mut saved = save_at(&dir.0, &doc).unwrap();
        let loaded = read_at(&dir.0, "example-kit").unwrap();
        assert_eq!(loaded.manifest.domain_aliases, doc.manifest.domain_aliases);

        saved.manifest.domain_aliases.push("invalid/alias".into());
        assert_eq!(save_at(&dir.0, &saved).unwrap_err().code, "err.projectTemplateInvalid");
    }

    #[test]
    fn save_roundtrip_revision_conflicts_and_reserved_ids_are_enforced() {
        let dir = Dir::new("save");
        let mut doc = sample("custom");
        doc.revision = None;
        let saved = save_at(&dir.0, &doc).unwrap();
        assert_eq!(saved.manifest.id, "custom");
        assert_eq!(
            saved.revision.as_deref(),
            Some(read_at(&dir.0, "custom").unwrap().revision.as_deref().unwrap())
        );
        assert!(saved.assets.contains_key("files/public/index.php"));

        // A stale revision never overwrites a newer file on disk.
        let mut stale = saved.clone();
        stale.assets.insert("files/extra.txt".into(), "x".into());
        save_at(&dir.0, &stale).unwrap();
        let older = read_at(&dir.0, "custom").unwrap();
        let mut conflicting = older.clone();
        conflicting.manifest.name = Text::Plain("older edit".into());
        conflicting.revision = Some("0".repeat(64));
        assert_eq!(save_at(&dir.0, &conflicting).unwrap_err().code, "err.projectWorkspaceConflict");
        // The current revision still saves.
        save_at(&dir.0, &older).unwrap();

        for id in ["empty", "static", "php", "node"] {
            assert_eq!(save_at(&dir.0, &sample(id)).unwrap_err().code, "err.projectTemplateInvalid");
        }
        // A folder may be created without a prior revision; a missing one cannot be deleted blindly.
        let fresh = sample("fresh");
        save_at(&dir.0, &fresh).unwrap();
        let loaded = read_at(&dir.0, "fresh").unwrap();
        delete_reserved_and_conflicts(&dir.0, &loaded);
    }

    fn delete_reserved_and_conflicts(dir: &Path, loaded: &Document) {
        assert_eq!(
            delete_at(dir, "empty", loaded.revision.clone().unwrap()).unwrap_err().code,
            "err.projectTemplateInvalid"
        );
        assert_eq!(delete_at(dir, "fresh", "stale".into()).unwrap_err().code, "err.projectWorkspaceConflict");
        delete_at(dir, "fresh", loaded.revision.clone().unwrap()).unwrap();
        assert!(!dir.join("fresh").exists());
    }

    #[test]
    fn removing_an_external_package_or_catalog_leaves_builtins_available() {
        let dir = Dir::new("remove-shipped");
        let catalog = dir.0.join("starters");
        fs::create_dir(&catalog).unwrap();
        save_at(&catalog, &sample("example-php")).unwrap();
        for id in ["php", "node"] {
            // Upgrades can leave older copies in the external catalog.
            fs::create_dir(catalog.join(id)).unwrap();
            fs::write(catalog.join(id).join("starter.json"), "{oops").unwrap();
            assert!(load_at(&catalog, id).unwrap().builtin);
        }
        assert_eq!(list_at(&catalog).unwrap().len(), 1);
        assert!(!load_at(&catalog, "example-php").unwrap().builtin);

        fs::remove_dir_all(catalog.join("example-php")).unwrap();
        assert!(list_at(&catalog).unwrap().is_empty());
        assert!(load_at(&catalog, "example-php").is_err());

        fs::remove_dir_all(&catalog).unwrap();
        assert!(list_at(&catalog).unwrap().is_empty());
        assert!(load_at(&catalog, "example-php").is_err());
        for id in ["empty", "static", "php", "node"] {
            assert!(load_at(&catalog, id).unwrap().builtin);
        }
        assert!(!catalog.exists());
    }

    #[test]
    fn a_broken_user_folder_is_reported_without_breaking_the_rest() {
        let dir = Dir::new("broken");
        fs::create_dir(dir.0.join("broken-json")).unwrap();
        fs::write(dir.0.join("broken-json/starter.json"), "{oops").unwrap();
        save_at(&dir.0, &sample("custom")).unwrap();
        let list = list_at(&dir.0).unwrap();
        let entry = list.iter().find(|entry| entry.id == "broken-json").unwrap();
        assert!(entry.document.is_none() && entry.error.is_some());
        assert!(list.iter().any(|entry| entry.id == "custom"));
    }

    fn delete_at(dir: &Path, id: &str, revision: String) -> Result<(), CommandError> {
        if builtin_id(id) {
            return Err(invalid());
        }
        if read_at(dir, id)?.revision.as_deref() != Some(revision.as_str()) {
            return Err(CommandError::new("err.projectWorkspaceConflict"));
        }
        fs::remove_dir_all(child(dir, id)?)?;
        Ok(())
    }
}
