//! Samples module working sets and CPU time independently of the webview and panel API.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

const SAMPLE_INTERVAL: Duration = Duration::from_secs(15);
const HOUR_MS: u64 = 3_600_000;

#[derive(Clone, Serialize)]
struct ModuleRam {
    module: String,
    bytes: u64,
}

#[derive(Clone, Serialize)]
struct ModuleCpu {
    module: String,
    percent: f64,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RamSample {
    timestamp: u64,
    bytes: Option<u64>,
    by_module: Vec<ModuleRam>,
    cpu_percent: Option<f64>,
    cpu_by_module: Vec<ModuleCpu>,
}

struct ProcessCpu {
    module: String,
    ticks: u64,
}

type CpuTimes = HashMap<(u32, u64), ProcessCpu>;

#[derive(Default)]
struct ProcessTotals {
    ram: BTreeMap<String, ModuleRam>,
    cpu: CpuTimes,
    incomplete_cpu: bool,
}

struct CpuBaseline {
    generation: u64,
    timestamp: u64,
    measured_at: Instant,
    ticks: CpuTimes,
}

fn cpu_usage(
    previous: &CpuBaseline,
    current: &CpuBaseline,
    logical_processors: u32,
) -> Option<(f64, Vec<ModuleCpu>)> {
    let elapsed = current.measured_at.checked_duration_since(previous.measured_at)?;
    if previous.generation != current.generation
        || current.timestamp <= previous.timestamp
        || logical_processors == 0
        || elapsed.is_zero()
        || elapsed > SAMPLE_INTERVAL * 2
    {
        return None;
    }

    // Reused PIDs have a different creation time. A process started since the
    // previous reading can contribute its entire CPU time to this interval.
    let first_tick = previous.timestamp * 10_000;
    let mut by_module = BTreeMap::<String, (&str, u64)>::new();
    for (key, process) in &current.ticks {
        let delta = previous.ticks.get(key).map_or_else(
            || if key.1 >= first_tick { process.ticks } else { 0 },
            |old| process.ticks.saturating_sub(old.ticks),
        );
        if delta > 0 {
            by_module.entry(process.module.to_lowercase()).or_insert((&process.module, 0)).1 += delta;
        }
    }
    let ticks: u64 = by_module.values().map(|(_, ticks)| ticks).sum();
    let capacity = elapsed.as_secs_f64() * 10_000_000.0 * f64::from(logical_processors);
    // Keep individual shares consistent with the total when sample timing rounds above 100%.
    let capacity = capacity.max(ticks as f64);
    let percent = |ticks| 100.0 * ticks as f64 / capacity;
    Some((
        percent(ticks),
        by_module
            .into_values()
            .map(|(module, ticks)| ModuleCpu { module: module.to_owned(), percent: percent(ticks) })
            .collect(),
    ))
}

pub(crate) fn module_processes_ram(root: &Path) -> Option<u64> {
    Some(module_processes(root, false)?.ram.values().map(|module| module.bytes).sum())
}

#[cfg(windows)]
fn process_module(executable: &Path, modules: &Path) -> Option<String> {
    let mut path = executable.components();
    for parent in modules.components() {
        if path.next()?.as_os_str().to_string_lossy().to_lowercase()
            != parent.as_os_str().to_string_lossy().to_lowercase()
        {
            return None;
        }
    }
    let name = path.next()?.as_os_str();
    let module = if path.next().is_some() { name } else { executable.file_stem()? };
    Some(module.to_string_lossy().into_owned())
}

#[cfg(windows)]
fn module_processes(root: &Path, collect_cpu: bool) -> Option<ProcessTotals> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::ProcessStatus::{
        EnumProcesses, GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows::core::PWSTR;

    let root = std::fs::canonicalize(root).ok()?;
    let modules = std::fs::canonicalize(root.join("modules")).ok()?;
    if modules == root || !modules.starts_with(&root) || !modules.is_dir() {
        return None;
    }
    let modules = crate::paths::external_path(&modules);
    let mut pids = vec![0u32; 1024];
    let mut returned = 0u32;
    loop {
        let capacity = std::mem::size_of_val(pids.as_slice()) as u32;
        unsafe {
            EnumProcesses(pids.as_mut_ptr(), capacity, &mut returned).ok()?;
        }
        if returned < capacity {
            break;
        }
        pids.resize(pids.len() * 2, 0);
    }
    pids.truncate(returned as usize / std::mem::size_of::<u32>());

    let ticks = |value: FILETIME| (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime);
    let mut totals = ProcessTotals::default();
    let mut path_buf = [0u16; 1024];
    for pid in pids.into_iter().filter(|&pid| pid != 0) {
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { continue };
            let mut len = path_buf.len() as u32;
            if QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(path_buf.as_mut_ptr()), &mut len)
                .is_ok()
            {
                let path = String::from_utf16_lossy(&path_buf[..len as usize]);
                if let Some(module) = process_module(Path::new(&path), &modules) {
                    let mut counters = PROCESS_MEMORY_COUNTERS::default();
                    if GetProcessMemoryInfo(handle, &mut counters, std::mem::size_of_val(&counters) as u32)
                        .is_ok()
                    {
                        totals
                            .ram
                            .entry(module.to_lowercase())
                            .or_insert_with(|| ModuleRam { module: module.clone(), bytes: 0 })
                            .bytes += counters.WorkingSetSize as u64;
                    }
                    if collect_cpu {
                        let mut created = FILETIME::default();
                        let mut exited = FILETIME::default();
                        let mut kernel = FILETIME::default();
                        let mut user = FILETIME::default();
                        if GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok()
                        {
                            const UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
                            let start = ticks(created).saturating_sub(UNIX_EPOCH_TICKS);
                            totals.cpu.insert(
                                (pid, start),
                                ProcessCpu { module, ticks: ticks(kernel) + ticks(user) },
                            );
                        } else {
                            totals.incomplete_cpu = true;
                        }
                    }
                }
            }
            let _ = CloseHandle(handle);
        }
    }
    Some(totals)
}

