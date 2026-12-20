// Tide sidecar client: spawns and speaks NDJSON over a persistent Node child
// process hosting the TS domain core (dist/sidecar.mjs).
//
// Protocol (one JSON object per line, matching sidecar_server.ts):
//   request:  {"id": <num>, "op": "<name>", "args": {...}}
//   response: {"id": ..., "ok": true, "result": ...}
//             {"id": ..., "ok": false, "error": "..."}
//
// Implementation notes:
// - A reader thread correlates responses to callers by numeric id via
//   one-shot channels held in a pending map.
// - All state is std-library (Mutex + mpsc); no extra runtime deps.
// - If node is missing or the child dies, `call()` returns Err(String) and
//   the frontend degrades to its localStorage fallback.

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use crate::core_backend::{CoreBackend, ProcessBackend};
use std::io::{BufRead, BufReader, Read};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(not(test))]
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(test)]
const REQUEST_TIMEOUT: Duration = Duration::from_secs(1);
/// Longest single sidecar stderr line forwarded to the log; longer lines are
/// clipped (a runaway payload dump must not blow up the log file).
const MAX_LOGGED_LINE_BYTES: usize = 2048;
/// Raw stdout lines logged on protocol errors may carry calendar payloads;
/// keep only a short prefix for diagnosis.
const MAX_LOGGED_STDOUT_BYTES: usize = 200;

/// How many of the service's last stderr lines are kept for a crash record (DC-13 A.3).
pub const STDERR_TAIL_LINES: usize = 200;

type PendingTx = Sender<Result<Value, String>>;

/// The table of requests waiting for an answer. `closed` is set (under the same lock) when the reader
/// has failed them all and ended: a call that registers afterwards fails at once.
struct Pending {
    map: HashMap<u64, PendingTx>,
    closed: bool,
}

/// DC-26 §3.2: receiver for id-less `{"notice": …}` lines from the sidecar.
/// Called on the reader thread; must not block.
pub type NoticeSink = Arc<dyn Fn(&Value) + Send + Sync>;

/// Handle to a running core (a child process on desktop, a channel on Android).
pub struct Sidecar {
    next_id: AtomicU64,
    pending: Arc<Mutex<Pending>>,
    backend: Box<dyn CoreBackend>,
    /// Code of the last `core_exit` notice (None until one arrived; i64::MIN = none).
    notice_exit: Arc<AtomicI64>,
    /// Set by the reader thread after it consumed every line and failed the pending calls.
    reader_done: Arc<AtomicBool>,
}

const NO_EXIT: i64 = i64::MIN;

impl Sidecar {
    /// Spawn `cmd` (stdin/stdout piped), start the reader thread. Sidecar
    /// notices are ignored (tests only; the app uses spawn_with_notices).
    #[cfg(test)]
    pub fn spawn(cmd: Command) -> Result<Self, String> {
        Self::spawn_with_notices(cmd, Arc::new(|_: &Value| {}))
    }

    /// As `spawn`, delivering each sidecar notice line to `notices`.
    pub fn spawn_with_notices(cmd: Command, notices: NoticeSink) -> Result<Self, String> {
        let (backend, lines) = ProcessBackend::spawn(cmd)?;
        Self::attach(Box::new(backend), lines, notices)
    }

    /// Run on `backend`; `lines` carries the core's output lines and ends when the core's output ends.
    pub fn attach(backend: Box<dyn CoreBackend>, lines: Receiver<String>, notices: NoticeSink) -> Result<Self, String> {
        let pending = Arc::new(Mutex::new(Pending { map: HashMap::new(), closed: false }));
        let notice_exit = Arc::new(AtomicI64::new(NO_EXIT));
        let reader_done = Arc::new(AtomicBool::new(false));
        let (rp, rn, rd) = (Arc::clone(&pending), Arc::clone(&notice_exit), Arc::clone(&reader_done));
        // Detached: it ends when `lines` ends (the pump thread drops its sender).
        std::thread::Builder::new()
            .name("tide-sidecar-reader".into())
            .spawn(move || read_loop(lines, rp, notices, rn, rd))
            .map_err(|e| format!("spawn reader thread: {e}"))?;
        Ok(Sidecar { next_id: AtomicU64::new(1), pending, backend, notice_exit, reader_done })
    }

