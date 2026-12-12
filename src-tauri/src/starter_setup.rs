//! Run a starter's declared setup command with the project's saved database.
use crate::{
    composer_installer,
    error::CommandError,
    paths::{external_path, hidden_command, normalize_project_domain},
    project_database::{self, Database},
    project_starters::{Document, InstallSetup, SetupField, SetupFieldKind},
    project_workspace::child,
    starter_install::{CODES, chain_dir, create_sqlite_file},
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::ipc::Channel;

pub(crate) type Inputs = BTreeMap<String, String>;

fn field_value<'a>(field: &SetupField, value: &'a str) -> &'a str {
    if matches!(field.kind, SetupFieldKind::Password) { value } else { value.trim() }
}

fn valid_field(field: &SetupField, value: &str) -> bool {
    let value = field_value(field, value);
    (field.min_length..=field.max_length).contains(&value.chars().count())
        && field.max_bytes.is_none_or(|limit| value.len() <= limit)
        && match field.kind {
            SetupFieldKind::Identifier => {
                value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            }
            SetupFieldKind::Email => {
                !value.chars().any(|c| c.is_control() || c.is_whitespace())
                    && value.split_once('@').is_some_and(|(local, domain)| {
                        !local.is_empty()
                            && !domain.contains('@')
                            && domain
                                .split_once('.')
                                .is_some_and(|(host, tld)| !host.is_empty() && !tld.is_empty())
                    })
            }
            SetupFieldKind::Password => !value.contains('\0'),
            SetupFieldKind::Text => !value.chars().any(char::is_control),
        }
}

pub(crate) fn validate(
    setup: Option<&InstallSetup>,
    database: Option<&Database>,
    inputs: Option<&Inputs>,
) -> Result<(), CommandError> {
    let active = setup.filter(|_| database.is_some_and(|db| db.engine != "none"));
    match (active, inputs) {
        (None, None) => Ok(()),
        (Some(setup), Some(inputs))
            if inputs.len() == setup.fields.len()
                && setup
                    .fields
                    .iter()
                    .all(|field| inputs.get(&field.id).is_some_and(|value| valid_field(field, value))) =>
        {
            Ok(())
        }
        _ => Err(CommandError::new("err.installSetupInput")),
    }
}

fn render(request: &mut Value, values: &BTreeMap<String, Value>) -> Result<(), CommandError> {
    match request {
        Value::Object(map) => map.values_mut().try_for_each(|node| render(node, values)),
        Value::Array(items) => items.iter_mut().try_for_each(|node| render(node, values)),
        Value::String(template) if template.contains('{') => {
            let invalid = || CommandError::new("err.projectTemplateInvalid");
            if let Some(token) = template.strip_prefix('{').and_then(|s| s.strip_suffix('}'))
                && let Some(value) = values.get(token)
            {
                *request = value.clone();
                return Ok(());
            }
            let mut text = String::new();
            for part in template.split_inclusive('}') {
                if let Some((prefix, token)) = part.split_once('{') {
                    let token = token.strip_suffix('}').ok_or_else(invalid)?;
                    text.push_str(prefix);
                    text.push_str(values.get(token).and_then(Value::as_str).ok_or_else(invalid)?);
                } else {
                    text.push_str(part);
                }
            }
            *template = text;
            Ok(())
        }
        _ => Ok(()),
    }
}

