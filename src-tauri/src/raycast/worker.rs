use std::{
    collections::{BTreeMap, BTreeSet},
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError, SyncSender},
        Arc, Mutex, MutexGuard,
    },
    thread,
    time::Duration,
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde::Serialize;
use tauri::{path::BaseDirectory, AppHandle, Manager};

use super::{friendly, WorkerResult, STORAGE_LIMIT};

const REQUEST_LIMIT: usize = 16 * 1024 * 1024;
pub(super) const RESPONSE_LIMIT: u64 = STORAGE_LIMIT * 2;
const WORKER_TIMEOUT: Duration = Duration::from_secs(10);
const EXPIRED_VIEW: &str = "扩展视图已关闭，请返回并重新打开。";

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Session {
    window: String,
    token: String,
    generation: u64,
}

#[derive(Default)]
struct Panel {
    open: bool,
    generation: u64,
    closed_sessions: BTreeSet<String>,
}

#[derive(Default)]
struct Registry {
    panels: BTreeMap<String, Panel>,
    workers: BTreeMap<WorkerKey, WorkerSlot>,
    shutting_down: bool,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct WorkerKey {
    extension: String,
    pinned_window: Option<String>,
}

impl WorkerKey {
    fn new(extension: &str, window: Option<&str>) -> Self {
        Self {
            extension: extension.to_owned(),
            pinned_window: window
                .filter(|label| crate::launcher::pinned::is_pinned_label(label))
                .map(str::to_owned),
        }
    }
}

struct WorkerSlot {
    worker: Arc<Worker>,
    session: Option<Session>,
}

#[derive(Default)]
pub(super) struct Workers(Mutex<Registry>);

pub(super) type ClosedWorkers = Vec<Arc<Worker>>;

impl Registry {
    fn cancel_where(&self, predicate: impl Fn(&WorkerKey, &WorkerSlot) -> bool) -> ClosedWorkers {
        self.workers
            .iter()
            .filter_map(|(key, slot)| {
                if !predicate(key, slot) {
                    return None;
                }
                slot.worker.cancelled.store(true, Ordering::Release);
                Some(slot.worker.clone())
            })
            .collect()
    }

    fn cancel_panel_workers(&self, window: &str) -> ClosedWorkers {
        self.cancel_where(|_, worker| {
            worker
                .session
                .as_ref()
                .is_some_and(|session| session.window == window)
        })
    }

    fn view_slot(
        &self,
        key: &WorkerKey,
        command: &str,
        window: &str,
        token: &str,
    ) -> Result<&WorkerSlot, String> {
        let panel = self
            .panels
            .get(window)
            .filter(|panel| panel.open && !panel.closed_sessions.contains(token))
            .ok_or(EXPIRED_VIEW)?;
        self.workers
            .get(key)
            .filter(|slot| {
                slot.worker.command == command
                    && slot.session.as_ref().is_some_and(|session| {
                        session.window == window
                            && session.generation == panel.generation
                            && session.token == token
                    })
            })
            .ok_or_else(|| EXPIRED_VIEW.into())
    }
}

impl Workers {
    pub(super) fn set_panel(&self, window: &str, open: bool) -> ClosedWorkers {
        let mut registry = self.0.lock().unwrap_or_else(|err| err.into_inner());
        let panel = registry.panels.entry(window.to_owned()).or_default();
        panel.generation = panel.generation.wrapping_add(1);
        panel.open = open;
        panel.closed_sessions.clear();
        registry.cancel_panel_workers(window)
    }

    pub(super) fn destroy_panel(&self, window: &str) -> ClosedWorkers {
        let mut registry = self.0.lock().unwrap_or_else(|err| err.into_inner());
        registry.panels.remove(window);
        registry.cancel_panel_workers(window)
    }

    pub(super) fn session(&self, window: &str, token: String) -> Result<Session, String> {
        if token.len() != 32 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("扩展会话 ID 无效。".into());
        }
        let registry = self.0.lock().map_err(friendly)?;
        let panel = registry
            .panels
            .get(window)
            .filter(|panel| panel.open)
            .ok_or(EXPIRED_VIEW)?;
        Ok(Session {
            window: window.to_owned(),
            token,
            generation: panel.generation,
        })
    }

