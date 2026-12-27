# TIDE DESIGN CONTRACT DC-22
# Reminders and Local Notification Semantics
Status: APPROVED by project owner (2026-09-01)
Amendment 2026-11-27 (owner-approved design A1): 10.4 and 10.5; see the end
of this file.

OWNER DECISIONS (2026-09-01):
- D1 missed-while-not-running: show-on-launch with missed-marking;
  discard once the event itself has ended.
- D2 all-day events: reminder fires the day before (fixed);
  PER EVENT the user ticks it on and picks the exact time in
  the event dialog (corrected 2026-09-01: not a global Options
  setting).

Depends on: Architecture Spec v0.3 §3, §4, §5, §6, §7, §31;
            DC-01 (change records); DC-07 §reminders (storage);
            DC-08 (sync protocol boundary); DC-13 (sidecar scheduler
            runtime); DC-16 §Tier-1 (failure-handling posture)
Unblocks: reminder creation/edit UI; notification scheduling engine;
          missed-reminder on-launch pass; recurrence-reminder wiring
Resolves: an undefined delivery layer for a first-class synced entity
          (Spec §3/§4 store reminders; no contract defined when/how the
          user is actually notified)

==================================================
1. PURPOSE
==================================================

The frozen spec makes reminders FIRST-CLASS SYNCED DATA: they are in
the SQLite inventory (§3), in the event field list (§4), and are
collection-merged like any other collection (§5: concurrent additions
on two devices = union; DC-07 defines the `reminders` table with a
member_id primary key, entity_id, minutes_before).

What nothing defines is DELIVERY: when an actual OS notification is
shown, what it contains, what happens after a restart, and how the
local schedule reconciles with replicated state.

This contract decides exactly that layer — and draws the boundary
between what replicates and what does not.

CORE PRINCIPLE (owner-mandated, binding):

    "Notification delivery is an ephemeral local side effect and is
     not part of Tide's replicated logical state."

Analogy: reminder CONFIGURATION is the letter's contents and
replicates like all mail. The notification is the postman knocking —
purely local, never mailed to anyone, never recorded as a change.

Frozen constraints implemented here:

  - Spec §3/§4: reminders are stored per-device and synchronize.
  - Spec §5: collection merge union semantics apply to reminder
    members; this contract adds nothing to merge logic (DC-04).
  - Spec §7: all fire times are computed with real timezone/DST
    semantics; wall-clock preservation for recurring events (§8,
    INVARIANT 9).
  - Spec INVARIANT 1: everything here is best-effort. If the
    notification engine never runs, calendar data is unaffected.
  - Spec INVARIANT 2: SQLite remains authoritative. The schedule is
    always DERIVED from local DB state, never stored as truth.
  - DC-01/DC-08: change records describe replicated logical state.
    Delivery is not logical state, so no "notification sent" event is
    ever emitted into the changelog, on any device, ever.
  - DC-13: the sidecar already runs a timer-driven scheduler runtime.
    The reminder engine REUSES that runtime; no new background
    process is created.

==================================================
2. REMINDER REPRESENTATION
==================================================

2.1  WHAT CONSTITUTES A REMINDER

     A reminder is a collection member (DC-07 `reminders` row):
     stable member_id (UUIDv4), owning entity_id, and a trigger
     offset. It exists independently of whether it is enabled or
     whether any notification was ever shown.

2.2  RELATIVE, NOT ABSOLUTE (DECIDED)

     The stored, replicated form is RELATIVE: minutes_before >= 0
     (already fixed by the DC-07 CHECK constraint).

     The absolute fire time is ALWAYS DERIVED LOCALLY at schedule
     time: fire_at = event_start - minutes_before, computed in the
     event's own timezone semantics (§5 below). The absolute time is
     never stored and never replicated.

     Justification: relative offsets survive event moves, timezone
     changes, and DST automatically — an absolute timestamp would go
     stale the moment the event moves and would silently desync
     across devices. This matches Spec §7 (wall-clock preservation)
     and every major calendar product's on-disk semantics.

2.3  MULTIPLE REMINDERS PER EVENT (DECIDED)

     Allowed. The schema already keys members independently
     (UNIQUE entity_id+member_id). Any number of reminder members
     may attach to one event. The schedule engine handles each
     independently.

