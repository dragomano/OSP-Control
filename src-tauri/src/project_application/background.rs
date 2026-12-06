use std::{io, path::Path};

#[cfg(windows)]
mod windows_process {
    use super::*;
    use std::{
        io::{Read, Write},
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::{Child, Command, Stdio},
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use windows::{
        Win32::{
            Foundation::HANDLE,
            System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
                QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
            },
        },
        core::PCWSTR,
    };

    use crate::paths::{external_path, hidden_command};

    pub(crate) struct Process {
        child: Child,
        job: OwnedHandle,
        output: JoinHandle<Vec<u8>>,
    }

    impl Process {
        pub(crate) fn start(root: &Path, project: &Path, domain: &str) -> io::Result<Self> {
            let mut worker = hidden_command(std::env::current_exe()?);
            worker.arg(super::super::WORKER).arg(external_path(root)).arg(external_path(project)).arg(domain);
            Self::spawn_worker(worker)
        }

        fn spawn_worker(mut worker: Command) -> io::Result<Self> {
            let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }.map_err(io::Error::other)?;
            // SAFETY: CreateJobObjectW returned a new, non-inheritable handle.
            let job = unsafe { OwnedHandle::from_raw_handle(handle.0) };
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            }
            .map_err(io::Error::other)?;
            let mut child =
                worker.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn()?;
            unsafe { AssignProcessToJobObject(handle, HANDLE(child.as_raw_handle())) }
                .map_err(io::Error::other)?;
            let mut input = child.stdin.take().expect("worker stdin is piped");
            input.write_all(&[1])?;
            drop(input);
            let mut error = child.stderr.take().expect("worker stderr is piped");
            let output = thread::spawn(move || {
                const LIMIT: usize = 12000;
                let mut tail = Vec::new();
                let mut buffer = [0; 4096];
                while let Ok(count) = error.read(&mut buffer) {
                    if count == 0 {
                        break;
                    }
                    tail.extend_from_slice(&buffer[..count]);
                    let overflow = tail.len().saturating_sub(LIMIT);
                    tail.drain(..overflow);
                }
                tail
            });
            Ok(Self { child, job, output })
        }

        fn active_processes(&self) -> io::Result<u32> {
            let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            unsafe {
                QueryInformationJobObject(
                    Some(HANDLE(self.job.as_raw_handle())),
                    JobObjectBasicAccountingInformation,
                    (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    None,
                )
            }
            .map_err(io::Error::other)?;
            Ok(accounting.ActiveProcesses)
        }

        pub(crate) fn running(&self) -> io::Result<bool> {
            Ok(self.active_processes()? > 0)
        }

        pub(crate) fn stop(&mut self) -> io::Result<()> {
            unsafe { TerminateJobObject(HANDLE(self.job.as_raw_handle()), 1) }.map_err(io::Error::other)?;
            self.child.wait()?;
            let deadline = Instant::now() + Duration::from_secs(2);
            while self.running()? {
                if Instant::now() >= deadline {
                    return Err(io::Error::from(io::ErrorKind::TimedOut));
                }
                thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        }

        pub(crate) fn finish(mut self) -> (bool, String) {
            let failed = !self.child.wait().is_ok_and(|status| status.success());
            let output = self.output.join().unwrap_or_default();
            (failed, String::from_utf8_lossy(&output).into_owned())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn stops_the_background_worker_and_its_child_processes() {
            let windows = std::env::var_os("SystemRoot").unwrap();
            let mut worker = hidden_command(
                std::path::PathBuf::from(windows).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
            );
            worker.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                r#"if ([Console]::OpenStandardInput().ReadByte() -ne 1) { exit 1 }
                $child = Start-Process -FilePath $env:ComSpec -ArgumentList '/d /c ping -n 25 127.0.0.1' -WindowStyle Hidden -PassThru
                $child.WaitForExit()"#,
            ]);
            let mut process = Process::spawn_worker(worker).unwrap();
            let deadline = Instant::now() + Duration::from_secs(8);
            while process.active_processes().unwrap() < 2 && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(30));
            }
            assert!(process.active_processes().unwrap() >= 2);
            process.stop().unwrap();
            assert!(!process.running().unwrap());
        }
    }
}

#[cfg(windows)]
pub(crate) use windows_process::Process;

#[cfg(not(windows))]
pub(crate) struct Process;

#[cfg(not(windows))]
impl Process {
    pub(crate) fn start(_: &Path, _: &Path, _: &str) -> io::Result<Self> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }

    pub(crate) fn running(&self) -> io::Result<bool> {
        Ok(false)
    }

    pub(crate) fn stop(&mut self) -> io::Result<()> {
        Ok(())
    }

    pub(crate) fn finish(self) -> (bool, String) {
        (false, String::new())
    }
}
