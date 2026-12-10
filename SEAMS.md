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

=====================================================================================================
# STEP B (TD-081 all-day reminders + owner decision 2a): what the Step B tests need
Written by the independent test author. Nothing here is implemented. "Needed by" = tests that are red today
because of it. Tests: tests/stepb_engine.test.ts, tests/stepb_sync_real.test.ts, tests/stepb_dialog_schema.test.ts,
helpers tests/helpers/stepb_helpers.ts and tests/helpers/stepb_real.ts.

## S-1  EventCore.setReminder / reminderFor / backend ops carry at_time
Needed by: B1 B2 B3 B4 B5 B6 B10 B11 B12 B16 (engine), B7 B8 B9 B13 B3(real) B4b (real).
* `EventCore.setReminder(eventId, { minutesBefore, enabled, atTime?: string | null })`. `atTime` absent or null
  writes NO time (member value has no at_time / null); a string "HH:MM" is written into the member value
  (`{minutes_before, enabled, at_time}`) and into `reminders.at_time` in the same transaction (DC-01 amendment).
  A later setReminder WITHOUT atTime on the same member clears it (C.8, "member_update without at_time").
* `EventCore.reminderFor(eventId)` additionally returns `atTime: string | null` (lowest member id, as today).
* Backend ops: `set_reminder` accepts optional `at_time` (string "HH:MM" or null/absent); `get_reminder` returns
  `{ minutesBefore, enabled, atTime, count }`.
* Receiver (reminder_apply.ts): `at_time` null/absent or `^([01]\d|2[0-3]):[0-5]\d$`; anything else (wrong type,
  "25:00", "8:00") makes the WHOLE change "ignored" (B9).
* Test assumption (all-day occurrence ids, B12): an all-day series occurrence is addressed as "YYYYMMDDT000000"
  and a moved all-day occurrence is expressed as `start_wall: "YYYY-MM-DDT00:00"` through update_occurrence.

## S-2  Column reminders.at_time (schema version 13)   -- DC-07 amendment D.1
Needed by: B2 B6 B7 B4b B9 B13 B15 (tests read the column with SQL).

## S-3  Local table reminder_first_seen (schema version 13)   -- DC-07 amendment D.3
Columns exactly: schedule_key TEXT PK, event_id TEXT, first_seen_ms INTEGER, ends_at_ms INTEGER.
* Written ON DISK, ONLY in the transaction in which a change is applied on this device (local EventCore edit or
  synced change), and ONLY for a reminder time that (a) APPEARS in that apply (was not among this device's
  scheduled reminder times just before: new reminder, switched back on, time/appointment moved, cancelled
  occurrence restored, appointment/series arriving), (b) has its moment already > 30 s past on this process's
  `Date.now()` (the clock S-4 shifts), (c) whose appointment/occurrence has not ended. No window; NEVER a note
  for a moment still ahead; an existing note is never overwritten. Tests read the rows through SQL.
* Consequences the tests rely on: a reminder known before its moment has NO note (B4a, B19, B23, B26 first
  arrival, B30); a late series writes exactly the notes for occurrences whose newly appearing time has passed and
  that have not ended (B25, B26, B27: exactly one); a title-only change writes none (B30, B31); off before / on
  after the moment writes exactly one (B28); restoring a cancelled occurrence late writes one (B29).
* The runtime/rebuild/tick/restart NEVER writes a note. A key with NO note counts as "seen long ago" -> Step A
  missed/on-time rule (B20, B22). The 12 -> 13 migration inserts NO rows (B22, B15). Removed with the
  occurrence's end (ends_at_ms) and when the appointment is deleted (B4c). Not synced, not in a full-state copy.
* Engine tests freeze `Date.now()` to the simulated clock of the harness (helpers `useClock`).
* Occurrence part of a series key: `#YYYYMMDDTHHMMSS` of the occurrence's local start (whole-day: T000000);
  tests B25-B27 match it with `toContain`; `ends_at_ms` of the note = the occurrence's end.
  Needed by: B3 B4 B8 B15 B16 B18-B31.