2.4  DISABLED REMINDERS (DECIDED)

     A disabled reminder is STORED but INACTIVE: it replicates, it
     merges, it shows in UI, but the schedule engine never schedules
     it. Representation: the DC-07 schema's next migration adds a
     nullable `enabled` column (default 1). NULL/1 = active; 0 =
     disabled. (Schema change is additive; no data migration.)

2.5  SENSITIVE CONTENT (DECIDED)

     Notification content is derived from CURRENT local state at
     fire time (never from a cached payload captured at schedule
     time) and is minimal: event title + start time only. Event
     notes, locations, and attendee data NEVER appear in a
     notification unless the owner later explicitly opts a field in
     (future setting; none exists in v1).

==================================================
3. SCHEDULING LIFECYCLE
==================================================

3.1  WHEN AN EVENT BECOMES SCHEDULED (DECIDED)

     The schedule is rebuilt from local DB state on every trigger:
     (a) event created/edited/deleted locally; (b) reminder added,
     edited, disabled, or removed; (c) sync session applies changes
     (post-merge recompute, §6.4); (d) sidecar start; (e) clock or
     timezone discontinuity detected (§5.5). Scheduling is a pure
     function: local DB state in -> full schedule out. There is no
     incremental "schedule one reminder" path in v1; rebuild is
     cheap at calendar scale.

3.2  AFTER RESTART (DECIDED)

     On sidecar start the engine rebuilds the schedule from the DB.
     Schedules are not persisted; there is nothing to restore and
     therefore nothing to go stale.

3.3  MISSED WHILE TIDE WAS NOT RUNNING (OPEN — D1)

     If fire_at passed while Tide was down, the reminder "missed".
     Options:
       (a) show-on-launch: fire the notification on next start,
           marked as missed (recommended);
       (b) discard silently.
     RECOMMENDATION: (a). A calendar that silently swallows reminders
     fails its one job. Missed notifications include the original
     fire time. A missed reminder older than the event's own end
     time is discarded (reminding about a past event start the user
     is watching in the grid is noise). Owner to decide.

3.4  EVENT CHANGES (DECIDED)

     Any change to the event (move, resize, timezone change,
     recurrence edit) or its reminders invalidates the derived
     schedule; §3.1's rebuild recomputes fire times from current
     state. Old OS notifications that are still visible are
     replaced/cancelled per §6.

==================================================
4. OS NOTIFICATION DELIVERY
==================================================

4.1  MECHANISM (DECIDED)

     Linux first target: the sidecar fires OS desktop notifications
     via the desktop notification service (freedesktop.org
     org.freedesktop.Notifications — the standard KDE/GNOME path),
     invoked from the DC-13 sidecar scheduler runtime. The Tauri
     shell's notification capability is the fallback if direct D-Bus
     invocation proves fragile; the contract requires only that
     delivery goes through the OS notification service, NOT that a
     specific bus library be used. Implementation agent picks the
     concrete library and documents it in the PR.

4.2  FIRING (DECIDED)

     At fire_at the engine re-reads the event from SQLite and
     renders the notification from THAT state (title + derived time
     per §2.5). If the event was deleted or its reminder disabled in
     the meantime, nothing fires — the DB is the gate, not the
     schedule entry.

==================================================
5. TIME SEMANTICS
==================================================

5.1  TIMEZONE OF COMPUTATION (DECIDED)

     Fire time = (event start in its own timezone semantics,
     per Spec §7/§8) - minutes_before, evaluated in LOCAL wall-clock
     time of THIS device at schedule/rebuild time. Each device
     independently derives its own fire instants; the offset
     replicates, instants do not.

5.2  TIMEZONE CHANGES (DECIDED)

     A device timezone change is a discontinuity: trigger §3.1(d)
     rebuild. Fire instants move with the wall clock (a 09:00
     reminder fires at 09:00 local on the device, wherever it is) —
     this is standard calendar behavior and consistent with §5.1.

5.3  DST TRANSITIONS (DECIDED)

     Derivation uses the established date/time library (Spec §7
     MUST). A 02:30 event across a spring-forward gap resolves per
     the library's documented gap handling; reminders inherit the
     event's resolution — they never invent their own.