    pub(super) fn cancel_session(&self, window: &str, token: &str) -> ClosedWorkers {
        let mut registry = self.0.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(panel) = registry.panels.get_mut(window).filter(|panel| panel.open) {
            if token.len() == 32 && token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                panel.closed_sessions.insert(token.to_owned());
            }
        }
        registry.cancel_where(|_, worker| {
            worker
                .session
                .as_ref()
                .is_some_and(|session| session.window == window && session.token == token)
        })
    }

    pub(super) fn cancel_extension(&self, id: &str) -> ClosedWorkers {
        self.0
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .cancel_where(|key, _| key.extension == id)
    }

    pub(super) fn transfer_context_view(
        &self,
        id: &str,
        command: &str,
        token: &str,
    ) -> Result<ClosedWorkers, String> {
        let mut registry = self.0.lock().map_err(friendly)?;
        let key = WorkerKey::new(id, None);
        let worker = registry
            .view_slot(&key, command, "context", token)?
            .worker
            .clone();
        let _request = worker.claim()?;
        worker.active()?;

        // The live process stays allocated. Only its owning panel session changes.
        let destination = registry.panels.entry("launcher".into()).or_default();
        destination.generation = destination.generation.wrapping_add(1);
        destination.open = true;
        destination.closed_sessions.clear();
        let session = Session {
            window: "launcher".into(),
            token: token.to_owned(),
            generation: destination.generation,
        };
        let closed = registry.cancel_panel_workers("launcher");
        registry
            .workers
            .get_mut(&key)
            .expect("validated view slot")
            .session = Some(session);
        Ok(closed)
    }

    pub(super) fn validate_launcher_view(
        &self,
        id: &str,
        command: &str,
        token: &str,
    ) -> Result<(), String> {
        let registry = self.0.lock().map_err(friendly)?;
        let slot = registry.view_slot(&WorkerKey::new(id, None), command, "launcher", token)?;
        let _request = slot.worker.claim()?;
        slot.worker.active()
    }

    pub(super) fn move_view(
        &self,
        id: &str,
        command: &str,
        token: &str,
        source: &str,
        destination: &str,
    ) -> Result<(), String> {
        let mut registry = self.0.lock().map_err(friendly)?;
        let source_key = WorkerKey::new(id, Some(source));
        let destination_key = WorkerKey::new(id, Some(destination));
        let worker = registry
            .view_slot(&source_key, command, source, token)?
            .worker
            .clone();
        let generation = registry
            .panels
            .get(destination)
            .filter(|panel| panel.open && !panel.closed_sessions.contains(token))
            .ok_or(EXPIRED_VIEW)?
            .generation;
        if registry.workers.contains_key(&destination_key) {
            return Err("此扩展正在目标窗口中运行。".into());
        }
        let _request = worker.claim()?;
        worker.active()?;
        let mut slot = registry
            .workers
            .remove(&source_key)
            .expect("validated view slot");
        slot.session = Some(Session {
            window: destination.into(),
            token: token.into(),
            generation,
        });
        registry.workers.insert(destination_key, slot);
        Ok(())
    }

    pub(super) fn validate_claim(
        &self,
        id: &str,
        worker: &Arc<Worker>,
        session: Option<&Session>,
    ) -> Result<(), String> {
        let registry = self.0.lock().map_err(friendly)?;
        registry
            .workers
            .get(&WorkerKey::new(
                id,
                session.map(|item| item.window.as_str()),
            ))
            .filter(|slot| Arc::ptr_eq(&slot.worker, worker) && slot.session.as_ref() == session)
            .ok_or(EXPIRED_VIEW)?;
        worker.active()
    }

    pub(super) fn shutdown(&self) -> ClosedWorkers {
        let mut registry = self.0.lock().unwrap_or_else(|err| err.into_inner());
        registry.shutting_down = true;
        registry.cancel_where(|_, _| true)
    }

    pub(super) fn reserve(
        &self,
        id: &str,
        command: &str,
        session: Option<Session>,
        action: bool,
    ) -> Result<Arc<Worker>, String> {
        let mut registry = self.0.lock().map_err(friendly)?;
        let key = WorkerKey::new(id, session.as_ref().map(|item| item.window.as_str()));
        let existing = loop {
            if registry.shutting_down {
                return Err("Keyline 正在退出。".into());
            }
            if let Some(session) = &session {
                let valid = registry.panels.get(&session.window).is_some_and(|panel| {
                    panel.open
                        && panel.generation == session.generation
                        && !panel.closed_sessions.contains(&session.token)
                });
                if !valid {
                    return Err(EXPIRED_VIEW.into());
                }
            }
            match registry.workers.get(&key) {
                Some(slot) if slot.worker.cancelled.load(Ordering::Acquire) => {
                    // Reap an older process before a new reservation for the same ID.
                    let worker = slot.worker.clone();
                    drop(registry);
                    self.release(&worker);
                    registry = self.0.lock().map_err(friendly)?;
                }
                existing => break existing,
            }
        };
        if action {
            return existing
                .filter(|slot| slot.session == session && slot.worker.command == command)
                .map(|slot| slot.worker.clone())
                .ok_or_else(|| EXPIRED_VIEW.into());
        }
        if existing.is_some() {
            return Err("此扩展正在运行，请先关闭它的视图或等待命令完成。".into());
        }
        let worker = Arc::new(Worker {
            command: command.to_owned(),
            cancelled: AtomicBool::new(false),
            in_flight: Mutex::new(()),
            process: Mutex::new(None),
        });
        registry.workers.insert(
            key,
            WorkerSlot {
                worker: worker.clone(),
                session,
            },
        );
        Ok(worker)
    }

    pub(super) fn release(&self, worker: &Arc<Worker>) {
        worker.cancelled.store(true, Ordering::Release);
        // Keep the registry slot until the process is reaped. Arc identity prevents a
        // late close or error from removing a more recent run of the same extension.
        {
            let mut process = worker.process.lock().unwrap_or_else(|err| err.into_inner());
            drop(process.take());
        }
        let mut registry = self.0.lock().unwrap_or_else(|err| err.into_inner());
        registry
            .workers
            .retain(|_, slot| !Arc::ptr_eq(&slot.worker, worker));
    }

    pub(super) fn reap(&self, closed: ClosedWorkers) {
        for worker in closed {
            self.release(&worker);
        }
    }
}

