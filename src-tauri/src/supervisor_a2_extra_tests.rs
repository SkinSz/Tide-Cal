// A2 builder tests (design r3 2.5 and test plan 20): what the supervisor does with the two dedicated exit codes
// beyond the author's tests: the Start fresh exemption is once per journal, and a failed switch tells the shell.
// Real operating-system processes (`sh`) that really exit with the code; the supervisor code under test is real.
use crate::sidecar::{NoticeSink, Sidecar};
use crate::supervisor::{
    Supervisor, SupervisorConfig, SupervisorEvent, EXIT_FILES_LOCKED, EXIT_FRESH_START, EXIT_JOURNAL_DAMAGED, EXIT_SWITCH_FAILED,
};
use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A scratch folder that is removed again when the test ends (also when it fails).
struct Scratch(PathBuf);
impl Scratch {
    fn new(tag: &str) -> Self {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let d = std::env::temp_dir().join(format!("tide-a2x-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        Scratch(d)
    }
    fn path(&self) -> PathBuf {
        self.0.clone()
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A service that exits with `code` at its first `exits` starts and then stays alive.
fn exits_n_times(code: i32, exits: u32, spawns: Arc<AtomicU32>) -> Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> {
    Arc::new(move |ns: NoticeSink| {
        let n = spawns.fetch_add(1, Ordering::SeqCst);
        let mut c = Command::new("sh");
        if n < exits {
            c.arg("-c").arg(format!("sleep 0.3; exit {code}"));
        } else {
            c.arg("-c").arg("sleep 120");
        }
        Sidecar::spawn_with_notices(c, ns)
    })
}

fn start(
    dir: &PathBuf,
    spawn: Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync>,
    max_restarts: u32,
    events: Arc<dyn Fn(SupervisorEvent) + Send + Sync>,
) -> Arc<Supervisor> {
    let cfg = SupervisorConfig {
        spawn,
        log_dir: dir.join("logs"),
        ping_interval: Duration::from_secs(3600),
        freeze_threshold: Duration::from_secs(7200),
        terminate_grace: Duration::from_millis(1000),
        max_restarts,
        restart_window: Duration::from_secs(600),
    };
    Supervisor::start(cfg, Arc::new(|_: &Value| {}), events).expect("start supervisor")
}

fn crash_records(dir: &PathBuf) -> usize {
    std::fs::read_dir(dir.join("logs"))
        .map(|d| d.filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with("sidecar-crash-")).count())
        .unwrap_or(0)
}

fn wait_spawns(spawns: &AtomicU32, want: u32, secs: u64) {
    let t0 = Instant::now();
    while spawns.load(Ordering::SeqCst) < want && t0.elapsed() < Duration::from_secs(secs) {
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// While the SAME journal is still on disk, a second Start fresh exit is not exempt: it counts like a crash
/// (here max_restarts is 0, so it is not restarted at all). Once the journal is gone the exemption is renewed.
#[test]
fn a2_exemption_is_once_per_journal_and_renewed_when_the_journal_is_gone() {
    let guard = Scratch::new("once");
    let dir = guard.path();
    let journal = dir.join("fresh_start.intent");
    std::fs::write(&journal, "{}").unwrap();
    let spawns = Arc::new(AtomicU32::new(0));
    let sup = start(&dir, exits_n_times(EXIT_FRESH_START as i32, 2, Arc::clone(&spawns)), 0, Arc::new(|_| {}));
    sup.set_switch_journal(journal.clone());
    wait_spawns(&spawns, 2, 8);
    assert_eq!(spawns.load(Ordering::SeqCst), 2, "first exit for this journal: restarted although max_restarts is 0");
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(spawns.load(Ordering::SeqCst), 2, "second exit while the same journal is pending: NOT exempt, no restart");
    assert!(!sup.is_alive());
    assert_eq!(crash_records(&dir), 1, "the second exit is a crash with a record; the first was not");
    sup.shutdown();

    // Renewal: the journal is gone before the second exit, so the second exit is exempt again.
    let guard2 = Scratch::new("renew");
    let dir = guard2.path();
    let journal = dir.join("fresh_start.intent");
    std::fs::write(&journal, "{}").unwrap();
    let spawns = Arc::new(AtomicU32::new(0));
    let sup = start(&dir, exits_n_times(EXIT_FRESH_START as i32, 2, Arc::clone(&spawns)), 0, Arc::new(|_| {}));
    sup.set_switch_journal(journal.clone());
    wait_spawns(&spawns, 2, 8);
    std::fs::remove_file(&journal).unwrap(); // the switch finished
    std::fs::write(&journal, "{}").unwrap(); // and a later Start fresh journals again before its exit
    std::fs::remove_file(&journal).unwrap();
    std::thread::sleep(Duration::from_millis(400)); // the monitor notices the journal is gone
    wait_spawns(&spawns, 3, 8);
    assert_eq!(spawns.load(Ordering::SeqCst), 3, "a new journal gets its own exemption");
    assert_eq!(crash_records(&dir), 0);
    sup.shutdown();
}

/// Each refusal code reaches the shell as an event carrying its cause (so it can word it) and is never restarted.
#[test]
fn a2_failed_switch_is_reported_to_the_shell_with_its_cause_and_not_restarted() {
    for (code, want) in [
        (EXIT_SWITCH_FAILED, "SwitchFailed(FilesBusy)"),
        (EXIT_JOURNAL_DAMAGED, "SwitchFailed(JournalDamaged)"),
        (EXIT_FILES_LOCKED, "SwitchFailed(StartupFiles)"),
    ] {
        let guard = Scratch::new("failed");
        let dir = guard.path();
        let spawns = Arc::new(AtomicU32::new(0));
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let s2 = Arc::clone(&seen);
        let events: Arc<dyn Fn(SupervisorEvent) + Send + Sync> = Arc::new(move |e| s2.lock().unwrap().push(format!("{e:?}")));
        let sup = start(&dir, exits_n_times(code as i32, 1, Arc::clone(&spawns)), 3, events);
        let t0 = Instant::now();
        while seen.lock().unwrap().is_empty() && t0.elapsed() < Duration::from_secs(8) {
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(seen.lock().unwrap().as_slice(), [want], "code {code}");
        assert_eq!(spawns.load(Ordering::SeqCst), 1, "code {code}: no restart");
        sup.shutdown();
    }
}

/// TD-149 WP 4 (T-KEY): exit 79 (the key file is unusable) is reported once with its own cause and never restarted.
#[test]
fn wp4_unreadable_key_exit_79_is_not_restarted_and_gives_one_message() {
    let guard = Scratch::new("key79");
    let dir = guard.path();
    let spawns = Arc::new(AtomicU32::new(0));
    let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let s2 = Arc::clone(&seen);
    let events: Arc<dyn Fn(SupervisorEvent) + Send + Sync> = Arc::new(move |e| s2.lock().unwrap().push(format!("{e:?}")));
    let sup = start(&dir, exits_n_times(crate::supervisor::EXIT_KEY_UNREADABLE as i32, 1, Arc::clone(&spawns)), 3, events);
    let t0 = Instant::now();
    while seen.lock().unwrap().is_empty() && t0.elapsed() < Duration::from_secs(8) {
        std::thread::sleep(Duration::from_millis(100));
    }
    std::thread::sleep(Duration::from_millis(700)); // a restart or a second message would show up by now
    assert_eq!(seen.lock().unwrap().as_slice(), ["SwitchFailed(KeyUnreadable)"]);
    assert_eq!(spawns.load(Ordering::SeqCst), 1, "no restart");
    sup.shutdown();
}