5.4  FLOATING AND ALL-DAY EVENTS (DECIDED — owner 2026-09-01)

     - Floating/local events: fire_at computed in local wall time
       directly.
     - All-day events: the reminder fires on the DAY BEFORE the
       event (fixed). Per event, the user ticks reminder on/off and
       picks the exact time of day for that day-before moment
       (e.g. 20:00) in the event dialog — NOT a global Options
       setting (owner correction 2026-09-01). The picked time is
       the base fire moment; relative minutes_before offsets
       measure back from it. Edge case: all-day event created for
       TODAY, after the day-before moment has already passed ->
       fires immediately as a missed reminder on next rebuild (D1
       policy: never silently swallow). No default time in v1:
       reminder is opt-in per all-day event, user picks the time
       when ticking it on.

5.5  CLOCK JUMPS (DECIDED)

     System clock moved forward/backward, NTP corrections, or
     suspend/resume gaps are detected by the existing DC-13 timer
     runtime's tick checks (compare wall-clock delta vs expected).
     Response: rebuild the schedule (§3.1(e)). No catch-up storm:
     at most ONE notification per reminder member fires per
     discontinuity; if a rebuild finds multiple members whose
     fire_at is in the past, they follow §3.3's missed policy
     (one missed notification each, bounded, deduplicated by
     schedule key).

==================================================
6. CANCELLATION / REPLACEMENT
==================================================

6.1  EVENT DELETED (DECIDED)

     Event delete produces a tombstone (DC-06) and removes the
     event from local state; its reminders become orphans in the
     collection. Rule: reminders of a tombstoned event are never
     scheduled; the rebuild drops them. (Orphan rows are compacted
     per DC-06 normally.)

6.2  EVENT MOVED (DECIDED)

     The rebuild recomputes fire_at; the engine cancels/replaces the
     previously-shown still-visible OS notification for that reminder
     (replace-by-notification-id where the OS service supports it)
     and schedules the new one.

6.3  REMINDER CHANGED (DECIDED)

     Editing or disabling a reminder member invalidates its old
     schedule entry; only the new state schedules.

6.4  SYNC RECEIVES NEWER EVENT STATE (DECIDED)

     After a sync session applies changes, the engine rebuilds from
     POST-MERGE local DB state (§3.1(c)). The engine NEVER schedules
     directly from an incoming change record's reminder field — the
     merged local state is the only input. This is what keeps
     INVARIANT 2 (SQLite authoritative) true on the reminder path.

==================================================
7. FAILURE BEHAVIOR
==================================================

Posture: DC-16 Tier-1 style. Every failure degrades, logs, and never
crashes the sidecar. Notifications are best-effort (INVARIANT 1
spirit): a lost notification loses nothing replicated.

7.1  OS PERMISSION DENIED / SERVICE UNAVAILABLE (DECIDED)

     Log once per session (not per attempt, to avoid log spam);
     keep the schedule; retry on next rebuild. No user-visible error
     surfaces in v1 (a future options-window indicator is possible
     but not required by this contract).

7.2  TIDE CRASHED (DECIDED)

     Nothing special: on restart, §3.2 + §3.3 apply. Missed
     reminders surface per the D1 decision.

7.3  DEVICE ASLEEP / OFFLINE (DECIDED)

     Sleep is transparent — suspend freezes timers; on wake the
     tick check sees the gap and §5.5 applies (missed policy, one
     notification per member). Offline is irrelevant: reminders are
     purely local (INVARIANT 1); sync state plays no role in firing.

7.4  SCHEDULING FAILS (DECIDED)

     A rebuild error is logged and leaves the previous schedule in
     place; next trigger retries. Data is never at risk (the
     schedule is derived, §1).

==================================================
8. IDEMPOTENCY
==================================================

8.1  MECHANISM (DECIDED)

     Schedule key = deterministic function of
     (member_id, entity_id, derived fire_at instant).
     The engine maintains a map keyed by schedule key. Scheduling an
     existing key is a NO-OP; changed fire_at yields a NEW key and
     the old entry is dropped. Replace-before-schedule: an entry is
     never double-booked.

     Consequences (all required testable properties):
     - Restarting Tide cannot duplicate notifications (schedule is
       rebuilt, keys identical -> no-ops).
     - Re-syncing the same event cannot duplicate (post-merge state
       unchanged -> same keys).
     - Repeated scheduling converges on exactly ONE local schedule
       per (reminder, fire time).

