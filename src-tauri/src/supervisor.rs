// Supervision of the background service (DC-13 amendment A.1-A.6, TD-113).
//
// The shell owns ONE Supervisor; it owns the current service process (`Sidecar`). A monitor
// thread notices death (process exit, within ~100 ms of the next poll) and freezing (a ping
// unanswered for `freeze_threshold`), stops a frozen process (terminate, kill after
// `terminate_grace`, reap), writes a crash record, and only then starts a new process through
// `cfg.spawn` (never two at once). At most `max_restarts` automatic restarts per
// `restart_window`; then the persistent notice and no further restart.
//
// While no process is current, `call` / `call_until_answered` fail at once with NOT_RESPONDING.
// A request in flight when the process is found dead also ends with exactly NOT_RESPONDING.

use crate::sidecar::{NoticeSink, Sidecar};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const NOT_RESPONDING: &str = "Background service not responding";
/// A2 (design 2.3, 2.5): the service exits with this code right after it journalled "Start fresh"; the shell
/// restarts it at once (exempt from `max_restarts` ONCE per journal, no crash record). Same value as the backend.
pub const EXIT_FRESH_START: u8 = 75;
/// A2: the service refused to start because the identity switch could not finish (damaged journal, a file that
/// could not be moved). Not restarted in a loop: the shell tells the user instead.
pub const EXIT_SWITCH_FAILED: u8 = 76;
/// A2 (design n6): the journal is damaged or foreign; nothing was moved. Not restarted.
pub const EXIT_JOURNAL_DAMAGED: u8 = 77;
/// A2 (design M8): Tide's own small files could not be written at start-up. Not restarted in a loop.
pub const EXIT_FILES_LOCKED: u8 = 78;
/// TD-149 WP 4: the identity key file exists but cannot be read or has the wrong length; the core never replaces it.
/// Not restarted in a loop: the shell tells the user (one message).
pub const EXIT_KEY_UNREADABLE: u8 = 79;

/// Why the service refused to start (the shell words each cause differently, design n6).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwitchCause {
    /// A file could not be moved (another program holds it).
    FilesBusy,
    /// The journal does not belong to this installation or is damaged.
    JournalDamaged,
    /// A file Tide writes at start-up stayed locked.
    StartupFiles,
    /// The identity key file is unreadable or damaged (TD-149 WP 4).
    KeyUnreadable,
}

fn switch_cause(code: Option<i32>) -> Option<SwitchCause> {
    match code {
        Some(c) if c == EXIT_SWITCH_FAILED as i32 => Some(SwitchCause::FilesBusy),
        Some(c) if c == EXIT_JOURNAL_DAMAGED as i32 => Some(SwitchCause::JournalDamaged),
        Some(c) if c == EXIT_FILES_LOCKED as i32 => Some(SwitchCause::StartupFiles),
        Some(c) if c == EXIT_KEY_UNREADABLE as i32 => Some(SwitchCause::KeyUnreadable),
        _ => None,
    }
}
/// DC-13 A.3: keep only the newest records.
const MAX_CRASH_RECORDS: usize = 50;
/// How often the monitor looks at the process (death is noticed within this, far below 2 s).
const POLL: Duration = Duration::from_millis(100);

pub struct SupervisorConfig {
    pub spawn: Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync>,
    pub log_dir: PathBuf,
    pub ping_interval: Duration,
    pub freeze_threshold: Duration,
    pub terminate_grace: Duration,
    pub max_restarts: u32,
    pub restart_window: Duration,
}

#[derive(Clone, Debug)]
pub enum SupervisorEvent {
    /// `by_owner`: the owner pressed "Use a new identity"; the window shows no "stopped" banner then.
    Restarted { count: u32, by_owner: bool },
    RestartsExhausted,
    /// A2: the service exited with EXIT_SWITCH_FAILED; no restart.
    SwitchFailed(SwitchCause),
}

