// "Use a new identity": set the unusable key file aside (never delete it), then start the service again.
// Only the owner's button press calls this; nothing here runs by itself.
use crate::supervisor::Supervisor;
use std::path::{Path, PathBuf};

pub const KEY_FILE: &str = "device_identity.key";

pub enum ResetError {
    /// Nothing was changed (the service was not waiting, or the damaged file could not be moved).
    NotMoved(String),
    /// The file was set aside (or needed no move) but the service did not start.
    NotRestarted(String),
}

/// Sets `device_identity.key` aside as `device_identity.key.damaged-<UTC yyyymmdd-hhmmss>` in the same folder.
/// Never overwrites: an existing name gets a pid and counter suffix. A folder sync that fails after the rename is
/// only logged: the file IS moved. Returns the new path.
pub fn move_key_aside(data_dir: &Path, now_secs: u64) -> Result<PathBuf, String> {
    let (_, compact) = crate::supervisor::utc_stamp(now_secs); // yyyymmddThhmmssZ
    let base = format!("{KEY_FILE}.damaged-{}-{}", &compact[..8], &compact[9..15]);
    let key = data_dir.join(KEY_FILE);
    for n in 0..50u32 {
        let name = if n == 0 { base.clone() } else { format!("{base}-{}-{n}", std::process::id()) };
        let target = data_dir.join(name);
        match place(&key, &target) {
            Ok(()) => {
                // Make the move survive a power cut (Windows cannot open a folder this way; the existing code skips it too).
                #[cfg(unix)]
                if let Err(e) = std::fs::File::open(data_dir).and_then(|d| d.sync_all()) {
                    log::warn!("key reset: file moved, folder sync failed: {e}");
                }
                return Ok(target);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("no free name for the damaged file".into())
}

/// Moves `key` to `target`, failing with AlreadyExists when `target` is taken. A hard link fails by itself if the
/// target exists (rename would replace it); then the old name is removed. Where linking is refused (Android's
/// app sandbox does), fall back to check-then-rename.
/// shortcut: the fallback is not atomic against another program creating that name in that instant.
fn place(key: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    match std::fs::hard_link(key, target) {
        Ok(()) => return std::fs::remove_file(key),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(e),
        Err(_) => {}
    }
    if std::fs::symlink_metadata(target).is_ok() {
        return Err(std::io::ErrorKind::AlreadyExists.into());
    }
    std::fs::rename(key, target)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The button: unless the key is missing or is a valid 32-byte seed (the core's own rule), set it aside; run
/// `before_start` (Android: rebind the core service); start the service again. Returns the moved file, if any.
pub fn start_with_new_identity(
    data_dir: &Path,
    sup: &Supervisor,
    before_start: impl FnOnce() -> Result<(), String>,
) -> Result<Option<PathBuf>, ResetError> {
    if !sup.waiting_for_restart() {
        return Err(ResetError::NotMoved("the service is not waiting for a restart".into()));
    }
    let key = data_dir.join(KEY_FILE);
    let moved = match std::fs::symlink_metadata(&key) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None, // nothing to move
        _ if std::fs::read(&key).map(|b| b.len() == 32).unwrap_or(false) => None, // restored in the meantime: keep it
        _ => Some(move_key_aside(data_dir, now_secs()).map_err(ResetError::NotMoved)?),
    };
    before_start().map_err(ResetError::NotRestarted)?;
    sup.start_again().map_err(ResetError::NotRestarted)?;
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let d = std::env::temp_dir().join(format!("tide-keyreset-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn moves_the_file_with_a_utc_stamp_and_keeps_its_content() {
        let d = scratch("ok");
        std::fs::write(d.join(KEY_FILE), b"12345").unwrap();
        let to = move_key_aside(&d, 1_798_245_296).unwrap(); // 2026-12-26 00:34:56 UTC
        assert_eq!(to, d.join("device_identity.key.damaged-20261226-003456"));
        assert!(!d.join(KEY_FILE).exists(), "original gone");
        assert_eq!(std::fs::read(&to).unwrap(), b"12345");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn a_missing_key_is_an_error_and_an_existing_name_is_never_overwritten() {
        let d = scratch("err");
        assert!(move_key_aside(&d, 1_798_245_296).is_err(), "no key");
        let taken = d.join("device_identity.key.damaged-20261226-003456");
        std::fs::write(&taken, b"older").unwrap();
        std::fs::write(d.join(KEY_FILE), b"abc").unwrap();
        let to = move_key_aside(&d, 1_798_245_296).unwrap();
        assert_ne!(to, taken, "a new name");
        assert!(to.file_name().unwrap().to_string_lossy().starts_with("device_identity.key.damaged-20261226-003456"));
        assert_eq!(std::fs::read(&taken).unwrap(), b"older", "the older file is untouched");
        assert_eq!(std::fs::read(&to).unwrap(), b"abc");
        assert!(!d.join(KEY_FILE).exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_loop_counts_as_present_and_is_moved() {
        let d = scratch("loop");
        std::os::unix::fs::symlink(d.join(KEY_FILE), d.join(KEY_FILE)).unwrap();
        let to = move_key_aside(&d, 1_798_245_296).unwrap();
        assert!(std::fs::symlink_metadata(&to).is_ok() && std::fs::symlink_metadata(d.join(KEY_FILE)).is_err());
        std::fs::remove_dir_all(&d).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_refuses_the_rename_gives_an_error_and_keeps_the_key() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("perm");
        std::fs::write(d.join(KEY_FILE), b"abc").unwrap();
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o500)).unwrap();
        let r = move_key_aside(&d, 1_798_245_296);
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(r.is_err());
        assert_eq!(std::fs::read(d.join(KEY_FILE)).unwrap(), b"abc");
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        std::fs::remove_dir_all(&d).ok();
    }

    use crate::sidecar::{NoticeSink, Sidecar};
    use crate::supervisor::{Supervisor, SupervisorConfig, SupervisorEvent};
    use serde_json::Value;
    use std::process::Command;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    type Spawn = Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync>;
    type Seen = Arc<Mutex<Vec<String>>>;

    fn start(dir: &Path, spawn: Spawn) -> (Arc<Supervisor>, Seen) {
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = Arc::clone(&seen);
        let cfg = SupervisorConfig {
            spawn,
            log_dir: dir.join("logs"),
            ping_interval: Duration::from_secs(3600),
            freeze_threshold: Duration::from_secs(7200),
            terminate_grace: Duration::from_secs(1),
            max_restarts: 3,
            restart_window: Duration::from_secs(600),
        };
        let ev: Arc<dyn Fn(SupervisorEvent) + Send + Sync> = Arc::new(move |e| s2.lock().unwrap().push(format!("{e:?}")));
        (Supervisor::start(cfg, Arc::new(|_: &Value| {}), ev).expect("start"), seen)
    }

    fn wait(secs: u64, cond: impl Fn() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end && !cond() {
            std::thread::sleep(Duration::from_millis(100));
        }
        cond()
    }

    /// The button path with a stand-in service that exits 79 while the damaged key is in place.
    #[test]
    fn the_button_moves_the_key_and_the_service_starts_again() {
        let d = scratch("btn");
        std::fs::write(d.join(KEY_FILE), b"12345").unwrap();
        let spawns = Arc::new(AtomicU32::new(0));
        let (sp, kd) = (Arc::clone(&spawns), d.clone());
        let spawn: Spawn = Arc::new(move |ns| {
            sp.fetch_add(1, Ordering::SeqCst);
            let mut c = Command::new("sh");
            c.arg("-c").arg(format!("sleep 0.3; if [ -e '{}/{KEY_FILE}' ]; then exit 79; fi; sleep 120", kd.display()));
            Sidecar::spawn_with_notices(c, ns)
        });
        let (sup, seen) = start(&d, spawn);
        assert!(sup.start_again().is_err(), "nothing to restart while the service runs");
        assert!(wait(8, || seen.lock().unwrap().iter().any(|e| e == "SwitchFailed(KeyUnreadable)")), "exit 79 reported");
        let moved = start_with_new_identity(&d, &sup, || Ok(())).ok().expect("reset").expect("moved");
        assert_eq!(std::fs::read(&moved).unwrap(), b"12345");
        assert!(!d.join(KEY_FILE).exists());
        assert!(wait(5, || sup.is_alive()), "service running again");
        std::thread::sleep(Duration::from_millis(800));
        assert!(sup.is_alive() && spawns.load(Ordering::SeqCst) == 2);
        assert!(seen.lock().unwrap().iter().any(|e| e.starts_with("Restarted") && e.contains("by_owner: true")));
        sup.shutdown();
        std::fs::remove_dir_all(&d).ok();
    }

    /// A rename that fails leaves everything as it was and does not start anything.
    #[cfg(unix)]
    #[test]
    fn a_failed_move_changes_nothing_and_starts_nothing() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("btnfail");
        let spawns = Arc::new(AtomicU32::new(0));
        let sp = Arc::clone(&spawns);
        let spawn: Spawn = Arc::new(move |ns| {
            sp.fetch_add(1, Ordering::SeqCst);
            let mut c = Command::new("sh");
            c.arg("-c").arg("sleep 0.3; exit 79");
            Sidecar::spawn_with_notices(c, ns)
        });
        std::fs::write(d.join(KEY_FILE), b"12345").unwrap();
        let (sup, seen) = start(&d, spawn);
        assert!(wait(8, || !seen.lock().unwrap().is_empty()));
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o500)).unwrap();
        let r = start_with_new_identity(&d, &sup, || Ok(()));
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(matches!(r, Err(ResetError::NotMoved(_))));
        assert_eq!(std::fs::read(d.join(KEY_FILE)).unwrap(), b"12345");
        assert_eq!(spawns.load(Ordering::SeqCst), 1, "nothing started");
        sup.shutdown();
        std::fs::remove_dir_all(&d).ok();
    }

    /// A running service is never touched: the check comes before any move (m3).
    #[test]
    fn a_service_that_is_not_waiting_is_left_alone() {
        let d = scratch("notwait");
        std::fs::write(d.join(KEY_FILE), b"12345").unwrap();
        let spawn: Spawn = Arc::new(|ns| {
            let mut c = Command::new("sh");
            c.arg("-c").arg("sleep 120");
            Sidecar::spawn_with_notices(c, ns)
        });
        let (sup, _) = start(&d, spawn);
        assert!(matches!(start_with_new_identity(&d, &sup, || Ok(())), Err(ResetError::NotMoved(_))));
        assert_eq!(std::fs::read(d.join(KEY_FILE)).unwrap(), b"12345");
        sup.shutdown();
        std::fs::remove_dir_all(&d).ok();
    }

    /// M2: a good 32-byte key put back while the message is open is kept: no rename, the service just starts.
    #[test]
    fn a_good_key_restored_meanwhile_is_not_moved() {
        let d = scratch("good");
        std::fs::write(d.join(KEY_FILE), b"12345").unwrap();
        let kd = d.clone();
        let spawn: Spawn = Arc::new(move |ns| {
            let mut c = Command::new("sh");
            c.arg("-c").arg(format!("sleep 0.3; if [ \"$(wc -c < '{0}/{KEY_FILE}')\" != 32 ]; then exit 79; fi; sleep 120", kd.display()));
            Sidecar::spawn_with_notices(c, ns)
        });
        let (sup, seen) = start(&d, spawn);
        assert!(wait(8, || seen.lock().unwrap().iter().any(|e| e == "SwitchFailed(KeyUnreadable)")));
        let good = [7u8; 32];
        std::fs::write(d.join(KEY_FILE), good).unwrap();
        let moved = start_with_new_identity(&d, &sup, || Ok(())).ok().expect("start");
        assert!(moved.is_none(), "nothing moved");
        assert_eq!(std::fs::read(d.join(KEY_FILE)).unwrap(), good, "same key");
        assert_eq!(std::fs::read_dir(&d).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().contains("damaged")).count(), 0);
        assert!(wait(5, || sup.is_alive()));
        sup.shutdown();
        std::fs::remove_dir_all(&d).ok();
    }

    /// m6: a new core that exits 79 again reports it again, no loop, and the button works once more (a missing key
    /// is not moved, the service just starts).
    #[test]
    fn a_second_exit_79_after_the_button_is_reported_again_without_a_loop() {
        let d = scratch("again");
        std::fs::write(d.join(KEY_FILE), b"12345").unwrap();
        std::fs::write(d.join("fail"), b"").unwrap();
        let (spawns, kd) = (Arc::new(AtomicU32::new(0)), d.clone());
        let sp = Arc::clone(&spawns);
        let spawn: Spawn = Arc::new(move |ns| {
            sp.fetch_add(1, Ordering::SeqCst);
            let mut c = Command::new("sh");
            c.arg("-c").arg(format!("sleep 0.3; if [ -e '{}/fail' ]; then exit 79; fi; sleep 120", kd.display()));
            Sidecar::spawn_with_notices(c, ns)
        });
        let (sup, seen) = start(&d, spawn);
        let failed = |n: usize| seen.lock().unwrap().iter().filter(|e| *e == "SwitchFailed(KeyUnreadable)").count() >= n;
        assert!(wait(8, || failed(1)));
        assert!(start_with_new_identity(&d, &sup, || Ok(())).is_ok());
        assert!(wait(8, || failed(2)), "reported again");
        std::thread::sleep(Duration::from_millis(1000));
        assert_eq!(spawns.load(Ordering::SeqCst), 2, "no loop");
        assert!(sup.waiting_for_restart());
        std::fs::remove_file(d.join("fail")).unwrap();
        let moved = start_with_new_identity(&d, &sup, || Ok(())).ok().expect("second press");
        assert!(moved.is_none(), "the key was already gone: nothing to move");
        assert!(wait(5, || sup.is_alive()));
        sup.shutdown();
        std::fs::remove_dir_all(&d).ok();
    }
}

/// Needs the real core bundle (`--features supervision_tests`, TIDE_TEST_SIDECAR), like the other real-core tests.
#[cfg(all(test, feature = "supervision_tests"))]
mod real_core_tests {
    use super::*;
    use crate::sidecar::{NoticeSink, Sidecar};
    use crate::supervisor::{Supervisor, SupervisorConfig, SupervisorEvent};
    use serde_json::{json, Value};
    use std::process::Command;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    type Spawn = Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync>;
    type Seen = Arc<Mutex<Vec<String>>>;

    fn start(dir: &Path, spawn: Spawn) -> (Arc<Supervisor>, Seen) {
        let seen: Seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = Arc::clone(&seen);
        let cfg = SupervisorConfig {
            spawn,
            log_dir: dir.join("logs"),
            ping_interval: Duration::from_secs(3600),
            freeze_threshold: Duration::from_secs(7200),
            terminate_grace: Duration::from_secs(1),
            max_restarts: 3,
            restart_window: Duration::from_secs(600),
        };
        let ev: Arc<dyn Fn(SupervisorEvent) + Send + Sync> = Arc::new(move |e| s2.lock().unwrap().push(format!("{e:?}")));
        (Supervisor::start(cfg, Arc::new(|_: &Value| {}), ev).expect("start"), seen)
    }

    fn wait(secs: u64, cond: impl Fn() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end && !cond() {
            std::thread::sleep(Duration::from_millis(100));
        }
        cond()
    }

    /// End to end with the real core: damaged key -> exit 79 -> button -> core runs, the calendar is still there.
    #[test]
    fn real_core_damaged_key_then_the_button_keeps_the_calendar() {
        let bundle = std::env::var("TIDE_TEST_SIDECAR").expect("TIDE_TEST_SIDECAR must name a freshly built sidecar bundle");
        let node = std::env::var("PATH").unwrap_or_default().split(':')
            .map(|p| Path::new(p).join("node")).find(|p| p.exists()).expect("node on PATH");
        let d = std::env::temp_dir().join(format!("tide-keyreset-real-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let (dd, port) = (d.clone(), std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port());
        let spawn: Spawn = Arc::new(move |ns| {
            let mut c = Command::new(&node);
            c.arg(&bundle).env("TIDE_DB_PATH", dd.join("tide.db")).env("TIDE_DATA_DIR", &dd)
                .env("TIDE_SYNC_PORT", port.to_string()).current_dir(&dd);
            Sidecar::spawn_with_notices(c, ns)
        });
        // 1. a healthy core makes its key and holds one appointment
        let (sup, _) = start(&d, Arc::clone(&spawn));
        assert!(wait(30, || sup.call("ping", json!({})).is_ok()), "core up");
        sup.call("create_event", json!({"input": {"title": "kept", "description": "", "startMs": 1_800_000_000_000i64, "endMs": 1_800_003_600_000i64, "allDay": false}})).expect("create");
        sup.shutdown();
        assert!(wait(10, || std::fs::metadata(d.join(KEY_FILE)).is_ok()));
        // 2. the key is damaged: the core exits 79 and is not restarted
        std::fs::write(d.join(KEY_FILE), b"12345").unwrap();
        let (sup, seen) = start(&d, spawn);
        assert!(wait(30, || seen.lock().unwrap().iter().any(|e| e == "SwitchFailed(KeyUnreadable)")), "exit 79: {:?}", seen.lock().unwrap());
        // 3. the button
        let moved = start_with_new_identity(&d, &sup, || Ok(())).ok().expect("reset").expect("moved");
        assert_eq!(std::fs::read(&moved).unwrap(), b"12345");
        // 4. the core runs with a new key and the calendar
        assert!(wait(30, || sup.call("ping", json!({})).is_ok()), "core up again");
        let list = sup.call("list_events", json!({})).expect("list");
        assert!(list.to_string().contains("kept"), "calendar kept: {list}");
        assert_eq!(std::fs::metadata(d.join(KEY_FILE)).unwrap().len() > 5, true, "a new key was made");
        sup.shutdown();
        std::fs::remove_dir_all(&d).ok();
    }
}