8.2  DELIVERED-ONCE GUARD (DECIDED; SUPERSEDED 2026-11-23 by the amendment at the end of this contract)

     Within one sidecar session, a schedule key that has FIRED is
     marked delivered and cannot fire again even if a rebuild
     re-derives the same key (e.g. clock jump backward recreating a
     past fire_at). The delivered set is in-memory (ephemeral, per
     §1); across restarts §3.3's missed policy governs instead.
     This is a side effect ledger, not replicated state.

==================================================
9. DEFERRED
==================================================

  - Per-event snooze from the notification (OS action buttons) —
    future contract if the owner wants it; requires an interaction
    surface this contract deliberately avoids.
  - Reminder settings UI (default minutes_before for new events) —
    implemented as a DC-20 settings amendment at implementation
    time, not a separate contract. (All-day day-before reminder
    time is PER-EVENT per D2 — no global setting exists.)
  - Notification content beyond title+time (opt-in fields).
  - Non-Linux delivery specifics (DC-15 packaging scope).

==================================================
10. BINDING DECISIONS
==================================================

D1. Missed-while-not-running policy: show-on-launch with
    missed-marking; discard once the event itself has ended.
    DECIDED by owner (2026-09-01) — recommendation (a) accepted.
D2. All-day events: reminder fires on the DAY BEFORE the event
    (fixed); per event the user ticks it on and picks the exact
    time in the event dialog (not a global Options setting);
    minutes_before offsets measure from the picked moment;
    today-created events fire immediately as missed reminders.
    DECIDED by owner (2026-09-01, corrected: per-event, not
    global).
D3. Reminder representation is RELATIVE minutes_before; absolute
    times always derived locally. DECIDED (DC-07 constraint + §2.2).
D4. Multiple reminders per event allowed. DECIDED (§2.3).
D5. Disabled reminders stored-but-inactive, replicating. DECIDED
    (§2.4).
D6. Notification content: current-state-derived, title + time only;
    no sensitive fields without explicit future opt-in. DECIDED
    (§2.5).
D7. Delivery via OS desktop notification service, fired by the
    DC-13 sidecar scheduler runtime; no new background process.
    DECIDED (§4.1).
D8. Scheduling is a pure rebuild-from-local-DB function triggered
    by the §3.1 trigger list; never scheduled from incoming change
    records. DECIDED (§3.1, §6.4).
D9. Core invariant, verbatim: "Notification delivery is an ephemeral
    local side effect and is not part of Tide's replicated logical
    state." No delivery event ever enters the changelog. DECIDED
    (§1, owner-mandated).
D10. Idempotency via deterministic schedule key +
     replace-before-schedule + in-session delivered-once guard;
     all three properties required testable. DECIDED (§8).
D11. All failure modes degrade DC-16-Tier-1 style: log, keep
     schedule, never crash the sidecar. DECIDED (§7).
D12. Clock jumps and DST: rebuild on discontinuity; bounded missed
     policy; no catch-up storms. DECIDED (§5.5).

10. AMENDMENT 2026-11-19

10.1 Recurring events. A reminder set on a recurring event (series)
     applies to EVERY occurrence. A moved occurrence keeps the same
     offset: it fires minutes_before its NEW start. A cancelled
     occurrence has no reminder. v1 has no per-occurrence reminder
     overrides. A notification for an occurrence shows that
     occurrence's own date and time (and its changed title, if any).

10.2 Notification text. The start line shows the date and the time
     ("Starts 2027-01-25 09:00"), not the time alone.
     AMENDED 2026-12-08 (TD-112): the heading of an on-time reminder is
     the title plus the lead time ("Dentist starts in 10 minutes",
     whole-day: "Party is tomorrow"). Missed reminders are unchanged.

