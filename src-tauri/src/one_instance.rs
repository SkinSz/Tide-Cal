//! DC-19 A.4: one running Tide per data folder.
//!
//! A lock file in the data folder is held for the life of the process (the OS drops it on a
//! crash). The first instance also listens on a loopback port, written to a port file, so a later
//! start can ask it to show its window. Nothing here needs a session bus (A.4.4), and the lock is
//! keyed by the data folder, so a development build and an installed build do not meet (A.4.3).

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

const LOCK_FILE: &str = "tide.lock";
const PORT_FILE: &str = "tide.port";
/// How long a second start waits for a first start that is still setting up (same-moment starts).
const FIRST_READY_WAIT: Duration = Duration::from_secs(10);

pub struct Guard {
    _lock: File,
    listener: Option<TcpListener>,
}

pub enum Outcome {
    /// This process owns the data folder.
    First(Guard),
    /// Another process owns it.
    Second,
    /// The guard could not be set up; the caller starts normally (A.4.4).
    Unavailable(String),
}

#[cfg(unix)]
fn try_lock(path: &Path) -> std::io::Result<Option<File>> {
    use std::os::unix::io::AsRawFd;
    let f = OpenOptions::new().create(true).write(true).open(path)?;
    // SAFETY: plain flock on a descriptor this function owns.
    if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(Some(f));
    }
    let e = std::io::Error::last_os_error();
    if e.kind() == std::io::ErrorKind::WouldBlock {
        Ok(None)
    } else {
        Err(e)
    }
}

#[cfg(windows)]
fn try_lock(path: &Path) -> std::io::Result<Option<File>> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        event: *mut std::ffi::c_void,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn LockFileEx(h: *mut std::ffi::c_void, flags: u32, reserved: u32, lo: u32, hi: u32, ov: *mut Overlapped) -> i32;
    }
    // The file stays open for others (a backup tool reading it does not look like a first
    // instance); only the lock on its first byte decides.
    let f = OpenOptions::new().create(true).write(true).open(path)?;
    let mut ov = Overlapped { internal: 0, internal_high: 0, offset: 0, offset_high: 0, event: std::ptr::null_mut() };
    // LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY
    // SAFETY: the handle is owned by `f`; `ov` outlives the call.
    if unsafe { LockFileEx(f.as_raw_handle(), 2 | 1, 0, 1, 0, &mut ov) } != 0 {
        return Ok(Some(f));
    }
    let e = std::io::Error::last_os_error();
    // 33 = ERROR_LOCK_VIOLATION
    if e.raw_os_error() == Some(33) {
        Ok(None)
    } else {
        Err(e)
    }
}

pub fn acquire(data_dir: &Path) -> Outcome {
    let lock = match try_lock(&data_dir.join(LOCK_FILE)) {
        Ok(Some(f)) => f,
        Ok(None) => return Outcome::Second,
        Err(e) => return Outcome::Unavailable(format!("lock file: {e}")),
    };
    // A port file left by a crashed run must not be believed.
    let _ = std::fs::remove_file(data_dir.join(PORT_FILE));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).ok().and_then(|l| {
        let port = l.local_addr().ok()?.port();
        let tmp = data_dir.join("tide.port.tmp");
        std::fs::write(&tmp, port.to_string()).ok()?;
        std::fs::rename(&tmp, data_dir.join(PORT_FILE)).ok()?;
        Some(l)
    });
    // Without the listener the lock still keeps the second backend out; only the wake-up is lost.
    Outcome::First(Guard { _lock: lock, listener })
}

impl Guard {
    /// Answer "show" requests from later starts; `on_show` runs on the listener thread.
    pub fn serve(&self, on_show: impl Fn() + Send + 'static) {
        let Some(listener) = self.listener.as_ref().and_then(|l| l.try_clone().ok()) else { return };
        let _ = std::thread::Builder::new().name("tide-one-instance".into()).spawn(move || {
            for stream in listener.incoming().flatten() {
                if read_request(&stream).as_deref() == Some(b"show") {
                    on_show();
                    let _ = (&stream).write_all(b"ok\n");
                }
            }
        });
    }
}

/// Longest request a client may send ("show" plus the newline, with room to spare).
const MAX_REQUEST: usize = 16;
/// One connection gets this long in total, however slowly it sends.
const REQUEST_DEADLINE: Duration = Duration::from_secs(2);

