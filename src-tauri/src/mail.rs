//! Inbox and read status from the active OSPanel mail capture module.

mod project_headers;
mod project_labels;

use std::collections::{HashSet, hash_map::DefaultHasher};
use std::hash::{Hash, Hasher};
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use reqwest::{
    Certificate, StatusCode, Url,
    blocking::{Client, RequestBuilder},
    redirect::Policy,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::error::CommandError;
use crate::panel_api::{
    active_profile_settings, api_json, dat_field, dat_node_map, dat_string_value, projects_from_api,
};
use crate::paths::{normalize_project_domain, resolve_installation};

const PAGE_SIZE: u32 = 30;
const PROJECT_SCAN_PAGE_SIZE: u32 = 100;
const MAX_RESPONSE: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Hash)]
enum Provider {
    Mailpit,
    Smtp4dev,
}

struct Mailbox {
    provider: Provider,
    url: Url,
    source: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    id: String,
    subject: String,
    from: String,
    to: Vec<String>,
    received_at: String,
    #[serde(skip)]
    recipient_addresses: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_domain: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Message {
    #[serde(flatten)]
    summary: Summary,
    cc: Vec<String>,
    bcc: Vec<String>,
    html: String,
    text: String,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum Inbox {
    Disabled,
    Ready { source: String, messages: Vec<Summary>, total: u32, page_size: u32 },
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MailpitAddress {
    name: String,
    address: String,
}

impl MailpitAddress {
    fn display(self) -> String {
        if self.name.is_empty() || self.name == self.address {
            self.address
        } else if self.address.is_empty() {
            self.name
        } else {
            format!("{} <{}>", self.name, self.address)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MailpitSummary {
    #[serde(rename = "ID")]
    id: String,
    subject: String,
    from: Option<MailpitAddress>,
    to: Option<Vec<MailpitAddress>>,
    #[serde(alias = "Date")]
    created: String,
}

fn mailpit_addresses(addresses: Option<Vec<MailpitAddress>>) -> Vec<String> {
    addresses.unwrap_or_default().into_iter().map(MailpitAddress::display).collect()
}

impl From<MailpitSummary> for Summary {
    fn from(message: MailpitSummary) -> Self {
        let recipient_addresses =
            message.to.as_ref().map(|to| to.iter().map(|recipient| recipient.address.clone()).collect());
        Self {
            id: message.id,
            subject: message.subject,
            from: message.from.map(MailpitAddress::display).unwrap_or_default(),
            to: mailpit_addresses(message.to),
            received_at: message.created,
            recipient_addresses,
            project_domain: None,
        }
    }
}

#[derive(Deserialize)]
struct MailpitInbox {
    messages_count: u32,
    messages: Option<Vec<MailpitSummary>>,
}

#[derive(Deserialize)]
struct MailpitUnread {
    unread: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MailpitMessage {
    #[serde(flatten)]
    summary: MailpitSummary,
    cc: Option<Vec<MailpitAddress>>,
    bcc: Option<Vec<MailpitAddress>>,
    #[serde(rename = "HTML")]
    html: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Smtp4devSummary {
    id: String,
    subject: Option<String>,
    from: Option<String>,
    to: Option<Vec<String>>,
    received_date: String,
}

impl From<Smtp4devSummary> for Summary {
    fn from(message: Smtp4devSummary) -> Self {
        Self {
            id: message.id,
            subject: message.subject.unwrap_or_default(),
            from: message.from.unwrap_or_default(),
            to: message.to.unwrap_or_default(),
            received_at: message.received_date,
            recipient_addresses: None,
            project_domain: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Smtp4devInbox {
    row_count: u32,
    results: Vec<Smtp4devSummary>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Smtp4devUnreadPage {
    row_count: u32,
    results: Vec<Smtp4devReadState>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Smtp4devReadState {
    is_unread: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Smtp4devMessage {
    #[serde(flatten)]
    summary: Smtp4devSummary,
    cc: Option<Vec<String>>,
    bcc: Option<Vec<String>>,
    has_html_body: bool,
    has_plain_text_body: bool,
}

fn unavailable() -> CommandError {
    CommandError::new("err.mailUnavailable")
}

fn mailbox(modules: &serde_json::Value, root: &Path) -> Result<Option<Mailbox>, CommandError> {
    let modules = dat_node_map(modules).ok_or_else(|| CommandError::new("err.panelNotReady"))?;
    let mut enabled = false;
    for (name, module) in modules {
        let provider = if name.eq_ignore_ascii_case("Mailpit") {
            Provider::Mailpit
        } else if name.eq_ignore_ascii_case("Smtp4dev") {
            Provider::Smtp4dev
        } else {
            continue;
        };
        if dat_field(module, "enabled").map(dat_string_value).as_deref() != Some("on") {
            continue;
        }
        enabled = true;
        let handle = dat_field(module, "handle").and_then(|value| value.get("_value"));
        if !handle.and_then(serde_json::Value::as_i64).is_some_and(|value| value >= 0) {
            continue;
        }
        let profile = dat_field(module, "profile").map(dat_string_value).unwrap_or_default();
        let target = active_profile_settings(module, &profile)
            .and_then(|settings| dat_field(settings, "web_ui_url"))
            .map(dat_string_value)
            .ok_or_else(unavailable)?;
        let url = web_url(&target)?;
        let mut hasher = DefaultHasher::new();
        (root, provider, profile, &url).hash(&mut hasher);
        return Ok(Some(Mailbox { provider, url, source: format!("{:016x}", hasher.finish()) }));
    }
    if enabled { Err(CommandError::new("err.mailModuleStopped")) } else { Ok(None) }
}

fn web_url(target: &str) -> Result<Url, CommandError> {
    let mut url = Url::parse(target.trim()).map_err(|_| unavailable())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(unavailable());
    }
    url.set_fragment(None);
    url.set_query(None);
    Ok(url)
}

fn client(root: &Path, url: &Url) -> Result<Client, CommandError> {
    let mut builder = Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(5))
        .redirect(Policy::none())
        .no_proxy();
    if url.scheme() == "https" {
        // OSPanel can serve its module UI with its own CA. Keep certificate and hostname validation enabled.
        let ca = root.join("data/ssl/root/cert.crt");
        if let Ok(path) = ca.canonicalize()
            && path.starts_with(root)
            && let Ok(pem) = std::fs::read(path)
            && let Ok(certificate) = Certificate::from_pem(&pem)
        {
            builder = builder.add_root_certificate(certificate);
        }
    }
    builder.build().map_err(|_| unavailable())
}

fn endpoint(base: &Url, segments: &[&str]) -> Url {
    let mut url = base.clone();
    url.path_segments_mut().unwrap().pop_if_empty().extend(segments.iter().copied());
    url
}

fn read(client: &Client, url: Url, accept: &str) -> Result<Vec<u8>, CommandError> {
    let response =
        client.get(url).header(reqwest::header::ACCEPT, accept).send().map_err(|_| unavailable())?;
    if response.status() == StatusCode::NOT_FOUND {
        return Err(CommandError::new("err.mailMessageMissing"));
    }
    if !response.status().is_success() {
        return Err(unavailable());
    }
    let mut bytes = Vec::new();
    response.take(MAX_RESPONSE + 1).read_to_end(&mut bytes).map_err(|_| unavailable())?;
    if bytes.len() as u64 > MAX_RESPONSE {
        return Err(CommandError::new("err.mailTooLarge"));
    }
    Ok(bytes)
}

fn json<T: DeserializeOwned>(client: &Client, url: Url) -> Result<T, CommandError> {
    serde_json::from_slice(&read(client, url, "application/json")?).map_err(|_| unavailable())
}

fn text(client: &Client, url: Url) -> Result<String, CommandError> {
    String::from_utf8(read(client, url, "text/plain")?).map_err(|_| unavailable())
}

impl Mailbox {
    fn smtp4dev_page_url(&self, page: u32, page_size: u32) -> Url {
        let mut url = endpoint(&self.url, &["api", "Messages"]);
        url.query_pairs_mut()
            .append_pair("page", &page.to_string())
            .append_pair("pageSize", &page_size.to_string());
        url
    }

    fn unread_count(&self, client: &Client) -> Result<u32, CommandError> {
        match self.provider {
            Provider::Mailpit => {
                let mut url = endpoint(&self.url, &["api", "v1", "messages"]);
                url.query_pairs_mut().append_pair("limit", "1");
                let result: MailpitUnread = json(client, url)?;
                Ok(result.unread)
            }
            Provider::Smtp4dev => {
                let fetch = |page, size| {
                    let mut url = self.smtp4dev_page_url(page, size);
                    url.query_pairs_mut()
                        .append_pair("sortColumn", "isUnread")
                        .append_pair("sortIsDescending", "true");
                    json(client, url)
                };
                count_sorted_unread(fetch)
            }
        }
    }

    fn list(
        &self,
        client: &Client,
        root: &Path,
        page: u32,
        query: &str,
        project_domain: Option<&str>,
    ) -> Result<Inbox, CommandError> {
        let annotate = |messages: &mut [Summary]| {
            if messages.is_empty() {
                return;
            }
            let projects = projects_from_api(root);
            if projects.is_empty() {
                return;
            }
            let allow_php_log = project_headers::apply(self, client, messages, &projects);
            project_labels::annotate(root, messages, &projects, &allow_php_log);
        };
        let (messages, total) = if let Some(domain) = project_domain {
            list_project_messages(page, query, domain, annotate, |page, query| {
                self.list_page(client, page, PROJECT_SCAN_PAGE_SIZE, query)
            })?
        } else {
            let (mut messages, total) = self.list_page(client, page, PAGE_SIZE, query)?;
            annotate(&mut messages);
            (messages, total)
        };
        Ok(Inbox::Ready { source: self.source.clone(), messages, total, page_size: PAGE_SIZE })
    }

    fn list_page(
        &self,
        client: &Client,
        page: u32,
        page_size: u32,
        query: &str,
    ) -> Result<(Vec<Summary>, u32), CommandError> {
        let (messages, total) = match self.provider {
            Provider::Mailpit => {
                let route = if query.is_empty() { "messages" } else { "search" };
                let mut url = endpoint(&self.url, &["api", "v1", route]);
                url.query_pairs_mut()
                    .append_pair("start", &(page * page_size).to_string())
                    .append_pair("limit", &page_size.to_string());
                if !query.is_empty() {
                    url.query_pairs_mut().append_pair("query", query);
                }
                let inbox: MailpitInbox = json(client, url).map_err(list_error)?;
                (
                    inbox.messages.unwrap_or_default().into_iter().map(Summary::from).collect(),
                    inbox.messages_count,
                )
            }
            Provider::Smtp4dev => {
                let mut url = self.smtp4dev_page_url(page + 1, page_size);
                if !query.is_empty() {
                    url.query_pairs_mut().append_pair("searchTerms", query);
                }
                let inbox: Smtp4devInbox = json(client, url).map_err(list_error)?;
                (inbox.results.into_iter().map(Summary::from).collect(), inbox.row_count)
            }
        };
        Ok((messages, total))
    }

    fn message(&self, client: &Client, id: &str) -> Result<Message, CommandError> {
        match self.provider {
            Provider::Mailpit => {
                // Mailpit marks the message as read when its detail endpoint is opened.
                let message: MailpitMessage =
                    json(client, endpoint(&self.url, &["api", "v1", "message", id]))?;
                Ok(Message {
                    summary: message.summary.into(),
                    cc: mailpit_addresses(message.cc),
                    bcc: mailpit_addresses(message.bcc),
                    html: message.html,
                    text: message.text,
                })
            }
            Provider::Smtp4dev => {
                let parts = ["api", "Messages", id];
                let message: Smtp4devMessage = json(client, endpoint(&self.url, &parts))?;
                let body = |present, part| {
                    if present {
                        text(client, endpoint(&self.url, &["api", "Messages", id, part]))
                    } else {
                        Ok(String::new())
                    }
                };
                let result = Message {
                    summary: message.summary.into(),
                    cc: message.cc.unwrap_or_default(),
                    bcc: message.bcc.unwrap_or_default(),
                    html: body(message.has_html_body, "html")?,
                    text: body(message.has_plain_text_body, "plaintext")?,
                };
                // The preview remains available if smtp4dev fails to save the read status.
                let _ = client
                    .post(endpoint(&self.url, &["api", "Messages", id, "markRead"]))
                    .timeout(Duration::from_secs(2))
                    .send();
                Ok(result)
            }
        }
    }

    fn deletion_request(&self, client: &Client, id: &str) -> RequestBuilder {
        match self.provider {
            Provider::Mailpit => client
                .delete(endpoint(&self.url, &["api", "v1", "messages"]))
                // An absent or empty IDs array deletes the whole inbox in Mailpit.
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(serde_json::json!({ "IDs": [id] }).to_string()),
            Provider::Smtp4dev => client.delete(endpoint(&self.url, &["api", "Messages", id])),
        }
    }
}

fn collect_messages(
    mut fetch: impl FnMut(u32) -> Result<(Vec<Summary>, u32), CommandError>,
) -> Result<Vec<Summary>, CommandError> {
    let (mut messages, total) = fetch(0)?;
    for page in 1..total.div_ceil(PROJECT_SCAN_PAGE_SIZE) {
        let (batch, _) = fetch(page)?;
        if batch.is_empty() {
            break;
        }
        messages.extend(batch);
    }
    // Arrivals during a scan can shift provider pages and repeat a message ID.
    let mut ids = HashSet::new();
    messages.retain(|message| ids.insert(message.id.clone()));
    Ok(messages)
}

fn list_project_messages(
    page: u32,
    query: &str,
    domain: &str,
    annotate: impl FnOnce(&mut [Summary]),
    mut fetch: impl FnMut(u32, &str) -> Result<(Vec<Summary>, u32), CommandError>,
) -> Result<(Vec<Summary>, u32), CommandError> {
    let mut messages = collect_messages(|page| fetch(page, ""))?;
    // Include all candidates in attribution before search can hide a conflicting message.
    annotate(&mut messages);
    messages.retain(|message| message.project_domain.as_deref() == Some(domain));
    if !query.is_empty() && !messages.is_empty() {
        let matches: HashSet<_> =
            collect_messages(|page| fetch(page, query))?.into_iter().map(|message| message.id).collect();
        messages.retain(|message| matches.contains(&message.id));
    }
    let total = messages.len() as u32;
    let messages = messages.into_iter().skip((page * PAGE_SIZE) as usize).take(PAGE_SIZE as usize).collect();
    Ok((messages, total))
}

fn count_sorted_unread(
    mut fetch: impl FnMut(u32, u32) -> Result<Smtp4devUnreadPage, CommandError>,
) -> Result<u32, CommandError> {
    // smtp4dev exposes a paged list ordered by IsUnread. The first page covers small counts,
    // and single-row probes find the boundary without fetching the rest of a large inbox.
    let first = fetch(1, PAGE_SIZE)?;
    let unread = first.results.iter().take_while(|message| message.is_unread).count() as u32;
    if unread < PAGE_SIZE {
        return Ok(unread);
    }
    let (mut low, mut high) = (unread, first.row_count);
    while low < high {
        let page = low + (high - low).div_ceil(2);
        if fetch(page, 1)?.results.first().is_some_and(|message| message.is_unread) {
            low = page;
        } else {
            high = page - 1;
        }
    }
    Ok(low)
}

fn list_error(error: CommandError) -> CommandError {
    if error.code == "err.mailMessageMissing" { unavailable() } else { error }
}

fn active_mailbox(root: &Path) -> Result<Option<Mailbox>, CommandError> {
    let modules = api_json(root, "/getmodules").ok_or_else(|| CommandError::new("err.panelNotReady"))?;
    mailbox(&modules, root)
}

#[tauri::command]
pub async fn mail_unread_count(custom_path: String) -> Result<u32, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_installation(Some(&custom_path))?.canonicalize()?;
        let Some(mailbox) = active_mailbox(&root)? else { return Ok(0) };
        mailbox.unread_count(&client(&root, &mailbox.url)?)
    })
    .await
    .map_err(|_| unavailable())?
}

#[tauri::command]
pub async fn list_mail(
    custom_path: Option<String>,
    page: u32,
    query: String,
    project_domain: Option<String>,
) -> Result<Inbox, CommandError> {
    if page >= i32::MAX as u32 / PAGE_SIZE || query.chars().count() > 256 {
        return Err(unavailable());
    }
    let project_domain = project_domain.as_deref().map(normalize_project_domain).transpose()?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = resolve_installation(custom_path.as_deref())?.canonicalize()?;
        let Some(mailbox) = active_mailbox(&root)? else { return Ok(Inbox::Disabled) };
        mailbox.list(&client(&root, &mailbox.url)?, &root, page, query.trim(), project_domain.as_deref())
    })
    .await
    .map_err(|_| unavailable())?
}

fn valid_message_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn message_target(
    custom_path: Option<&str>,
    source: &str,
    id: &str,
) -> Result<(Mailbox, Client), CommandError> {
    if !valid_message_id(id) {
        return Err(CommandError::new("err.mailMessageMissing"));
    }
    let root = resolve_installation(custom_path)?.canonicalize()?;
    let mailbox = active_mailbox(&root)?
        .filter(|mailbox| mailbox.source == source)
        .ok_or_else(|| CommandError::new("err.mailMessageMissing"))?;
    let client = client(&root, &mailbox.url)?;
    Ok((mailbox, client))
}

#[tauri::command]
pub async fn read_mail(
    custom_path: Option<String>,
    source: String,
    id: String,
) -> Result<Message, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (mailbox, client) = message_target(custom_path.as_deref(), &source, &id)?;
        mailbox.message(&client, &id)
    })
    .await
    .map_err(|_| unavailable())?
}

#[tauri::command]
pub async fn delete_mail(
    custom_path: Option<String>,
    source: String,
    id: String,
) -> Result<(), CommandError> {
    let failed = || CommandError::new("err.mailDeleteFailed");
    tauri::async_runtime::spawn_blocking(move || {
        let (mailbox, client) = message_target(custom_path.as_deref(), &source, &id)?;
        let response = mailbox.deletion_request(&client, &id).send().map_err(|_| failed())?;
        if response.status().is_success() { Ok(()) } else { Err(failed()) }
    })
    .await
    .map_err(|_| failed())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const FIXTURE_ROOT: &str = "C:/Example/OSPanel";

    fn node(fields: &[(&str, Value)]) -> Value {
        json!({ "_children": fields.iter().map(|(key, value)| json!({ "key": key, "value": value })).collect::<Vec<_>>() })
    }

    fn module(enabled: bool, handle: i64, url: &str) -> Value {
        node(&[
            ("enabled", json!({ "_value": enabled })),
            ("handle", json!({ "_value": handle })),
            ("profile", json!({ "_value": "preview" })),
            ("profiles", node(&[("preview", node(&[("web_ui_url", json!({ "_value": url }))]))])),
        ])
    }

    #[test]
    fn chooses_running_capture_from_live_profile() {
        let mailpit = module(true, 42, "https://mailpit.test:8443/inbox/");
        let stopped = module(false, -1, "http://smtp4dev.test/");
        let modules = node(&[("Mailpit", mailpit), ("Smtp4dev", stopped)]);
        let active = mailbox(&modules, Path::new(FIXTURE_ROOT)).unwrap().unwrap();
        assert!(matches!(active.provider, Provider::Mailpit));
        assert_eq!(
            endpoint(&active.url, &["api", "v1", "messages"]).as_str(),
            "https://mailpit.test:8443/inbox/api/v1/messages"
        );

        let smtp4dev = module(true, 7, "http://smtp4dev.test/");
        let next = mailbox(&node(&[("Smtp4dev", smtp4dev)]), Path::new(FIXTURE_ROOT)).unwrap().unwrap();
        assert!(matches!(next.provider, Provider::Smtp4dev));
        assert_ne!(active.source, next.source);
        let other_installation = mailbox(&modules, Path::new("C:/Example/OtherPanel")).unwrap().unwrap();
        assert_ne!(active.source, other_installation.source);
    }

    #[test]
    fn distinguishes_disabled_capture_from_failed_start() {
        let root = Path::new(FIXTURE_ROOT);
        assert!(mailbox(&node(&[("Mailpit", module(false, -1, ""))]), root).unwrap().is_none());
        let waiting = mailbox(&node(&[("Smtp4dev", module(true, -1, ""))]), root);
        assert!(matches!(waiting, Err(error) if error.code == "err.mailModuleStopped"));
        assert!(web_url("file:///C:/fixture").is_err());
        assert!(web_url("http://fixture:secret@mailpit.test/").is_err());
    }

    #[test]
    fn delete_targets_only_the_selected_message() {
        let base = Url::parse("http://mail.test:8080/").unwrap();
        let client = Client::new();
        let id = "597f90f7-dbb1-4b4c-a557-15818ebd0adb";
        let mailpit = Mailbox { provider: Provider::Mailpit, url: base.clone(), source: String::new() };
        let request = mailpit.deletion_request(&client, id).build().unwrap();
        assert_eq!(request.method(), reqwest::Method::DELETE);
        assert_eq!(request.url().path(), "/api/v1/messages");
        assert_eq!(request.headers()[reqwest::header::CONTENT_TYPE], "application/json");
        let body: Value = serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body, json!({ "IDs": [id] }));

        let smtp4dev = Mailbox { provider: Provider::Smtp4dev, url: base, source: String::new() };
        let request = smtp4dev.deletion_request(&client, id).build().unwrap();
        assert_eq!(request.method(), reqwest::Method::DELETE);
        assert_eq!(request.url().path(), format!("/api/Messages/{id}"));
    }

    #[test]
    fn counts_smtp4dev_unread_across_page_boundaries() {
        for (total, unread) in [(0, 0), (75, 0), (75, 29), (75, 30), (75, 61), (75, 75)] {
            let mut requests = 0;
            let count = count_sorted_unread(|page, size| {
                requests += 1;
                let start = (page - 1) * size;
                let results = (start..(start + size).min(total))
                    .map(|index| Smtp4devReadState { is_unread: index < unread })
                    .collect();
                Ok(Smtp4devUnreadPage { row_count: total, results })
            })
            .unwrap();
            assert_eq!(count, unread);
            assert!(requests <= if unread < PAGE_SIZE { 1 } else { 7 });
        }
    }

    #[test]
    fn filters_and_paginates_project_mail_across_provider_pages() {
        let total = PROJECT_SCAN_PAGE_SIZE + PAGE_SIZE + 10;
        let fetch = |page, query: &str| {
            let ids: Vec<_> = (0..total)
                .filter(|&id| query.is_empty() || id <= PROJECT_SCAN_PAGE_SIZE || id == total - 1)
                .collect();
            let messages = ids
                .iter()
                .skip((page * PROJECT_SCAN_PAGE_SIZE) as usize)
                .take(PROJECT_SCAN_PAGE_SIZE as usize)
                .map(|&id| {
                    Summary::from(Smtp4devSummary {
                        id: id.to_string(),
                        from: None,
                        to: None,
                        subject: None,
                        received_date: "2026-11-25T07:01:00Z".into(),
                    })
                })
                .collect();
            Ok((messages, ids.len() as u32))
        };
        let annotate = |messages: &mut [Summary]| {
            assert_eq!(messages.len(), total as usize);
            for message in &mut messages[PROJECT_SCAN_PAGE_SIZE as usize..] {
                message.project_domain = Some("shop.test".into());
            }
        };
        let (messages, count) = list_project_messages(1, "", "shop.test", annotate, fetch).unwrap();
        assert_eq!(count, PAGE_SIZE + 10);
        assert_eq!(messages.len(), 10);
        assert_eq!(messages[0].id, (PROJECT_SCAN_PAGE_SIZE + PAGE_SIZE).to_string());

        let (messages, count) = list_project_messages(0, "body match", "shop.test", annotate, fetch).unwrap();
        assert_eq!(count, 2);
        let ids: Vec<_> = messages.into_iter().map(|message| message.id).collect();
        assert_eq!(ids, [PROJECT_SCAN_PAGE_SIZE.to_string(), (total - 1).to_string()]);
    }

    #[test]
    fn normalizes_actual_provider_response_shapes() {
        let value: MailpitMessage = serde_json::from_value(json!({
            "ID": "fixture-id", "Date": "2026-11-25T12:01:00+05:00", "Subject": "Preview ready",
            "From": { "Name": "Fixture", "Address": "sender@example.test" },
            "To": [{ "Name": "", "Address": "recipient@example.test" }], "Cc": null, "Bcc": [],
            "HTML": "<p>Preview ready</p>", "Text": "Preview ready"
        }))
        .unwrap();
        let summary = Summary::from(value.summary);
        assert_eq!(summary.from, "Fixture <sender@example.test>");
        assert_eq!(summary.to, ["recipient@example.test"]);
        assert_eq!(summary.received_at, "2026-11-25T12:01:00+05:00");
        assert_eq!(value.html, "<p>Preview ready</p>");

        let value: Smtp4devMessage = serde_json::from_value(json!({
            "id": "597f90f7-dbb1-4b4c-a557-15818ebd0adb", "receivedDate": "2026-11-25T07:01:00Z",
            "subject": null, "from": "sender@example.test", "to": ["recipient@example.test"],
            "cc": [], "bcc": [], "hasHtmlBody": false, "hasPlainTextBody": true
        }))
        .unwrap();
        let summary = Summary::from(value.summary);
        assert_eq!(summary.subject, "");
        assert!(value.has_plain_text_body);
        assert!(!value.has_html_body);
    }
}