struct Shared {
    cfg: SupervisorConfig,
    notices: NoticeSink,
    events: Arc<dyn Fn(SupervisorEvent) + Send + Sync>,
    current: Mutex<Option<Arc<Sidecar>>>,
    shutdown: AtomicBool,
    /// A2: the identity-switch journal file, when the shell knows it (None: every Start fresh exit is exempt).
    journal: Mutex<Option<PathBuf>>,
    /// A2: the exemption of the journal now pending was used; it is renewed once the journal file is gone.
    fresh_exemption_used: AtomicBool,
    /// Held by handle_death from the factory call through install, and by shutdown() while it takes the service.
    /// Lock order: spawn_gate, then `current`. `current` is never held while spawn_gate is taken, and callers
    /// (`current()`) never touch spawn_gate, so they cannot wait behind a slow factory.
    spawn_gate: Mutex<()>,
    /// Set when supervision ended with a SwitchFailed event; `start_again` is allowed only then.
    ended_switch_failed: AtomicBool,
}

pub struct Supervisor {
    shared: Arc<Shared>,
}

impl Supervisor {
    pub fn start(
        cfg: SupervisorConfig,
        notices: NoticeSink,
        events: Arc<dyn Fn(SupervisorEvent) + Send + Sync>,
    ) -> Result<Arc<Supervisor>, String> {
        #[cfg(any(target_os = "android", all(unix, test)))]
        crate::core_backend::begin_attach(&notices);
        let first = (cfg.spawn)(Arc::clone(&notices))?;
        let shared = Arc::new(Shared {
            cfg,
            notices,
            events,
            current: Mutex::new(Some(Arc::new(first))),
            shutdown: AtomicBool::new(false),
            journal: Mutex::new(None),
            fresh_exemption_used: AtomicBool::new(false),
            spawn_gate: Mutex::new(()),
            ended_switch_failed: AtomicBool::new(false),
        });
        spawn_monitor(&shared)?;
        Ok(Arc::new(Supervisor { shared }))
    }

    /// True after a SwitchFailed exit until `start_again` has started the service.
    pub fn waiting_for_restart(&self) -> bool {
        self.shared.ended_switch_failed.load(Ordering::SeqCst)
    }

    /// After a SwitchFailed exit (supervision ended, no service): start the service once more, the same way a
    /// restart does, and supervise it again. The caller has fixed the cause first (only the owner's button press).
    /// Err when supervision did not end that way, or the service cannot be started (nothing is retried).
    pub fn start_again(&self) -> Result<(), String> {
        let sh = &self.shared;
        let gate = sh.spawn_gate.lock().unwrap();
        if sh.shutdown.load(Ordering::SeqCst) {
            return Err("shutting down".into());
        }
        if !sh.ended_switch_failed.swap(false, Ordering::SeqCst) {
            return Err("the service is not waiting for a restart".into());
        }
        match (sh.cfg.spawn)(Arc::clone(&sh.notices)) {
            Ok(new) => *sh.current.lock().unwrap() = Some(Arc::new(new)),
            Err(e) => {
                sh.ended_switch_failed.store(true, Ordering::SeqCst); // the owner may try again
                return Err(e);
            }
        }
        drop(gate);
        spawn_monitor(sh)?;
        (sh.events)(SupervisorEvent::Restarted { count: 0, by_owner: true });
        Ok(())
    }

    /// A2: tell the supervisor where the identity-switch journal lives, so the restart exemption of
    /// EXIT_FRESH_START is once per journal (it is renewed when the file is gone).
    pub fn set_switch_journal(&self, path: PathBuf) {
        *self.shared.journal.lock().unwrap() = Some(path);
    }

    fn current(&self) -> Option<Arc<Sidecar>> {
        self.shared.current.lock().unwrap().clone()
    }

    fn run(&self, op: &str, args: Value, unbounded: bool) -> Result<Value, String> {
        let Some(sc) = self.current() else {
            return Err(NOT_RESPONDING.to_string());
        };
        let r = if unbounded { sc.call_until_answered(op, args) } else { sc.call(op, args) };
        match r {
            Err(e) if self.went_down(&sc, &e) => Err(NOT_RESPONDING.to_string()),
            other => other,
        }
    }