    /// True when the core is gone as far as the shell may tell. A backend without a process (a channel)
    /// is only gone once the reader has consumed every queued line, so a `core_exit` notice is never
    /// lost behind the news that the channel closed.
    fn gone(&self) -> bool {
        self.backend.pid().is_some() || self.reader_done.load(Ordering::SeqCst)
    }

    /// OS process id of the service (0 when the backend has none).
    pub fn pid(&self) -> u32 {
        self.backend.pid().unwrap_or(0)
    }

    /// Some(description) once the process has exited (reaps it), None while it runs.
    pub fn exit_description(&self) -> Option<String> {
        if self.gone() { self.backend.exit_description() } else { None }
    }

    /// The exit code once the process has exited normally (None while it runs, or when it was killed by a signal);
    /// a backend with no status of its own reports the code of the `core_exit` notice.
    pub fn exit_code(&self) -> Option<i32> {
        self.backend.exit_code().or_else(|| match self.notice_exit.load(Ordering::SeqCst) {
            NO_EXIT => None,
            c => Some(c as i32),
        })
    }

    pub fn is_alive(&self) -> bool {
        self.backend.is_alive() || !self.gone()
    }

    /// DC-13 A.2: stop a frozen service. Terminate, wait up to `grace`, then kill; always reaps.
    pub fn stop(&self, grace: Duration) {
        self.backend.stop(grace)
    }

    /// The last stderr lines; waits briefly for the pipe to reach EOF so the final lines are in.
    pub fn stderr_tail(&self) -> Vec<String> {
        self.backend.stderr_tail()
    }

    /// Send one request line and await the correlated response.
    pub fn call(&self, op: &str, args: Value) -> Result<Value, String> {
        self.call_inner(op, args, Some(REQUEST_TIMEOUT))
    }

    /// As `call`, but with no shell-side timer: the backend owns the deadline
    /// of the operation and the caller waits for its final answer (manual
    /// sync). A dead backend is still detected: the reader's end fails every
    /// pending request ("sidecar terminated").
    pub fn call_until_answered(&self, op: &str, args: Value) -> Result<Value, String> {
        self.call_inner(op, args, None)
    }

    fn call_inner(&self, op: &str, args: Value, timeout: Option<Duration>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = channel();

        {
            if let Some(status) = if self.gone() { self.backend.exit_status_text() } else { None } {
                return Err(format!("sidecar exited: {status}"));
            }
            {
                let mut p = self.pending.lock().unwrap();
                if p.closed {
                    return Err("sidecar terminated".to_string());
                }
                p.map.insert(id, tx);
            }
            let line = json!({ "id": id, "op": op, "args": args }).to_string();
            if let Err(e) = self.backend.write_line(&line) {
                self.pending.lock().unwrap().map.remove(&id);
                return Err(e);
            }
        }

        let Some(limit) = timeout else {
            return match rx.recv() {
                Ok(res) => res,
                Err(_) => Err("sidecar reader died".to_string()),
            };
        };
        match rx.recv_timeout(limit) {
            Ok(res) => res,
            Err(RecvTimeoutError::Timeout) => {
                self.pending.lock().unwrap().map.remove(&id);
                Err(format!("sidecar request timed out after {}s", limit.as_secs()))
            }
            Err(RecvTimeoutError::Disconnected) => Err("sidecar reader died".to_string()),
        }
    }

    #[cfg(test)]
    pub fn ping(&self) -> Result<Value, String> {
        self.call("ping", json!({}))
    }