fn setup_script(
    doc: &Document,
    setup: &InstallSetup,
    stage: &Path,
    application: &Path,
) -> Result<PathBuf, CommandError> {
    let entry = &setup.command[0];
    if !setup.package_script {
        return chain_dir(application, entry);
    }
    let source = doc.assets.get(entry).ok_or_else(crate::project_starters::invalid)?;
    let path = child(stage, "setup-script.php")?;
    fs::OpenOptions::new().write(true).create_new(true).open(&path)?.write_all(source.as_bytes())?;
    Ok(path)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn configure(
    root: &Path,
    project: &Path,
    domain: &str,
    application: &Path,
    php: &str,
    doc: &Document,
    setup: &InstallSetup,
    sqlite_dir: &str,
    language: &str,
    inputs: &Inputs,
    channel: &Channel<composer_installer::Progress>,
) -> Result<bool, CommandError> {
    let stage = application.parent().ok_or_else(|| CommandError::new("err.installPayload"))?;
    let module = child(&child(root, "modules")?, php)?;
    let executable = child(&module, "php.exe")?;
    let ini = child(&module, "php.ini")?;
    let result_file = chain_dir(application, &setup.result_file)?;
    let script = setup_script(doc, setup, stage, application)?;
    if !executable.is_file() || !ini.is_file() || !script.is_file() || result_file.exists() {
        return Err(CommandError::new("err.installEnvironment"));
    }
    let domain = normalize_project_domain(domain)?;
    let url = composer_installer::application_url(&CODES, root, project, &domain)?;
    composer_installer::progress(channel, "database", String::new());
    let connection = project_database::provision(root, project, stage)?
        .ok_or_else(|| CommandError::new("err.projectWorkspaceConflict"))?;
    let db = &connection.db;
    let server = db.engine != "sqlite";
    let database = if server {
        project_database::require_empty(root, stage, &connection)?;
        db.name.clone()
    } else {
        create_sqlite_file(application, sqlite_dir, &db.name)?
    };
    let family = db.engine.split('-').next().unwrap_or_default().to_ascii_lowercase();
    let driver = setup.drivers.get(&family).ok_or_else(|| CommandError::new("err.projectDatabaseInvalid"))?;
    let mut values: BTreeMap<_, _> = [
        ("url", json!(url)),
        ("domain", json!(domain)),
        ("language", json!(language)),
        ("dbDriver", json!(driver)),
        ("dbDatabase", json!(database)),
        ("dbHost", json!(connection.host)),
        ("dbPort", json!(connection.port)),
        ("dbUsername", json!(db.username)),
        ("dbPassword", json!(db.password)),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_string(), value))
    .collect();
    for field in &setup.fields {
        let value = inputs.get(&field.id).ok_or_else(|| CommandError::new("err.installSetupInput"))?;
        values.insert(format!("input.{}", field.id), json!(field_value(field, value)));
    }
    let mut settings = setup.request.clone();
    render(&mut settings, &values)?;
    let request = child(stage, "setup-request.json")?;
    let run = || -> Result<(), CommandError> {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&request)?;
        serde_json::to_writer(&mut file, &settings).map_err(|_| CommandError::new("err.installFailed"))?;
        file.flush()?;
        drop(file);
        let mut command = hidden_command(external_path(&executable));
        command
            .current_dir(external_path(application))
            .arg("-c")
            .arg(external_path(&ini))
            .arg(external_path(&script))
            .env("PHPRC", external_path(&ini));
        for arg in &setup.command[1..] {
            if arg == "{file}" {
                command.arg(external_path(&request));
            } else {
                command.arg(arg);
            }
        }
        composer_installer::progress(channel, "configuring", String::new());
        // Installer exceptions may include connection details. Keep raw output private.
        let private_output = Channel::new(|_| Ok(()));
        composer_installer::run(&CODES, &mut command, &private_output)
    };
    let result = run();
    let removed = fs::remove_file(&request);
    if result.is_err() || !result_file.is_file() {
        return Err(CommandError::new("err.installSetupFailed").with("name", &db.name));
    }
    removed?;
    Ok(server)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_a_package_command_outside_the_publishable_payload() {
        let mut doc = crate::project_starters::load("flarum").unwrap();
        doc.manifest.id = "example-forum".into();
        let setup = doc.manifest.install.as_mut().unwrap().setup.as_mut().unwrap();
        setup.package_script = true;
        setup.command[0] = "example.php".into();
        assert!(crate::project_starters::validate(&doc).is_err());
        let source = "<?php exit(0);";
        doc.assets.insert("example.php".into(), source.into());
        crate::project_starters::validate(&doc).unwrap();

        let temporary = tempfile::tempdir().unwrap();
        let stage = fs::canonicalize(temporary.path()).unwrap();
        let application = stage.join("application");
        fs::create_dir(&application).unwrap();
        let setup = doc.manifest.install.as_ref().unwrap().setup.as_ref().unwrap();
        let script = setup_script(&doc, setup, &stage, &application).unwrap();
        assert_eq!(script.parent(), Some(stage.as_path()));
        assert_eq!(fs::read_to_string(script).unwrap(), source);
        assert_eq!(fs::read_dir(application).unwrap().count(), 0);
    }
}
