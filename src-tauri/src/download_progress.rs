use std::{
    io::{self, Read, Write},
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::ipc::Channel;

#[derive(Serialize)]
pub(crate) struct DownloadProgress {
    received: u64,
    total: Option<u64>,
}

pub(crate) type DownloadChannel = Channel<Option<DownloadProgress>>;

pub(crate) fn copy(
    mut source: impl Read,
    mut target: impl Write,
    total: Option<u64>,
    mut report: impl FnMut(u64, Option<u64>),
) -> io::Result<u64> {
    let interval = Duration::from_millis(100);
    let mut last_sent = Instant::now();
    let mut reported = 0;
    let mut received = 0;
    let mut buffer = [0; 64 * 1024];
    report(0, total);
    loop {
        let count = match source.read(&mut buffer) {
            Ok(0) => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        target.write_all(&buffer[..count])?;
        received += count as u64;
        if last_sent.elapsed() >= interval {
            report(received, total);
            reported = received;
            last_sent = Instant::now();
        }
    }
    if received != reported {
        report(received, total);
    }
    Ok(received)
}

pub(crate) fn transfer(
    source: impl Read,
    target: impl Write,
    total: Option<u64>,
    channel: &DownloadChannel,
) -> io::Result<u64> {
    let size = copy(source, target, total, |received, total| {
        let _ = channel.send(Some(DownloadProgress { received, total }));
    })?;
    // Later phases such as verification and installation have no byte count.
    let _ = channel.send(None);
    Ok(size)
}