    /// DC-21 §3.2(a): fire-and-forget mdns_event notification. Notifications
    /// carry NO id — they are one-way pushes the sidecar consumes without
    /// replying (same stderr-logging discipline as always; nothing on stdout
    /// but correlated responses).
    pub fn notify_mdns_event(
        &self,
        kind: &str,
        instance_name: &str,
        hosts: &[String],
        port: u16,
        observed_at: u64,
        ttl_ms: u64,
    ) -> Result<(), String> {
        let line = json!({
            "id": null,
            "notification": "mdns_event",
            "args": {
                "kind": kind,
                "instance_name": instance_name,
                "hosts": hosts,
                "port": port,
                "interface": "",
                "observed_at": observed_at,
                "ttl_ms": ttl_ms,
            }
        })
        .to_string();
        self.backend.write_line(&line)
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        self.shutdown_clean();
    }
}

impl Sidecar {
    /// Clean shutdown (idempotent); also callable while other Arc clones are alive.
    pub fn shutdown_clean(&self) {
        // DC-19 §4.4 clean shutdown: close stdin (EOF) so the sidecar runs
        // its own closeListener + exit path — NOT kill(). Fall back to kill
        // only if the child ignores EOF for SHUTDOWN_GRACE.
        self.backend.close_write();
        const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
        let deadline = std::time::Instant::now() + SHUTDOWN_GRACE;
        loop {
            // The guard must not live through the match: the kill arm below locks again (it deadlocked on a
            // child that ignores the EOF, which only a test child that is not the real service ever did).
            if self.exit_description().is_some() {
                return; // exited cleanly on EOF
            }
            if std::time::Instant::now() >= deadline {
                log::warn!("sidecar ignored stdin EOF for {}s; killing", SHUTDOWN_GRACE.as_secs());
                self.backend.force_stop();
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

fn read_loop(
    lines: Receiver<String>,
    pending: Arc<Mutex<Pending>>,
    notices: NoticeSink,
    notice_exit: Arc<AtomicI64>,
    reader_done: Arc<AtomicBool>,
) {
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            log::warn!("sidecar sent non-JSON line: {}", clip(trimmed, MAX_LOGGED_STDOUT_BYTES));
            continue;
        };
        // DC-26 §3.2: an id-less notice is not a response; it never touches
        // the pending-request table. Unknown notice kinds are the sink's
        // business (it ignores them), never a warning here.
        if msg.get("id").is_none() && msg.get("notice").is_some() {
            if msg["notice"] == "core_exit" {
                if let Some(c) = msg.get("code").and_then(Value::as_i64) {
                    notice_exit.store(c, Ordering::SeqCst);
                }
            }
            notices(&msg);
            continue;
        }
        // Ids are numbers per protocol; tolerate string ids defensively.
        let Some(id) = msg.get("id").and_then(parse_id) else {
            log::warn!("sidecar response missing id: {}", clip(trimmed, MAX_LOGGED_STDOUT_BYTES));
            continue;
        };
        let reply = if msg.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            Ok(msg.get("result").cloned().unwrap_or(Value::Null))
        } else {
            Err(msg
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("unknown sidecar error")
                .to_string())
        };
        let tx = pending.lock().unwrap().map.remove(&id);
        if let Some(tx) = tx {
            let _ = tx.send(reply);
        } else {
            log::warn!("sidecar response for unknown/expired id {id}");
        }
    }
    // Reader EOF: fail every outstanding caller.
    let waiting: Vec<PendingTx> = {
        let mut p = pending.lock().unwrap();
        p.closed = true;
        p.map.drain().map(|(_, tx)| tx).collect()
    };
    for tx in waiting {
        let _ = tx.send(Err("sidecar terminated".to_string()));
    }
    reader_done.store(true, Ordering::SeqCst);
}

/// Forward each stderr line to the log (target "sidecar"). Lines longer
/// than MAX_LOGGED_LINE_BYTES keep their head; the rest of that line is
/// discarded and counted, so memory and log volume stay bounded.
pub(crate) fn drain_stderr(stderr: std::process::ChildStderr, tail: &Mutex<VecDeque<String>>) {
    let mut reader = BufReader::new(stderr);
    while let Some((head, dropped)) = read_bounded_line(&mut reader, MAX_LOGGED_LINE_BYTES) {
        let text = String::from_utf8_lossy(&head);
        let line = text.trim_end();
        if line.is_empty() && dropped == 0 {
            continue;
        }
        if let Ok(mut t) = tail.lock() {
            if t.len() >= STDERR_TAIL_LINES {
                t.pop_front();
            }
            t.push_back(line.to_string());
        }
        if dropped > 0 {
            log::info!(target: "sidecar", "{line}… [clipped {dropped} bytes]");
        } else {
            log::info!(target: "sidecar", "{line}");
        }
    }
}

/// Read one line: at most `max` bytes are returned (without the newline);
/// the remainder of an overlong line is consumed and its length returned.
/// None at EOF / read error.
fn read_bounded_line<R: BufRead>(reader: &mut R, max: usize) -> Option<(Vec<u8>, usize)> {
    let mut head = Vec::new();
    let n = reader.by_ref().take(max as u64).read_until(b'\n', &mut head).ok()?;
    if n == 0 {
        return None;
    }
    if head.last() == Some(&b'\n') {
        head.pop();
        return Some((head, 0));
    }
    let mut dropped = 0usize;
    if head.len() == max {
        // Overlong: discard up to and including the next newline.
        loop {
            let buf = match reader.fill_buf() {
                Ok(b) if !b.is_empty() => b,
                _ => break,
            };
            if let Some(pos) = buf.iter().position(|&c| c == b'\n') {
                dropped += pos;
                reader.consume(pos + 1);
                break;
            }
            let len = buf.len();
            dropped += len;
            reader.consume(len);
        }
    }
    Some((head, dropped))
}

/// Truncate to at most `max` bytes on a char boundary, marking the cut.
fn clip(s: &str, max: usize) -> std::borrow::Cow<'_, str> {
    if s.len() <= max {
        return std::borrow::Cow::Borrowed(s);
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    std::borrow::Cow::Owned(format!("{}… [clipped {} bytes]", &s[..end], s.len() - end))
}

fn parse_id(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn td111_call_until_answered_has_no_shell_timer_but_detects_a_dead_backend() {
        // Fake backend answers 2.5 s late; the test-build request timeout is 1 s.
        let script = "while IFS= read -r l; do sleep 2.5; \
                      printf '{\"id\":1,\"ok\":true,\"result\":\"late\"}\\n'; done";
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(script);
        let sc = Sidecar::spawn(cmd).expect("spawn slow sidecar");
        let r = sc.call_until_answered("sync_now", json!({}));
        assert_eq!(r.expect("final answer awaited"), json!("late"));

        // Same backend through the bounded path: other requests keep their timer.
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg("while IFS= read -r l; do sleep 2.5; done");
        let sc = Sidecar::spawn(cmd).expect("spawn silent sidecar");
        let e = sc.call("ping", json!({})).unwrap_err();
        assert!(e.contains("timed out"), "{e}");

        // Dead backend: the pending unbounded request fails when the reader ends.
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg("read -r l; exit 0");
        let sc = Sidecar::spawn(cmd).expect("spawn dying sidecar");
        let e = sc.call_until_answered("sync_now", json!({})).unwrap_err();
        assert!(e.contains("terminated") || e.contains("exited") || e.contains("reader died"), "{e}");
    }

    #[test]
    fn roundtrip_echo() {
        // Fake sidecar: an sh loop that wraps each request line in an
        // ok:true response with an incrementing id.
        let script = "n=0; while IFS= read -r l; do \
                      n=$((n+1)); \
                      printf '{\"id\":%d,\"ok\":true,\"result\":%s}\\n' \"$n\" \"$l\"; \
                      done";
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(script);
        let sc = Sidecar::spawn(cmd).expect("spawn fake sidecar");

        let pong = sc.ping().expect("roundtrip");
        assert_eq!(pong["op"], "ping");

        // Requests correlate correctly by id.
        let args = json!({ "input": { "title": "hi", "startMs": 5 } });
        let r = sc.call("create_event", args.clone()).expect("roundtrip 2");
        assert_eq!(r["op"], "create_event");
        assert_eq!(r["args"]["input"]["startMs"], 5);

        assert!(sc.call("boom", json!({})).is_ok());
    }

    #[test]
    fn notices_reach_the_sink_and_never_disturb_requests() {
        // DC-26 TR-4: the fake sidecar answers each request with a notice
        // line FIRST, then the response; an unknown notice kind is also
        // delivered (the sink decides), never treated as a response.
        let script = "n=0; while IFS= read -r l; do \
                      n=$((n+1)); \
                      printf '{\"notice\":\"data_changed\",\"source\":\"sync\",\"applied\":%d}\\n' \"$n\"; \
                      printf '{\"notice\":\"future_kind\"}\\n'; \
                      printf '{\"id\":%d,\"ok\":true,\"result\":%s}\\n' \"$n\" \"$l\"; \
                      done";
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(script);
        let seen: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink_seen = Arc::clone(&seen);
        let sc = Sidecar::spawn_with_notices(
            cmd,
            Arc::new(move |v: &Value| sink_seen.lock().unwrap().push(v.clone())),
        )
        .expect("spawn notice sidecar");
        assert_eq!(sc.ping().expect("ping")["op"], "ping");
        let r = sc.call("create_event", json!({"x": 1})).expect("call");
        assert_eq!(r["op"], "create_event");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 4, "{seen:?}");
        assert_eq!(seen[0]["notice"], "data_changed");
        assert_eq!(seen[0]["applied"], 1);
        assert_eq!(seen[1]["notice"], "future_kind");
        assert_eq!(seen[2]["applied"], 2);
    }

