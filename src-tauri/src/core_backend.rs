// The core service as the shell sees it (TD-149 WP 2). `Sidecar` talks NDJSON through a `CoreBackend`:
// a child process on desktop (`ProcessBackend`), a channel descriptor on Android (`StreamBackend`).
// Lines coming from the core arrive on a `Receiver<String>` that the backend's pump thread feeds.

use crate::sidecar::drain_stderr;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub trait CoreBackend: Send + Sync {
    /// One NDJSON line to the core.
    fn write_line(&self, line: &str) -> Result<(), String>;
    fn is_alive(&self) -> bool;
    fn exit_code(&self) -> Option<i32>;
    /// Used by the supervisor's crash records; Some once the core is gone.
    fn exit_description(&self) -> Option<String>;
    fn pid(&self) -> Option<u32>;
    /// Stop the core: wait up to `grace` for it to end, then force.
    fn stop(&self, grace: Duration);
    /// Desktop: captured stderr; Android: from the stderr channel.
    fn stderr_tail(&self) -> Vec<String>;
    /// Close the write side only (the core's clean-shutdown signal: EOF on its input).
    /// Not in the TD-149 interface; `Sidecar::shutdown_clean` needs it.
    fn close_write(&self);
    /// Kill without any terminate step and reap (the last resort of a clean shutdown that was ignored).
    /// Not in the TD-149 interface; default: `stop` with no grace.
    fn force_stop(&self) {
        self.stop(Duration::ZERO)
    }
    /// The text of a definite exit ("exit status: N") for the "sidecar exited" error; default: the description.
    fn exit_status_text(&self) -> Option<String> {
        self.exit_description()
    }
}

/// Today's child-process implementation, moved out of `Sidecar` unchanged.
/// Thread safety: `child` and `stdin` each sit behind their own `Mutex`; a line is written under the
/// `stdin` lock, so concurrent writers never interleave. The lock order is never nested.
pub struct ProcessBackend {
    /// Option so close_write() can take() it: closing stdin is the sidecar's clean shutdown signal
    /// (readline EOF → its closeListener + exit path, per tests/sidecar_eof_lifecycle.test.ts).
    /// DC-19 §4.4: Quit MUST NOT SIGKILL the sidecar.
    stdin: Mutex<Option<std::process::ChildStdin>>,
    child: Mutex<Child>,
    /// Last STDERR_TAIL_LINES stderr lines (crash record, DC-13 A.3).
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    /// Set when the stderr pipe reached EOF (the process is gone).
    stderr_done: Arc<AtomicBool>,
}

impl ProcessBackend {
    /// Spawn `cmd` (stdin/stdout/stderr piped); the receiver yields the process's stdout lines.
    pub fn spawn(mut cmd: Command) -> Result<(Self, Receiver<String>), String> {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // DC-24 W1 (2026-10-12): on Windows a console-subsystem child (the
        // bundled node.exe) would otherwise pop up its own black console
        // window next to the GUI. CREATE_NO_WINDOW suppresses it; Linux is
        // untouched.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| format!("spawn sidecar: {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "sidecar: no stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "sidecar: no stdout".to_string())?;
        // Drain stderr into the app log. Previously piped but never read:
        // a full pipe would block the sidecar, and its diagnostics were lost.
        let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let stderr_done = Arc::new(AtomicBool::new(false));
        if let Some(stderr) = child.stderr.take() {
            let (tail, done) = (Arc::clone(&stderr_tail), Arc::clone(&stderr_done));
            std::thread::Builder::new()
                .name("tide-sidecar-stderr".into())
                .spawn(move || {
                    drain_stderr(stderr, &tail);
                    done.store(true, Ordering::SeqCst);
                })
                .map_err(|e| format!("spawn stderr thread: {e}"))?;
        }
        let (tx, rx) = channel();
        std::thread::Builder::new()
            .name("tide-sidecar-pump".into())
            .spawn(move || pump_lines(stdout, &tx))
            .map_err(|e| format!("spawn reader thread: {e}"))?;
        Ok((
            ProcessBackend { stdin: Mutex::new(Some(stdin)), child: Mutex::new(child), stderr_tail, stderr_done },
            rx,
        ))
    }
}

/// Feed every line of `r` into `tx`; returns at EOF or a read error (the caller then drops `tx`).
fn pump_lines<R: std::io::Read>(r: R, tx: &std::sync::mpsc::Sender<String>) {
    for line in BufReader::new(r).lines() {
        let Ok(line) = line else { break };
        if tx.send(line).is_err() {
            break;
        }
    }
}