* Owner decision 2a (B17): the SAME table and rule are used for TIMED reminders. The comparison
  `rem.updated_hlc_ms > fireAt` in reminder_engine.ts is replaced by: skip when
  `first_seen_ms - fire_at_ms > 30 s` (this device's own clock only). Nothing else in the timed branch changes.
* Persisted note must survive a restart unchanged (B8, B30; B19/B23 have no note at all).
* C.3: `minutes_before` is ignored for whole-day reminders (B18).

## S-4  TIDE_TEST_CLOCK_OFFSET_MS (backend environment variable)
Needed by: B7, B13, B3(real), B4b, B8 (real-process tests that need "device 2's own clock" to be at a given time).
When set to an integer N, the backend replaces `Date.now` with `() => realDateNow() + N` once, at the very start of
sidecar_server.ts main (before the reminder runtime is created: it receives `now: Date.now`). `new Date()` without
arguments need not change. Unset or invalid: no change. The tests restart the backend (data kept) with a new
value to "move" a device's clock (tests/helpers/stepb_real.ts setClock).
B17 and B17b do NOT need this seam (they skew the writer's stored HLC directly in its database file).

## S-5  DEFAULT_ALL_DAY_REMINDER_TIME
Needed by: B14. `export const DEFAULT_ALL_DAY_REMINDER_TIME = "20:00"` in src/application/reminder_engine.ts; the
dialog (frontend/dialog.ts) imports it and contains no literal "20:00" of its own (checked by a source test).

## S-6  Dialog elements and behaviour (frontend/index.html, frontend/dialog.ts)   -- DC-22 C.12
Needed by: B14 (dialog).
* new text input `#ev-remind-time` (value is the 24-hour "HH:MM"); `#ev-remind-minutes` stays (timed events).
* whole-day: `#ev-remind-row` displayed (style.display ""), `#ev-remind-time` not display:none,
  `#ev-remind-minutes` display:none. Timed: the reverse. Switching Whole day swaps them; the checkbox state is kept.
* ticking `#ev-remind-on` on a whole-day event pre-fills `#ev-remind-time` with the default; an existing reminder
  with atTime null shows the default (and the checkbox ticked), with atTime "21:30" shows 21:30.
* 12-hour mode: a `.ampm-toggle[data-for="ev-remind-time"]` button follows the same rule as Start (visible in 12h even
  for whole-day events, label AM/PM of the 24h value; hidden in 24h). Today syncAmPmToggles hides every toggle on
  whole-day events: this one must be exempt.
* Save on a whole-day event with the box ticked calls `setReminder(id, 0, "HH:MM")`; unticked calls `clearReminder(id)`;
  the time box is the "same control as Start" (DC-22 C.12; owner: the contract wins over this section): it accepts
  and normalises EXACTLY what Start's `normalizeTime` (frontend/dialog.ts, exported) does, e.g. "9" -> "09:00",
  "8:00" -> "08:00", "9:30pm" -> "21:30", "21.30" -> "21:30", and the normalised 24-hour value is what is saved.
  Whatever `normalizeTime` rejects (e.g. "25:00", "24:00", "12:60", "930", "abc", empty) writes nothing, saves
  nothing and shows the inline error "Enter a time like 20:00." (via the existing showInlineError path above
  `menu`); the error line carries role="alert" set with the real `setAttribute("role","alert")` (the test DOM stubs
  provide setAttribute/getAttribute).
* Minutes list (M2): whenever the stored minutes value is not one of the list's options (5, 10, 15, 30, 60, 1440),
  `#ev-remind-minutes` shows the list default 15 and saving writes 15 (never "" or 0 chosen silently). The test stub
  for the select behaves like a browser select: assigning a non-option value leaves value "".
* frontend/store.ts: `getReminder` result type gains `atTime`; `setReminder(eventId, minutesBefore, atTime?)` invokes
  `set_reminder` with `at_time` when given; without it the field is absent or null.
* Rust (src-tauri/src/lib.rs): `set_reminder` takes `at_time: Option<String>` and forwards `"at_time": at_time` in the
  json to the backend (checked by a source test; the compiled check is left to the builder's cargo gate).

## S-7  Existing tests that hard-code schema version 12 (the builder must update them to 13 in the same commit)
These pass today and go red the moment SCHEMA_VERSION becomes 13 (test-author did NOT touch them):
tests/reliability_a_local_tables.test.ts (lines 29, 30, 54, 71: L1 asserts 12), tests/dc27_unpair.test.ts:1126,
tests/gate_allday_end_date.test.ts:155, tests/smoke_v6_migration.test.ts:32, tests/sync_held_counter.test.ts:142.

## S-8  Expansion work counter (M1, blind-review minor)   -- tests/recurrence_expansion_bounded.test.ts
Needed by: M1 (all bound assertions). Minimal seam: an OPTIONAL fourth parameter of
`expandOccurrences(series, windowStartId, windowEndId, stats?: { generated: number })`
(src/domain/recurrence_conflicts.ts). When given, the function adds ONE to `stats.generated` for every candidate
date a DAILY / WEEKLY / MONTHLY / YEARLY loop examines (kept, skipped as a short month / non-leap Feb 29 / before the
base, or outside the window). Behaviour and return value are unchanged when it is absent. The tests require, for a
window of a few days early in a ~27-year DAILY series (no end, UNTIL, COUNT=10000), `0 < generated <= (days from the
base to the window end) + 12`, and for weekly / monthly / yearly a similarly small bound; and `generated >= 10000`
for COUNT=10000 over the whole range (proves the counter counts). No exported counter, no timing.
M1b (tests/stepb_note_check_cost.test.ts) needs NO seam: it counts calls of `buildTickSchedule`
(src/application/reminder_tick.ts) through a counting vi.mock wrapper; a title-only change to an appointment whose
reminder times are all in the future may call it at most once.

## A-D  __TIDE_DEBUG_SEAMS__ and the debug calendar op (batch A1, design-A1 section 11)
Needed by: tests/a1_debug_seam.test.ts, tests/a1_builder_extra.test.ts ([A1-15], [A1-37], [A1-38]).
* Build flag `__TIDE_DEBUG_SEAMS__` (compile-time constant, set by scripts/build_sidecar.mjs). A RELEASE build (the default,
  and what ships in src-tauri/resources/sidecar.mjs) defines it `false`, replaces the module
  src/persistence/bridges/debug_seams.ts by the empty src/persistence/bridges/no_seams.ts, and sets `minifySyntax` so the
  dead branch (and the op name with it) is removed from the bundle. `typeof __TIDE_DEBUG_SEAMS__ !== "undefined"` keeps the
  TypeScript source (vitest, no define) from throwing.
* `npm run sidecar:build -- --debug-seams --outfile=dist/stepb/<name>/sidecar.mjs` builds the real module with the flag
  true. The build REFUSES (exit 2) any output outside dist/stepb/, so it can never overwrite dist/sidecar.mjs or
  src-tauri/resources/sidecar.mjs. The Step B harness uses such a bundle when a test needs the op.
* Op `debug_set_calendar { calendar_id?: string (default "local"), title?: string, color?: string | null }` writes one
  change per given field (entity type `calendar`, operation `set`, field path `title` / `color`) through createLocalChange
  with the entity mutator; answer `{ written: ["title", "color"] }`. At least one of title / color is required.
* The op name is NEVER added to the Rust `sync_op` ALLOWED list or `generate_handler!` (the "three seams" rule is deliberately
  not followed): the product shell cannot reach it. The harness talks to the backend over stdio.
* Local notices (not a test seam, listed because the window uses them): ops `local_notices` (unseen rows of
  `local_notices`) and `local_notice_seen { notice_id }`, both in the Rust ALLOWED list (DC-07 amendment E).

## B-L  Harness-only limit overrides `TIDE_LIMIT_*` (batch B, design-B sections 5 and 8; contract DC-08 Appendix F)
Needed by: the batch B real-instance tests (design-B section 5: tests 14, 19, 21, 28, 32, 55-60, 62). Implemented: `applyLimitOverrides` and `engineCreateFault` in src/persistence/bridges/debug_seams.ts (release stand-ins in no_seams.ts).
* Same mechanism as A-D: they exist ONLY in a `--debug-seams` bundle (`__TIDE_DEBUG_SEAMS__` true, module
  src/persistence/bridges/debug_seams.ts). A RELEASE build ignores the environment variables entirely: the limits are
  compile-time constants fixed to the numbers of DC-01 3.5 and DC-08 Appendix F as built, and neither the variable names
  nor any seam symbol appears in the release bundle (src-tauri/resources/sidecar.mjs, dist release bundle). Absence is
  proven by grep as for A1 (test 49).
* Per-instance environment variables of the backend process, read once at start, each overriding one constant:
  `TIDE_LIMIT_RECORD_BYTES` (128 KiB), `TIDE_LIMIT_NOTES` / `TIDE_LIMIT_TITLE` and the other field limits of DC-01 3.5,
  `TIDE_LIMIT_ORIGIN_BYTES` (per-origin allowance, 288 MiB, confirmed), `TIDE_LIMIT_GLOBAL_BYTES` (global ceiling,
  2.25 GiB, confirmed), `TIDE_LIMIT_UNATTRIBUTED_BYTES` (1 MiB), `TIDE_LIMIT_HAYWIRE_COUNT` (100,000) and
  `TIDE_LIMIT_HAYWIRE_WINDOW_MS` (86,400,000); plus `TIDE_TEST_FAIL_ENGINE_CREATE=<n>` (the next n inbound sessions throw
  where the sync engine is created; design test 12). The test author's rig (tests/helpers/batchb_real.ts) fixes the list.
* The transport counts (16/16/32/64, 2 frames / 8 MiB, 65,535) are NOT overridable: those tests use real counts.
* No Rust ALLOWED-list or `generate_handler!` change; the variables are read by the backend only.

## B-R  Repair of an over-limit appointment (batch B, design B r5.3; DC-01 3.5 f, DC-12 R1, DC-08 D.7, DC-07 H)
Not a test seam; a note for the Q1a build (moved dates follow), which reuses this code.
* `src/persistence/separation.ts` reads ONLY stored changes that pass today's receive validation (`Hist.valid`, `validChanges`):
  the series creating change, rule changes, base-start changes, the date's own changes, the inherited values of a separate
  appointment and its reminders. There is no whole-set fallback: a rule change whose valid causal past has no valid start, or a
  start change whose valid past has no valid rule, decides nothing (`expansionAt` returns null). Q1a (`expansionAt`, `retiredBy`,
  the `planSeriesPattern` overlay) MUST read through the same view and keep that rule. Conflict participants are NOT filtered.
* The whole-appointment record S (field_path "event", written by `EventCore.updateEvent` when `eventRepairPending` holds) carries
  the STORED start and end; a changed time is a separate schedule record numbered right after it. `planSeriesPattern` must count
  neither S nor that plain schedule record as a pattern change (no numbering, no `follow` marker) and must write them first.
* `conflict_state.ts` `reconcileEvent` / `reconcileSeries` remove a separate appointment whose date is no longer listed (rows
  only, children first, override row reset and rebuilt from the date's own changes: `dropSeparateRows`, `resetOverrideRow`).
  Q1a retirement reuses this step; it must not build a second one.
* Not built here: `update_series_pattern`, follow markers, and the repair writes that go with them (design 1.5a cases i-iv).