#[cfg(not(windows))]
fn module_processes(_root: &Path, _collect_cpu: bool) -> Option<ProcessTotals> {
    None
}

#[cfg(windows)]
fn logical_processor_count() -> u32 {
    use windows::Win32::System::Threading::{ALL_PROCESSOR_GROUPS, GetActiveProcessorCount};
    unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) }
}

#[cfg(not(windows))]
fn logical_processor_count() -> u32 {
    0
}

#[derive(Default)]
struct History {
    installation: Option<String>,
    generation: u64,
    samples: VecDeque<RamSample>,
}

impl History {
    fn record(&mut self, generation: u64, sample: RamSample) {
        if self.generation != generation {
            return;
        }
        // A system clock correction can move wall time backwards.
        if self.samples.back().is_some_and(|last| last.timestamp > sample.timestamp) {
            self.samples.clear();
        }
        let cutoff = sample.timestamp.saturating_sub(HOUR_MS);
        while self.samples.front().is_some_and(|first| first.timestamp < cutoff) {
            self.samples.pop_front();
        }
        if self.samples.back().is_some_and(|last| last.timestamp == sample.timestamp) {
            self.samples.pop_back();
        }
        self.samples.push_back(sample);
    }
}

pub(crate) struct ModuleRamHistory {
    history: Arc<Mutex<History>>,
    wake: mpsc::Sender<()>,
}

impl ModuleRamHistory {
    pub(crate) fn start() -> std::io::Result<Self> {
        let history = Arc::new(Mutex::new(History::default()));
        let (wake, changes) = mpsc::channel();
        let shared = Arc::clone(&history);
        std::thread::Builder::new().name("module-ram".into()).spawn(move || sample_ram(shared, changes))?;
        Ok(Self { history, wake })
    }
}

fn sample_ram(shared: Arc<Mutex<History>>, changes: mpsc::Receiver<()>) {
    let logical_processors = logical_processor_count();
    let mut previous = None;
    loop {
        while changes.try_recv().is_ok() {}
        let (installation, generation) = {
            let history = shared.lock().unwrap();
            (history.installation.clone(), history.generation)
        };
        let Some(installation) = installation else {
            if changes.recv().is_err() {
                return;
            }
            continue;
        };

        let root = Path::new(&installation);
        // An unavailable selected installation must not fall through to a different root.
        let totals = if root.is_absolute() && root.join("bin").join("osp.bat").is_file() {
            module_processes(root, true)
        } else {
            None
        };
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let mut sample = RamSample { timestamp, ..RamSample::default() };
        let current = totals.and_then(|totals| {
            sample.bytes = Some(totals.ram.values().map(|module| module.bytes).sum());
            sample.by_module = totals.ram.into_values().collect();
            (!totals.incomplete_cpu).then_some(CpuBaseline {
                generation,
                timestamp,
                measured_at: Instant::now(),
                ticks: totals.cpu,
            })
        });
        let usage = previous
            .as_ref()
            .zip(current.as_ref())
            .and_then(|(old, new)| cpu_usage(old, new, logical_processors));
        if let Some((percent, modules)) = usage {
            sample.cpu_percent = Some(percent);
            sample.cpu_by_module = modules;
        }
        previous = current;
        shared.lock().unwrap().record(generation, sample);
        if matches!(changes.recv_timeout(SAMPLE_INTERVAL), Err(mpsc::RecvTimeoutError::Disconnected)) {
            return;
        }
    }
}

