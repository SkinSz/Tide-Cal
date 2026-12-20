// Review r1 MAJOR-1: after an automatic restart the new service must accept inbound sync
// connections again once the shell's replay step (bring_listener_back) has run. Real backend
// process, real signals, real TCP connect. Needs TIDE_TEST_SIDECAR like supervisor_tests.
use crate::bring_listener_back;
use crate::sidecar::{NoticeSink, Sidecar};
use crate::supervisor::{Supervisor, SupervisorConfig, SupervisorEvent};
use serde_json::Value;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn can_connect(port: u16) -> bool {
    std::net::TcpStream::connect_timeout(&format!("127.0.0.1:{port}").parse().unwrap(), Duration::from_millis(500)).is_ok()
}

#[test]
fn after_an_automatic_restart_the_sync_port_accepts_connections_once_replay_ran() {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("tide-relA-listener-{}-{n}", std::process::id()));
    std::fs::create_dir_all(dir.join("empty")).unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let bundle = std::env::var("TIDE_TEST_SIDECAR").expect("TIDE_TEST_SIDECAR");
    let node = std::env::var("TIDE_TEST_NODE").unwrap_or_else(|_| {
        std::env::var("PATH").unwrap_or_default().split(':')
            .map(|d| std::path::Path::new(d).join("node")).find(|p| p.exists())
            .expect("node on PATH").to_string_lossy().into_owned()
    });
    let pidfile = dir.join("pids");
    let d2 = dir.clone();
    let pf = pidfile.clone();
    let spawn: Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> = Arc::new(move |ns: NoticeSink| {
        let mut c = Command::new("/bin/sh");
        c.arg("-c")
            .arg(format!("echo $$ >> '{}'; exec '{}' '{}'", pf.display(), node, bundle))
            .env("TIDE_DB_PATH", d2.join("tide.db"))
            .env("TIDE_DATA_DIR", &d2)
            .env("TIDE_SYNC_PORT", port.to_string())
            .env("PATH", d2.join("empty"))
            .current_dir(&d2);
        Sidecar::spawn_with_notices(c, ns)
    });
    let events: Arc<Mutex<Vec<SupervisorEvent>>> = Arc::new(Mutex::new(vec![]));
    let ev = Arc::clone(&events);
    let sup = Supervisor::start(
        SupervisorConfig {
            spawn, log_dir: dir.join("logs"), ping_interval: Duration::from_secs(3600),
            freeze_threshold: Duration::from_secs(7200), terminate_grace: Duration::from_secs(1),
            max_restarts: 3, restart_window: Duration::from_secs(600),
        },
        Arc::new(|_: &Value| {}),
        Arc::new(move |e| ev.lock().unwrap().push(e)),
    )
    .expect("start");
    let wait = |cond: &dyn Fn() -> bool, secs: u64| {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end && !cond() { std::thread::sleep(Duration::from_millis(100)); }
        cond()
    };
    assert!(wait(&|| sup.call("ping", serde_json::json!({})).is_ok(), 20), "service up");
    bring_listener_back(&sup).expect("device_info");
    assert!(can_connect(port), "listening before the kill");
    let old = sup.pid().unwrap();
    Command::new("kill").args(["-KILL", &old.to_string()]).status().unwrap();
    assert!(wait(&|| !events.lock().unwrap().is_empty(), 10), "restarted");
    assert!(wait(&|| sup.call("ping", serde_json::json!({})).is_ok(), 20), "new service up");
    assert!(!can_connect(port), "before the replay step nothing listens (why replay must call device_info)");
    // the shell's replay step
    let info = bring_listener_back(&sup).expect("device_info after restart");
    assert_eq!(info["listening_port"].as_u64(), Some(port as u64));
    assert!(wait(&|| can_connect(port), 5), "the new service accepts inbound connections after replay");
    if let Ok(t) = std::fs::read_to_string(&pidfile) {
        for p in t.split_whitespace() { let _ = Command::new("kill").args(["-KILL", p]).status(); }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Review r1 MINOR-3 (DC-13 A.3: a record is written when the service "is found dead"; a quit is
/// not a death): a quit during the stop window must not start a new service and writes no record.
#[test]
fn quit_during_the_stop_window_spawns_nothing_and_writes_no_crash_record() {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("tide-relA-quit-{}-{n}", std::process::id()));
    std::fs::create_dir_all(dir.join("empty")).unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let bundle = std::env::var("TIDE_TEST_SIDECAR").expect("TIDE_TEST_SIDECAR");
    let node = std::env::var("PATH").unwrap_or_default().split(':')
        .map(|d| std::path::Path::new(d).join("node")).find(|p| p.exists())
        .expect("node on PATH").to_string_lossy().into_owned();
    let pidfile = dir.join("pids");
    let (d2, pf) = (dir.clone(), pidfile.clone());
    let spawn: Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> = Arc::new(move |ns: NoticeSink| {
        let mut c = Command::new("/bin/sh");
        c.arg("-c")
            .arg(format!("echo $$ >> '{}'; exec '{}' '{}'", pf.display(), node, bundle))
            .env("TIDE_DB_PATH", d2.join("tide.db")).env("TIDE_DATA_DIR", &d2)
            .env("TIDE_SYNC_PORT", port.to_string()).env("PATH", d2.join("empty")).current_dir(&d2);
        Sidecar::spawn_with_notices(c, ns)
    });
    let sup = Supervisor::start(
        SupervisorConfig {
            spawn, log_dir: dir.join("logs"), ping_interval: Duration::from_millis(300),
            freeze_threshold: Duration::from_millis(1500), terminate_grace: Duration::from_secs(3),
            max_restarts: 3, restart_window: Duration::from_secs(600),
        },
        Arc::new(|_: &Value| {}),
        Arc::new(|_| {}),
    )
    .expect("start");
    let end = Instant::now() + Duration::from_secs(20);
    while Instant::now() < end && sup.call("ping", serde_json::json!({})).is_err() { std::thread::sleep(Duration::from_millis(100)); }
    let pid = sup.pid().expect("running");
    // Freeze it: the supervisor will take the long stop path (terminate ignored while stopped, kill after 3 s).
    Command::new("kill").args(["-STOP", &pid.to_string()]).status().unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end && sup.pid().is_some() { std::thread::sleep(Duration::from_millis(50)); } // taken out of use: stop window open
    assert!(sup.pid().is_none(), "the frozen service was taken out of use");
    sup.shutdown(); // the app quits during the stop window
    std::thread::sleep(Duration::from_secs(5)); // past the grace: stop finishes, nothing may follow
    let started = std::fs::read_to_string(&pidfile).unwrap().split_whitespace().count();
    assert_eq!(started, 1, "no new service was started after the quit");
    let records = std::fs::read_dir(dir.join("logs")).map(|d| d.count()).unwrap_or(0);
    assert_eq!(records, 0, "the quit itself is not written up as a crash");
    assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists(), "the frozen process is gone");
    if let Ok(t) = std::fs::read_to_string(&pidfile) {
        for p in t.split_whitespace() { let _ = Command::new("kill").args(["-KILL", p]).status(); }
    }
    let _ = std::fs::remove_dir_all(&dir);
}
