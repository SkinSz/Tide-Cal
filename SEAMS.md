# SEAMS: what the Step A tests need that the code does not offer yet

Written by the independent test author. None of these is implemented. Each is the smallest hook
that lets a test observe behaviour without touching the user's real data or desktop.
"Needed by" lists the tests that fail today because the seam is missing.

## S-T  Supervisor API (Rust, src-tauri/src/supervisor.rs, `mod supervisor;` in lib.rs)
Needed by: T1, T2, T3, T4, T5, T6 (src-tauri/src/supervisor_tests.rs, run with
`cargo test --features supervision_tests supervisor_tests`).

The supervision (DC-13 A.1-A.6) lives in this module. The tests construct it exactly like this:

    pub const NOT_RESPONDING: &str = "Background service not responding";
    pub struct SupervisorConfig {
        pub spawn: Arc<dyn Fn() -> Command + Send + Sync>, // builds the start-up command; called for the
                                                           // first start and for every restart (same env)
        pub log_dir: PathBuf,           // crash records go here
        pub ping_interval: Duration,    // production 10 s
        pub freeze_threshold: Duration, // production 30 s (A.1b)
        pub terminate_grace: Duration,  // production 5 s (A.2: terminate, then kill)
        pub max_restarts: u32,          // production 3 (A.4)
        pub restart_window: Duration,   // production 10 min
    }
    pub enum SupervisorEvent { Restarted { count: u32 } /* the "restarted" notice, A.5 */,
                               RestartsExhausted        /* the persistent notice, A.5 */ }
    Supervisor::start(cfg, notices: NoticeSink, events: Arc<dyn Fn(SupervisorEvent) + Send + Sync>)
        -> Result<Arc<Supervisor>, String>
    Supervisor::call(&self, op, args) -> Result<Value, String>               // as Sidecar::call
    Supervisor::call_until_answered(&self, op, args) -> Result<Value, String> // as Sidecar::call_until_answered
    Supervisor::pid(&self) -> Option<u32>   // pid of the current service process, None while down/exhausted

Behaviour the tests pin (all from the approved amendment):
* Death by exit/signal is noticed within 2 s; a service whose ping has been unanswered for
  `freeze_threshold` is stopped (terminate, kill after `terminate_grace`; a SIGSTOPped process ignores
  terminate, so the kill path is exercised), reaped, and only THEN is `cfg.spawn` called again (T6).
* Every death writes ONE file in `log_dir` whose name starts with `sidecar-crash-`. Content: UTC time,
  cause ("exited with status/signal X" or "not responding for N s"), up to 200 stderr lines, restart count
  in the window (the word "restart" must appear).
* While the service is down, restarting or exhausted: `call` and `call_until_answered` return
  `Err(NOT_RESPONDING)` immediately (no per-request timeout wait). A request in flight when the service is
  found dead also ends with exactly `Err(NOT_RESPONDING)` (A.6), never "sidecar terminated" or a sync reason.
* The Sync now lock part of A.6 is covered by seam S-L below (test T3b). T3 additionally proves the in-flight
  call returns and the next sync_now succeeds.
Test environment: `TIDE_TEST_SIDECAR` = path of a freshly built bundle
(`npm run sidecar:build -- --outfile=dist/reliability-a-rust/sidecar.mjs`, TD-082), optional `TIDE_TEST_NODE`.
Cargo: feature `supervision_tests = []` (added to Cargo.toml by the test author; keeps the existing Rust
tests compiling while `supervisor` does not exist; the builder may remove the gate once the module exists).

## S-L  Manual-sync gate without an AppHandle (Rust, src-tauri/src/lib.rs, crate root)
Needed by: T3b (supervisor_tests.rs). Extract the gate logic of `trigger_sync_now` / `SyncFlight`:

    fn run_under_flight<T>(gate: &SyncFlight, body: impl FnOnce() -> T) -> Result<T, String>
    fn device_sync_result(device_id: &str, name: &str, r: Result<Value, String>) -> Value

* `run_under_flight`: `gate.try_begin()` (Err("sync already in flight") when held, body not run), run `body`,
  and release the gate on EVERY exit path including a panic in `body` (drop guard). Returns `Ok(body result)`.
  `trigger_sync_now` runs its background pass through it; the tray re-enable and the "sync-state" event stay
  in the caller (they need the app handle).
* `device_sync_result`: the per-device entry that `trigger_sync_now` pushes today
  (`{device_id, name, ok:true, result}` / `{device_id, name, ok:false, error}`). When `r` is
  `Err(supervisor::NOT_RESPONDING)` the `error` is exactly "Background service not responding" (it must NOT go
  through `plain_sync_error`, which would turn it into a "sync failed"-style sentence). Other errors keep
  today's `plain_sync_error(&e, name)` text.
* `SyncFlight(AtomicBool)` and `try_begin` stay as they are (existing test td111 keeps passing).

## S-N  TIDE_NOTIFY_FILE (backend environment variable)
Needed by: T5 (observes deliveries); P1 sets it as a safety net (P1 passes today, see report).
When set, `deliverNotification` / `deliverMessage` (src/application/notification_delivery.ts) do NOT
call notify-send / gdbus / dbus-send / powershell. They append one line per delivery to that file
(`<summary>\t<body>`, the file is created if missing) and report success (`onResult(true)`). Unset: today's
behaviour. This is how tests count notifications without any real desktop notification.

## S-K  TIDE_REMINDER_TICK_MS (backend environment variable)
Needed by: T5.
Overrides the 30 000 ms reminder check interval in sidecar_server.ts (`setInterval(..., 30_000)`) with the
given number of milliseconds. The label rule (DC-22 B.3) must keep using the fixed 30 s window, NOT this
value, so the seam does not change production semantics; it only makes the real-process test finish in
seconds. Unset: 30 000.

## S-R  Reminder runtime module (TypeScript, src/application/reminder_runtime.ts)
Needed by: R1-R6 (tests/reliability_a_reminders.test.ts).

    createReminderRuntime({
      db: Database,                       // the real database (better-sqlite3)
      now: () => number,                  // injectable clock (simulated in tests)
      deliver: (fire: ScheduledFire, onResult: (ok: boolean) => void) => void,
      log?: (line: string) => void,
    }): { tick(): void; startedAtMs: number }

* Construction is the service start: `startedAtMs = now()`; it loads `delivered_reminders` into the guard (B.1).
* `tick()` is one check (rebuild, label per B.3 with start = startedAtMs and the 30 s window, deliver due
  fires, record confirmed deliveries in `delivered_reminders`, remove records of ended occurrences and of
  deleted appointments, B.2). The first `tick()` is the initial check at start-up.
* `sidecar_server.ts` uses this same module with `now: Date.now` and `deliver: deliverNotification`, so the
  tests exercise production logic, not a copy. No other production seam is needed for R1-R6.

## S-S  Schema version 12 tables (production, not a seam; listed because L1 depends on them)
`delivered_reminders` and `peer_last_sync` exactly as DC-07 C.2 / C.3. Tests read them with plain SQL.
For the user-visible L1 test: the device line comes from the existing `list_paired_devices` op
(`devices[].last_sync`, as `peerStateSnapshot` returns it today); after a restart of the real backend it
must return the stored outcome with its original `at_ms`.

## Notes on how the tests stay safe
* Every real backend started by a test gets `PATH` set to an empty temp directory (and the Rust tests do the
  same), so no desktop notification can be shown even where the TIDE_NOTIFY_FILE seam is not built yet.
* Temp dirs are created with mkdtemp / unique names and removed in afterAll / Drop; every process is stopped
  or killed by handle (child object or pid file), never by name.
