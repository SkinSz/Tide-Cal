// Step A, T1-T6 (DC-13 amendment A.7, TD-113): supervision of the background service.
//
// Why Rust: supervision lives in the shell (src-tauri), so the proof must run the shell's own
// supervisor code against a REAL backend process (`node <bundle>`), killed and frozen with real
// operating-system signals (SIGKILL, SIGSTOP). No in-process stand-ins for the backend.
//
// These tests are compiled only with `--features supervision_tests` (so that the existing Rust
// tests keep building while the supervisor does not exist yet). They use the seam API described in
// SEAMS.md section S-T: `crate::supervisor::{Supervisor, SupervisorConfig, SupervisorEvent,
// NOT_RESPONDING}`. Environment for the real backend: TIDE_TEST_SIDECAR = path of a freshly built
// bundle (npm run sidecar:build -- --outfile=...); TIDE_TEST_NODE optional node path.
use crate::{device_sync_result, run_under_flight, SyncFlight};
use crate::sidecar::{NoticeSink, Sidecar};
use crate::supervisor::{Supervisor, SupervisorConfig, SupervisorEvent, NOT_RESPONDING};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PING: Duration = Duration::from_millis(300);
const THRESHOLD: Duration = Duration::from_millis(1500);
const GRACE: Duration = Duration::from_millis(1000);