impl CoreBackend for ProcessBackend {
    fn write_line(&self, line: &str) -> Result<(), String> {
        let mut g = self.stdin.lock().map_err(|_| "sidecar lock poisoned")?;
        let stdin = match g.as_mut() {
            Some(s) => s,
            None => return Err("sidecar is shutting down (stdin closed)".to_string()),
        };
        writeln!(stdin, "{line}").and_then(|_| stdin.flush()).map_err(|e| format!("sidecar write: {e}"))
    }

    fn is_alive(&self) -> bool {
        matches!(self.child.lock().unwrap().try_wait(), Ok(None))
    }

    fn exit_code(&self) -> Option<i32> {
        match self.child.lock().unwrap().try_wait() {
            Ok(Some(status)) => status.code(),
            _ => None,
        }
    }

    /// Some(description) once the process has exited (reaps it), None while it runs.
    fn exit_description(&self) -> Option<String> {
        match self.child.lock().unwrap().try_wait() {
            Ok(Some(status)) => Some(format!("exited with {status}")),
            Ok(None) => None,
            Err(e) => Some(format!("exited (status unknown: {e})")),
        }
    }

    fn pid(&self) -> Option<u32> {
        Some(self.child.lock().unwrap().id())
    }

    /// DC-13 A.2: stop a frozen service. Terminate, wait up to `grace`, then kill; always reaps.
    fn stop(&self, grace: Duration) {
        #[cfg(unix)]
        {
            let c = self.child.lock().unwrap();
            let pid = c.id();
            // Alive and not yet reaped (we hold the lock), so the pid is still ours.
            let _ = Command::new("kill").arg("-TERM").arg(pid.to_string()).status();
        }
        #[cfg(not(unix))]
        {
            let _ = self.child.lock().unwrap().kill();
        }
        let deadline = std::time::Instant::now() + grace;
        loop {
            if !matches!(self.child.lock().unwrap().try_wait(), Ok(None)) {
                return;
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let mut c = self.child.lock().unwrap();
        let _ = c.kill();
        let _ = c.wait();
    }

    /// The last stderr lines; waits briefly for the pipe to reach EOF so the final lines are in.
    fn stderr_tail(&self) -> Vec<String> {
        let end = std::time::Instant::now() + Duration::from_millis(500);
        while !self.stderr_done.load(Ordering::SeqCst) && std::time::Instant::now() < end {
            std::thread::sleep(Duration::from_millis(10));
        }
        self.stderr_tail.lock().map(|t| t.iter().cloned().collect()).unwrap_or_default()
    }

    fn close_write(&self) {
        self.stdin.lock().map(|mut s| s.take()).map(|s| drop(s)).ok();
    }

    fn force_stop(&self) {
        let _ = self.child.lock().unwrap().kill();
        let _ = self.child.lock().unwrap().wait();
    }

    /// Only a status that try_wait reported; a failing try_wait does not count as exited here.
    fn exit_status_text(&self) -> Option<String> {
        match self.child.lock().unwrap().try_wait() {
            Ok(Some(status)) => Some(status.to_string()),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Descriptor-based backend (Android: the channel of TD-149 section 3.4). Built for Android and,
// so that it can be tested, for unix test builds.
// ---------------------------------------------------------------------------------------------
#[cfg(any(target_os = "android", all(unix, test)))]
pub use stream::*;

#[cfg(any(target_os = "android", all(unix, test)))]
mod stream {
    use super::*;
    use crate::sidecar::{NoticeSink, Sidecar};
    use std::net::Shutdown;
    use std::sync::Condvar;
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;

    /// NDJSON over a connected Unix stream socket whose descriptor this struct owns (closed on drop).
    /// Thread safety: writes go through `writer` (a `Mutex<Option<UnixStream>>`, one clone of the
    /// socket); the pump thread reads from another clone. `alive` is set false by the pump at EOF/error
    /// and by `stop`; shutdown(2) on the shared socket wakes the pump.
    pub struct StreamBackend {
        writer: Mutex<Option<UnixStream>>,
        ctl: UnixStream,
        alive: Arc<AtomicBool>,
    }

    impl StreamBackend {
        pub fn attach(fd: OwnedFd) -> Result<(Self, Receiver<String>), String> {
            let ctl = UnixStream::from(fd);
            let writer = ctl.try_clone().map_err(|e| format!("core channel: {e}"))?;
            let reader = ctl.try_clone().map_err(|e| format!("core channel: {e}"))?;
            let alive = Arc::new(AtomicBool::new(true));
            let (tx, rx) = channel();
            let a2 = Arc::clone(&alive);
            std::thread::Builder::new()
                .name("tide-core-pump".into())
                .spawn(move || {
                    pump_lines(reader, &tx);
                    // Not alive first, then the sender goes: the reader's end implies the flag is set.
                    a2.store(false, Ordering::SeqCst);
                    drop(tx);
                })
                .map_err(|e| format!("spawn reader thread: {e}"))?;
            Ok((StreamBackend { writer: Mutex::new(Some(writer)), ctl, alive }, rx))
        }
    }

    impl CoreBackend for StreamBackend {
        fn write_line(&self, line: &str) -> Result<(), String> {
            let mut g = self.writer.lock().map_err(|_| "sidecar lock poisoned")?;
            let w = match g.as_mut() {
                Some(w) => w,
                None => return Err("sidecar is shutting down (stdin closed)".to_string()),
            };
            // send(MSG_NOSIGNAL), not write(2): inside the Android app process SIGPIPE is not
            // guaranteed to be ignored, so a write to a closed channel must give EPIPE, never a signal.
            let mut buf = Vec::with_capacity(line.len() + 1);
            buf.extend_from_slice(line.as_bytes());
            buf.push(b'\n');
            let fd = std::os::fd::AsRawFd::as_raw_fd(w);
            let mut off = 0;
            while off < buf.len() {
                // SAFETY: fd is owned by `w`, which the held lock keeps alive; the range is inside buf.
                let n = unsafe {
                    libc::send(fd, buf[off..].as_ptr() as *const libc::c_void, buf.len() - off, libc::MSG_NOSIGNAL)
                };
                if n < 0 {
                    let e = std::io::Error::last_os_error();
                    if e.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(format!("sidecar write: {e}"));
                }
                off += n as usize;
            }
            Ok(())
        }
        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
        /// The channel carries no exit status; `Sidecar::exit_code` uses the `core_exit` notice.
        fn exit_code(&self) -> Option<i32> {
            None
        }
        fn exit_description(&self) -> Option<String> {
            (!self.is_alive()).then(|| "core channel closed".to_string())
        }
        fn pid(&self) -> Option<u32> {
            None
        }
        /// The core's process belongs to the Android service; the shell can only close the channel.
        fn stop(&self, _grace: Duration) {
            self.alive.store(false, Ordering::SeqCst);
            let _ = self.ctl.shutdown(Shutdown::Both);
        }
        /// shortcut: the single attached descriptor has no stderr channel, so the tail stays empty;
        /// upgrade when WP 3 passes a stderr descriptor.
        fn stderr_tail(&self) -> Vec<String> {
            Vec::new()
        }
        fn close_write(&self) {
            if let Some(w) = self.writer.lock().ok().and_then(|mut g| g.take()) {
                let _ = w.shutdown(Shutdown::Write);
            }
        }
    }

    /// The descriptor that Kotlin delivered (waiting for the next start of the service) and the
    /// supervisors that are shutting down. One lock and one condvar serve both.
    struct Slot {
        fd: Option<OwnedFd>,
        /// Supervisors that are shutting down, identified by the notice sink they hand to the factory. Weak, so
        /// a finished supervisor's sink is not kept alive; dead entries are dropped on every change.
        cancelled: Vec<std::sync::Weak<dyn Fn(&serde_json::Value) + Send + Sync>>,
    }
    static SLOT: Mutex<Slot> = Mutex::new(Slot { fd: None, cancelled: Vec::new() });
    static SLOT_CV: Condvar = Condvar::new();

    /// Rust owns `fd` from here on; a descriptor not yet used is closed by being replaced.
    pub fn set_pending_fd(fd: OwnedFd) {
        SLOT.lock().unwrap().fd = Some(fd);
        SLOT_CV.notify_all();
    }

    /// The supervisor that was given `n` by the shell is shutting down: its factory must not wait any longer.
    /// Called before the supervisor takes its `spawn_gate` (the factory runs under that gate).
    pub fn cancel_attach_wait(n: &NoticeSink) {
        let mut g = SLOT.lock().unwrap();
        g.cancelled.retain(|w| w.strong_count() > 0);
        g.cancelled.push(Arc::downgrade(n));
        drop(g);
        SLOT_CV.notify_all();
    }

    /// A supervisor starts with sink `n`: an earlier cancel recorded for the same sink no longer applies.
    /// One notice sink per live supervisor; a second supervisor with the same sink while the first is still
    /// shutting down would clear its cancel.
    pub fn begin_attach(n: &NoticeSink) {
        let w = Arc::downgrade(n);
        SLOT.lock().unwrap().cancelled.retain(|c| c.strong_count() > 0 && !c.ptr_eq(&w));
    }

    /// Factory for `SupervisorConfig.spawn` on Android: each start consumes the descriptor delivered by
    /// `nativeAttach` and WAITS for it (a new `:core` needs about a second before it calls us), with no
    /// time limit; only the supervisor's shutdown ends the wait.
    #[cfg_attr(target_os = "android", allow(dead_code))] // wired in WP 3
    pub fn attached_core_factory() -> Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> {
        Arc::new(|notices| {
            let mut g = SLOT.lock().unwrap();
            let fd = loop {
                if g.cancelled.iter().any(|c| c.ptr_eq(&Arc::downgrade(&notices))) {
                    return Err("shutting down".to_string());
                }
                if let Some(fd) = g.fd.take() {
                    break fd;
                }
                g = SLOT_CV.wait(g).unwrap();
            };
            drop(g);
            let (backend, lines) = StreamBackend::attach(fd)?;
            Sidecar::attach(Box::new(backend), lines, notices)
        })
    }
}

/// Kotlin calls `pfd.detachFd()` and passes the number: from here on Rust alone owns and closes it.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_com_tide_app_CoreBridge_nativeAttach(
    _env: jni::JNIEnv,
    _class: jni::objects::JClass,
    fd: jni::sys::jint,
) {
    use std::os::fd::{FromRawFd, OwnedFd};
    if fd < 0 {
        log::error!("nativeAttach: invalid descriptor {fd}");
        return;
    }
    // SAFETY: the caller detached the descriptor, so no other owner will close it.
    set_pending_fd(unsafe { OwnedFd::from_raw_fd(fd) });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sidecar::{NoticeSink, Sidecar};
    use crate::supervisor::{Supervisor, SupervisorConfig, SupervisorEvent, SwitchCause, NOT_RESPONDING};
    use serde_json::{json, Value};
    use std::os::unix::net::UnixStream;
    use std::sync::atomic::AtomicU32;
    use std::sync::mpsc::Sender;
    use std::time::Instant;

    /// Tests that use the process-wide descriptor slot run one at a time.
    static SLOT_LOCK: Mutex<()> = Mutex::new(());

    /// In-memory core: answers every request with `{"op":..}` unless `silent`; the test injects lines
    /// through `tx` and decides when the core "dies" (`dead`: exit reported) and "is gone" (`alive`).
    struct Mem {
        tx: Mutex<Option<Sender<String>>>,
        silent: bool,
        dead: AtomicBool,
        alive: AtomicBool,
        /// Requests written so far (counted after the caller registered its pending entry).
        written: AtomicU32,
    }
    impl Mem {
        fn new(silent: bool) -> (Arc<Mem>, Receiver<String>) {
            let (tx, rx) = channel();
            let m = Arc::new(Mem {
                tx: Mutex::new(Some(tx)), silent, dead: AtomicBool::new(false),
                alive: AtomicBool::new(true), written: AtomicU32::new(0),
            });
            (m, rx)
        }
        fn inject(&self, line: &str) {
            if let Some(tx) = self.tx.lock().unwrap().as_ref() {
                let _ = tx.send(line.to_string());
            }
        }
        fn close_channel(&self) {
            self.tx.lock().unwrap().take();
        }
        /// The core is gone: reported dead, not alive, output ended.
        fn die(&self) {
            self.dead.store(true, Ordering::SeqCst);
            self.alive.store(false, Ordering::SeqCst);
            self.close_channel();
        }
    }
    struct MemBackend(Arc<Mem>);
    impl CoreBackend for MemBackend {
        fn write_line(&self, line: &str) -> Result<(), String> {
            self.0.written.fetch_add(1, Ordering::SeqCst);
            if !self.0.silent {
                let v: Value = serde_json::from_str(line).unwrap();
                self.0.inject(&json!({"id": v["id"], "ok": true, "result": {"op": v["op"]}}).to_string());
            }
            Ok(())
        }
        fn is_alive(&self) -> bool { self.0.alive.load(Ordering::SeqCst) }
        fn exit_code(&self) -> Option<i32> { None }
        fn exit_description(&self) -> Option<String> {
            self.0.dead.load(Ordering::SeqCst).then(|| "mem core gone".to_string())
        }
        fn pid(&self) -> Option<u32> { None }
        fn stop(&self, _g: Duration) { self.0.die(); }
        fn stderr_tail(&self) -> Vec<String> { vec![] }
        /// EOF on the core's input: the in-memory core ends.
        fn close_write(&self) { self.0.die(); }
    }
    fn attach(b: Box<dyn CoreBackend>, rx: Receiver<String>, n: NoticeSink) -> Sidecar {
        Sidecar::attach(b, rx, n).unwrap()
    }
    fn mem_sidecar(silent: bool, notices: NoticeSink) -> (Arc<Mem>, Sidecar) {
        let (m, rx) = Mem::new(silent);
        let sc = attach(Box::new(MemBackend(Arc::clone(&m))), rx, notices);
        (m, sc)
    }
    fn nop() -> NoticeSink { Arc::new(|_: &Value| {}) }
    fn wait_for(what: &str, f: impl Fn() -> bool) {
        let t0 = Instant::now();
        while !f() {
            assert!(t0.elapsed() < Duration::from_secs(8), "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn mem_backend_call_and_ping() {
        let (_m, sc) = mem_sidecar(false, nop());
        assert_eq!(sc.call("list_events", json!({})).unwrap()["op"], "list_events");
        assert_eq!(sc.ping().unwrap()["op"], "ping");
    }

    #[test]
    fn mem_backend_delivers_notices_and_core_exit_sets_exit_code() {
        let seen: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(vec![]));
        let s2 = Arc::clone(&seen);
        let (m, sc) = mem_sidecar(false, Arc::new(move |v: &Value| s2.lock().unwrap().push(v.clone())));
        assert_eq!(sc.exit_code(), None);
        m.inject(r#"{"notice":"data_changed","applied":2}"#);
        m.inject(r#"{"notice":"core_exit","code":77}"#);
        wait_for("core_exit", || sc.exit_code() == Some(77));
        wait_for("both notices", || seen.lock().unwrap().len() == 2);
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0]["applied"], 2);
        assert_eq!(seen[1]["notice"], "core_exit"); // still forwarded to the sink
    }

    #[test]
    fn mem_backend_channel_close_fails_pending_calls() {
        let (m, sc) = mem_sidecar(true, nop());
        let sc = Arc::new(sc);
        let s2 = Arc::clone(&sc);
        let h = std::thread::spawn(move || s2.call_until_answered("sync_now", json!({})));
        wait_for("the request to be written", || m.written.load(Ordering::SeqCst) == 1);
        m.close_channel();
        let e = h.join().unwrap().unwrap_err();
        assert!(e.contains("terminated"), "{e}");
    }

    #[test]
    fn a_call_after_the_reader_ended_fails_at_once() {
        // Reader already failed every pending call; a later call must not wait for an answer nobody reads.
        let (m, sc) = mem_sidecar(true, nop());
        let sc = Arc::new(sc);
        let s2 = Arc::clone(&sc);
        let a = std::thread::spawn(move || s2.call_until_answered("sync_now", json!({})));
        wait_for("the request to be written", || m.written.load(Ordering::SeqCst) == 1);
        m.close_channel();
        assert!(a.join().unwrap().is_err()); // the reader has drained the table when A is answered
        let t0 = Instant::now();
        let e = sc.call("ping", json!({})).unwrap_err();
        assert!(e.contains("terminated"), "{e}");
        assert!(t0.elapsed() < Duration::from_millis(500), "waited {:?}", t0.elapsed());
    }

    fn sup_cfg(dir: &std::path::Path, spawn: Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync>) -> SupervisorConfig {
        SupervisorConfig {
            spawn, log_dir: dir.join("logs"), ping_interval: Duration::from_secs(3600),
            freeze_threshold: Duration::from_secs(7200), terminate_grace: Duration::from_millis(100),
            max_restarts: 3, restart_window: Duration::from_secs(600),
        }
    }
    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("tide-cb-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }
    fn mem_factory(made: &Arc<Mutex<Vec<Arc<Mem>>>>) -> Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> {
        let m2 = Arc::clone(made);
        Arc::new(move |n| {
            let (m, rx) = Mem::new(false);
            m2.lock().unwrap().push(Arc::clone(&m));
            Ok(attach(Box::new(MemBackend(m)), rx, n))
        })
    }

    #[test]
    fn restart_goes_through_the_factory() {
        let dir = tmp("restart");
        let made: Arc<Mutex<Vec<Arc<Mem>>>> = Arc::new(Mutex::new(vec![]));
        let sup = Supervisor::start(sup_cfg(&dir, mem_factory(&made)), nop(), Arc::new(|_| {})).unwrap();
        assert_eq!(sup.ping().unwrap()["op"], "ping");
        let first = Arc::clone(&made.lock().unwrap()[0]);
        first.die();
        wait_for("second start", || made.lock().unwrap().len() == 2);
        wait_for("answer from the new core", || sup.ping().is_ok());
        sup.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restart_waits_until_the_old_core_is_gone() {
        let dir = tmp("wait");
        let made: Arc<Mutex<Vec<Arc<Mem>>>> = Arc::new(Mutex::new(vec![]));
        let sup = Supervisor::start(sup_cfg(&dir, mem_factory(&made)), nop(), Arc::new(|_| {})).unwrap();
        let first = Arc::clone(&made.lock().unwrap()[0]);
        // Death is reported and its output ended, but the old core lingers (is_alive stays true).
        first.dead.store(true, Ordering::SeqCst);
        first.close_channel();
        wait_for("old core taken out of use", || sup.ping().as_ref().err().map(String::as_str) == Some(NOT_RESPONDING));
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(made.lock().unwrap().len(), 1, "factory ran while the old core was still alive");
        first.alive.store(false, Ordering::SeqCst);
        wait_for("second start", || made.lock().unwrap().len() == 2);
        sup.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A peer that plays the core on a socketpair: answers requests; the op "die" makes it hang up.
    fn echo_core() -> std::os::fd::OwnedFd {
        let (ours, peer) = UnixStream::pair().unwrap();
        std::thread::spawn(move || {
            let mut w = peer.try_clone().unwrap();
            for line in BufReader::new(peer).lines() {
                let Ok(line) = line else { break };
                let req: Value = serde_json::from_str(&line).unwrap();
                if req["op"] == "die" {
                    break;
                }
                let _ = writeln!(w, "{}", json!({"id": req["id"], "ok": true, "result": {"op": req["op"]}}));
            }
        });
        std::os::fd::OwnedFd::from(ours)
    }
    /// A peer that reports a slow notice, then `core_exit` with `code`, then hangs up.
    fn exiting_core(code: i32) -> std::os::fd::OwnedFd {
        let (ours, peer) = UnixStream::pair().unwrap();
        std::thread::spawn(move || {
            let mut w = peer;
            let _ = writeln!(w, r#"{{"notice":"slow"}}"#);
            let _ = writeln!(w, r#"{{"notice":"core_exit","code":{code}}}"#);
        });
        std::os::fd::OwnedFd::from(ours)
    }
    /// A sink that is slow on the first line, so later lines wait in the queue behind it.
    fn slow_sink() -> NoticeSink {
        Arc::new(|v: &Value| {
            if v["notice"] == "slow" {
                std::thread::sleep(Duration::from_millis(400));
            }
        })
    }

    #[test]
    fn stream_backend_over_a_socketpair() {
        let _g = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (ours, peer) = UnixStream::pair().unwrap();
        // The peer is the "core": answers requests, then reports core_exit and hangs up.
        let h = std::thread::spawn(move || {
            let mut w = peer.try_clone().unwrap();
            let mut lines = BufReader::new(peer).lines();
            let req: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
            writeln!(w, "{}", json!({"id": req["id"], "ok": true, "result": {"op": req["op"]}})).unwrap();
            writeln!(w, r#"{{"notice":"core_exit","code":3}}"#).unwrap();
        });
        // Delivered the way nativeAttach does it: the factory consumes the pending descriptor.
        set_pending_fd(std::os::fd::OwnedFd::from(ours));
        let sc = attached_core_factory()(nop()).unwrap();
        assert_eq!(sc.ping().unwrap()["op"], "ping");
        h.join().unwrap(); // peer closes its end
        wait_for("core_exit", || sc.exit_code() == Some(3));
        wait_for("channel close", || !sc.is_alive());
        assert!(sc.exit_description().is_some());
        assert!(sc.call("ping", json!({})).is_err());
    }

    #[test]
    fn exit_code_is_visible_whenever_the_death_is_visible() {
        let _g = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        set_pending_fd(exiting_core(77));
        let sc = attached_core_factory()(slow_sink()).unwrap();
        // core_exit and the hang-up are queued behind the slow notice.
        wait_for("death visible", || sc.exit_description().is_some());
        assert_eq!(sc.exit_code(), Some(77), "death seen before the core_exit line was handled");
    }

    #[test]
    fn a_core_that_exits_77_is_not_restarted() {
        let _g = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tmp("exit77");
        let events: Arc<Mutex<Vec<SupervisorEvent>>> = Arc::new(Mutex::new(vec![]));
        let ev = Arc::clone(&events);
        set_pending_fd(exiting_core(77));
        let sup = Supervisor::start(
            sup_cfg(&dir, attached_core_factory()), slow_sink(),
            Arc::new(move |e| ev.lock().unwrap().push(e)),
        ).unwrap();
        wait_for("SwitchFailed", || {
            events.lock().unwrap().iter().any(|e| matches!(e, SupervisorEvent::SwitchFailed(SwitchCause::JournalDamaged)))
        });
        sup.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restart_waits_for_a_late_descriptor_and_counts_once() {
        let _g = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tmp("late");
        let events: Arc<Mutex<Vec<SupervisorEvent>>> = Arc::new(Mutex::new(vec![]));
        let ev = Arc::clone(&events);
        set_pending_fd(echo_core());
        let sup = Supervisor::start(
            sup_cfg(&dir, attached_core_factory()), nop(),
            Arc::new(move |e| ev.lock().unwrap().push(e)),
        ).unwrap();
        assert_eq!(sup.ping().unwrap()["op"], "ping");
        let _ = sup.call("die", json!({}));
        // A new :core takes seconds to come up and to call nativeAttach.
        std::thread::sleep(Duration::from_millis(1500));
        set_pending_fd(echo_core());
        wait_for("answer from the new core", || sup.ping().is_ok());
        let ev = events.lock().unwrap();
        assert!(matches!(ev.as_slice(), [SupervisorEvent::Restarted { count: 1 }]), "{ev:?}");
        drop(ev);
        sup.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shutdown_wakes_a_factory_that_waits_for_a_descriptor() {
        let _g = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // Factory level: it blocks while no descriptor is there and a cancel releases it.
        let sink = nop();
        let (tx, rx) = channel();
        let (f, s2) = (attached_core_factory(), Arc::clone(&sink));
        std::thread::spawn(move || { let _ = tx.send(f(s2).map(|_| ())); });
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "returned without a descriptor");
        cancel_attach_wait(&sink);
        assert!(rx.recv_timeout(Duration::from_secs(5)).expect("woken by the cancel").is_err());

        // Supervisor level: quit while a restart waits for its descriptor returns promptly.
        let dir = tmp("quit");
        set_pending_fd(echo_core());
        let sup = Supervisor::start(sup_cfg(&dir, attached_core_factory()), nop(), Arc::new(|_| {})).unwrap();
        let _ = sup.call("die", json!({}));
        wait_for("the crash record (the restart is now waiting)", || dir.join("logs").read_dir().map(|d| d.count() > 0).unwrap_or(false));
        std::thread::sleep(Duration::from_millis(200));
        let (tx, rx) = channel();
        std::thread::spawn(move || { sup.shutdown(); let _ = tx.send(()); });
        rx.recv_timeout(Duration::from_secs(5)).expect("shutdown hung while the factory waited");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Waits (polling) until the supervisor's restart has reached the factory's wait for a descriptor.
    fn wait_until_restart_waits(dir: &std::path::Path) {
        wait_for("the crash record (the restart is now waiting)", || {
            dir.join("logs").read_dir().map(|d| d.count() > 0).unwrap_or(false)
        });
        std::thread::sleep(Duration::from_millis(200));
    }

    #[test]
    fn calls_fail_fast_while_the_factory_waits_for_a_descriptor() {
        let _g = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tmp("failfast");
        set_pending_fd(echo_core());
        let sup = Supervisor::start(sup_cfg(&dir, attached_core_factory()), nop(), Arc::new(|_| {})).unwrap();
        let _ = sup.call("die", json!({}));
        wait_until_restart_waits(&dir);
        // The restart waits for Kotlin; callers must get the plain "not responding" answer at once.
        let sup2 = Arc::clone(&sup);
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            let t0 = Instant::now();
            let r = (sup2.ping(), sup2.call("list_events", json!({})), sup2.is_alive(), sup2.pid());
            let _ = tx.send((r, t0.elapsed()));
        });
        let res = rx.recv_timeout(Duration::from_secs(2));
        // Deliver the descriptor either way so a failing run does not leave the factory waiting.
        set_pending_fd(echo_core());
        let ((p, c, alive, pid), took) = res.expect("callers blocked behind the waiting factory");
        assert_eq!(p.unwrap_err(), NOT_RESPONDING);
        assert_eq!(c.unwrap_err(), NOT_RESPONDING);
        assert!(!alive && pid.is_none());
        assert!(took < Duration::from_millis(500), "{took:?}");
        wait_for("answer from the new core", || sup.ping().is_ok());
        sup.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_quit_waits_for_a_running_spawn_and_closes_the_new_core_itself() {
        let dir = tmp("quitspawn");
        let made: Arc<Mutex<Vec<Arc<Mem>>>> = Arc::new(Mutex::new(vec![]));
        let entered = Arc::new(AtomicBool::new(false));
        let (entered2, made2) = (Arc::clone(&entered), Arc::clone(&made));
        let (gate_tx, grx) = channel::<()>();
        let grx = Mutex::new(grx);
        let spawn: Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync> = Arc::new(move |n| {
            if made2.lock().unwrap().len() == 1 {
                entered2.store(true, Ordering::SeqCst);
                let _ = grx.lock().unwrap().recv(); // the restart's spawn takes a moment and cannot be cancelled
            }
            let (m, rx) = Mem::new(false);
            made2.lock().unwrap().push(Arc::clone(&m));
            Ok(attach(Box::new(MemBackend(m)), rx, n))
        });
        let sup = Supervisor::start(sup_cfg(&dir, spawn), nop(), Arc::new(|_| {})).unwrap();
        made.lock().unwrap()[0].die();
        wait_for("the restart's factory call", || entered.load(Ordering::SeqCst));
        let (tx, rx) = channel();
        let sup2 = Arc::clone(&sup);
        std::thread::spawn(move || { sup2.shutdown(); let _ = tx.send(()); });
        let early = rx.recv_timeout(Duration::from_millis(300));
        gate_tx.send(()).unwrap(); // the spawn finishes
        assert!(early.is_err(), "the quit did not wait for the running spawn");
        rx.recv_timeout(Duration::from_secs(5)).expect("shutdown did not return after the spawn");
        // shutdown() itself ran the clean shutdown of the new core (not left to a later drop).
        assert!(made.lock().unwrap()[1].dead.load(Ordering::SeqCst), "new core still running after shutdown() returned");
        assert!(!sup.is_alive());
        assert_eq!(sup.ping().unwrap_err(), NOT_RESPONDING);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_cancel_does_not_outlive_its_supervisor() {
        let _g = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tmp("recancel");
        let sink = nop();
        set_pending_fd(echo_core());
        let sup1 = Supervisor::start(sup_cfg(&dir, attached_core_factory()), Arc::clone(&sink), Arc::new(|_| {})).unwrap();
        sup1.shutdown();
        // The same sink handed to a later supervisor must not be treated as cancelled.
        set_pending_fd(echo_core());
        let sup2 = Supervisor::start(sup_cfg(&dir, attached_core_factory()), Arc::clone(&sink), Arc::new(|_| {})).unwrap();
        assert_eq!(sup2.ping().unwrap()["op"], "ping");
        sup2.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stream_write_after_the_peer_closed_is_an_error_not_sigpipe() {
        // SIGPIPE must be at its default for this check, which would kill the shared test process
        // for every other test: run the check in a child process (this test binary, this test only).
        if let Ok(mode) = std::env::var("TIDE_SIGPIPE_CHILD") {
            unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
            let (ours, peer) = UnixStream::pair().unwrap();
            drop(peer);
            if mode == "control" {
                // A plain write(2) to the closed peer: proves SIGPIPE really is armed in the child.
                use std::os::fd::AsRawFd;
                unsafe { libc::write(ours.as_raw_fd(), b"x\n".as_ptr().cast(), 2) };
                std::process::exit(2); // not reached when SIGPIPE kills the process
            }
            let (b, _rx) = StreamBackend::attach(std::os::fd::OwnedFd::from(ours)).unwrap();
            std::process::exit(if b.write_line("{}").is_err() { 0 } else { 1 });
        }
        let run = |mode: &str| std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "core_backend::tests::stream_write_after_the_peer_closed_is_an_error_not_sigpipe"])
            .env("TIDE_SIGPIPE_CHILD", mode)
            .status()
            .unwrap();
        {
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(run("control").signal(), Some(libc::SIGPIPE), "control: SIGPIPE is not armed");
        }
        let st = run("backend");
        assert!(st.success(), "child: {st:?}");
    }
}
