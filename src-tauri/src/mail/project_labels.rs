//! Correlate captured messages with OSPanel's PHP mail logs.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

use chrono::{DateTime, NaiveDateTime, TimeZone};
use chrono_tz::Tz;
use mailparse::{MailAddr, addrparse, parse_header};

use super::Summary;
use crate::panel_api::Project;
use crate::paths::{external_path, is_valid_module_name, normalize_project_domain};

const LOG_TAIL_BYTES: u64 = 1024 * 1024;
// PHP logs before sending and its timestamps have second precision.
const SEND_WINDOW_SECONDS: i64 = 5;

struct MessageKey {
    received_at: i64,
    subject: String,
    recipients: Vec<String>,
}

impl MessageKey {
    fn new(message: &Summary) -> Option<Self> {
        let to = message.recipient_addresses.as_ref().unwrap_or(&message.to);
        Some(Self {
            received_at: DateTime::parse_from_rfc3339(&message.received_at).ok()?.timestamp(),
            subject: message.subject.trim().to_owned(),
            recipients: recipients(to.iter().map(String::as_str))?,
        })
    }
}

type MessageKeys = BTreeMap<i64, Vec<(usize, MessageKey)>>;

fn index_messages(messages: &[Summary]) -> MessageKeys {
    let mut keys = MessageKeys::new();
    for (index, message) in messages.iter().enumerate() {
        if let Some(key) = MessageKey::new(message) {
            keys.entry(key.received_at).or_default().push((index, key));
        }
    }
    keys
}

enum Evidence {
    None,
    Unique(PathBuf),
    Ambiguous,
}

pub(super) fn annotate(root: &Path, messages: &mut [Summary], projects: &[Project], allow_php_log: &[bool]) {
    if !allow_php_log.iter().any(|&allow| allow) {
        return;
    }
    let Some(paths) = log_paths(root) else { return };
    if paths.is_empty() {
        return;
    }
    let keys = index_messages(messages);
    if keys.is_empty() {
        return;
    }
    let mut evidence: Vec<_> = messages.iter().map(|_| Evidence::None).collect();
    for path in paths {
        if scan_log(&path, &keys, &mut evidence).is_err() {
            return;
        }
    }
    // Use all candidates to detect a shared log entry, including explicitly labelled messages.
    for (entry, &allow) in evidence.iter_mut().zip(allow_php_log) {
        if !allow {
            *entry = Evidence::None;
        }
    }
    if evidence.iter().any(|entry| matches!(entry, Evidence::Unique(_))) {
        apply_labels(messages, evidence, projects);
    }
}

fn log_paths(root: &Path) -> Option<HashSet<PathBuf>> {
    let logs = root.join("logs").canonicalize().ok()?;
    if !logs.starts_with(root) || logs == root {
        return None;
    }
    let mut paths = HashSet::new();
    for entry in fs::read_dir(&logs).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !is_valid_module_name(name)
            || !name.to_ascii_lowercase().starts_with("php-")
            || !entry.file_type().ok()?.is_dir()
        {
            continue;
        }
        let path = match entry.path().join("php_mail.log").canonicalize() {
            Ok(path) => path,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if !path.starts_with(&logs) || !path.is_file() {
            return None;
        }
        paths.insert(path);
    }
    Some(paths)
}

fn scan_log(path: &Path, keys: &MessageKeys, evidence: &mut [Evidence]) -> io::Result<()> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let start = len.saturating_sub(LOG_TAIL_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(len - start).read_to_end(&mut bytes)?;
    scan_entries(&bytes, start > 0, keys, evidence);
    Ok(())
}