    #[test]
    fn clip_respects_char_boundaries() {
        assert_eq!(clip("short", 10), "short");
        let s = "ä".repeat(10); // 20 bytes, 2 per char
        let c = clip(&s, 5); // byte 5 is mid-char -> cut back to 4
        assert!(c.starts_with("ää…"), "{c}");
        assert!(c.ends_with("[clipped 16 bytes]"), "{c}");
    }

    #[test]
    fn bounded_line_reader_clips_and_counts_exactly() {
        let data = format!("short\r\n{}\nnext\ntail-no-newline", "z".repeat(5000));
        let mut r = BufReader::new(data.as_bytes());
        let (l, d) = read_bounded_line(&mut r, 2048).unwrap();
        assert_eq!((l.as_slice(), d), (&b"short\r"[..], 0)); // CR trimmed later by trim_end
        let (l, d) = read_bounded_line(&mut r, 2048).unwrap();
        assert_eq!((l.len(), d), (2048, 5000 - 2048));
        let (l, d) = read_bounded_line(&mut r, 2048).unwrap();
        assert_eq!((l.as_slice(), d), (&b"next"[..], 0));
        let (l, d) = read_bounded_line(&mut r, 2048).unwrap();
        assert_eq!((l.as_slice(), d), (&b"tail-no-newline"[..], 0));
        assert!(read_bounded_line(&mut r, 2048).is_none());
    }

    #[test]
    fn stderr_flood_does_not_block_the_sidecar() {
        // Pre-fix, stderr was piped but never read: once the OS pipe buffer
        // (~64 KiB) filled, the child blocked on write and stopped replying.
        // 1 MiB to stderr first, then the protocol must still answer.
        let script = "head -c 1048576 /dev/zero | tr '\\0' 'x' >&2; \
                      n=0; while IFS= read -r l; do n=$((n+1)); \
                      printf '{\"id\":%d,\"ok\":true,\"result\":1}\\n' \"$n\"; done";
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(script);
        let sc = Sidecar::spawn(cmd).expect("spawn flooding sidecar");
        assert!(sc.ping().is_ok(), "sidecar blocked behind an undrained stderr pipe");
    }
}