pub(super) struct Worker {
    command: String,
    cancelled: AtomicBool,
    in_flight: Mutex<()>,
    process: Mutex<Option<Process>>,
}

impl Worker {
    pub(super) fn claim(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.in_flight
            .try_lock()
            .map_err(|_| "此扩展正在执行另一个操作。".into())
    }

    pub(super) fn active(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(EXPIRED_VIEW.into());
        }
        Ok(())
    }

    pub(super) fn start(&self, app: &AppHandle, source: &Path) -> Result<(), String> {
        let mut process = self.process.lock().map_err(friendly)?;
        self.active()?;
        *process = Some(Process::spawn(app, source)?);
        Ok(())
    }

    pub(super) fn execute(&self, input: &impl Serialize) -> Result<WorkerResult, String> {
        self.active()?;
        let mut bytes = serde_json::to_vec(input).map_err(friendly)?;
        if bytes.len() > REQUEST_LIMIT {
            return Err("扩展命令参数超出大小限制。".into());
        }
        bytes.push(b'\n');
        let (reply, result) = mpsc::sync_channel(1);
        self.process
            .lock()
            .map_err(friendly)?
            .as_ref()
            .ok_or(EXPIRED_VIEW)?
            .sender
            .try_send(Exchange { bytes, reply })
            .map_err(|_| "扩展运行时无法接收命令。")?;
        match result.recv_timeout(WORKER_TIMEOUT) {
            Ok(response) => response,
            Err(RecvTimeoutError::Disconnected) => Err("扩展运行时异常退出。".into()),
            Err(RecvTimeoutError::Timeout) => Err("扩展命令运行超时。".into()),
        }
    }
}

struct Exchange {
    bytes: Vec<u8>,
    reply: SyncSender<Result<WorkerResult, String>>,
}

struct Process {
    child: Child,
    sender: SyncSender<Exchange>,
}