fn scan_entries(bytes: &[u8], truncated: bool, keys: &MessageKeys, evidence: &mut [Evidence]) {
    let mut lines = bytes.split_inclusive(|&byte| byte == b'\n');
    if truncated {
        lines.next();
        let oldest = lines.clone().find_map(log_line).map(|(time, _)| time);
        for (&received_at, messages) in keys {
            if oldest.is_none_or(|oldest| oldest > received_at - SEND_WINDOW_SECONDS) {
                for (index, _) in messages {
                    evidence[*index] = Evidence::Ambiguous;
                }
            }
        }
    }
    for (time, details) in lines.filter_map(log_line) {
        let mut candidates =
            keys.range(time..=time + SEND_WINDOW_SECONDS).flat_map(|(_, messages)| messages).peekable();
        if candidates.peek().is_none() {
            continue;
        }
        let Some((script, subject, recipients)) = log_details(details) else { continue };
        let mut matches = candidates
            .filter_map(|(index, key)| {
                (key.subject == subject && key.recipients == recipients).then_some(*index)
            })
            .peekable();
        if let Some(first) = matches.next() {
            if matches.peek().is_none() && matches!(evidence[first], Evidence::None) {
                evidence[first] = Evidence::Unique(PathBuf::from(script));
            } else {
                evidence[first] = Evidence::Ambiguous;
                for index in matches {
                    evidence[index] = Evidence::Ambiguous;
                }
            }
        }
    }
}

fn log_line(line: &[u8]) -> Option<(i64, &str)> {
    let line = std::str::from_utf8(line.strip_suffix(b"\n")?).ok()?.trim_end_matches('\r');
    let (date, details) = line.strip_prefix('[')?.split_once("] mail() on [")?;
    let (local, zone) = date.rsplit_once(' ')?;
    let time = if let Ok(zone) = zone.parse::<Tz>() {
        let local = NaiveDateTime::parse_from_str(local, "%d-%b-%Y %H:%M:%S").ok()?;
        zone.from_local_datetime(&local).single()?.timestamp()
    } else {
        DateTime::parse_from_str(date, "%d-%b-%Y %H:%M:%S %z").ok()?.timestamp()
    };
    Some((time, details))
}

fn log_details(details: &str) -> Option<(&str, String, Vec<String>)> {
    let (location, fields) = details.split_once("]: To: ")?;
    let (script, line) = location.rsplit_once(':')?;
    line.parse::<u32>().ok()?;
    let (to, headers) = fields.split_once(" -- Headers: ")?;
    let (_, subject) = headers.split_once(" -- Subject: ")?;
    let header = format!("Subject: {subject}");
    let (subject, _) = parse_header(header.as_bytes()).ok()?;
    Some((script, subject.get_value().trim().to_owned(), recipients([to])?))
}

fn recipients<'a>(lists: impl IntoIterator<Item = &'a str>) -> Option<Vec<String>> {
    let mut addresses = Vec::new();
    for list in lists {
        let parsed = addrparse(list).ok()?;
        for address in parsed.iter() {
            match address {
                MailAddr::Single(single) => addresses.push(normalize_address(&single.addr)?),
                MailAddr::Group(group) => {
                    for single in &group.addrs {
                        addresses.push(normalize_address(&single.addr)?);
                    }
                }
            }
        }
    }
    addresses.sort_unstable();
    addresses.dedup();
    (!addresses.is_empty()).then_some(addresses)
}

fn normalize_address(address: &str) -> Option<String> {
    let (local, domain) = address.rsplit_once('@')?;
    (!local.is_empty() && !domain.is_empty()).then(|| format!("{local}@{}", domain.to_ascii_lowercase()))
}

fn path_key(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() || path.components().any(|component| component == Component::ParentDir) {
        return None;
    }
    let path = external_path(path);
    if cfg!(windows) { Some(PathBuf::from(path.to_str()?.to_lowercase())) } else { Some(path) }
}