struct Scratch {
    dir: PathBuf,
}
impl Scratch {
    fn new(tag: &str) -> Self {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("tide-relA-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Scratch { dir }
    }
    fn p(&self, n: &str) -> PathBuf {
        self.dir.join(n)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn node() -> String {
    if let Ok(n) = std::env::var("TIDE_TEST_NODE") {
        return n;
    }
    for d in std::env::var("PATH").unwrap_or_default().split(':') {
        let c = Path::new(d).join("node");
        if c.exists() {
            return c.to_string_lossy().into_owned();
        }
    }
    panic!("node not found (set TIDE_TEST_NODE)");
}
fn bundle() -> String {
    std::env::var("TIDE_TEST_SIDECAR").expect("TIDE_TEST_SIDECAR must name a freshly built sidecar bundle")
}
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// Start-up command for one real backend. Every start appends its PID to `pids` and records a
/// violation if an earlier PID is still alive (T6). `exec` keeps the PID equal to node's.
fn spawn_factory(s: &Scratch, name: &str, extra_env: Vec<(String, String)>) -> Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> {
    let data = s.p(name);
    std::fs::create_dir_all(&data).unwrap();
    let pids = s.p(&format!("{name}.pids"));
    let viol = s.p(&format!("{name}.violations"));
    let port = free_port();
    let empty_path = s.p("empty-path");
    std::fs::create_dir_all(&empty_path).unwrap();
    let (node, bundle) = (node(), bundle());
    Arc::new(move |ns: NoticeSink| {
        let script = format!(
            "for p in $(cat '{pids}' 2>/dev/null); do kill -0 $p 2>/dev/null && echo $p >> '{viol}'; done; \
             echo $$ >> '{pids}'; exec '{node}' '{bundle}'",
            pids = pids.display(), viol = viol.display(), node = node, bundle = bundle,
        );
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(script)
            .env("TIDE_DB_PATH", data.join("tide.db"))
            .env("TIDE_DATA_DIR", &data)
            .env("TIDE_SYNC_PORT", port.to_string())
            .env("PATH", &empty_path) // no desktop notification tool can be found
            .current_dir(&data);
        for (k, v) in &extra_env {
            c.env(k, v);
        }
        Sidecar::spawn_with_notices(c, ns)
    })
}

struct Rig {
    sup: Arc<Supervisor>,
    events: Arc<Mutex<Vec<SupervisorEvent>>>,
    log_dir: PathBuf,
    pidfile: PathBuf,
    violfile: PathBuf,
}
impl Rig {
    fn start(s: &Scratch, name: &str, extra_env: Vec<(String, String)>, ping: Duration, threshold: Duration) -> Rig {
        let log_dir = s.p(&format!("{name}-logs"));
        std::fs::create_dir_all(&log_dir).unwrap();
        let events: Arc<Mutex<Vec<SupervisorEvent>>> = Arc::new(Mutex::new(vec![]));
        let ev = Arc::clone(&events);
        let cfg = SupervisorConfig {
            spawn: spawn_factory(s, name, extra_env),
            log_dir: log_dir.clone(),
            ping_interval: ping,
            freeze_threshold: threshold,
            terminate_grace: GRACE,
            max_restarts: 3,
            restart_window: Duration::from_secs(600),
        };
        let sup = Supervisor::start(cfg, Arc::new(|_: &Value| {}), Arc::new(move |e| ev.lock().unwrap().push(e)))
            .expect("start supervised backend");
        Rig { sup, events, log_dir, pidfile: s.p(&format!("{name}.pids")), violfile: s.p(&format!("{name}.violations")) }
    }
    fn pid(&self) -> u32 {
        self.sup.pid().expect("a running service")
    }
    fn restarted(&self) -> usize {
        self.events.lock().unwrap().iter().filter(|e| matches!(e, SupervisorEvent::Restarted { .. })).count()
    }
    fn exhausted(&self) -> usize {
        self.events.lock().unwrap().iter().filter(|e| matches!(e, SupervisorEvent::RestartsExhausted)).count()
    }
    fn records(&self) -> Vec<String> {
        let mut v: Vec<_> = std::fs::read_dir(&self.log_dir)
            .map(|d| d.filter_map(|e| e.ok()).map(|e| e.path()).collect::<Vec<_>>())
            .unwrap_or_default();
        v.sort();
        v.into_iter()
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("sidecar-crash-"))
            .map(|p| std::fs::read_to_string(p).unwrap_or_default())
            .collect()
    }
    /// A calendar request that must succeed once the service is (back) up.
    fn calendar_ok(&self, within: Duration) -> Result<Value, String> {
        let end = Instant::now() + within;
        loop {
            match self.sup.call("list_events", json!({ "from_ms": null, "to_ms": null })) {
                Ok(v) => return Ok(v),
                Err(e) if Instant::now() >= end => return Err(e),
                Err(_) => std::thread::sleep(Duration::from_millis(100)),
            }
        }
    }
    fn wait_for(&self, within: Duration, mut cond: impl FnMut(&Rig) -> bool) -> bool {
        let end = Instant::now() + within;
        while Instant::now() < end {
            if cond(self) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        cond(self)
    }
}
impl Drop for Rig {
    // By handle (pid file), never by name: make sure no test process survives a failed assertion.
    fn drop(&mut self) {
        if let Ok(t) = std::fs::read_to_string(&self.pidfile) {
            for p in t.split_whitespace() {
                let _ = Command::new("kill").args(["-CONT", p]).status();
                let _ = Command::new("kill").args(["-KILL", p]).status();
            }
        }
    }
}

fn signal(sig: &str, pid: u32) {
    let st = Command::new("kill").arg(format!("-{sig}")).arg(pid.to_string()).status().unwrap();
    assert!(st.success(), "kill -{sig} {pid}");
}
fn alive(pid: u32) -> bool {
    // a stopped or running process still has /proc/<pid>; a reaped one does not
    Path::new(&format!("/proc/{pid}")).exists()
}

#[test]
fn t1_killed_service_is_restarted_noticed_recorded_and_works_again() {
    let s = Scratch::new("t1");
    let rig = Rig::start(&s, "a", vec![], PING, THRESHOLD);
    rig.calendar_ok(Duration::from_secs(20)).expect("service works before the kill");
    let old = rig.pid();
    let t0 = Instant::now();
    signal("KILL", old);
    assert!(rig.wait_for(Duration::from_secs(6), |r| r.restarted() == 1), "restart notice within the detection time");
    assert!(t0.elapsed() < Duration::from_secs(6), "detected within about 2 s plus start-up");
    assert_ne!(rig.pid(), old, "a new process serves now");
    rig.calendar_ok(Duration::from_secs(20)).expect("a calendar request succeeds after the restart");
    let recs = rig.records();
    assert_eq!(recs.len(), 1, "exactly one crash record");
    let r = &recs[0];
    assert!(r.contains("exited") || r.contains("signal"), "cause names exit/signal: {r}");
    assert!(r.contains("Z") || r.contains("UTC"), "time in UTC: {r}");
    assert!(r.contains("restart"), "restart count in the window: {r}");
}

#[test]
fn t2_frozen_service_is_detected_stopped_restarted_and_recorded_as_not_responding() {
    let s = Scratch::new("t2");
    let rig = Rig::start(&s, "a", vec![], PING, THRESHOLD);
    rig.calendar_ok(Duration::from_secs(20)).expect("works before the freeze");
    let old = rig.pid();
    let t0 = Instant::now();
    signal("STOP", old);
    // ping interval + threshold, plus the terminate grace (a stopped process cannot act on SIGTERM:
    // it must be killed) and start-up slack
    let budget = PING + THRESHOLD + GRACE + Duration::from_secs(5);
    assert!(rig.wait_for(budget, |r| r.restarted() == 1), "restart within ping interval + threshold");
    let _ = t0;
    assert!(!alive(old), "the frozen process is really gone (stopped, then killed)");
    rig.calendar_ok(Duration::from_secs(20)).expect("works again");
    let recs = rig.records();
    assert_eq!(recs.len(), 1);
    assert!(recs[0].contains("not responding"), "cause: {}", recs[0]);
}

#[test]
fn t3_sync_now_in_flight_when_the_service_freezes_reads_not_responding_and_next_sync_runs() {
    let s = Scratch::new("t3");
    // B is a plain peer (supervision effectively off: ping interval of an hour).
    let b = Rig::start(&s, "b", vec![], Duration::from_secs(3600), Duration::from_secs(7200));
    let a = Rig::start(&s, "a", vec![("TIDE_SYNC_CONNECT_TIMEOUT_MS".into(), "20000".into())], PING, THRESHOLD);
    let a_info = a.calendar_ok(Duration::from_secs(20)).and_then(|_| a.sup.call("device_info", json!({}))).unwrap();
    let b_info = b.sup.call("device_info", json!({})).unwrap();
    let (a_id, b_id) = (a_info["device_id"].as_str().unwrap().to_string(), b_info["device_id"].as_str().unwrap().to_string());
    let b_port = b_info["listening_port"].as_u64().expect("device_info reports the sync port") as u16;
    let b_instance = b_info["instance_name"].as_str().unwrap().to_string();
    let offer = a.sup.call("pairing_offer", json!({ "name": "a" })).unwrap();
    b.sup.call("pairing_accept", json!({ "qr_text": offer["qr_text"], "name": "b" })).unwrap();
    let paired = a.wait_for(Duration::from_secs(10), |r| {
        r.sup.call("device_info", json!({})).map(|v| v["paired_peers"].to_string().contains(&b_id)).unwrap_or(false)
    });
    assert!(paired, "real pairing between two real backends");
    let announce = |sup: &Supervisor| {
        sup.call("mdns_event", json!({
            "kind": "added", "instance_name": b_instance.clone(),
            "hosts": ["127.0.0.1"], "port": b_port, "interface": "", "observed_at": 0, "ttl_ms": 120000
        })).unwrap();
    };
    announce(&a.sup);

    // B stops answering (frozen by the OS), so A's sync_now waits; then A freezes as well.
    signal("STOP", b.pid());
    let sup = Arc::clone(&a.sup);
    let b_id2 = b_id.clone();
    let h = std::thread::spawn(move || sup.call_until_answered("sync_now", json!({ "device_id": b_id2 })));
    std::thread::sleep(Duration::from_millis(1000));
    signal("STOP", a.pid());
    let t0 = Instant::now();
    let res = h.join().unwrap();
    assert_eq!(res.expect_err("in-flight sync_now must fail"), NOT_RESPONDING, "never 'sync failed' or a per-device reason");
    assert!(t0.elapsed() < PING + THRESHOLD + GRACE + Duration::from_secs(5));

    assert!(a.wait_for(Duration::from_secs(20), |r| r.restarted() == 1), "service restarted");
    // the second Sync now runs normally once the service is back
    signal("CONT", b.pid());
    a.calendar_ok(Duration::from_secs(20)).expect("service back");
    announce(&a.sup);
    let again = a.sup.call_until_answered("sync_now", json!({ "device_id": b_id })).expect("second sync now runs");
    assert_eq!(again["outcome"]["state"], "complete");
    let _ = a_id;
}

#[test]
fn t4_four_deaths_in_ten_minutes_give_exactly_three_restarts_then_a_persistent_notice() {
    let s = Scratch::new("t4");
    let rig = Rig::start(&s, "a", vec![], PING, THRESHOLD);
    rig.calendar_ok(Duration::from_secs(20)).unwrap();
    for n in 1..=3 {
        signal("KILL", rig.pid());
        assert!(rig.wait_for(Duration::from_secs(8), |r| r.restarted() == n), "restart {n}");
        rig.calendar_ok(Duration::from_secs(20)).unwrap();
    }
    let last = rig.pid();
    signal("KILL", last);
    assert!(rig.wait_for(Duration::from_secs(8), |r| r.exhausted() == 1), "persistent notice after the 4th death");
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(rig.restarted(), 3, "exactly 3 restarts");
    assert_eq!(rig.exhausted(), 1);
    assert!(rig.sup.pid().is_none(), "no 4th restart: no service process");
    let t0 = Instant::now();
    let e = rig.sup.call("list_events", json!({})).expect_err("down");
    assert_eq!(e, NOT_RESPONDING, "requests fail at once with the plain sentence");
    assert!(t0.elapsed() < Duration::from_secs(1), "no 15 s wait");
    let started = std::fs::read_to_string(&rig.pidfile).unwrap().split_whitespace().count();
    assert_eq!(started, 4, "initial start + 3 restarts, nothing more");
    assert_eq!(rig.records().len(), 4, "one crash record per death");
}

#[test]
fn t5_restart_while_an_appointment_runs_does_not_repeat_a_reminder_that_already_fired() {
    let s = Scratch::new("t5");
    let notify = s.p("notifications.log");
    let env = vec![
        ("TIDE_NOTIFY_FILE".to_string(), notify.to_string_lossy().into_owned()), // seam: deliveries go to a file
        ("TIDE_REMINDER_TICK_MS".to_string(), "500".to_string()),               // seam: short check interval
    ];
    let rig = Rig::start(&s, "a", env, PING, THRESHOLD);
    rig.calendar_ok(Duration::from_secs(20)).unwrap();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let ev = rig.sup.call("create_event", json!({ "input": {
        "title": "Running appointment", "description": "", "startMs": now + 8_000, "endMs": now + 600_000, "allDay": false } })).unwrap();
    rig.sup.call("set_reminder", json!({ "event_id": ev["id"], "minutes_before": 0, "enabled": true })).unwrap();
    let count = || std::fs::read_to_string(&notify).map(|t| t.lines().filter(|l| !l.trim().is_empty()).count()).unwrap_or(0);
    assert!(rig.wait_for(Duration::from_secs(20), |_| count() >= 1), "the reminder fired once");
    assert_eq!(count(), 1);
    signal("KILL", rig.pid());
    assert!(rig.wait_for(Duration::from_secs(8), |r| r.restarted() == 1));
    rig.calendar_ok(Duration::from_secs(20)).unwrap();
    std::thread::sleep(Duration::from_secs(5)); // many checks at 500 ms
    assert_eq!(count(), 1, "the reminder did not fire again after the automatic restart");
}

#[test]
fn t6_a_frozen_service_is_always_stopped_before_the_new_one_starts() {
    let s = Scratch::new("t6");
    let rig = Rig::start(&s, "a", vec![], PING, THRESHOLD);
    rig.calendar_ok(Duration::from_secs(20)).unwrap();
    let old = rig.pid();
    signal("STOP", old);
    assert!(rig.wait_for(PING + THRESHOLD + GRACE + Duration::from_secs(6), |r| r.restarted() == 1));
    assert!(!alive(old));
    let viol = std::fs::read_to_string(&rig.violfile).unwrap_or_default();
    assert!(viol.trim().is_empty(), "an earlier service was still alive when the new one started: {viol}");
    // two services never hold the sync port / database together: the new one is fully usable
    rig.calendar_ok(Duration::from_secs(20)).expect("new service owns the database and port");
}

/// A.6 (seam S-L): the manual-sync gate and the per-device result text, callable without an AppHandle.
#[test]
fn t3b_sync_gate_is_released_and_the_outage_result_reads_exactly_not_responding() {
    let gate = SyncFlight(AtomicBool::new(false));

    // The sync body ends because the supervisor reports the outage for the device it was waiting on.
    let res = run_under_flight(&gate, || {
        vec![device_sync_result("d-1", "Anna's laptop", Err(NOT_RESPONDING.to_string()))]
    })
    .expect("the pass ran");
    assert_eq!(res[0]["ok"], false);
    assert_eq!(res[0]["error"], "Background service not responding", "exact sentence");
    let text = res[0]["error"].as_str().unwrap();
    assert!(!text.to_lowercase().contains("sync failed") && !text.contains("failed"), "never 'sync failed': {text}");
    assert_eq!(res[0]["device_id"], "d-1");
    assert!(!gate.0.load(Ordering::SeqCst), "the gate is free afterwards");

    // A second call runs its body.
    let ran = AtomicU32::new(0);
    let second = run_under_flight(&gate, || { ran.fetch_add(1, Ordering::SeqCst); 7 });
    assert_eq!(second.unwrap(), 7);
    assert_eq!(ran.load(Ordering::SeqCst), 1);
    assert!(!gate.0.load(Ordering::SeqCst));

    // While a body runs, another call is refused (existing behaviour kept)...
    let inner = run_under_flight(&gate, || run_under_flight(&gate, || 1));
    assert_eq!(inner.unwrap().unwrap_err(), "sync already in flight");
    assert!(!gate.0.load(Ordering::SeqCst), "outer call released the gate");

    // ...and the gate is released even if the body panics.
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_under_flight(&gate, || -> u8 { panic!("boom") })));
    assert!(panicked.is_err());
    assert!(!gate.0.load(Ordering::SeqCst), "released on every exit path");
    assert!(run_under_flight(&gate, || 1).is_ok());
}

// ---------------------------------------------------------------------------------------------
// A2 (design r3, test plan 20): the shell's supervisor and the two dedicated exit codes of the
// "Start fresh" identity switch. Real operating-system processes (`sh`) that really exit with the
// code; the supervisor code under test is the real one. Names used from the design:
// `crate::supervisor::EXIT_FRESH_START` and `crate::supervisor::EXIT_SWITCH_FAILED`.
// Not covered here (the design does not say where the supervisor finds the journal file): "exempt
// once per journal, consumed when the journal is gone".
// ---------------------------------------------------------------------------------------------
fn exits_with_then_sleeps(code: i32, spawns: Arc<AtomicU32>) -> Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> {
    Arc::new(move |ns: NoticeSink| {
        let n = spawns.fetch_add(1, Ordering::SeqCst);
        let mut c = Command::new("sh");
        if n == 0 {
            c.arg("-c").arg(format!("sleep 0.5; exit {code}"));
        } else {
            c.arg("-c").arg("sleep 120");
        }
        Sidecar::spawn_with_notices(c, ns)
    })
}
fn a2_start(s: &Scratch, name: &str, code: i32, max_restarts: u32) -> (Arc<Supervisor>, Arc<AtomicU32>, PathBuf) {
    let log_dir = s.p(&format!("{name}-logs"));
    std::fs::create_dir_all(&log_dir).unwrap();
    let spawns = Arc::new(AtomicU32::new(0));
    let cfg = SupervisorConfig {
        spawn: exits_with_then_sleeps(code, Arc::clone(&spawns)),
        log_dir: log_dir.clone(),
        ping_interval: Duration::from_secs(3600),
        freeze_threshold: Duration::from_secs(7200),
        terminate_grace: GRACE,
        max_restarts,
        restart_window: Duration::from_secs(600),
    };
    let sup = Supervisor::start(cfg, Arc::new(|_: &Value| {}), Arc::new(|_| {})).expect("start supervisor");
    (sup, spawns, log_dir)
}
fn crash_records(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .map(|d| d.filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with("sidecar-crash-")).count())
        .unwrap_or(0)
}