10.3 Several reminders on one event. Two devices can each add a
     reminder to the same event while offline; after sync the event
     holds both and the alarm fires for each. The event dialog shows
     ONE reminder, chosen by a fixed rule that is the same on every
     device: the lowest reminder (member) id. When the event holds
     more than one, the dialog says so before saving ("This event has
     2 reminders. Saving keeps only this one."). Saving updates the
     shown reminder and removes the others as ordinary member_remove
     changes, so every device converges on one. Clearing the reminder
     removes all of them; while "Remind me" is unticked the dialog
     says so instead ("Saving removes all 2 reminders.").

10.4 Synchronization. A reminder replicates as member changes
     (member_add / member_update / member_remove) keyed by the event
     id and the member id. A device applies them through the same
     causal-readiness rule as every other change: a reminder whose
     event is not here yet is held, then applied. A change that is
     causally older than one already stored for the same reminder does
     not overwrite it. Concurrent edits to one reminder are a conflict
     (DC-03 3.7); the replay skips a reminder with an open conflict and
     runs after the conflict back-fill. No timestamp decides between
     changes. The reminder row keeps the timestamp of the change that
     wrote it.
     Reminder changes received before this amendment were stored but
     never applied. On every start the device rebuilds its reminder
     rows from the stored changes, in storage (arrival) order through
     the same apply code and the same causal rule, so the result equals
     what live sync wrote: causally later changes win, a reminder with
     an open conflict is skipped and keeps its row, removals and the
     event's delete are respected. A repeat run changes nothing and rewrites nothing. A
     stored change that cannot be decided yet (its event is absent and
     a change it depends on is missing or was rejected here) stays in
     the history and is retried at the next start.

10.5 Event delete. Deleting an event removes its reminders on every
     device as a local consequence of applying the delete; no separate
     reminder changes are written. If an incoming full-event change
     arrives for an event that is absent here, the event is recreated
     and that event's reminders are rebuilt from the stored changes
     (same rebuild as 10.4, scoped to the event). A resolution toward the
     edit restores the event, its repeat rule and its reminders
     (DC-12 4.4, TD-085).

10.6 Timer pickup. Changes that arrive through sync are picked up by
     the alarm timer at its next check (at most 30 seconds). This is an
     accepted deviation from the immediate rebuild of 3.1(c) and 6.4.

10.7 All-day events. The reminder option is hidden for whole-day
     events in this release. Saving a whole-day event leaves any
     existing reminder unchanged and writes no reminder change. All-day
     reminders do not fire yet; see docs/technical-debt.md (TD-081).

==================================================
AMENDMENT 2026-11-23 (approved by project owner) — REMINDERS FIRE ONCE; MISSED LABELS (TD-080). Replaces §8.2 and the missed decision rule.
==================================================

B.1 Replaces §8.2 (delivered-once guard). A reminder whose delivery was confirmed (existing rule:
    marked only after the notification service confirmed it) is recorded in the local table
    `delivered_reminders` (DC-07 amendment C.2) with its schedule key and the end time of its
    appointment occurrence. The key always identifies ONE occurrence: for a recurring appointment
    it includes the occurrence (never the plain event id alone), so a delivered reminder of one
    occurrence never suppresses the reminder of another occurrence of the same series. At start-up the service loads this table into the guard, so a reminder
    that already fired does not fire again after a restart of the service or of the app — for as
    long as its appointment has not ended.

B.2 Removal. A record is removed once its appointment occurrence has ended (checked at every
    schedule rebuild), and when the appointment is deleted. Nothing in this table is synced,
    exported or included in a full-state copy.

B.3 Labels (replaces the "missed" decision rule; §3.3 D1 policy unchanged otherwise). With "now" the
    time of the check, "start" the time the service started, and 30 s the check interval of §10.6:
    a reminder is labelled MISSED exactly when its fire time is earlier than the later of (start)
    and (now − 30 s); otherwise it is ON TIME. Consequences:
    - fire time after start and within the first check: ON TIME (fixes the first mislabel);
    - fire time that passed while checks were paused (sleep, suspended timer) and is delivered more
      than 30 s late: MISSED, with its original time (fixes the second mislabel);
    - fire time before the service started: MISSED (D1, unchanged).
    - ACCEPTED BEHAVIOUR: a reminder due during the seconds of an automatic restart of the service
      (DC-13 amendment A.4) is labelled MISSED, even if it is delivered only seconds late, because
      its fire time lies before the new service's start.

B.4 Testable requirements (simulated clock is enough here; T5 in A.7 covers the real restart):
    R1  restart after a reminder fired, appointment still running -> no second notification;
    R2  restart after the appointment ended -> record removed, nothing fires;
    R3  fire time 10 s after start, first check at 30 s -> ON TIME;
    R4  checks paused from 13:58 to 14:05, fire time 14:00 -> delivered once, MISSED, shows 14:00;
    R5  appointment deleted -> its record removed.
    R6  recurring appointment: occurrence 1's reminder delivered -> occurrence 2's reminder still
        fires; a restart between the two changes nothing (occurrence 1 does not fire again,
        occurrence 2 fires once).

==================================================
AMENDMENT 2026-11-23 (B) (approved by project owner) - ALL-DAY REMINDERS (TD-081). Replaces the 5.4 all-day bullet and the 5.4 "today" edge case and "No default time in v1"; replaces 10.7.
==================================================

C.1 Where the time lives. The time of day is an attribute of the reminder member, not of the event:
    the reminder value becomes `{ minutes_before, enabled, at_time }`, `at_time` being "HH:MM"
    (24-hour, zero-padded, 00:00-23:59) or absent/null. Stored locally in `reminders.at_time`
    (DC-07 amendment D.1). `events.all_day_reminder_time` is no longer read or written (column
    kept, unused: DC-07 2.5).
C.2 Default time (owner 2026-11-23, replaces "No default time in v1" in 5.4). The default time of
    day is 20:00 (`DEFAULT_ALL_DAY_REMINDER_TIME`, one value used by the alarm engine and the
    dialog). A whole-day reminder whose `at_time` is absent or null is treated as 20:00 AT FIRE
    TIME, on every device. Nothing is written to the database for this: no backfill, no change
    record, no migration of data. The dialog shows 20:00 for such a reminder; saving writes the
    value shown. Setting 20:00 explicitly later produces the same schedule key, so it never makes
    a reminder ring twice.
C.3 Fire moment. For a whole-day event (or occurrence) each enabled reminder fires at (the event's
    first date minus one calendar day) at `at_time` (or the default). `minutes_before` is IGNORED
    for whole-day reminders (owner 2026-11-24, Q1): a value left over from a timed event (C.8) or
    written by another writer never shifts the moment; the moment is always the time the dialog shows.
    One reminder moment per reminder per occurrence, also for multi-day events. Reminders are
    "day before" only; no same-day option in v1 (owner Q3a).
C.4 Time zone and day arithmetic. Whole-day events are floating (DC-07 2.3c). The fire instant is
    computed in the local time zone of the device that fires it, at rebuild time; each device
    derives its own instant (5.1 unchanged); a zone change rebuilds (5.2 unchanged). "Day before"
    is the previous CALENDAR DATE, never "start minus 24 hours". If the wall time does not exist
    (spring-forward gap) it resolves per the platform date library's documented rule (moves
    forward by the gap, as timed events, 5.3); if it occurs twice (fall-back) the first occurrence
    is used. Reminders never invent their own rule.