#[tauri::command]
pub fn module_ram_history(
    installation_path: Option<String>,
    after: Option<u64>,
    state: tauri::State<'_, ModuleRamHistory>,
) -> RamHistoryUpdate {
    let mut history = state.history.lock().unwrap();
    if history.installation != installation_path {
        history.installation = installation_path;
        history.generation += 1;
        history.samples.clear();
        let _ = state.wake.send(());
    }
    history.since(after)
}

#[derive(Serialize)]
pub(crate) struct RamHistoryUpdate {
    reset: bool,
    samples: Vec<RamSample>,
}

impl History {
    fn since(&self, after: Option<u64>) -> RamHistoryUpdate {
        let known =
            after.and_then(|timestamp| self.samples.iter().position(|sample| sample.timestamp == timestamp));
        RamHistoryUpdate {
            reset: known.is_none(),
            samples: self.samples.iter().skip(known.map_or(0, |index| index + 1)).cloned().collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_the_last_hour_and_distinguishes_unavailable_samples_from_zero() {
        let mut history = History::default();
        history.record(0, RamSample { bytes: Some(50), ..RamSample::default() });
        history.record(0, RamSample { timestamp: 1, ..RamSample::default() });
        history.record(0, RamSample { timestamp: HOUR_MS + 1, bytes: Some(0), ..RamSample::default() });
        assert_eq!(history.samples.len(), 2);
        assert_eq!(history.samples[0].bytes, None);
        assert_eq!(history.samples[1].bytes, Some(0));
    }

    #[test]
    fn drops_a_measurement_that_finishes_after_the_installation_changes() {
        let mut history = History { generation: 1, ..History::default() };
        history.record(0, RamSample { timestamp: 1, bytes: Some(50), ..RamSample::default() });
        assert!(history.samples.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn groups_executables_by_module_directory_and_excludes_neighboring_paths() {
        let modules = Path::new(r"C:\Example\OSPanel\modules");
        let executable = Path::new(r"c:\example\ospanel\MODULES\PHP-8.4\bin\php-cgi.exe");
        assert_eq!(process_module(executable, modules).as_deref(), Some("PHP-8.4"));
        let neighbor = Path::new(r"C:\Example\OSPanel\modules-old\PHP-8.4\bin\php-cgi.exe");
        assert_eq!(process_module(neighbor, modules), None);
    }

    #[test]
    fn normalizes_cpu_time_across_cores_and_does_not_subtract_a_reused_pid() {
        let now = Instant::now();
        let process = |module: &str, ticks| ProcessCpu { module: module.into(), ticks };
        let old = CpuBaseline {
            generation: 1,
            timestamp: 1000,
            measured_at: now,
            ticks: HashMap::from([
                ((8, 1), process("Apache", 10_000_000)),
                ((9, 2), process("PHP", 90_000_000)),
            ]),
        };
        let new = CpuBaseline {
            generation: 1,
            timestamp: 16_000,
            measured_at: now + SAMPLE_INTERVAL,
            ticks: HashMap::from([
                ((8, 1), process("Apache", 40_000_000)),
                ((9, 20_000_000), process("Nginx", 30_000_000)),
            ]),
        };
        let (total, by_module) = cpu_usage(&old, &new, 4).unwrap();
        assert_eq!(total, 10.0);
        assert_eq!(
            by_module.iter().map(|entry| (entry.module.as_str(), entry.percent)).collect::<Vec<_>>(),
            [("Apache", 5.0), ("Nginx", 5.0)]
        );
        let later = CpuBaseline { measured_at: now + SAMPLE_INTERVAL * 3, ..new };
        assert!(cpu_usage(&old, &later, 4).is_none());
    }

    #[test]
    fn history_reads_only_new_samples_and_resets_after_a_gap() {
        let mut history = History::default();
        history.record(0, RamSample { timestamp: 15_000, ..RamSample::default() });
        history.record(0, RamSample { timestamp: 30_000, ..RamSample::default() });
        let update = history.since(Some(15_000));
        assert!(!update.reset);
        assert_eq!(update.samples.len(), 1);
        assert_eq!(update.samples[0].timestamp, 30_000);
        assert!(history.since(Some(30_000)).samples.is_empty());
        assert!(history.since(Some(0)).reset);
        assert_eq!(history.since(None).samples.len(), 2);
    }
}
