use super::{
    capture_read, friendly, mole_installation, mole_process, mole_smc::AppleSmc, MoleMonitorUpdate,
};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read},
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::ipc::Channel;

const MAX_SAMPLE_BYTES: u64 = 256 * 1024;
static ACTIVE: Mutex<BTreeMap<String, Arc<Monitor>>> = Mutex::new(BTreeMap::new());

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

fn process_field(line: &str) -> Option<(&str, &str)> {
    line.trim_start().split_once(char::is_whitespace)
}

fn process_reading(line: &str) -> Option<Value> {
    let (pid, line) = process_field(line)?;
    let (cpu, line) = process_field(line)?;
    let (rss, name) = process_field(line)?;
    let pid = pid.parse::<u32>().ok()?;
    let cpu = cpu.parse::<f64>().ok()?;
    let memory_bytes = rss.parse::<u64>().ok()?.checked_mul(1024)?;
    let name = name.trim();
    (cpu.is_finite() && cpu >= 0.0 && !name.is_empty()).then(|| {
        serde_json::json!({ "pid": pid, "name": name, "cpu": cpu, "memory_bytes": memory_bytes })
    })
}

fn sample_processes(monitor: &Monitor) -> Option<Vec<Value>> {
    // Mole's status stream exposes only a short list of top processes.
    let mut command = Command::new("/bin/ps");
    command
        .args(["-A", "-ww", "-r", "-o", "pid=,pcpu=,rss=,ucomm="])
        .env("LC_ALL", "C");
    let captured = capture_read(
        command,
        1024 * 1024,
        Duration::from_millis(500),
        &|| monitor.stopped(),
        "进程采样超时。",
    )
    .ok()?;
    (captured.code == 0 && !captured.truncated).then(|| {
        captured
            .stdout
            .lines()
            .filter_map(process_reading)
            .collect()
    })
}

fn gpu_utilization(output: &str) -> Option<f64> {
    output
        .match_indices("\"Device Utilization %\"=")
        .filter_map(|(index, key)| {
            output[index + key.len()..]
                .split(|character: char| !character.is_ascii_digit())
                .next()?
                .parse::<f64>()
                .ok()
                .filter(|value| *value <= 100.0)
        })
        .reduce(f64::max)
}

fn sample_gpu(monitor: &Monitor) -> Option<f64> {
    let mut command = Command::new("/usr/sbin/ioreg");
    command.args(["-r", "-c", "IOAccelerator", "-d", "1", "-w", "0"]);
    let captured = capture_read(
        command,
        1024 * 1024,
        Duration::from_millis(300),
        &|| monitor.stopped(),
        "GPU 采样超时。",
    )
    .ok()?;
    (captured.code == 0 && !captured.truncated)
        .then(|| gpu_utilization(&captured.stdout))
        .flatten()
}

pub(super) fn start(
    window: String,
    id: String,
    updates: Channel<MoleMonitorUpdate>,
) -> Result<(), String> {
    let monitor = Arc::new(Monitor {
        id,
        stopped: AtomicBool::new(false),
        child: Mutex::new(None),
    });
    let worker = monitor.clone();
    let worker_window = window.clone();
    let mut active = ACTIVE.lock().map_err(friendly)?;
    thread::Builder::new()
        .name("mole-monitor".into())
        .spawn(move || {
            let result = mole_installation()
                .ok_or_else(|| "请先安装 Mole。".to_owned())
                .and_then(|(path, _)| {
                    let mut last_processes: Option<Value> = None;
                    let smc = AppleSmc::open();
                    worker.collect(
                        mole_process(&path, &["status", "--watch", "--interval", "1s"]),
                        |mut data| {
                            let has_mole_gpu_usage = data["gpu"].as_array().is_some_and(|gpus| {
                                gpus.iter().any(|gpu| {
                                    gpu["usage"].as_f64().is_some_and(|usage| usage >= 0.0)
                                })
                            });
                            let (processes, gpu_usage) = thread::scope(|scope| {
                                let gpu = (!has_mole_gpu_usage)
                                    .then(|| scope.spawn(|| sample_gpu(&worker)));
                                let processes = sample_processes(&worker);
                                (processes, gpu.and_then(|task| task.join().ok().flatten()))
                            });
                            if let Some(usage) = gpu_usage {
                                data["gpu_usage"] = Value::from(usage);
                            }
                            if let Some(processes) = processes {
                                last_processes = Some(Value::Array(processes));
                            } else if last_processes.is_some() {
                                data["processes_stale"] = Value::Bool(true);
                            }
                            if let Some(processes) = &last_processes {
                                data["processes"] = processes.clone();
                            }
                            if worker.stopped() {
                                return Ok(());
                            }
                            if let Some(rpms) = smc.as_ref().and_then(AppleSmc::fan_rpms) {
                                data["fan_rpms"] = serde_json::json!(rpms);
                            }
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
                    .get(&worker_window)
                    .is_some_and(|current| Arc::ptr_eq(current, &worker))
                {
                    active.remove(&worker_window);
                }
            }
        })
        .map_err(friendly)?;
    if let Some(prior) = active.insert(window, monitor) {
        prior.interrupt();
    }
    Ok(())
}

pub(in crate::extensions::system_utilities) fn stop(window: &str, id: Option<&str>) {
    if let Ok(mut active) = ACTIVE.lock() {
        if active
            .get(window)
            .is_some_and(|monitor| id.is_none_or(|id| id == monitor.id))
        {
            if let Some(monitor) = active.remove(window) {
                monitor.interrupt();
            }
        }
    }
}

pub(in crate::extensions::system_utilities) fn stop_all() {
    if let Ok(mut active) = ACTIVE.lock() {
        for monitor in std::mem::take(&mut *active).into_values() {
            monitor.interrupt();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn reads_cpu_and_resident_memory_for_active_and_idle_processes() {
        let process = process_reading("  123  110.5  2048  Sample App Helper").unwrap();
        assert_eq!(process["name"], "Sample App Helper");
        assert_eq!(process["pid"], 123);
        assert_eq!(process["cpu"], 110.5);
        assert_eq!(process["memory_bytes"], 2 * 1024 * 1024);
        assert_eq!(process_reading("124 0.0 16 Idle").unwrap()["cpu"], 0.0);
        assert!(process_reading("PID %CPU RSS COMMAND").is_none());
    }

    #[test]
    fn reads_gpu_device_utilization_without_using_renderer_percent() {
        assert_eq!(
            gpu_utilization(
                r#"{"Device Utilization %"=7,"Renderer Utilization %"=85} {"Device Utilization %"=23}"#
            ),
            Some(23.0)
        );
        assert_eq!(gpu_utilization(r#"{"Device Utilization %"=0}"#), Some(0.0));
        assert_eq!(gpu_utilization(r#"{"Renderer Utilization %"=85}"#), None);
    }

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