C.5 Missed / on time. Step A B.3 applies unchanged to whole-day reminders that pass C.6: MISSED
    exactly when fire time < max(service start, now - 30 s), otherwise ON TIME. The notification
    shows the date only ("Starts 2027-01-25"). D1 discard (once the event has ended) unchanged.
C.6 Created after the moment (i) versus known before the moment (ii) (owner Q4a*; whole-day
    reminders). The device keeps a LOCAL-ONLY note per schedule key ONLY for reminder times that
    reached this device after their moment (rule below): the time, by this device's own clock, of
    that arrival (table `reminder_first_seen`, DC-07 amendment D.3). A schedule key already
    contains the fire instant (8.1), so editing the reminder time or moving the event makes a NEW
    key. The engine
    decides, per key, with two numbers that both come from THIS device's clock:
      first_seen_ms  = the note for the key, if any (see "When a note is written");
      fire_at_ms     = the fire instant derived in this device's zone.
    (i)  first_seen_ms - fire_at_ms > 30 s (the check interval of 10.6): the reminder or
         appointment reached this device after its moment had passed. It is NEVER delivered and
         never shown as missed. (Covers: created today after the moment; time edited to a past
         moment; an appointment synced in after the moment.)
    (ii) otherwise: the key was known here before (or within one check interval after) its moment.
         Step A B.3 decides: ON TIME or MISSED, and D1 discard.
    Why this is allowed by the project rule "never decide ownership/order by wall-clock
    comparison": nothing is compared across devices. first_seen_ms and fire_at_ms are read from
    the same device clock and compared only with each other, and the result stays on this device
    (D9: delivery is local). The synced change's HLC is not read. Accepted consequences:
    a device that was off and receives, by sync, an appointment whose moment has already passed
    stays silent for it (it never knew of it; the device that was on rang); a rebuild that first
    sees a key up to 30 s after its moment (the 10.6 timer deviation) still rings.
    The 30 s margin is the same accepted deviation as 10.6, no extra constant.
    Deliberate (owner 2026-11-24): a device that was offline when a reminder (or its appointment)
    was created or moved elsewhere, and receives it only after its moment, NEVER shows it, even if
    the appointment is still running.
    When a note is written (owner 2026-11-24, Q2, simplified the same day). Notes are stored ON
    DISK. A note is written ONLY in the same transaction in which a change is applied on this
    device (a local edit or a synced change), and only for a reminder time that meets all three:
      (a) the applied change makes it APPEAR. A reminder time "appears" when it was not among this
          device's scheduled reminder times immediately before the change was applied. This covers:
          a new reminder; a reminder switched back on; a reminder time or appointment moved (the
          new time appears); a cancelled occurrence restored; a series (or one appointment)
          arriving by sync. A change that leaves a reminder time in place (e.g. a title-only edit)
          makes nothing appear and writes no note;
      (b) its moment is already more than 30 s past on this device's clock (case (i));
      (c) its appointment (occurrence) has not ended.
    The note's first_seen_ms is this device's clock at that apply. There is no window and no note
    is ever written for a reminder time whose moment is still ahead. An existing note is never
    overwritten. A rebuild, a check (tick), an app start or an automatic restart of the background
    service (Step A) NEVER writes a note, so a restart can never make a reminder look newly seen.
    Same rule for single appointments and for every occurrence of a series: when a series arrives
    or changes late, only the occurrences whose newly appearing reminder time has already passed
    and that have not ended get a note (stay silent); every later occurrence has no note and fires
    normally.
    A reminder time that has NO note counts as seen long ago: case (ii), the Step A "missed / on
    time" rule. This covers every reminder time that was known before its moment, reminders that
    existed before the upgrade to schema 13 (no backfill), and reminder times that change because
    this device's time zone changed (5.2; no change is applied, so no note).
    Example (owner 2026-11-24): a reminder switched off before its moment and switched back on
    after it, while the appointment still runs, stays SILENT (its time appears again, late).
    Records of this table are removed when the occurrence has ended and when the appointment is
    deleted (same moments as delivered_reminders, B.2). Never synced, exported or copied by
    full-state sync.
