//! Resolve project headers without changing the mailbox's read state.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::thread;

use mailparse::parse_header;
use reqwest::blocking::Client;
use serde::Deserialize;

use super::{Mailbox, Provider, Summary, endpoint, json, valid_message_id};
use crate::panel_api::Project;
use crate::paths::normalize_project_domain;

const PROJECT_HEADER: &str = "X-OSP-Project";
const CACHE_CAPACITY: usize = 4096;
const HEADER_WORKERS: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq)]
enum ProjectHeader {
    Absent,
    Domain(String),
    Invalid,
}

impl ProjectHeader {
    fn parse<'a>(values: impl IntoIterator<Item = &'a str>) -> Self {
        let mut domain = None;
        for value in values {
            let value = value.trim_matches([' ', '\t']);
            if value.len() > 4096 || value.contains(char::is_control) {
                return Self::Invalid;
            }
            let value = if value.contains("=?") {
                let raw = format!("{PROJECT_HEADER}: {value}");
                let Ok((header, _)) = parse_header(raw.as_bytes()) else { return Self::Invalid };
                let Ok(decoded) = header.get_value_utf8() else { return Self::Invalid };
                Cow::Owned(decoded)
            } else {
                Cow::Borrowed(value)
            };
            if value.contains(char::is_control) || value.chars().count() > 253 {
                return Self::Invalid;
            }
            let Ok(value) = normalize_project_domain(&value) else { return Self::Invalid };
            if domain.as_ref().is_some_and(|previous| previous != &value) {
                return Self::Invalid;
            }
            domain = Some(value);
        }
        domain.map_or(Self::Absent, Self::Domain)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Smtp4devHeaders {
    headers: Vec<Smtp4devHeader>,
    mime_parse_error: Option<String>,
}

#[derive(Deserialize)]
struct Smtp4devHeader {
    name: String,
    value: String,
}

fn fetch(mailbox: &Mailbox, client: &Client, id: &str) -> Option<ProjectHeader> {
    // Mailpit also accepts "latest" here. Only look up concrete message IDs.
    if !valid_message_id(id) || id.eq_ignore_ascii_case("latest") {
        return None;
    }
    match mailbox.provider {
        Provider::Mailpit => {
            // Opening the full message would mark it as read.
            let url = endpoint(&mailbox.url, &["api", "v1", "message", id, "headers"]);
            let headers: HashMap<String, Vec<String>> = json(client, url).ok()?;
            let values = headers
                .iter()
                .filter(|(name, _)| name.eq_ignore_ascii_case(PROJECT_HEADER))
                .flat_map(|(_, values)| values.iter().map(String::as_str));
            Some(ProjectHeader::parse(values))
        }
        Provider::Smtp4dev => {
            let url = endpoint(&mailbox.url, &["api", "Messages", id]);
            let response: Smtp4devHeaders = json(client, url).ok()?;
            if response.mime_parse_error.is_some_and(|error| !error.is_empty()) {
                return Some(ProjectHeader::Invalid);
            }
            let values = response
                .headers
                .iter()
                .filter(|header| header.name.eq_ignore_ascii_case(PROJECT_HEADER))
                .map(|header| header.value.as_str());
            Some(ProjectHeader::parse(values))
        }
    }
}

type CacheKey = (String, String);

#[derive(Default)]
struct HeaderCache {
    values: HashMap<CacheKey, ProjectHeader>,
    insertion_order: VecDeque<CacheKey>,
}

impl HeaderCache {
    fn insert(&mut self, key: CacheKey, header: &ProjectHeader) {
        if self.values.contains_key(&key) {
            return;
        }
        if self.values.len() == CACHE_CAPACITY
            && let Some(oldest) = self.insertion_order.pop_front()
        {
            self.values.remove(&oldest);
        }
        self.insertion_order.push_back(key.clone());
        self.values.insert(key, header.clone());
    }
}

static CACHE: LazyLock<Mutex<HeaderCache>> = LazyLock::new(|| Mutex::new(HeaderCache::default()));

fn lookup(mailbox: &Mailbox, client: &Client, messages: &[Summary]) -> Vec<Option<ProjectHeader>> {
    let mut lookups: Vec<_> = {
        let cached = CACHE.lock().unwrap_or_else(|error| error.into_inner());
        messages
            .iter()
            .map(|message| {
                let key = (mailbox.source.clone(), message.id.clone());
                let header = cached.values.get(&key).cloned();
                (key, header)
            })
            .collect()
    };
    let mut pending: Vec<_> = lookups.iter_mut().filter(|(_, header)| header.is_none()).collect();
    if pending.is_empty() {
        return lookups.into_iter().map(|(_, header)| header).collect();
    }
    let chunk_size = pending.len().div_ceil(HEADER_WORKERS);
    thread::scope(|scope| {
        for chunk in pending.chunks_mut(chunk_size) {
            scope.spawn(move || {
                for ((_, id), header) in chunk {
                    *header = fetch(mailbox, client, id);
                }
            });
        }
    });
    let mut cached = CACHE.lock().unwrap_or_else(|error| error.into_inner());
    lookups
        .into_iter()
        .map(|(key, header)| {
            if let Some(header) = &header {
                cached.insert(key, header);
            }
            header
        })
        .collect()
}

pub(super) fn apply(
    mailbox: &Mailbox,
    client: &Client,
    messages: &mut [Summary],
    projects: &[Project],
) -> Vec<bool> {
    let headers = lookup(mailbox, client, messages);
    let domains: HashSet<_> =
        projects.iter().filter_map(|project| normalize_project_domain(&project.domain).ok()).collect();
    messages
        .iter_mut()
        .zip(headers)
        .map(|(message, header)| match header {
            Some(ProjectHeader::Domain(domain)) if domains.contains(&domain) => {
                message.project_domain = Some(domain);
                false
            }
            Some(ProjectHeader::Absent) => true,
            _ => false,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::net::{Ipv4Addr, TcpListener};
    use std::time::Duration;

    use super::*;
    use reqwest::Url;

    #[test]
    fn normalizes_single_domains_and_rejects_ambiguous_values() {
        assert_eq!(ProjectHeader::parse([]), ProjectHeader::Absent);
        assert_eq!(
            ProjectHeader::parse([" \tSHOP.TEST ", "shop.test"]),
            ProjectHeader::Domain("shop.test".into())
        );
        assert_eq!(ProjectHeader::parse(["bücher.test"]), ProjectHeader::Domain("xn--bcher-kva.test".into()));
        assert_eq!(
            ProjectHeader::parse(["=?UTF-8?Q?b=C3=BCcher.test?="]),
            ProjectHeader::Domain("xn--bcher-kva.test".into())
        );
        for values in [
            vec!["shop.test", "other.test"],
            vec!["shop.test, other.test"],
            vec!["https://shop.test/"],
            vec!["shop.test\r\n"],
            vec![""],
        ] {
            assert_eq!(ProjectHeader::parse(values), ProjectHeader::Invalid);
        }
    }

    #[test]
    fn reads_project_headers_using_each_providers_read_only_endpoint() {
        let project = Project {
            domain: "shop.test".into(),
            path: "C:/Example/OSPanel/home/shop.test".into(),
            php: "8.5".into(),
            r#type: "Nginx".into(),
            ssl: false,
            tls: "auto".into(),
        };
        let client = Client::builder().no_proxy().timeout(Duration::from_secs(3)).build().unwrap();
        for (provider, source, route, body) in [
            (
                Provider::Mailpit,
                "mailpit-fixture",
                "/inbox/api/v1/message/fixture-id/headers",
                r#"{"X-Osp-Project":["SHOP.test"],"Subject":["Preview ready"]}"#,
            ),
            (
                Provider::Smtp4dev,
                "smtp4dev-fixture",
                "/inbox/api/Messages/fixture-id",
                r#"{"headers":[{"name":"x-osp-project","value":"SHOP.test"},{"name":"Subject","value":"Preview ready"}]}"#,
            ),
        ] {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let url = Url::parse(&format!("http://{}/inbox/", listener.local_addr().unwrap())).unwrap();
            let server = thread::spawn(move || {
                let (mut connection, _) = listener.accept().unwrap();
                connection.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut lines = BufReader::new(&connection).lines();
                assert_eq!(lines.next().unwrap().unwrap(), format!("GET {route} HTTP/1.1"));
                while !lines.next().unwrap().unwrap().is_empty() {}
                write!(
                    connection,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ).unwrap();
            });
            let mailbox = Mailbox { provider, url, source: source.into() };
            let mut messages = [Summary {
                id: "fixture-id".into(),
                subject: "Preview ready".into(),
                from: "sender@example.test".into(),
                to: vec!["recipient@example.test".into()],
                received_at: "2026-11-25T07:01:00Z".into(),
                recipient_addresses: None,
                project_domain: None,
            }];
            assert_eq!(apply(&mailbox, &client, &mut messages, std::slice::from_ref(&project)), [false]);
            assert_eq!(messages[0].project_domain.as_deref(), Some("shop.test"));
            server.join().unwrap();

            messages[0].project_domain = None;
            assert_eq!(apply(&mailbox, &client, &mut messages, &[]), [false]);
            assert_eq!(messages[0].project_domain, None);
            assert_eq!(apply(&mailbox, &client, &mut messages, std::slice::from_ref(&project)), [false]);
            assert_eq!(messages[0].project_domain.as_deref(), Some("shop.test"));
        }
    }
}