#[test]
fn a2_t20a_start_fresh_exit_restarts_at_once_without_a_crash_record_even_with_no_restarts_left() {
    let s = Scratch::new("a2t20a");
    // max_restarts = 0: an ordinary death would NOT be restarted at all.
    let (sup, spawns, log_dir) = a2_start(&s, "a", crate::supervisor::EXIT_FRESH_START as i32, 0);
    let t0 = Instant::now();
    while spawns.load(Ordering::SeqCst) < 2 && t0.elapsed() < Duration::from_secs(8) {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(spawns.load(Ordering::SeqCst), 2, "the service is started again after the Start fresh exit code");
    assert_eq!(crash_records(&log_dir), 0, "an identity switch is not a crash: no crash record");
    assert!(sup.is_alive(), "the new service runs");
    sup.shutdown();
}

#[test]
fn a2_t20b_failed_identity_switch_is_not_restarted_in_a_loop() {
    let s = Scratch::new("a2t20b");
    let (sup, spawns, _log_dir) = a2_start(&s, "b", crate::supervisor::EXIT_SWITCH_FAILED as i32, 3);
    std::thread::sleep(Duration::from_secs(4));
    assert_eq!(spawns.load(Ordering::SeqCst), 1, "no automatic restart after a failed switch (the user is told instead)");
    assert!(!sup.is_alive(), "nothing is running");
    sup.shutdown();
}

#[test]
fn a2_t20c_the_two_exit_codes_are_distinct_and_not_the_clean_or_generic_codes() {
    let (a, b) = (crate::supervisor::EXIT_FRESH_START as i32, crate::supervisor::EXIT_SWITCH_FAILED as i32);
    assert_ne!(a, b);
    for plain in [0, 1, 2] {
        assert_ne!(a, plain, "EXIT_FRESH_START must not be a plain code");
        assert_ne!(b, plain, "EXIT_SWITCH_FAILED must not be a plain code");
    }
}