    /// True when the service this call used is no longer the current one, has exited, or the error
    /// is the transport's own "the process is gone" text.
    fn went_down(&self, sc: &Arc<Sidecar>, e: &str) -> bool {
        let still_current = self.current().map(|c| Arc::ptr_eq(&c, sc)).unwrap_or(false);
        !still_current
            || sc.exit_description().is_some()
            || ["sidecar terminated", "reader died", "sidecar exited", "sidecar write", "stdin closed"]
                .iter()
                .any(|m| e.contains(m))
    }

    pub fn call(&self, op: &str, args: Value) -> Result<Value, String> {
        self.run(op, args, false)
    }

    pub fn call_until_answered(&self, op: &str, args: Value) -> Result<Value, String> {
        self.run(op, args, true)
    }

    pub fn ping(&self) -> Result<Value, String> {
        self.call("ping", json!({}))
    }

    pub fn notify_settings(&self, settings: Value) -> Result<(), String> {
        self.call("update_settings", settings).map(|_| ())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn notify_mdns_event(
        &self,
        kind: &str,
        instance_name: &str,
        hosts: &[String],
        port: u16,
        observed_at: u64,
        ttl_ms: u64,
    ) -> Result<(), String> {
        match self.current() {
            Some(sc) => sc.notify_mdns_event(kind, instance_name, hosts, port, observed_at, ttl_ms),
            None => Err(NOT_RESPONDING.to_string()),
        }
    }

    /// True while a service process is current and running.
    #[cfg_attr(not(feature = "mdns"), allow(dead_code))]
    pub fn is_alive(&self) -> bool {
        self.current().map(|sc| sc.exit_description().is_none()).unwrap_or(false)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    /// Pid of the current service process; None while down / restarting / exhausted.
    pub fn pid(&self) -> Option<u32> {
        self.current().map(|sc| sc.pid())
    }

    /// App quit: stop supervising, then the clean stdin-EOF shutdown of the service (DC-19 §4.4).
    pub fn shutdown(&self) {
        self.shared.shutdown.store(true, Ordering::SeqCst);
        #[cfg(any(target_os = "android", all(unix, test)))]
        crate::core_backend::cancel_attach_wait(&self.shared.notices);
        // Waits for a spawn that is running (the factory ends at once on Android, see the cancel above), so a
        // service started meanwhile is installed first and shut down cleanly here, as before.
        let gate = self.shared.spawn_gate.lock().unwrap();
        let sc = self.shared.current.lock().unwrap().take();
        drop(gate);
        if let Some(sc) = sc {
            sc.shutdown_clean();
        }
    }
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn spawn_monitor(sh: &Arc<Shared>) -> Result<(), String> {
    let monitor = Arc::clone(sh);
    std::thread::Builder::new()
        .name("tide-supervisor".into())
        .spawn(move || monitor_loop(monitor))
        .map(|_| ())
        .map_err(|e| format!("spawn supervisor thread: {e}"))
}

fn monitor_loop(sh: Arc<Shared>) {
    let mut restarts: VecDeque<Instant> = VecDeque::new();
    // Ping bookkeeping for the current service.
    let mut watched: Option<Arc<Sidecar>> = None;
    let mut last_ping_sent = Instant::now();
    let outstanding: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None)); // send time of the unanswered ping
    loop {
        std::thread::sleep(POLL);
        if sh.shutdown.load(Ordering::SeqCst) {
            return;
        }
        let Some(sc) = sh.current.lock().unwrap().clone() else {
            return; // exhausted: nothing left to supervise
        };
        renew_fresh_exemption(&sh);
        if !watched.as_ref().map(|w| Arc::ptr_eq(w, &sc)).unwrap_or(false) {
            watched = Some(Arc::clone(&sc));
            last_ping_sent = Instant::now();
            *outstanding.lock().unwrap() = None;
        }
        let cause = if let Some(c) = sc.exit_description() {
            Some(c)
        } else {
            // Liveness (A.1b): one ping at a time, sent every ping_interval, answered by the main loop.
            let now = Instant::now();
            let sent = *outstanding.lock().unwrap();
            match sent {
                Some(t) if now.duration_since(t) >= sh.cfg.freeze_threshold => {
                    Some(format!("not responding for {} s", now.duration_since(t).as_secs()))
                }
                Some(_) => None,
                None => {
                    if now.duration_since(last_ping_sent) >= sh.cfg.ping_interval {
                        last_ping_sent = now;
                        *outstanding.lock().unwrap() = Some(now);
                        let (s2, out2) = (Arc::clone(&sc), Arc::clone(&outstanding));
                        let _ = std::thread::Builder::new().name("tide-supervisor-ping".into()).spawn(move || {
                            if s2.call_until_answered("ping", json!({})).is_ok() {
                                *out2.lock().unwrap() = None;
                            }
                        });
                    }
                    None
                }
            }
        };
        let Some(cause) = cause else { continue };
        let exit_code = sc.exit_code();
        if !handle_death(&sh, sc, cause, exit_code, &mut restarts) {
            return;
        }
    }
}

/// One death: take the service out of use, stop it if needed, record, restart or give up.
/// Returns false when supervision ended (exhausted or shut down).
/// A2: the exemption of EXIT_FRESH_START is once per journal: it is used when the first such exit is seen and
/// renewed when the journal file is gone (the switch finished). Without a known journal path it renews at once.
fn renew_fresh_exemption(sh: &Shared) {
    if !sh.fresh_exemption_used.load(Ordering::SeqCst) {
        return;
    }
    let gone = match sh.journal.lock().unwrap().as_ref() {
        Some(p) => !p.exists(),
        None => true,
    };
    if gone {
        sh.fresh_exemption_used.store(false, Ordering::SeqCst);
    }
}

/// A2: true when this exit is a Start fresh exit that may restart without counting (once per journal).
fn take_fresh_exemption(sh: &Shared, exit_code: Option<i32>) -> bool {
    if exit_code != Some(EXIT_FRESH_START as i32) {
        return false;
    }
    renew_fresh_exemption(sh);
    !sh.fresh_exemption_used.swap(true, Ordering::SeqCst)
}

fn handle_death(
    sh: &Arc<Shared>,
    dead: Arc<Sidecar>,
    mut cause: String,
    exit_code: Option<i32>,
    restarts: &mut VecDeque<Instant>,
) -> bool {
    loop {
        // Out of use first: new and in-flight requests now answer NOT_RESPONDING.
        {
            let mut cur = sh.current.lock().unwrap();
            if sh.shutdown.load(Ordering::SeqCst) {
                return false;
            }
            *cur = None;
        }
        // A.2: stop it (no-op for an already exited process), reap, before any new start.
        if dead.exit_description().is_none() {
            dead.stop(sh.cfg.terminate_grace);
        }
        // Backends report "not alive" only when their own side is gone (a process is reaped, a channel is
        // closed and read to its end), so no new service starts beside the old one on the desktop. On
        // Android the single ownership of the :core process is CoreService's job (WP 3), not guaranteed here.
        while dead.is_alive() && !sh.shutdown.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(20));
        }
        // A quit during the stop window is not a death "found" by the supervisor (DC-13 A.3): no record.
        if sh.shutdown.load(Ordering::SeqCst) {
            return false;
        }
        if let Some(cause_kind) = switch_cause(exit_code) {
            // A2: the identity switch could not finish. A restart would fail the same way: no loop, the shell tells the user.
            log::error!("background service could not finish starting fresh ({cause}); not restarting");
            sh.ended_switch_failed.store(true, Ordering::SeqCst);
            (sh.events)(SupervisorEvent::SwitchFailed(cause_kind));
            return false;
        }
        let fresh = take_fresh_exemption(sh, exit_code);
        let now = Instant::now();
        while restarts.front().map(|t| now.duration_since(*t) > sh.cfg.restart_window).unwrap_or(false) {
            restarts.pop_front();
        }
        let will_restart = fresh || (restarts.len() as u32) < sh.cfg.max_restarts;
        if !fresh {
            write_crash_record(&sh.cfg.log_dir, &cause, &dead.stderr_tail(), restarts.len() as u32, sh.cfg.max_restarts, will_restart);
        }
        if !will_restart {
            log::error!("background service stopped ({cause}); automatic restarts used up");
            (sh.events)(SupervisorEvent::RestartsExhausted);
            return false;
        }
        if fresh {
            // A2: an identity switch is not a crash: no record, not counted against the restart budget.
            log::info!("background service left for a fresh start; starting it again");
        } else {
            restarts.push_back(now);
            log::warn!("background service stopped ({cause}); restarting");
        }
        // The factory runs under `spawn_gate` but WITHOUT the `current` lock: on Android it waits for the new
        // core's descriptor with no time limit, and `current` stays None meanwhile, so callers get
        // NOT_RESPONDING at once. Only this function installs a service (Supervisor::start does it once before the
        // monitor thread exists; start_again does it under spawn_gate after supervision ended, when no monitor
        // runs), so two services can never be installed. shutdown() sets the flag, cancels
        // the factory's wait, then takes spawn_gate: it either sees the flag here (nothing is started) or waits
        // until the install below and then shuts the new service down itself.
        let gate = sh.spawn_gate.lock().unwrap();
        if sh.shutdown.load(Ordering::SeqCst) {
            return false;
        }
        let spawned = (sh.cfg.spawn)(Arc::clone(&sh.notices)).map(|new| {
            *sh.current.lock().unwrap() = Some(Arc::new(new));
        });
        drop(gate);
        match spawned {
            Ok(_) => {
                (sh.events)(SupervisorEvent::Restarted { count: restarts.len() as u32, by_owner: false });
                return true;
            }
            Err(e) => {
                // A failed start counts as a restart attempt and as a death of its own.
                cause = format!("could not be started: {e}");
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
        }
    }
}

/// Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
pub(crate) fn utc_stamp(secs: u64) -> (String, String) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    (
        format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z"),
        format!("{y:04}{m:02}{d:02}T{h:02}{mi:02}{s:02}Z"),
    )
}

/// DC-13 A.3: one record per death; contains the UTC time, the cause, the service's own last stderr
/// lines (audited to hold no calendar content) and the restart count. Keeps the newest 50 files.
fn write_crash_record(dir: &std::path::Path, cause: &str, stderr: &[String], restarts_so_far: u32, max: u32, will_restart: bool) {
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (iso, compact) = utc_stamp(dur.as_secs());
    let mut text = format!(
        "Tide background service stopped\ntime (UTC): {iso}\ncause: {cause}\nautomatic restarts in the current window: {restarts_so_far} of {max} used; {}\n\nlast {} lines of the service's error output:\n",
        if will_restart { "restarting now" } else { "no further automatic restart" },
        stderr.len(),
    );
    for l in stderr {
        text.push_str(l);
        text.push('\n');
    }
    let _ = std::fs::create_dir_all(dir);
    // Unique name even for several deaths within one second.
    let name = format!("sidecar-crash-{compact}-{:03}.log", dur.subsec_millis());
    if let Err(e) = std::fs::write(dir.join(&name), text) {
        log::warn!("could not write crash record {name}: {e}");
        return;
    }
    let mut files: Vec<_> = std::fs::read_dir(dir)
        .map(|d| d.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_else(|_| Vec::<String>::new());
    files.retain(|n| n.starts_with("sidecar-crash-"));
    files.sort();
    while files.len() > MAX_CRASH_RECORDS {
        let oldest = files.remove(0);
        let _ = std::fs::remove_file(dir.join(oldest));
    }
}
