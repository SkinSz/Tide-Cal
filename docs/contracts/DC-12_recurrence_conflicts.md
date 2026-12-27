# TIDE DESIGN CONTRACT DC-12
# Recurrence-Specific Conflict Handling
Status: APPROVED by project owner (2026-08-25)
Depends on: Architecture Spec v0.3 §7, §8, §30 (#5), §31 (INVARIANT 9);
            DC-01 §3.1, §6; DC-02 (concurrency); DC-03 §2.1, §6.6;
            DC-07 (series/occurrence_overrides schema)
Unblocks: occurrence-level conflict resolution flows; conflict-resolution UI
          (deferred #12); recurrence UI editing
Resolves: deferred decision #5 from Spec §30
Amendment 2026-11-27 (owner-approved design A1): R1, R2, 4.2 (D7), new 4.3
        and 4.4; see the end of this file.
Amendment 2026-12-06 (batch B, design r5.3, owner approved): R1 reads only valid
        changes, no borrowing, stale-row removal, TR-9 to TR-11; see the end of this file.

==================================================
1. PURPOSE AND SAFETY GOAL
==================================================

Defines how the EXISTING conflict machinery (DC-03) applies to recurrence
structures — series rules and occurrence overrides — plus the MINIMUM extra
rules recurrence requires. This contract invents NO recurrence semantics
beyond what the frozen spec already fixes:

  - Spec §8: a series is base event + recurrence rule + instance overrides;
    an override is identified by series_id + recurrence_id; series-level and
    occurrence-level changes are distinguished; series rules and overrides are
    separate conflict entities.
  - DC-03 §2.1 RULE [24]-R1: a series-rule change and an occurrence-override
    change on the same series are NEVER compared for conflict against each
    other; both survive independently even if concurrent.

Safety goal (Spec §13, INVARIANT 7): no concurrent user edit to any layer of
a recurring series may be silently discarded, silently deleted by an RRULE or
timezone change, or resurrected after a parent deletion in a non-deterministic
way.

Core stance: this contract is mostly a MAPPING document. Recurrence does not
get a new conflict engine; it gets precise identities, four new structural
rules (R1–R4), two invariants carried over from the spec (R5) and explicitly
out of scope (R6), and one deletion rule (D7).

==================================================
2. DEFINITIONS
==================================================

2.1  Series

     A series row (DC-07 `series` table): series_id (UUIDv4, also the
     entity_id for series-level changes), base_event_id (points at the base
     event row carrying wall-clock start/end + tz_id per Spec §7), and
     recurrence_rule — an RFC 5545 RRULE string (e.g. "FREQ=WEEKLY;BYDAY=MO").
     Tide defines NO custom recurrence DSL. The RRULE string is stored,
     exchanged, and conflicted verbatim; it is its own conflict entity:

         (series_id, "recurrence_rule")

     Base-event scalar fields (title, description, start_wall, end_wall,
     tz_id, ...) live on the events table and are ordinary per-field conflict
     entities under DC-03 exactly as for single events.

     Making an existing single appointment repeat (op make_series): writes
     the same creating change as a create-time rule (entity_type "series",
     field "recurrence_rule", payload {value, base_event_id}); the event
     itself is not rewritten. Its series_id is NOT random: it is
     "ser-mk-" + the first 32 hex characters of
     SHA-256(`tide-mk-v1|<event_id>`) (same idea as the separate-appointment
     ids), so every device that makes the same appointment repeat writes the
     SAME series entity. Two such changes at once are then an ordinary rule
     conflict on (series_id, "recurrence_rule") under R1/R2: one open
     question, the same on every device; equal rules raise none. Refused,
     with nothing written: unknown event, an event that already repeats
     (also after the series was ended with an UNTIL date: ticking Repeat
     again is a rule change of that same series), an invalid rule. The
     series_id is derived from the appointment id (the "ser-mk-" form above)
     for EVERY creation path (create-time rule, ICS import, make_series), so
     a series on one appointment is the same entity on every device and two
     devices can never hold two different series for it. A creating change
     that still finds a DIFFERENT series on its base event can only come
     from data written before this rule (random ids); it is not applied and
     is logged to stderr, never thrown and never dropped without a trace.
     Making an appointment repeat
     while another device deletes the appointment is an ordinary
     edit-versus-delete conflict (owner decision 2026-12-03): the delete
     (an event-level remove, written without knowing the series) counts as
     a candidate of (series_id, "recurrence_rule") next to the creating
     change, so the same one open question appears on every device. Keep
     restores the appointment and the repeat everywhere (restore bundle);
     Delete removes both everywhere.

2.2  Occurrence Override

     One row per modified/cancelled occurrence (DC-07
     `occurrence_overrides`), keyed by the composite identity
     (series_id, recurrence_id). Per DC-01 §3.1 every override field is its
     own conflict entity:

         (series_id, "overrides.<recurrence_id>.<field>")

     with field in {cancelled, title, start_wall, end_wall, tz_id}.

2.3  recurrence_id — CANONICAL FORM

     recurrence_id identifies the ORIGINAL occurrence start (Spec §8).
     Canonical form: a UTC-INDEPENDENT WALL-CLOCK LOCAL-FORMAT STRING of the
     original occurrence's local start time IN THE SERIES' TIMEZONE, format
     "YYYYMMDDTHHMMSS" (RFC 5545 local DATE-TIME form, no offset suffix),
     e.g. "20260902T090000".

     Rules:
       - It is derived ONCE, at override creation, from the expansion that
         produced the occurrence, using the series tz_id AT THAT MOMENT.
       - It is NEVER rewritten afterward (see R2).
       - It contains no UTC offset and no zone suffix: it names a wall-clock
         position, not an instant. This keeps it stable across DST shifts and
         across later timezone changes of the series.
       - All-day recurring series: same string form, using the all-day
         wall-clock midnight convention of the base event's local date
         ("YYYYMMDDT000000").

2.4  Separated Date (amended 2026-11-27; replaces "Orphaned Override")

     An override whose date no longer corresponds to any occurrence after a
     stored rule, base-start or tz change that is not causally before the
     override. It leaves the series and becomes its own separate
     appointment (R1). It is not a conflict record, has no participants,
     and never blocks synchronization.

2.5  Concurrency

     Defined solely by DC-02 §3: two changes are concurrent iff neither
     causality clock dominates the other. Nothing in this contract uses
     hlc_timestamp to decide anything.

==================================================
3. CONFLICT ENTITY MAPPING RECAP (ALREADY FIXED — RESTATED)
==================================================

Per Spec [24], DC-01 §3.1, DC-03 §2.1/§6.6:

  - Series rule:            (series_id, "recurrence_rule")        — own entity
  - Each override field:    (series_id,
                             "overrides.<recurrence_id>.<field>") — own entity
  - Base event fields:      (base_event_id, "<field>")           — ordinary

RULE [24]-R1 restated: series-rule edits and override edits are NEVER
compared against each other. Concurrent rule edit + override edit produce
ZERO conflicts between them; both survive. Two concurrent edits OF the rule
itself are a normal DC-03 scalar conflict on "recurrence_rule". Two
concurrent edits of the SAME field of the SAME override are a normal DC-03
scalar conflict (see R3).

The NEW rules below add only what recurrence structure forces beyond this
independence.

--------------------------------------------------
RULE R1 — recurrence_id stability / dates that no longer fit (amended 2026-11-27)
--------------------------------------------------

A date changed individually (override) that no longer matches any
occurrence after a change to the series (rule, base start, tz) leaves the
series and becomes its own separate appointment.

  - A date O is separated iff a stored rule or base-start change R
    excludes its date (evaluated with the rule and start in R's causal
    past, reading only VALID changes, see the validity bullets below)
    and R is not causally before O; once separated it stays separated
    (the one exception is the one-time removal at the update, below).
  - The appointment has the id `evt-sep-` + the first 32 hex digits of
    SHA-256(`tide-sep-v1|<series_id>|<recurrence_id>`). It is created as
    a local consequence of the change that completes the condition, with
    no change record, identically on every device, from three layers:
    values inherited as of R's causal past; the date's own changes;
    changes on the appointment's own id. Inherited values and the
    date's own changes come only from VALID changes.
  - Its reminders are copied (from valid changes only).
  - A date whose only content is `cancelled` is dropped without an
    appointment.
  - `cancelled = true` on a date is a whole-appointment remove candidate
    of its separate appointment (DC-03 2.1): a date that was renamed and
    then cancelled does not come back as an appointment; a cancel made
    without seeing a concurrent edit of the appointment is a conflict
    with it; `cancelled = false` made after seeing the cancel brings it
    back.
  - The series stops drawing a separated date (its override row is kept,
    cancelled).
  - A deleted separate appointment is never created again; a series
    delete that dominates the rule change and the date deletes it.
  - No notice is shown on any device (the one-line notice was removed by
    owner decision 2026-11-29); the separate appointment simply appears.
  - Detection and conversion are pure functions of stored changes. This
    closes the orphan part of deferred item #12.
  - (Amendment 2026-12-06, batch B) VALIDITY. A stored change is valid iff
    it would pass the receive validation today (DC-01 3.5 f, definition).
    Records that break DC-01 3.5 take no part in deciding which dates are
    separated or what a separate appointment inherits, on any device,
    whether or not that device stored them. This covers the series
    creating record, rule changes, base-start changes, the date's own
    changes, the values inherited from the base appointment and the
    copied reminders. A whole-appointment record that is invalid is
    invalid for all its projections (title, notes, time). Conflict
    participants (DC-03) are NOT filtered by validity.
  - NO BORROWING. A rule change whose valid causal past contains no valid
    base-start decides nothing: it excludes no date and retires none. A
    base-start change whose valid causal past contains no valid rule
    decides nothing in the same way, with ONE exception (amendment
    2026-12-07): for a date change o of the series, such a start change X
    is judged with the rule change that is lowest by change id among the
    maximal valid rule changes in the valid causal past of o (the rule the
    date's own change had seen), when X itself or its valid causal past
    holds a valid whole-appointment record of the base; for a base that is
    itself a separate appointment (id "evt-sep-", which has no such
    record) always. Without such a record, or when o has no valid rule in
    its past, X decides nothing for o. The verdict depends only on X, o and
    their valid causal pasts, so it is equal on holder and refuser and
    never flips. (The case: one device makes an appointment repeat and
    changes a date of it, while another device, which has not seen the
    repeat, changes the appointment's time; X is that time change.)
    A base that is itself a separate appointment counts only while its own
    date is listed as an appointment; otherwise no date of its repeat is
    separated (amendment 2026-12-07, check r6). No change of either kind may take a
    start or a rule from outside its own causal past (no "lowest change
    id over the whole stored set", no "first change of the stored set").
    A verdict therefore depends only on the change, the date's own change
    and the causal past of the change; it never flips when more changes
    arrive, and the set of separated dates after any prefix of arrivals
    is a subset of the set after every longer prefix (it only grows),
    identical on every device and in every arrival and retry order, for
    the same set of valid changes. (While the causal past of a stored
    change has not fully arrived, a verdict can still change; the end
    state is equal.) The early exits stay: no valid rule or
    no valid base-start change at all means no separated date.
  - INHERITED VALUES. A separate appointment's inherited values (title,
    notes, time, all-day) come only from valid changes in the causal past
    of its anchor (the change that completes the condition; the anchor's
    own change counts as in its past). A field with no such value takes
    the plain default: title "", notes "", length one hour, not all-day.
  - STALE REMOVAL (the one-time exception). When the valid set shrinks
    on a device (the first start after the update on a device that stored
    an invalid record, or any later recomputation), every separate
    appointment that is no longer listed (or listed as not an appointment)
    and whose row exists is removed locally, without any change record,
    depth first in the order of 4.2 (D7: children before parents): the
    series whose base is the appointment (its occurrence overrides, then
    the series row, recursively with its own stale appointments), the
    reminders of the appointment (and their member rows), then the
    appointment row. Then the date's override row in the parent series
    is rebuilt from the date's own changes (cancelled, title, start_wall,
    end_wall, tz_id; a real "cancelled" state stays cancelled; the values
    nulled or cancelled when the date was separated are cleared). A row
    that is hidden ONLY because its date was separated (cancelled, every
    value cleared) is shown again when the date is not separated, stored
    changes hold values for the date and no stored change cancels it
    (amendment 2026-12-07). A date the user deleted as a separate
    appointment can therefore show again in its series after such a
    removal; the user deletes it again. A cancelled date whose cancel
    leaves any value in its row, or that has no stored value change, is
    never touched by this rule. Changes
    on the removed appointment's id stay stored, produce no row while the
    date is not separated, and apply again when it is separated again.
    The step is idempotent: a second run removes nothing. No change
    record is ever created. After it holder and refuser have equal rows.
  - Q1a (moved dates follow a changed time or days; designed, not built
    at this amendment) must adopt the same rules (validity, no borrowing,
    the same filtered view for its marker logic and its pattern plan, and
    this removal step, not a second one); a whole-appointment record and
    a plain schedule record written by DC-01 3.5 f are not pattern
    changes.

--------------------------------------------------
RULE R2 — RRULE change vs concurrent override edit; identity anchoring
--------------------------------------------------

Independence already holds per [24]-R1: both survive. The additional rule:

  If the new RRULE (or new base start) shifts the DATE on which the
  overridden occurrence falls, the override KEEPS its identity anchored to
  the ORIGINAL occurrence: recurrence_id is NEVER rewritten.

  Consequence: the override's content (e.g. moved start_wall, title) now
  attaches to a different effective date, or becomes a separate
  appointment under R1 if the original wall-clock position disappears
  entirely. Both outcomes are
  ACCEPTED v1 behavior — documented here, deterministic, identical on all
  devices. Rewriting recurrence_id on one device but not another would break
  composite identity and risk silent divergence; anchoring avoids that at
  the cost of a possibly surprising effective placement, which the UI must
  surface (deferred #12).

  (Amendment 2026-11-27) A date that moves to another effective date is
  unchanged; one that no longer matches follows R1.

--------------------------------------------------
RULE R3 — override-vs-override same field same occurrence
--------------------------------------------------

Two devices concurrently set the same field of the same occurrence:

      Phone:  overrides.20260902T090000.title = "Dentist"
      Desktop: overrides.20260902T090000.title = "Doctor"

This is an ORDINARY DC-03 scalar conflict on the entity
(series_id, "overrides.20260902T090000.title"). Exactly one unresolved
conflict record per DC-03 §3/§4; both payloads preserved verbatim; no
winner chosen. Different fields of the same occurrence merge independently
(DC-03 TR-3); different occurrences never interact.

--------------------------------------------------
RULE R4 — series timezone change vs override edits
--------------------------------------------------

Changing the series' tz_id (on the base event row) is a SERIES-level change
to the ordinary conflict entity (base_event_id, "tz_id"):

  - Future expansion of NON-overridden occurrences uses the new tz_id
    (wall clock preserved, instants shift — Spec §7, INVARIANT 9).
  - Existing overrides KEEP their OWN tz_id column (they carry one per
    DC-07); their wall-clock meaning is unaffected by the series change.
  - A concurrent series-tz change and override edit touch DIFFERENT conflict
    entities → independent, both survive, zero conflicts ([24]-R1 again).
  - A series-tz change can separate an override under R1 if the tz shift
    moves the original wall-clock position out of the expanded set (rare;
    handled by the same deterministic detection — no special case).

--------------------------------------------------
RULE R5 — DST correctness invariant (restated from Spec §7/INVARIANT 9)
--------------------------------------------------

  - Recurrence expansion ALWAYS computes occurrences as wall clock + IANA
    timezone, evaluated through an established timezone library (chrono-tz /
    TZif data). Fixed-offset arithmetic MUST NOT drive expansion across DST
    transitions.
  - Conflict records and change payloads NEVER store an expanded UTC instant
    as an authoritative value. utc_start_ms/utc_end_ms columns are DERIVED,
    non-authoritative (DC-07), and are never fed back into expansion or into
    conflict payloads. Payloads reference wall-clock forms only.

--------------------------------------------------
RULE R6 — NO "this and following" split in v1
--------------------------------------------------

v1 has NO "this and following" split operation (truncate series + spawn a
new series preserving future occurrences). That operation requires its own
design contract (identity handoff, reminder migration, conflict semantics
for the boundary occurrence) and is EXPLICITLY OUT OF SCOPE here. Users
approximate it by editing the RRULE (e.g. adding UNTIL) — which then behaves
exactly like any RRULE edit under R1/R2 above.

==================================================
4. CANCELLATION AND DELETION SEMANTICS
==================================================

4.1  Cancel ONE occurrence

     Setting cancelled=1 writes the ordinary change
     (series_id, "overrides.<rid>.cancelled", set {value: true}). It is a
     scalar field like any other under DC-03: concurrent cancel vs edit of a
     DIFFERENT field of that occurrence merge independently; concurrent
     cancel-vs-cancel is idempotent (identical values, DC-03 TR-5);
     un-cancel racing a cancel is a normal scalar conflict.

4.2  RULE D7 — series deletion dominates its overrides

     Deleting the SERIES (tombstone on entity_type "series", per DC-01 §6)
     deterministically removes ALL of its occurrence overrides on every
     device. This is NOT a conflict, even when a device concurrently edited
     or created an override.

     Justification (causality clocks): a tombstone is an operation on the
     PARENT ENTITY, and child overrides exist only beneath their parent.
     Every device that receives the series tombstone applies the same
     structural rule — delete the parent ⇒ delete everything beneath it —
     regardless of what override changes arrive before, with, or after it.
     There is no ordering hazard:

       - Override edit causally BEFORE the delete (dominated): superseded;
         the delete wins structurally. The pre-delete edit value remains
         recoverable from uncompacted change history until DC-06 compaction
         removes it; it is NOT restored afterward.
       - Override edit CONCURRENT with the delete: neither clock dominates,
         but unlike same-entity concurrency there is nothing to preserve —
         the child cannot outlive its deleted parent without violating
         INVARIANT 8's spirit (deleted entities cannot be reintroduced).
         Preserving a dangling child would force either resurrecting the
         parent (forbidden) or storing an orphan outside any series
         (meaningless). The tombstone therefore DOMINATES everything beneath
         it structurally, deterministically, identically on all peers.
       - Override edits AFTER the delete (causally dominated by knowledge of
         it) MUST be rejected by the application layer; sync itself simply
         applies D7.

     No resurrection: once the series tombstone is applied, no replayed or
     relayed override change may recreate an override row for it (the apply
     path checks parent liveness, mirroring DC-06's tombstone protection).
     Tombstone compaction timing remains DC-06's decision exclusively.

     (Amendment 2026-11-27) Restoring the series (4.4) recreates the
     series row and replays its override changes from stored history. D7
     is otherwise unchanged: a series remove is not a participant of
     override conflicts, and an override change never recreates a series.

4.3  A series remove is a participant of "recurrence_rule" (delete
     versus edit; DC-03 2.1).

4.4  Restore. A write against an event or series that has an
     unsuperseded whole-entity remove is written as one transaction:
     whole event (content from history), series creating form with the
     old id, reminder re-assertions, then the requested write. If a
     rule, field or reminder is disputed (two differing non-delete
     values) the restore is refused with "Decide the other differences
     first" and nothing is written.

==================================================
5. EXAMPLES
==================================================

5.1  R1 separate appointment via narrowed RRULE

     Series S, weekly Wednesdays 09:00 Europe/Berlin, starting 2026-09-02.
     Override exists: (S, "20260902T090000").start_wall = 10:00 (moved).
     Phone changes recurrence_rule to FREQ=WEEKLY;BYDAY=TH (Wednesdays gone;
     concurrent with the earlier move — independent per [24]-R1, both
     survive). Re-expansion generates only Thursdays; "20260902T090000"
     matches nothing → the moved date becomes its own separate appointment
     (the series no longer draws it). Desktop converges to the same
     appointment, with the same id and content, purely from the stored
     changes — no conflict record, no deletion. No notice is shown on
     either device (removed by owner decision 2026-11-29).

5.2  R2 identity anchored across a date shift

     Same series; RRULE changed so the overridden occurrence's WEEK NUMBER
     shifts (e.g. interval widened). The override stays keyed
     "20260902T090000" even though its content now effectively lands on a
     different generated date, or becomes a separate appointment (R1) if none
     matches. Its
     recurrence_id is byte-identical on every device, forever.

5.3  R3 ordinary scalar conflict inside an override

     Phone sets overrides.20260902T090000.start_wall = "2026-09-02T14:00";
     Desktop concurrently sets it to "2026-09-03T09:00". → exactly one DC-03
     conflict record on (S, "overrides.20260902T090000.start_wall"), both
     values in participants, local value unchanged pending resolution.

5.4  R4 independence

     Tablet changes series tz_id Europe/Berlin → America/New_York while
     Phone renames the same occurrence's title. Zero conflicts; both apply;
     the override keeps its own tz_id column; future plain occurrences expand
     in New York wall clock.

5.5  R5 DST crossing (Berlin fall-back, mirrors DC-07 §9.2)

     Daily series, 09:00 Europe/Berlin, spanning 2026-10-25 (03:00→02:00
     CEST→CET). chrono-tz expansion yields 09:00 wall clock EVERY day; the
     derived UTC instants step by +01:00→+02:00 offsets around the boundary.
     If two devices race on overrides.<id>.start_wall across that boundary,
     the payloads exchanged contain "…T09:00"-form wall strings only — never
     a raw epoch-ms winner.

5.6  D7 deletion with a racing override edit

     Desktop deletes series S while Phone concurrently cancels one
     occurrence. On convergence every device has: series tombstone present,
     ZERO occurrence_overrides rows for S, and NO conflict record. The
     cancellation change stays in history until compaction; it never
     recreates the row (no resurrection).

==================================================
6. TESTABLE REQUIREMENTS
==================================================

TR-1  (R1 separation) Create a weekly series with an override on one
      occurrence; concurrently narrow the RRULE so that occurrence
      disappears ([24]-R1 independence asserted: no conflict between the two
      changes). After convergence, EVERY device holds exactly ONE separate
      appointment for that date with the same id and the same content
      (date, time, title, other fields, reminder), the series no longer
      draws the date, and no conflict record was created. The result is
      identical in every arrival order and depends only on the stored
      changes. A date whose only content is `cancelled` produces no
      appointment.

TR-2  (R2 anchored identity) Apply an RRULE edit that shifts an overridden
      occurrence's date. After sync, the override's recurrence_id is
      byte-identical to its pre-edit value on all devices; where the original
      wall-clock position still expands, the override attaches to it even at
      its new effective date; where it does not, TR-1 behavior holds.
      recurrence_id rewriting anywhere is a contract violation.

TR-3  (R3 scalar conflict inside an override) Concurrent same-field edits of
      one occurrence produce exactly one unresolved DC-03 conflict record on
      "overrides.<rid>.<field>" with both payloads preserved; concurrent
      different-field edits of the same occurrence produce zero conflicts
      and merge independently.

TR-4  (R4 tz independence) Concurrent series-tz change and occurrence-edit
      yield zero conflicts, both survive; post-convergence expansion of
      plain occurrences uses the new tz_id while the override retains its
      own tz_id column value.

TR-5  (R5 DST correctness) For the Berlin fall-back week (DC-07 §9.2
      example), chrono-tz expansion of a daily 09:00 series produces 09:00
      wall clock on all seven days with correct derived CET/CEST instants;
      all conflict/change payloads touching those occurrences contain
      wall-clock forms only, and no payload stores an expanded UTC instant
      as authoritative.

TR-6  (D7 no resurrection) Delete a series that has ≥1 override while ≥1
      device concurrently edits an override; after full mesh convergence
      (all pairs synced, including delayed/reordered delivery), every device
      has the series tombstoned, zero override rows, zero conflicts, and
      replaying the racing override change again is a no-op.

TR-7  (Property test — layered convergence) Randomized property test:
      generate N≥200 random schedules of series edits (rule, base fields,
      tz) interleaved with override edits (create/move/cancel/edit fields)
      executed across 3 devices with pairwise delayed, reordered, duplicated
      delivery. Final state on all devices must be IDENTICAL, and no
      override-layer or series-layer user edit may vanish except where
      explicitly permitted by this contract (D7 structural dominance; R1
      separation preserves the date as an appointment; R2 preserves identity). Any divergence or
      unexplained loss fails the run.

TR-8  (Idempotence) Re-delivering any change covered by this contract k≥1
      times in any order leaves state unchanged beyond clock advancement
      (extends DC-03 TR-5 to recurrence structures).

TR-9  (No borrowing, monotone; amendment 2026-12-06) The set V1 = {series
      creating record R0, a date change O, a rule change R1 that excludes
      the date, F1 = a valid base-start change concurrent with R1 and
      without a rule change in its past} (design B test 52p), in which R1
      has no valid base-start in its causal past: no date is separated.
      Adding a concurrent valid start
      change E' with a LOWER change id: still none. Adding S (a valid
      base-start change that has R1 in its past): the date separates with
      S as the anchor, identically in every arrival order. Over all
      arrival orders and retry orders of a generated set (rule changes,
      start changes, date changes, invalid records), the list after each
      prefix is a subset of the list after every longer prefix, and the
      final list equals the list of the valid set on a device that never
      stored the invalid records.
      (Amendment 2026-12-07, exception of R1 NO BORROWING.) With a base
      that has a valid whole-appointment record: F1 (no rule in its past)
      and a date change O that has seen a rule R1' whose expansion from
      F1's start does not contain the date: the date separates,
      identically on holder and refuser and in every arrival order,
      anchored at the lowest such change id. Without a valid
      whole-appointment record of the base in F1's past, or with O having
      no valid rule in its past: none. For an "evt-sep-" base always.

TR-10 (Holder equals refuser; amendment 2026-12-06) A device that stored an
      over-limit record before the update (holder) and a device that
      refused it (refuser) hold, after the shortened whole-appointment
      record and the retries, identical separate appointments (id, title,
      notes, schedule), series rows and event rows, in every order of the
      sync links, also when the save that shortened the note also changed
      the time. Before the shortened record exists no device lists a
      separate appointment that depends on the invalid record.

TR-11 (Stale removal; amendment 2026-12-06) On a holder whose separate
      appointment is no longer listed after the update: the appointment,
      its reminders and its own repeat (with overrides) are removed in D7
      order, the date's override row is rebuilt from its own changes (a
      real cancelled state stays cancelled, a title override is back),
      own edits of the removed id produce no row and return with the date
      when it is separated again, a second run removes nothing, and holder
      and refuser tables are equal afterwards. (Amendment 2026-12-07) A
      date whose row is cancelled with every value cleared and which has
      value changes but no stored cancel is shown again (also when the
      separate appointment was deleted before); a real cancel is never
      undone by it.

==================================================
7. OUT OF SCOPE
==================================================

  - Recurrence EXPANSION algorithms and performance (caching, windowing,
    bounded expansion) — implementation detail, owned by the domain layer;
    this contract constrains only correctness (R5) and identity.
  - Conflict-RESOLUTION UI, including presentation of separated dates —
    deferred decision #12.
  - "This and following" split operations — future feature requiring its own
    design contract (R6).
  - iCalendar import/export mapping (VEVENT/RRULE/RECURRENCE-ID translation)
    — interop boundary, Spec §26; note only that RFC 5545 RECURRENCE-ID maps
    naturally onto recurrence_id's canonical form.
  - When tombstone/history compaction may consume changes participating in
    the scenarios above — DC-06 exclusively.

==================================================
8. OPEN ITEMS OWNED ELSEWHERE
==================================================

  - (Withdrawn 2026-11-27: orphan-resolution UX is replaced by R1; a
    separated date becomes an ordinary appointment the user can edit or
    delete.)
  - "This and following" contract — future DC number, owner-initiated.

==================================================
AMENDMENT 2026-11-27 (owner-approved design A1): SEPARATE APPOINTMENTS, RESTORE
==================================================

Changed: R1 (orphaned dates replaced by separate appointments; the one-line
notice was removed by owner decision 2026-11-29); R2 (one sentence);
4.2 D7 (series restore replays dates); new 4.3 (series remove vs rule) and
new 4.4 (restore as one transaction, refused when disputed).
2.4, R2, R4, 5.1, 5.2, TR-1, TR-7 and section 7/8 were rewritten in place
to match R1 as amended.

AMENDMENT 2026-12-06 (batch B, design r5.3, owner approved): R1 reads only valid
changes (DC-01 3.5 f) on every device, a rule or start change without a valid
partner in its own causal past decides nothing (no borrowing), stale separate
appointments are removed when the valid set shrinks, and TR-9 to TR-11 are
added. Sentence "once separated it stays separated" now names its one
exception.

AMENDMENT 2026-12-07 (merge check r5, lead rulings 1 and 2): R1 NO BORROWING has
the one exception for a start change judged with the rule its date's own change
saw (TR-9, last paragraph); STALE REMOVAL shows a date again that is hidden only
because it was once separated (TR-11, last sentence). Check r6: the repeat of a
separate appointment that is not listed separates no date (TR-10).