fn apply_labels(messages: &mut [Summary], evidence: Vec<Evidence>, projects: &[Project]) {
    let roots: Vec<_> = projects
        .iter()
        .filter_map(|project| {
            let domain = normalize_project_domain(&project.domain).ok()?;
            let configured = path_key(Path::new(&project.path))?;
            let canonical = fs::canonicalize(&project.path).ok().and_then(|path| path_key(&path));
            Some((domain, configured, canonical))
        })
        .collect();
    for (message, result) in messages.iter_mut().zip(evidence) {
        let Evidence::Unique(script) = result else { continue };
        // The script path is evidence from the log. Only use it for comparison.
        let Some(script) = path_key(&script) else { continue };
        let mut matches = roots.iter().filter(|(_, configured, canonical)| {
            script.starts_with(configured) || canonical.as_ref().is_some_and(|root| script.starts_with(root))
        });
        if let Some((domain, _, _)) = matches.next()
            && matches.next().is_none()
        {
            message.project_domain = Some(domain.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(domain: &str) -> Project {
        let home = if cfg!(windows) { "C:/Example/OSPanel/home" } else { "/example/ospanel/home" };
        Project {
            domain: domain.into(),
            path: format!("{home}/{domain}"),
            php: "8.5".into(),
            r#type: "Nginx".into(),
            ssl: false,
            tls: "auto".into(),
        }
    }

    fn message() -> Summary {
        Summary {
            id: "fixture".into(),
            subject: "Café preview".into(),
            from: "shared@example.test".into(),
            to: vec!["reader@example.test".into(), "second@example.test".into()],
            received_at: "2026-11-25T07:01:00.125Z".into(),
            recipient_addresses: None,
            project_domain: None,
        }
    }

    fn entry(path: &str, time: &str) -> String {
        format!(
            "[25-Nov-2026 {time}] mail() on [{path}/public/index.php:52]: To: second@EXAMPLE.TEST, \"Example, Reader\" <reader@example.test> -- Headers: From: shared@example.test -- Subject: =?UTF-8?Q?Caf=C3=A9_preview?=\r\n"
        )
    }

    fn match_entries(messages: &mut [Summary], projects: &[Project], entries: &[(String, bool)]) {
        let keys = index_messages(messages);
        let mut evidence: Vec<_> = messages.iter().map(|_| Evidence::None).collect();
        for (log, truncated) in entries {
            scan_entries(log.as_bytes(), *truncated, &keys, &mut evidence);
        }
        apply_labels(messages, evidence, projects);
    }

    #[test]
    fn assigns_a_project_from_a_unique_mail_log_entry() {
        let shop = project("shop.test");
        let lookalike = project("shop.test.backup");
        let log = entry(&shop.path, "12:00:59 Asia/Yekaterinburg")
            + &entry(&lookalike.path, "12:00:59 UTC")
            + &entry(&lookalike.path, "12:01:01 Asia/Yekaterinburg");
        let mut messages = [message()];
        match_entries(&mut messages, &[shop, lookalike], &[(log, false)]);
        assert_eq!(messages[0].project_domain.as_deref(), Some("shop.test"));
    }

    #[test]
    fn leaves_multiple_matching_entries_unlabelled_even_when_one_path_is_unknown() {
        let shop = project("shop.test");
        let other = project("other.test");
        let logs =
            [(entry(&shop.path, "12:00:59 +0500"), false), (entry(&other.path, "07:01:00 UTC"), false)];
        let mut messages = [message()];
        match_entries(&mut messages, &[shop], &logs);
        assert_eq!(messages[0].project_domain, None);
    }

    #[test]
    fn leaves_shared_project_directories_and_shared_log_entries_unlabelled() {
        let shop = project("shop.test");
        let mut alias = project("alias.test");
        alias.path.clone_from(&shop.path);
        let logs = [(entry(&shop.path, "07:01:00 UTC"), false)];
        let mut messages = [message()];
        match_entries(&mut messages, &[shop.clone(), alias], &logs);
        assert_eq!(messages[0].project_domain, None);

        let mut messages = [message(), Summary { id: "other".into(), ..message() }];
        match_entries(&mut messages, &[shop], &logs);
        assert!(messages.iter().all(|message| message.project_domain.is_none()));
    }

    #[test]
    fn leaves_messages_unlabelled_when_the_log_tail_may_hide_another_match() {
        let shop = project("shop.test");
        let log = format!("partial entry\n{}", entry(&shop.path, "07:00:59 UTC"));
        let mut messages = [message()];
        match_entries(&mut messages, &[shop], &[(log, true)]);
        assert_eq!(messages[0].project_domain, None);
    }

    #[test]
    fn ignores_paths_that_merely_share_a_project_directory_prefix() {
        let shop = project("shop.test");
        let log = entry(&format!("{}-other", shop.path), "07:01:00 UTC");
        let mut messages = [message()];
        match_entries(&mut messages, &[shop], &[(log, false)]);
        assert_eq!(messages[0].project_domain, None);
    }
}
