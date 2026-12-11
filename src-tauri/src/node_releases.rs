//! Stable Windows releases and support windows from the Node.js project.

use std::{collections::BTreeMap, io::Read, time::Duration};

use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::{error::CommandError, paths::unix_now, php_releases::version};

#[derive(Deserialize)]
struct Release {
    version: String,
    files: Vec<String>,
}

#[derive(Deserialize)]
struct Support {
    start: String,
    end: String,
    lts: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeRelease {
    branch: u32,
    available: String,
    channel: &'static str,
}

fn epoch_day(value: &str) -> Option<u64> {
    let mut parts = value.split('-').map(str::parse::<u64>);
    let (year, month, day) = (parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let months = [31, 28 + u64::from(leap), 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if parts.next().is_some()
        || !(1970..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=months[month as usize - 1]).contains(&day)
    {
        return None;
    }
    let days = |y: u64| 365 * y + y / 4 - y / 100 + y / 400;
    Some(days(year - 1) - days(1969) + months[..month as usize - 1].iter().sum::<u64>() + day - 1)
}

fn branches(releases: Vec<Release>, schedule: &BTreeMap<String, Support>, today: u64) -> Vec<NodeRelease> {
    let mut latest = BTreeMap::new();
    for release in releases {
        let Some(tag) = release.version.strip_prefix('v') else { continue };
        let Some(parsed) = version(tag) else { continue };
        if release.files.iter().any(|file| file == "win-x64-zip") {
            latest
                .entry(parsed.0)
                .and_modify(|current: &mut (u32, u32, u32)| {
                    *current = (*current).max(parsed);
                })
                .or_insert(parsed);
        }
    }
    latest
        .into_values()
        .rev()
        .map(|(branch, minor, patch)| {
            let channel = schedule.get(&format!("v{branch}")).map_or("eol", |window| {
                if !epoch_day(&window.start)
                    .zip(epoch_day(&window.end))
                    .is_some_and(|(start, end)| (start..=end).contains(&today))
                {
                    "eol"
                } else if window.lts.as_deref().and_then(epoch_day).is_some_and(|start| today >= start) {
                    "lts"
                } else {
                    "current"
                }
            });
            NodeRelease { branch, available: format!("{branch}.{minor}.{patch}"), channel }
        })
        .collect()
}

fn catalog_error() -> CommandError {
    CommandError::new("err.nodeCatalog")
}

fn json<T: DeserializeOwned>(client: &reqwest::blocking::Client, url: &str) -> Result<T, CommandError> {
    const LIMIT: u64 = 2_000_000;
    let response = client
        .get(url)
        .send()
        .and_then(reqwest::blocking::Response::error_for_status)
        .map_err(|_| catalog_error())?;
    let mut bytes = Vec::new();
    response.take(LIMIT + 1).read_to_end(&mut bytes).map_err(|_| catalog_error())?;
    if bytes.len() as u64 > LIMIT {
        return Err(catalog_error());
    }
    serde_json::from_slice(&bytes).map_err(|_| catalog_error())
}

#[tauri::command]
pub async fn get_node_releases() -> Result<Vec<NodeRelease>, CommandError> {
    tauri::async_runtime::spawn_blocking(release_catalog).await.map_err(|_| catalog_error())?
}

fn client() -> Result<reqwest::blocking::Client, CommandError> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("OSP-Control")
        .build()
        .map_err(|_| catalog_error())
}

fn releases(client: &reqwest::blocking::Client) -> Result<Vec<Release>, CommandError> {
    json(client, "https://nodejs.org/dist/index.json")
}

pub(crate) fn latest_in_branch(major: u32, file: &str) -> Result<Option<String>, CommandError> {
    Ok(releases(&client()?)?
        .into_iter()
        .filter(|release| release.files.iter().any(|package| package == file))
        .filter_map(|release| version(release.version.strip_prefix('v')?))
        .filter(|release| release.0 == major)
        .max()
        .map(|(major, minor, patch)| format!("{major}.{minor}.{patch}")))
}

fn release_catalog() -> Result<Vec<NodeRelease>, CommandError> {
    let client = client()?;
    let releases = releases(&client)?;
    let schedule = json(&client, "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json")?;
    let branches = branches(releases, &schedule, unix_now() / 86_400);
    if branches.is_empty() {
        return Err(catalog_error());
    }
    Ok(branches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_latest_stable_windows_releases_by_major() {
        let releases = serde_json::from_str(
            r#"[
          {"version":"v27.0.0-alpha.1","files":["win-x64-zip"]},
          {"version":"v26.9.0","files":["win-x64-zip"]},
          {"version":"v26.10.1","files":["win-x64-zip"]},
          {"version":"v26.12.0","files":["linux-x64"]},
          {"version":"v24.12.5","files":["win-x64-zip"]}
        ]"#,
        )
        .unwrap();
        let schedule = serde_json::from_str(
            r#"{
          "v26":{"start":"2026-04-01","lts":"2026-10-01","end":"2029-04-01"},
          "v24":{"start":"2025-04-01","end":"2026-04-01"}
        }"#,
        )
        .unwrap();
        let result = branches(releases, &schedule, epoch_day("2026-11-25").unwrap());
        assert_eq!(
            result,
            [
                NodeRelease { branch: 26, available: "26.10.1".into(), channel: "lts" },
                NodeRelease { branch: 24, available: "24.12.5".into(), channel: "eol" },
            ]
        );
    }
}