C.7 Editing after it fired. Changing the time gives a new key. A new moment still in the future
    rings once at that moment (even if the old moment already rang); a new moment already past is
    case (i) and silent; setting the time back to the moment that already rang adds no second
    notification (the Step A ledger holds the old key until the event ended). Untick/clear removes
    the member (10.3).
C.8 Timed <-> whole-day. The reminder member is kept. Timed -> whole-day: no `at_time`, so it
    counts as 20:00 (C.2); the dialog shows 20:00. Whole-day -> timed: `at_time` stays in the row
    and is ignored; saving with "Remind me" ticked writes a member_update without `at_time`, which
    clears it. A key that appears because of the flip is a new key (case (i) or (ii) by C.6).
C.9 Recurring whole-day series (owner Q5a*). A reminder on a whole-day series applies to EVERY
    occurrence (10.1). Keying is the Step A keying: `member_id | <event id>#<occurrence id> |
    fire instant`; delivered_reminders and reminder_first_seen records are per occurrence. The
    alarm tick expands whole-day series like timed series (occurrence ids from the series rule,
    window 25 h back to one year ahead). Each occurrence has its own day-before moment, its own
    notification and its own record: year 1, 2 and 3 of a yearly appointment each ring once,
    across clock changes (C.4). A moved occurrence uses its new date; a cancelled occurrence has
    none. No per-occurrence override of the time in v1.
C.10 Replaces 10.7. Whole-day events offer "Remind me"; saving writes reminder changes like any
     event. The 5.4 "today" edge case is replaced by C.6.
C.11 No global setting is added (9, last bullet stays true).
C.13 Timed reminders (owner decision 2a, 2026-11-23; text approved 2026-11-24). A timed reminder
     first seen on this device more than 30 s after its fire moment is never delivered and never
     shown as missed: same `reminder_first_seen` table, same note-writing rule and same
     "no note = seen long ago" rule as C.6. The synced change's HLC (`reminders.updated_hlc`) is NOT
     read for this decision. This also covers a reminder whose writer's clock was behind and that
     arrives here after its moment (B17b): it stays silent, it is not shown as missed.
