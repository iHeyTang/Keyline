use super::{friendly, mole_installation, mole_process, MoleMonitorUpdate};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read},
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
};
use tauri::ipc::Channel;

const MAX_SAMPLE_BYTES: u64 = 256 * 1024;
static ACTIVE: Mutex<Option<Arc<Monitor>>> = Mutex::new(None);

struct Monitor {
    id: String,
    stopped: AtomicBool,
    child: Mutex<Option<Child>>,
}

impl Monitor {
    fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    fn interrupt(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Ok(mut child) = self.child.lock() {
            if let Some(child) = child.as_mut() {
                terminate(child);
            }
        }
    }

    fn collect(
        &self,
        mut command: Command,
        mut sample: impl FnMut(Value) -> Result<(), String>,
    ) -> Result<(), String> {
        let stdout = {
            let mut running = self.child.lock().map_err(friendly)?;
            if self.stopped() {
                return Ok(());
            }
            let mut child = command
                .process_group(0)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(friendly)?;
            let stdout = child.stdout.take().expect("monitor stdout is piped");
            *running = Some(child);
            stdout
        };
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        let result = loop {
            line.clear();
            match (&mut reader)
                .take(MAX_SAMPLE_BYTES + 1)
                .read_until(b'\n', &mut line)
            {
                _ if self.stopped() => break Ok(()),
                Ok(0) => break Err("Mole 已停止返回系统状态。".into()),
                Ok(size) if size as u64 > MAX_SAMPLE_BYTES => {
                    break Err("Mole 系统状态数据过大。".into());
                }
                Ok(_) => match serde_json::from_slice::<Value>(&line) {
                    Ok(data) if data.is_object() => {
                        if let Err(error) = sample(data) {
                            break Err(error);
                        }
                    }
                    _ => break Err("Mole 返回了无法读取的系统状态。".into()),
                },
                Err(error) => break Err(friendly(error)),
            }
        };
        if let Some(mut child) = self.child.lock().map_err(friendly)?.take() {
            terminate(&mut child);
            let _ = child.wait();
        }
        result
    }
}

fn terminate(child: &mut Child) {
    // The worker owns reaping. Holding the child lock prevents signalling an
    // already reaped process group if stop and EOF race.
    if !matches!(child.try_wait(), Ok(Some(_))) {
        unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
        let _ = child.kill();
    }
}

pub(super) fn start(id: String, updates: Channel<MoleMonitorUpdate>) -> Result<(), String> {
    let monitor = Arc::new(Monitor {
        id,
        stopped: AtomicBool::new(false),
        child: Mutex::new(None),
    });
    let worker = monitor.clone();
    let mut active = ACTIVE.lock().map_err(friendly)?;
    thread::Builder::new()
        .name("mole-monitor".into())
        .spawn(move || {
            let result = mole_installation()
                .ok_or_else(|| "请先安装 Mole。".to_owned())
                .and_then(|(path, _)| {
                    worker.collect(
                        mole_process(&path, &["status", "--watch", "--interval", "1s"]),
                        |data| {
                            updates
                                .send(MoleMonitorUpdate::Sample { data })
                                .map_err(friendly)
                        },
                    )
                });
            if !worker.stopped() {
                if let Err(error) = result {
                    let _ = updates.send(MoleMonitorUpdate::Failed { error });
                }
            }
            if let Ok(mut active) = ACTIVE.lock() {
                if active
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &worker))
                {
                    active.take();
                }
            }
        })
        .map_err(friendly)?;
    if let Some(prior) = active.replace(monitor) {
        prior.interrupt();
    }
    Ok(())
}

pub(in crate::extensions::system_utilities) fn stop(id: Option<&str>) {
    if let Ok(mut active) = ACTIVE.lock() {
        if active
            .as_ref()
            .is_some_and(|monitor| id.is_none_or(|id| id == monitor.id))
        {
            if let Some(monitor) = active.take() {
                monitor.interrupt();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn delivers_samples_before_exit_and_reaps_the_process_on_stop() {
        let monitor = Arc::new(Monitor {
            id: "fixture".into(),
            stopped: AtomicBool::new(false),
            child: Mutex::new(None),
        });
        let (send, receive) = mpsc::channel();
        let worker = monitor.clone();
        let task = thread::spawn(move || {
            let mut command = Command::new("/bin/sh");
            command.args([
                "-c",
                r#"printf '%s\n' '{"sample":1}' '{"sample":2}'; exec /bin/sleep 30"#,
            ]);
            worker.collect(command, |sample| send.send(sample).map_err(friendly))
        });
        let first = receive.recv_timeout(Duration::from_secs(3));
        let second = receive.recv_timeout(Duration::from_secs(3));
        monitor.interrupt();
        assert!(task.join().unwrap().is_ok());
        assert_eq!(first.unwrap()["sample"], 1);
        assert_eq!(second.unwrap()["sample"], 2);
        assert!(monitor.child.lock().unwrap().is_none());
    }
}