impl Process {
    fn spawn(app: &AppHandle, source: &Path) -> Result<Self, String> {
        let runner = app
            .path()
            .resolve("raycast-runtime/runner.cjs", BaseDirectory::Resource)
            .map_err(friendly)?;
        let current = std::env::current_exe().map_err(friendly)?;
        let node = current.with_file_name(format!("keyline-node{}", std::env::consts::EXE_SUFFIX));
        let mut command = Command::new(&node);
        command
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .current_dir(source)
            .args([
                // V8 can interpret the extension inside the hardened macOS bundle.
                "--jitless",
                "--permission",
                "--preserve-symlinks-main",
                "--max-old-space-size=160",
            ])
            .arg(format!("--allow-fs-read={}", runner.display()))
            .arg(format!("--allow-fs-read={}", source.display()))
            .arg(runner);
        #[cfg(target_os = "windows")]
        {
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
            if let Some(system_root) = std::env::var_os("SystemRoot") {
                command.env("SystemRoot", system_root);
            }
        }
        let child = command
            .spawn()
            .map_err(|error| format!("无法启动内置扩展运行时：{error}"))?;
        let (sender, receiver) = mpsc::sync_channel::<Exchange>(1);
        // Take pipe ownership on a dedicated thread so a blocked read or write
        // cannot prevent timeout, view close or shutdown from killing the child.
        let mut process = Self { child, sender };
        let mut input = process.child.stdin.take().ok_or("扩展运行时输入不可用。")?;
        let output = process
            .child
            .stdout
            .take()
            .ok_or("扩展运行时输出不可用。")?;
        thread::Builder::new()
            .name("raycast-extension-ipc".into())
            .spawn(move || {
                let mut output = BufReader::new(output);
                while let Ok(exchange) = receiver.recv() {
                    let result = input
                        .write_all(&exchange.bytes)
                        .map_err(|_| "扩展运行时异常退出。".into())
                        .and_then(|()| read_response(&mut output));
                    let failed = result.is_err();
                    if exchange.reply.send(result).is_err() || failed {
                        return;
                    }
                }
            })
            .map_err(friendly)?;
        Ok(process)
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read_response(output: &mut impl BufRead) -> Result<WorkerResult, String> {
    let mut buffer = Vec::new();
    output
        .take(RESPONSE_LIMIT + 1)
        .read_until(b'\n', &mut buffer)
        .map_err(|_| "扩展运行时异常退出。")?;
    if buffer.is_empty() {
        return Err("扩展运行时异常退出。".into());
    }
    if buffer.len() as u64 > RESPONSE_LIMIT || buffer.last() != Some(&b'\n') {
        return Err("扩展返回的结果不完整或超出大小限制。".into());
    }
    serde_json::from_slice(&buffer).map_err(|_| "扩展没有返回有效结果。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: &str = "11111111111111111111111111111111";
    const SECOND: &str = "22222222222222222222222222222222";

    #[test]
    fn reopens_reject_pending_invokes_and_old_closes() {
        let workers = Workers::default();
        workers.set_panel("launcher", true);
        let pending = workers.session("launcher", FIRST.into()).unwrap();
        workers.reap(workers.set_panel("launcher", false));
        assert!(workers.session("launcher", FIRST.into()).is_err());
        workers.set_panel("launcher", true);
        assert!(workers
            .reserve("uuid", "history", Some(pending), false)
            .is_err());

        let session = workers.session("launcher", SECOND.into()).unwrap();
        let worker = workers
            .reserve("uuid", "history", Some(session), false)
            .unwrap();
        workers.reap(workers.cancel_session("launcher", FIRST));
        assert!(worker.active().is_ok());
        workers.reap(workers.cancel_session("launcher", SECOND));
        assert!(worker.active().is_err());
        let already_closed = workers.session("launcher", SECOND.into()).unwrap();
        assert!(workers
            .reserve("uuid", "history", Some(already_closed), false)
            .is_err());
    }

    #[test]
    fn different_extensions_are_independent_and_actions_use_their_view() {
        let workers = Workers::default();
        workers.set_panel("launcher", true);
        workers.set_panel("context", true);
        let launcher = || workers.session("launcher", FIRST.into()).unwrap();
        let context = || workers.session("context", SECOND.into()).unwrap();
        let uuid = workers
            .reserve("uuid", "history", Some(launcher()), false)
            .unwrap();
        let _uuid_request = uuid.claim().unwrap();
        assert!(workers.reserve("uuid", "generate", None, false).is_err());
        assert!(workers
            .reserve("uuid", "history", Some(context()), true)
            .is_err());
        let action = workers
            .reserve("uuid", "history", Some(launcher()), true)
            .unwrap();
        assert!(Arc::ptr_eq(&uuid, &action));
        assert!(action.claim().is_err());

        let other = workers
            .reserve("other", "view", Some(context()), false)
            .unwrap();
        assert!(other.claim().is_ok());
        workers.reap(workers.set_panel("launcher", false));
        assert!(uuid.active().is_err());
        assert!(other.active().is_ok());
        workers.reap(workers.shutdown());
        assert!(other.active().is_err());
        assert!(workers.reserve("uuid", "generate", None, false).is_err());
    }

    #[test]
    fn transfers_the_live_process_and_rejects_stale_source_reservations() {
        let workers = Workers::default();
        workers.set_panel("context", true);
        workers.set_panel("launcher", true);
        let context = workers.session("context", FIRST.into()).unwrap();
        let launcher = workers.session("launcher", SECOND.into()).unwrap();
        let old_view = workers
            .reserve("other", "list", Some(launcher), false)
            .unwrap();
        let view = workers
            .reserve("uuid", "history", Some(context.clone()), false)
            .unwrap();
        let in_flight = view.claim().unwrap();
        assert!(workers
            .transfer_context_view("uuid", "history", FIRST)
            .is_err());
        assert!(old_view.active().is_ok());
        drop(in_flight);
        assert!(workers
            .transfer_context_view("uuid", "other-command", FIRST)
            .is_err());
        let closed = workers
            .transfer_context_view("uuid", "history", FIRST)
            .unwrap();
        assert_eq!(closed.len(), 1);
        assert!(Arc::ptr_eq(&closed[0], &old_view));
        assert!(old_view.active().is_err());
        assert!(workers
            .validate_claim("uuid", &view, Some(&context))
            .is_err());
        assert!(workers
            .reserve("uuid", "history", Some(context), true)
            .is_err());
        assert!(workers.set_panel("context", false).is_empty());
        let moved = workers.session("launcher", FIRST.into()).unwrap();
        let action = workers
            .reserve("uuid", "history", Some(moved.clone()), true)
            .unwrap();
        assert!(Arc::ptr_eq(&action, &view));
        assert!(workers
            .validate_claim("uuid", &action, Some(&moved))
            .is_ok());
        workers.reap(workers.cancel_session("launcher", FIRST));
        assert!(view.active().is_err());
    }

    #[test]
    fn pinned_views_own_their_workers_after_launcher_reopens() {
        let workers = Workers::default();
        let pinned = "pinned-extension-11111111-1111-4111-8111-111111111111";
        workers.set_panel("launcher", true);
        workers.set_panel(pinned, true);
        let source = workers.session("launcher", FIRST.into()).unwrap();
        let view = workers
            .reserve("uuid", "history", Some(source.clone()), false)
            .unwrap();
        workers
            .validate_launcher_view("uuid", "history", FIRST)
            .unwrap();
        let in_flight = view.claim().unwrap();
        assert!(workers
            .move_view("uuid", "history", FIRST, "launcher", pinned)
            .is_err());
        drop(in_flight);
        workers
            .move_view("uuid", "history", FIRST, "launcher", pinned)
            .unwrap();
        workers
            .move_view("uuid", "history", FIRST, pinned, "launcher")
            .unwrap();
        workers
            .move_view("uuid", "history", FIRST, "launcher", pinned)
            .unwrap();
        assert!(workers
            .reserve("uuid", "history", Some(source), true)
            .is_err());
        let destination = workers.session(pinned, FIRST.into()).unwrap();
        let action = workers
            .reserve("uuid", "history", Some(destination), true)
            .unwrap();
        assert!(Arc::ptr_eq(&action, &view));

        workers.reap(workers.cancel_session("launcher", FIRST));
        workers.reap(workers.set_panel("launcher", false));
        workers.set_panel("launcher", true);
        let next = workers.session("launcher", SECOND.into()).unwrap();
        let next = workers
            .reserve("uuid", "history", Some(next), false)
            .unwrap();
        assert!(!Arc::ptr_eq(&next, &view));
        assert!(view.active().is_ok());

        workers.reap(workers.destroy_panel(pinned));
        assert!(view.active().is_err());
        assert!(workers.session(pinned, FIRST.into()).is_err());
        assert!(next.active().is_ok());
    }
}