/// Read one line of at most MAX_REQUEST bytes within REQUEST_DEADLINE; None if it is longer,
/// slower or the client hangs up.
fn read_request(mut stream: &TcpStream) -> Option<Vec<u8>> {
    use std::io::Read;
    let end = Instant::now() + REQUEST_DEADLINE;
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    while line.len() < MAX_REQUEST {
        let left = end.checked_duration_since(Instant::now())?;
        stream.set_read_timeout(Some(left.max(Duration::from_millis(1)))).ok()?;
        if stream.read(&mut byte).ok()? == 0 {
            return None;
        }
        if byte[0] == b'\n' {
            while line.last() == Some(&b'\r') {
                line.pop();
            }
            return Some(line);
        }
        line.push(byte[0]);
    }
    None
}

/// Ask the running instance to show its window. Waits while a first start is still setting up.
pub fn ask_first_to_show(data_dir: &Path) -> bool {
    // Windows only lets the foreground process hand over the foreground: allow the first instance
    // (ASFW_ANY) to take it before it is asked.
    #[cfg(windows)]
    {
        #[link(name = "user32")]
        extern "system" {
            fn AllowSetForegroundWindow(pid: u32) -> i32;
        }
        // SAFETY: plain Win32 call without pointers.
        unsafe {
            AllowSetForegroundWindow(u32::MAX);
        }
    }
    let deadline = Instant::now() + FIRST_READY_WAIT;
    while Instant::now() < deadline {
        if let Some(port) = std::fs::read_to_string(data_dir.join(PORT_FILE))
            .ok()
            .and_then(|t| t.trim().parse::<u16>().ok())
        {
            let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            if let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
                let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
                let mut reply = String::new();
                if s.write_all(b"show\n").is_ok()
                    && BufReader::new(&s).read_line(&mut reply).is_ok()
                    && reply.trim() == "ok"
                {
                    return true;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("tide-one-instance-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    // Child side of the R3 tests: a real, separate process that starts "Tide" on a data folder.
    // Prints FIRST (and stays alive until stdin closes) or SECOND (after asking the first to show).
    #[test]
    fn r3_child_process() {
        let Ok(dir) = std::env::var("TIDE_R3_CHILD_DIR") else { return };
        let dir = std::path::PathBuf::from(dir);
        match acquire(&dir) {
            Outcome::First(g) => {
                g.serve(|| println!("SHOWN"));
                println!("FIRST");
                std::io::stdout().flush().unwrap();
                let mut sink = String::new();
                let _ = std::io::stdin().read_line(&mut sink); // lives until the parent closes stdin
            }
            Outcome::Second => {
                let ok = ask_first_to_show(&dir);
                println!("SECOND {ok}");
            }
            Outcome::Unavailable(e) => println!("UNAVAILABLE {e}"),
        }
    }

    fn spawn_child(dir: &Path, env_clear_bus: bool) -> std::process::Child {
        let mut c = std::process::Command::new(std::env::current_exe().unwrap());
        c.args(["--exact", "one_instance::tests::r3_child_process", "--nocapture", "--test-threads=1"])
            .env("TIDE_R3_CHILD_DIR", dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped());
        if env_clear_bus {
            c.env_remove("DBUS_SESSION_BUS_ADDRESS").env_remove("XDG_RUNTIME_DIR");
        }
        c.spawn().unwrap()
    }

    fn lines(child: &mut std::process::Child) -> BufReader<std::process::ChildStdout> {
        BufReader::new(child.stdout.take().unwrap())
    }

    fn next_marker(r: &mut BufReader<std::process::ChildStdout>) -> String {
        loop {
            let mut l = String::new();
            if r.read_line(&mut l).unwrap() == 0 {
                return "EOF".into();
            }
            // The harness prints its own text in front of the first line.
            let t = l.rsplit("... ").next().unwrap_or("").trim();
            if ["FIRST", "SHOWN", "UNAVAILABLE"].contains(&t) || t.starts_with("SECOND") || t.starts_with("UNAVAILABLE") {
                return t.to_string();
            }
        }
    }

    // R3 (A.4.1, A.4.4): two real starts on one data folder, one after the other, no session bus.
    #[test]
    fn r3_a4_1_second_start_shows_the_first_window() {
        let dir = temp_dir("seq");
        let mut first = spawn_child(&dir, true);
        let mut fo = lines(&mut first);
        assert_eq!(next_marker(&mut fo), "FIRST");
        let mut second = spawn_child(&dir, true);
        let mut so = lines(&mut second);
        assert_eq!(next_marker(&mut so), "SECOND true");
        assert!(second.wait().unwrap().success());
        assert_eq!(next_marker(&mut fo), "SHOWN", "the first window was asked to show");
        drop(first.stdin.take());
        assert!(first.wait().unwrap().success());
        // The lock dies with the process: a new start is a first start again.
        let mut third = spawn_child(&dir, true);
        let mut to = lines(&mut third);
        assert_eq!(next_marker(&mut to), "FIRST");
        drop(third.stdin.take());
        third.wait().unwrap();
    }

    // R3 (A.4.1): both start at the same moment: exactly one is first, the other reaches it.
    #[test]
    fn r3_a4_1_simultaneous_starts_give_one_first() {
        for round in 0..5 {
            let dir = temp_dir(&format!("sim{round}"));
            let mut a = spawn_child(&dir, false);
            let mut b = spawn_child(&dir, false);
            let (mut ao, mut bo) = (lines(&mut a), lines(&mut b));
            let (ra, rb) = (next_marker(&mut ao), next_marker(&mut bo));
            let (mut first, mut fo, second_out, _keep) =
                if ra == "FIRST" { (a, ao, rb, bo) } else { (b, bo, ra, ao) };
            assert_eq!(second_out, "SECOND true", "round {round}");
            assert_eq!(next_marker(&mut fo), "SHOWN", "round {round}");
            drop(first.stdin.take());
            first.wait().unwrap();
        }
    }

    // A.4.3: other data folders do not meet.
    #[test]
    fn a4_3_different_data_folders_are_independent() {
        let (d1, d2) = (temp_dir("a"), temp_dir("b"));
        let (Outcome::First(_g1), Outcome::First(_g2)) = (acquire(&d1), acquire(&d2)) else { panic!("both must be first") };
        assert!(matches!(acquire(&d1), Outcome::Second));
    }

    // A.4.4: a guard that cannot be set up reports it instead of blocking the start.
    #[test]
    fn a4_4_unusable_folder_is_reported_not_fatal() {
        let missing = std::env::temp_dir().join("tide-one-instance-no-such-dir/x");
        assert!(matches!(acquire(&missing), Outcome::Unavailable(_)));
    }

    // A port file from a crashed run is not believed: the new first start replaces it.
    // MINOR-2: a local client that trickles bytes must not block the wake-up for long.
    #[test]
    fn a4_1_trickling_client_does_not_block_the_wakeup() {
        let d = temp_dir("trickle");
        let Outcome::First(g) = acquire(&d) else { panic!() };
        let shown = Arc::new(AtomicUsize::new(0));
        let s2 = shown.clone();
        g.serve(move || {
            s2.fetch_add(1, Ordering::SeqCst);
        });
        let port: u16 = std::fs::read_to_string(d.join(PORT_FILE)).unwrap().trim().parse().unwrap();
        let trickler = std::thread::spawn(move || {
            let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            for _ in 0..50 {
                if s.write_all(b"x").is_err() {
                    break; // the server hung up on us
                }
                std::thread::sleep(Duration::from_millis(300));
            }
        });
        std::thread::sleep(Duration::from_millis(100));
        let t = Instant::now();
        assert!(ask_first_to_show(&d));
        assert!(t.elapsed() < Duration::from_secs(5), "took {:?}", t.elapsed());
        assert_eq!(shown.load(Ordering::SeqCst), 1);
        trickler.join().unwrap();
    }

    #[test]
    fn stale_port_file_is_replaced() {
        let d = temp_dir("stale");
        std::fs::write(d.join(PORT_FILE), "1").unwrap();
        let Outcome::First(g) = acquire(&d) else { panic!() };
        let shown = Arc::new(AtomicUsize::new(0));
        let s2 = shown.clone();
        g.serve(move || {
            s2.fetch_add(1, Ordering::SeqCst);
        });
        assert!(ask_first_to_show(&d));
        assert_eq!(shown.load(Ordering::SeqCst), 1);
    }
}