C.12 Dialog. For a whole-day event the "Remind me" row reads
     `[x] Remind me the day before at [ 20:00 ]` (time box only; the "minutes before" list is
     hidden). Same control as Start: text "HH:MM", AM/PM toggle in 12-hour mode, shown via the
     existing 24h/12h time-format setting (`formatTimeLabel` / `getTimeFormat`), stored 24-hour.
     Pre-filled 20:00 when ticking on. Invalid text blocks Save with "Enter a time like 20:00."
     Switching "Whole day" on/off swaps which control shows; the ticked state is kept. A reminder
     without a time shows 20:00 (C.2), no extra note needed. The multi-reminder notices (10.3)
     also apply to whole-day events. Out of scope: .ics export/import of this time (owner Q6a).
     No jargon in these strings.

==================================================
AMENDMENT 2026-11-27 (owner-approved design A1): CONCURRENT REMINDER EDITS, RESTORE
==================================================

Changed: 10.4 (concurrent edits to one reminder are a conflict; the replay
skips a reminder with an open conflict and runs after the conflict
back-fill); 10.5 (a resolution toward the edit restores the event, its
repeat rule and its reminders).
The rebuild paragraph of 10.4 was rewritten in place to match.

==================================================
AMENDMENT 2026-12-25 (approved by project owner 2026-12-26) - ANDROID: THE HOST DELIVERS
==================================================

H.1 On Android the core never shows notifications and runs no reminder
    timer. It lists the next reminders (at most 64, ascending, without
    those already delivered) in a file in the data folder after every
    data change and sync. The phone's alarm service shows them, with no
    core running, using one exact alarm for the earliest.
H.2 Delivered once. When the alarm service shows a reminder it writes
    one small marker file per schedule key (temp file, fsync, rename).
    The core imports the markers into delivered_reminders at start and
    before every list, writes the new list, and only then deletes the
    imported markers. B.1 to B.3 apply to the imported keys unchanged.
H.3 Wording of "missed" is B.3's. Built (branch feat/android-wp7,
    commit 5a1fe25). The list carries, for each reminder, the normal
    and the missed wording. The alarm service chooses at the moment it
    posts: the missed wording (with the original time) when the list
    says missed or when the post is more than 30 seconds after the
    reminder time. An overdue undelivered reminder is posted at once,
    when the core announces a new list or the alarm is re-armed, with
    no lower bound on the time. A reminder whose event has already
    ended (phone was off) is discarded and not shown, by the same rule
    as on the desktop (3.3): it is marked delivered with a "discarded"
    flag and the core imports that marker. A list without an end time
    for a reminder never discards it.
H.4 Alarm and permissions. Built (same commit): the alarm service sets
    one alarm with AlarmManager, for the earliest undelivered
    reminder: an exact alarm that also fires in idle mode
    (setExactAndAllowWhileIdle). If the system does not allow exact
    alarms for the app (Android 12 and 12L until the user allows
    "Alarms & reminders"), or refuses the exact alarm, an inexact alarm
    is used instead and a flag file is written; the reminder may then
    be up to one hour late. The flag is removed when an exact alarm is
    set or the alarm is cancelled. The alarm is re-armed after boot,
    app update, time change and time-zone change, and when the core
    announces a new list. Re-arming and posting run under one lock
    (thread lock plus file lock), so the app process and the core
    process cannot overwrite each other's alarm. A delivered marker is
    written for every reminder the alarm service handles, with a
    "posted" field: a notification the system refuses (notifications
    switched off for the app, or the Reminders channel blocked in the
    system settings) counts as not delivered (posted: false), not as
    shown. The host reports to the page the notification state
    (enabled; needs_request on Android 13 and later when the permission
    is missing; can_ask: the system dialog has not been shown yet; Tide
    asks once) and the exact-alarm state (allowed;
    fallback_in_use). The host can open the system settings for
    notifications and, on Android 12 and 12L, for "Alarms &
    reminders". The page uses these host commands: saving an
    appointment with a reminder writes it first and then, once, shows
    the system question; while notifications stay off (or only inexact
    alarms are allowed) the editor and Options show a line with a
    button to the system setting (DC-29 4.10e, 4.17a). Before the
    question was shown, only Options shows the line; the editor stays
    silent, because saving asks.
