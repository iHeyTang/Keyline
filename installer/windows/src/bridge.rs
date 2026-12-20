use serde::Deserialize;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum Action {
    Ready,
    Browse { dir: PathBuf },
    Install { dir: PathBuf, shortcut: bool },
    Cancel,
    Open,
    Close,
    Minimize,
    Drag,
}

pub fn install_directory(mut selected: PathBuf) -> PathBuf {
    if !selected
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("Keyline"))
    {
        selected.push("Keyline");
    }
    selected
}

#[derive(Default)]
pub struct Job {
    pub cancel: Arc<AtomicBool>,
    pub locked: bool,
    pub close_on_cancel: bool,
}

impl Job {
    pub fn request_cancel(&mut self, close: bool) {
        if !self.locked {
            self.close_on_cancel |= close;
            self.cancel.store(true, Ordering::Release);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_selection_adds_one_keyline_component() {
        assert_eq!(
            install_directory("程序".into()),
            PathBuf::from("程序/Keyline")
        );
        assert_eq!(
            install_directory("程序/KEYLINE".into()),
            PathBuf::from("程序/KEYLINE")
        );
    }

    #[test]
    fn locked_job_cannot_be_stopped_or_closed() {
        let mut job = Job {
            locked: true,
            ..Job::default()
        };
        job.request_cancel(true);
        assert!(!job.cancel.load(Ordering::Acquire));
        assert!(!job.close_on_cancel);
    }

    #[test]
    fn close_while_cancelling_waits_for_worker() {
        let mut job = Job::default();
        job.request_cancel(false);
        assert!(job.cancel.load(Ordering::Acquire));
        assert!(!job.close_on_cancel);
        job.request_cancel(true);
        job.request_cancel(false);
        assert!(job.close_on_cancel);
    }

    #[test]
    fn install_carries_only_a_directory_and_shortcut_choice() {
        let message = r#"{"action":"install","dir":"D:\\我的 应用\\Keyline","shortcut":true}"#;
        let Action::Install { dir, shortcut } = serde_json::from_str(message).unwrap() else {
            panic!()
        };
        assert!(shortcut);
        assert_eq!(dir, PathBuf::from(r"D:\我的 应用\Keyline"));
        let browse = r#"{"action":"browse","dir":"D:\\Apps"}"#;
        assert!(
            matches!(serde_json::from_str(browse), Ok(Action::Browse { dir }) if dir == PathBuf::from(r"D:\Apps"))
        );
        assert!(serde_json::from_str::<Action>(r#"{"action":"run","path":"other.exe"}"#).is_err());
    }
}
