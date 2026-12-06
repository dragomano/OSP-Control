use std::{collections::VecDeque, fs, io::Read, path::Path};

const MAX_DOCKERFILE: u64 = 256 * 1024;

#[derive(Clone, Debug)]
pub(super) struct Recipe {
    pub image: String,
    pub workdir: Option<String>,
    pub copies: Vec<(String, String)>,
}

pub(super) fn read(path: &Path) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    let mut text = String::new();
    fs::File::open(path).ok()?.take(MAX_DOCKERFILE + 1).read_to_string(&mut text).ok()?;
    ((text.len() as u64) <= MAX_DOCKERFILE).then_some(text)
}

pub(super) fn target(text: &str, target: Option<&str>) -> Option<Recipe> {
    let mut stages: Vec<(Option<String>, Recipe)> = Vec::new();
    let mut instruction = String::new();
    let mut heredocs = VecDeque::new();
    for line in text.lines() {
        if let Some((delimiter, strip_tabs)) = heredocs.front() {
            let line = if *strip_tabs { line.trim_start_matches('\t') } else { line };
            if line == delimiter {
                heredocs.pop_front();
            }
            continue;
        }
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(part) = line.strip_suffix('\\') {
            instruction.push_str(part);
            instruction.push(' ');
            continue;
        }
        instruction.push_str(line);
        let mut words = instruction.split_whitespace();
        let operation = words.next().unwrap_or_default().to_ascii_uppercase();
        if matches!(operation.as_str(), "RUN" | "COPY" | "ADD") {
            heredocs.extend(words.clone().filter_map(|word| {
                let marker = word.strip_prefix("<<")?;
                let (marker, strip_tabs) = marker.strip_prefix('-').map_or((marker, false), |m| (m, true));
                let marker = marker.trim_matches(['\'', '"']);
                (!marker.is_empty()).then(|| (marker.to_owned(), strip_tabs))
            }));
            if !heredocs.is_empty() {
                instruction.clear();
                continue;
            }
        }
        match operation.as_str() {
            "FROM" => {
                if let Some(image) = words.find(|word| !word.starts_with("--")) {
                    let name = words
                        .next()
                        .filter(|word| word.eq_ignore_ascii_case("as"))
                        .and_then(|_| words.next())
                        .map(str::to_ascii_lowercase);
                    let recipe = stages
                        .iter()
                        .find(|(name, _)| {
                            name.as_deref().is_some_and(|name| name.eq_ignore_ascii_case(image))
                        })
                        .map(|(_, recipe)| recipe.clone())
                        .unwrap_or_else(|| Recipe { image: image.into(), workdir: None, copies: Vec::new() });
                    stages.push((name, recipe));
                }
            }
            "WORKDIR" => {
                if let Some((_, recipe)) = stages.last_mut() {
                    if let Some(path) = words.next().filter(|path| !path.contains('$')) {
                        if path.starts_with('/') {
                            recipe.workdir = Some(path.into());
                        } else if let Some(workdir) = &mut recipe.workdir {
                            workdir.push('/');
                            workdir.push_str(path);
                        }
                    }
                }
            }
            "COPY" | "ADD" => {
                if let Some((_, recipe)) = stages.last_mut() {
                    let mut arguments = instruction[operation.len()..].trim();
                    while arguments.starts_with("--") {
                        let (flag, rest) =
                            arguments.split_once(char::is_whitespace).unwrap_or((arguments, ""));
                        // Paths in another Docker stage do not resolve on the host.
                        if flag.starts_with("--from") {
                            arguments = "";
                            break;
                        }
                        arguments = rest.trim_start();
                    }
                    let paths = if arguments.starts_with('[') {
                        serde_json::from_str::<Vec<String>>(arguments).unwrap_or_default()
                    } else {
                        arguments.split_whitespace().map(str::to_owned).collect()
                    };
                    if let Some((target, sources)) = paths.split_last()
                        && !sources.iter().any(|part| part.starts_with("--") || part.contains("://"))
                    {
                        recipe.copies.extend(sources.iter().map(|source| (source.clone(), target.clone())));
                    }
                }
            }
            _ => {}
        }
        instruction.clear();
    }
    match target {
        Some(target) => stages
            .into_iter()
            .find(|(name, _)| name.as_deref().is_some_and(|name| name.eq_ignore_ascii_case(target)))
            .map(|(_, r)| r),
        None => stages.pop().map(|(_, recipe)| recipe),
    }
}
