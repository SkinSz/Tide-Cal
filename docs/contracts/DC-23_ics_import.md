# TIDE DESIGN CONTRACT DC-23
# iCalendar (.ics) Import — Inbound Interoperability Semantics
Status: APPROVED by project owner (2026-09-08, implementation gate
        instruction). D1–D5 approved as amended below; implementation
        authorized subject to the §1.1 atomicity wording.
        Amendment A (moving a calendar between apps): APPROVED by project
        owner (2026-12-16), implementation authorized. See Appendix A at
        the end; it replaces the sections it names.

Depends on: DC-18 (.ics export — the inverse boundary, mapping table reuse);
            Spec v0.3 §6 (Calendar Domain), §26 (External Calendar Formats);
            DC-01 (change records); DC-07 (SQLite schema v7);
            DC-12 (recurrence, RRULE subset, occurrence overrides)
Unblocks: implementation of .ics import (menu entry "Import .ics…",
          placeholder already in the burger menu)
Out of scope: CalDAV (skipped by owner, 2026-08-25); .ics re-export of
              imported data (already covered by DC-18); recurring-event
              EXPANSION into individual events (import preserves series
              structure, §5.4); visual design of the import surface

==================================================
1. PURPOSE AND PRINCIPLE
==================================================

Defines the semantics of importing iCalendar (.ics, RFC 5545) files into
Tide. Import is the WRITE-side counterpart of DC-18's read-only export.

Binding principle (mirrors Spec §26, inverse direction): the file format
MUST NOT dictate the SQLite schema, revision model, vector clocks, or sync
protocol. Import is a CONTROLLED INGEST at the interoperability boundary:

    .ics bytes -> Parser (pure function) -> ImportPlan (pure data)
               -> Applier (domain core T1 writes, DC-01 change records)

The parser and planner are PURE functions (no fs, no DB, no callbacks, no
global mutable state, no Tauri dependency, deterministic). The applier is
the ONLY component that writes, and it writes exclusively through the
existing domain core (EventCore methods — no raw SQL) so every imported
entity lands atomically with its DC-01 change record and device-clock
advance — imported events are indistinguishable from locally-created ones
to sync peers.

1.1 Atomicity (binding wording, owner-corrected 2026-09-08):

    Plan-then-apply: the complete import plan is parsed and validated
    before mutation begins. During application, each entity is committed
    atomically through the domain core. If runtime/domain application of
    one entity fails, previously committed entities are not rolled back;
    the failure is reported and application continues.

    DC-23 therefore guarantees:
      - no mutation from an unvalidated/malformed plan
      - atomicity of each domain operation (one T1 per entity)
      - normal Tide change-record semantics
      - no raw-SQL partial entity writes
    It does NOT guarantee one giant database transaction covering the
    entire file. This is intentional.

1.2 Security posture: imported ICS is HOSTILE external input. The parser
    executes nothing, fetches nothing, touches no filesystem/network, and
    mutates no global state. Parsing is bounded (§10.2) so malformed or
    fuzzed input cannot cause uncontrolled resource use. The accepted
    grammar is exactly the §3.1 subset — widening it requires a contract
    change.

==================================================
2. IMPORT SURFACE AND TRIGGER
==================================================

2.1 Trigger: user-invoked only, via burger menu "Import .ics…" (the
    existing placeholder entry). No directory watching, no auto-import,
    no URL fetch in v1.

2.2 File selection: OS open dialog (tauri-plugin-dialog, already
    approved for DC-18). Single file per import run.

2.3 Destination: ALL events import into the shell-local calendar
    ("local") — v1 has exactly one calendar; DC-18 export already tags
    source calendars via X-TIDE-CALENDAR. A future multi-calendar Tide
    would revisit this (decision deferred, NOT fixed here).

2.4 Result surface: a completion report — counts of created / updated /
    skipped / failed entities, and the list of failed items with reasons
    (fail-visible, never silent). The report is shown in a message
    dialog and written to the app log.

==================================================
3. PARSING (normative)
==================================================

3.1 Parser scope: RFC 5545 core subset — VCALENDAR/VEVENT, DTSTART/
    DTEND (DATE and DATE-TIME, TZID params), SUMMARY, DESCRIPTION,
    UID, RRULE, RECURRENCE-ID, STATUS:CANCELLED, SEQUENCE, DTSTAMP.
    Out of parser scope (ignored, recorded in the report as skipped
    properties — never a parse failure): VTODO, VJOURNAL, VFREEBUSY,
    VALARM, ATTENDEE, ORGANIZER, EXDATE, RDATE, X- properties, unrecognized
    properties. Rationale: Tide's domain has no representation for them;
    ignoring-with-report is the honest projection.

3.2 Structural tolerance: parser MUST accept CRLF and bare-LF line
    endings on input (consumers in the wild emit both); folding per
    §3.1 must be unfolded before property parsing. A file that is not
    parseable AT ALL (no BEGIN:VEVENT found, malformed VCALENDAR) is a
    hard error with a precise reason — nothing is imported.

3.3 Duplicate UID inside ONE file: RFC 5545 violation. Parser keeps the
    FIRST occurrence, reports the duplicates as skipped (fail-visible).

3.4 Timezone handling: DTSTART;TZID=X resolves X against the IANA db
    (same rule as DC-18 §3.3): known zone -> stored as tz_id + wall +
    UTC columns (like any Tide event); unknown/absent zone -> UTC
    (Z form). VTIMEZONE blocks in the file are NOT parsed for rule data
    (we trust the IANA db; a file's embedded rules are advisory only) —
    a TZID that is not in our db falls back to UTC regardless of any
    embedded VTIMEZONE.

    D3 APPROVED: a TZID unknown to Tide's IANA timezone database falls
    back to UTC. The fallback MUST be visible in the import report.
    Embedded VTIMEZONE rules are not authoritative and MUST NOT override
    Tide's IANA database.

3.5 All-day events: DTSTART;VALUE=DATE with EXCLUSIVE DTEND — convert
    to Tide's INCLUSIVE end_date by subtracting one day (inverse of the
    DC-18 §3.3 normative conversion; MUST be tested with the same
    boundary cases: single-day, multi-day, month/year/leap edges).

==================================================
4. UID MATCHING AND DEDUPE (normative — D1/D2 APPROVED 2026-09-08)
==================================================

The event UID is the matching key against existing Tide events (DC-18
§3.6 chose UID = event_id verbatim to enable exactly this). Identity
resolution happens in the PLANNER, explicitly and completely, before any
application:

  Case A — UID matches a live Tide event_id  -> UPDATE through the normal
           domain update path (EventCore.updateEvent; D1 APPROVED). No
           duplicate, no silent skip, no validation bypass, normal change
           records.
  Case B — UID is a valid canonical Tide event_id (evt-<uuid>) with no
           matching event -> CREATE with that id.
  Case C — foreign UID (not canonical Tide shape), no matching event ->
           CREATE with a FRESH generated Tide event_id. The foreign UID
           is NOT persisted in Tide state in v1 (D2 APPROVED with
           explicit limitation): event_id stays canonical evt-<uuid> —
           external formats MUST NOT dictate Tide's identity/schema
           model. CONSEQUENCE (intentional, documented): repeated import
           of the same foreign-origin file creates duplicates.
           Future foreign-identity support is a SEPARATE mapping
           contract (provider/source + foreign_uid -> Tide event_id);
           it must NEVER widen or replace the canonical event_id, and no
           such schema change may be smuggled into DC-23.
  Case D — UID matches a tombstoned event / deleted series -> SKIP with
           report (never resurrect a tombstone from a file — that would
           fight DC-06 compaction and DC-12 §4.2 D7 series domination
           semantics).

  DC-18 round-trip identity remains intact: Tide event_id -> export ->
  UID -> import -> Case A -> UPDATE. D2 concerns only files from foreign
  systems whose UID is not a Tide id.

RATIONALE for update-not-duplicate (D1): re-importing an exported file
after a round-trip through another calendar application is the primary
use case; duplicate-on-match would silently duplicate the user's whole
calendar. The update path reuses existing domain validation (same rules
as update_event).

4.5 Series (VEVENT with RRULE):
    - UID not in DB -> create base event + series row with the rule
      VERBATIM through createEvent's recurrenceRule path (which runs the
      DC-12 §2.1 validator). A rule using keys outside our subset
      (BYMONTHDAY, WKST, FREQ=SECONDLY/MINUTELY/HOURLY, …) FAILS
      VALIDATION: the event imports as a NON-recurring single event on
      its DTSTART (lossy-but-visible: the report states "recurrence
      simplified"), never a silent rewrite of the rule, never a silent
      drop, and the DC-12 validator is NOT weakened (D4 APPROVED).
    - UID exists as a series base -> update rule via updateSeriesRule
      (its own conflict entity per DC-12 §3), update base fields via
      updateEvent.
  4.6 RECURRENCE-ID override VEVENTs: apply through updateOccurrence —
      cancelled (STATUS:CANCELLED) -> cancelled: true; otherwise apply
      title/start/end as the override. The override's effective times
      are resolved in the BASE event's tz (matches DC-18 export
      behavior). Overrides referencing a series that was skipped/failed
      are skipped with reason.
  4.7 Ordering: series bases BEFORE their overrides regardless of file
      order (two-pass plan: bases first, overrides second).

==================================================
5. WRITE PATH AND ATOMICITY
==================================================

5.1 Plan-then-apply (§1.1 binding wording): the complete import plan is
    parsed and validated BEFORE mutation begins; the applier then
    executes it entity-by-entity through the domain core (each entity
    its own T1, exactly like interactive edits).

5.2 Partial failure: if runtime/domain application of one entity fails,
    previously committed entities are NOT rolled back; the failure is
    reported and application continues. The final report is the truth
    surface. DC-23 does NOT guarantee one giant transaction covering the
    entire file — intentional (§1.1).

5.3 Limits (AMENDMENT 2026-11-29, batch B, owner approved): every entity is
    created through the domain core, which refuses a change that breaks a
    DC-01 3.5 limit (notes 5,000 characters, title 500, calendar name 200,
    repeat pattern 1,000, whole record 128 KiB (confirmed by the owner
    2026-12-03 after measurement, design B test 25)). A limit refusal is reported
    PER EVENT as that failed event's reason, with the sentence of the
    domain core (for example "The notes are too long: 6,210 characters,
    the most Tide can keep and share is 5,000. Shorten them and save
    again. Nothing was saved."); the failed event is neither partially
    created nor skipped silently, and the other events are imported
    (§5.2). Text is never cut to fit.

5.3 No file is ever modified by the importer. Read-only on the source.

5.4 No expansion: a series imports as ONE base + rule + overrides.
    Generating concrete occurrences remains the render-time job it
    already is (DC-12).

5.5 Reminders: VALARM is ignored (DC-18 §3.5 symmetry — reminders are a
    domain entity, not a file-format concern).

==================================================
6. IMPLEMENTATION BOUNDARY
==================================================

- Parser/planner: src/interop/ics_import.ts (new; mirrors DC-18 §5
  naming). Pure functions: parseIcs(text: string): ParseResult and
  planImport(parsed, existing): ImportPlan. No fs, no DB.
- Applier: applyImportPlan(core: EventCore, plan: ImportPlan):
  ImportReport — lives in the SAME module but is the only DB-touching
  part; it calls EventCore methods only (no raw SQL), guaranteeing
  change records / vector clocks / validation ride the existing paths.
- Sidecar op: import_ics { ics_text } -> ImportReport. The file read
  happens in the shell (Tauri command reads the chosen file, passes the
  TEXT to the sidecar — the sidecar stays fs-free; DC-18 pattern).
- Tauri command: import_ics(source_path) -> report JSON (reads file,
  calls sidecar, returns report). Not in sync_op ALLOWED (own typed
  command, DC-18 §5 pattern).
- Frontend: burger-menu "Import .ics…" entry enabled; open dialog
  (plugin-dialog, approved); result report in a message dialog.
- Dependency policy: ZERO new runtime dependencies — hand-rolled parser
  for the §3.1 subset (the format subset we ACCEPT is fixed and small;
  a full RFC 5545 parser is out of scope per §3.1).

==================================================
7. TESTING REQUIREMENTS (normative, block merge)
==================================================

Headless unit tests over parser/planner (no fs, no DB):
  T1  all-day EXCLUSIVE DTEND -> INCLUSIVE end_date (round-trip of
      DC-18 T1; single-day, multi-day, month/year/leap boundaries)
  T2  TZID known -> tz_id + wall + UTC columns; unknown TZID -> UTC
      fallback (D3)
  T3  RRULE inside our subset -> verbatim rule planned; outside subset
      -> recurrence-simplified plan + report entry (D4)
  T4  RECURRENCE-ID override: modified + cancelled forms planned
      correctly, including overrides-before-bases file order (§4.7)
  T5  TEXT unescaping: backslash, semicolon, comma, \n (inverse of
      DC-18 T5)
  T6  unfolding of folded lines (multi-byte UTF-8 boundary) + bare-LF
      tolerance (§3.2)
  T7  non-VEVENT components (VTODO etc.) ignored with report entry;
      no VEVENTs at all -> hard error (§3.2)
  T8  duplicate UIDs in one file -> first wins, rest skipped (§3.3)
  T9  malformed property lines -> skip-with-report, never crash
  T10 plan determinism: same input -> identical plan (pure function)

Integration tests (real EventCore, temp DB):
  I1  import into empty DB -> events/series/overrides created through
      createLocalChange (change records exist, entity_versions advance)
  I2  re-import same file (D2b consequence): DUPLICATES — asserted
      explicitly as the documented v1 limitation
  I3  import after export (round-trip): export a seeded DB, import the
      bytes into a fresh DB -> same events/series/overrides (modulo
      D2 ids)
  I4  tombstone match -> skip-with-report (§4.3)
  I5  domain-validation failure mid-apply -> partial apply + failed
      entry in report (§5.2)

Manual acceptance (owner): export live DB, import into Google Calendar,
re-export from Google, import that file into Tide — events, all-day
conversions, and a recurring series with one modified + one cancelled
occurrence land correctly. (Mirrors DC-18's gate in the inverse
direction.)

==================================================
8. OWNER DECISIONS — ALL APPROVED (2026-09-08)
==================================================

  D1  APPROVED: UID match -> UPDATE through the normal domain update
      path (not skip/duplicate). §4 Case A.
  D2  APPROVED: foreign UID -> fresh Tide event_id, NO foreign-UID
      persistence in v1; re-import of the same foreign file duplicates
      (documented limitation). Tide's canonical event_id remains
      unchanged and is not widened to arbitrary external UIDs; future
      external-identity mapping is separate contract work and MUST NOT
      replace or weaken Tide's canonical identity model. §4 Case C.
  D3  APPROVED: unknown TZID -> UTC fallback, report-visible; embedded
      VTIMEZONE rules not authoritative. §3.4.
  D4  APPROVED: unsupported RRULE -> non-recurring single event +
      visible report entry (lossy-but-visible); no validator weakening,
      no partial recurrence interpretation. §4.5.
  D5  APPROVED: destination = `local` calendar; no calendar-routing
      heuristics. §2.3.

==================================================
9. NON-GOALS / FUTURE CONTRACTS
==================================================

- Multi-calendar import routing (needs multi-calendar Tide first)
- Foreign-UID persistence (D2a) — its own schema-domain line
- VALARM -> reminders mapping (same DC-19-candidate as DC-18 §3.5)
- Directory watching / auto-import / URL fetch
- CalDAV (skipped by owner, 2026-08-25)

==================================================
10. ACCEPTANCE
==================================================

APPROVED 2026-09-08 (owner implementation-gate instruction): §3 parsing
scope, §4 dedupe semantics (D1–D2), §3.4/D3 timezone fallback, §4.5/D4
recurrence-simplification rule, §1.1/§5 corrected atomicity semantics,
and the zero-dependency parser stance (§6). Implementation authorized.

==================================================
APPENDIX A — AMENDMENT 2026-12-15: MOVING A CALENDAR BETWEEN APPS
==================================================
Status: APPROVED by project owner (2026-12-16).

Replaces: 3.1 (VALARM, EXDATE, LOCATION and DURATION are read),
3.4/D3 (floating times, Windows zone names), 4 Case C/D2 (fresh id), 4.5/D4
(only as far as A.6), 5.5 (VALARM ignored), 9 (VALARM and foreign-UID lines).
Unchanged: 1 (plan then apply, hostile input), 2, 3.2, 3.3, 3.5, 5.1-5.4, 6.
Counterpart for export: DC-18 Appendix A.

A.1 PURPOSE
    A person can move their appointments from another calendar app into Tide,
    or from Tide into another app, with one file, and can import a newer
    copy of the same file later without duplicates. What Tide cannot
    represent is named in the report; nothing is lost silently.
    Not a goal: continuous sync with another app, CalDAV, several files in
    one run, archives (.zip), inviting people.

A.2 IDENTITY OF A FOREIGN APPOINTMENT (replaces D2)
    A.2.1 For a UID that is not a canonical Tide id, the event_id is DERIVED:
          take SHA-256 of the UTF-8 text `tide-ics-v1|<UID>` (UID trimmed,
          case kept), use its first 16 bytes as a UUID with the version
          nibble set to 8 and the RFC 9562 variant bits, and write it
          lowercase as evt-<uuid>.
    A.2.2 The id keeps the canonical shape. No table, no column, no sync
          message and no stored foreign UID is added. The file format still
          dictates nothing in the schema.
    A.2.3 Cases A to D of section 4 are then decided on the RESOLVED id:
          live -> update; absent -> create with that id; deleted -> skip and
          report. The same resolved id is used for the appointment, its
          repeat rule (DC-12 derived series id), its changed or removed
          dates and its reminder.
    A.2.4 Two devices that import the same file before they sync hold the
          same entities. Equal content raises no conflict; different content
          is an ordinary conflict (DC-03, DC-12). That includes a delete on
          one device and an import on the other that did not know of it: the
          same open entries on both (one per field, as for every conflict);
          while they are open each device may show its own side. ONE answer,
          keep or delete, settles all of them, and then both are equal.
          This clause is about devices in the same zone. In different zones
          the same series can differ (A.7.5) and raise ordinary conflicts.
    A.2.6 A UID that is the id of an appointment Tide already knows, live or
          deleted, in any id form (for example a date that became its own
          appointment, DC-12 R1), names that appointment. A.2.1 applies to
          every other non-canonical UID.
    A.2.7 "Deleted" follows the causal order of the changes (DC-01, DC-03),
          never the time of day of a device. While the question "deleted or
          kept" is open for an appointment, an import leaves it alone and
          reports it as left out; only the user answers it.
    A.2.5 Accepted limits: foreign appointments imported before this
          amendment have random ids, so importing their file again creates
          one more copy. Two apps that use the same UID for different
          appointments are treated as one appointment (a UID is globally
          unique by RFC 5545).

A.3 IMPORTING AGAIN
    A.3.1 The file wins for what it carries: title, notes, time, repeat rule,
          changed and removed dates, reminder.
    A.3.2 What the file does not carry stays: an appointment missing in the
          file, a reminder when the file has none, a date removed or changed
          in Tide that the file does not mention. An import never deletes an
          appointment or a reminder and never brings back a deleted one.
    A.3.3 An appointment that is already equal writes NO change record and is
          counted as "unchanged".
    A.3.6 Tide has a series and the newer file has no repeat rule for it, or
          one Tide does not support: the repeat in Tide stays, the other
          fields are taken over, and it is reported as "repeat-kept" with a
          sentence that says so.
    A.3.7 A newer file moves the days of a series or ends it early, and a date
          changed in Tide or by an earlier file no longer fits: it becomes
          its own appointment (DC-12 R1) and is reported as "kept-date", so
          the user can check for a double. If the file itself carries an
          appointment or changed date with the same start, end and title, the
          old one is cancelled first and nothing is shown twice.
    A.3.5 An appointment marked STATUS:CANCELLED as a whole is not imported
          and is reported ("cancelled"). If Tide has it already, it stays.
    A.3.4 A single appointment in Tide whose file copy repeats is made to
          repeat (DC-12 make_series) instead of being skipped.

A.4 REMINDERS
    A.4.1 A VALARM inside a VEVENT is read when its ACTION is DISPLAY or
          AUDIO. EMAIL and other actions are reported and not imported;
          ACTION:NONE is ignored without a report line.
    A.4.2 Timed appointment: the trigger becomes minutes_before. TRIGGER
          relative to the start is used directly; RELATED=END and an
          absolute UTC trigger are converted when the appointment does not
          repeat. Seconds round so that the reminder comes earlier, never
          later (90 seconds before = 2 minutes before). Accepted range:
          0 minutes to 366 days before the start.
    A.4.3 Whole-day appointment: accepted when the trigger falls on the day
          before the first day (more than 0 and at most 24 hours before its
          00:00). It becomes at_time on the day before (DC-22 C.3), so -PT4H
          is 20:00.
    A.4.4 Every other trigger (after the start, the same day for a whole-day
          appointment, earlier than the range) is reported, not imported and
          never moved to another time.
    A.4.5 Several usable reminders: the one closest to the start is kept; the
          others are named in the report.
    A.4.6 A reminder applies to the whole series (DC-22). A changed date
          whose reminder differs from its series is reported.
    A.4.7 X-TIDE-REMINDER-OFF (DC-18 A.3) restores a switched-off reminder.
          It is used only when the VEVENT holds no usable VALARM.
    A.4.8 The reminder is written through EventCore. When the appointment has
          no reminder yet, its member id is derived from the event_id, so two
          devices importing the same file do not create two reminders.
    A.4.9 An import causes no notification for a reminder moment that has
          already passed (DC-22 C.6, C.13).
    A.4.10 The editor shows an imported value outside its list (for example 2
          hours) as its own entry, and saving without touching it keeps it.

A.5 DATES REMOVED FROM A SERIES
    Each EXDATE of a repeating appointment becomes a cancelled occurrence
    (updateOccurrence). Lists of values and repeated EXDATE lines are read.
    EXDATE and RECURRENCE-ID values in UTC, in another zone or as a DATE are
    converted to the wall-clock key of the series (DC-12 2.3). A value
    without a zone takes the zone of the DTSTART of its series (UTC when that
    ends in Z); only when the DTSTART has no zone either is it local time.
    A value that matches no date of the series is reported and writes nothing.

    CHANGED DATES
    a) The new start and end of a changed date are stored as full wall clocks
       `YYYY-MM-DDTHH:MM` (the form of DC-07 and DC-12, and the one the window
       writes), never as a time alone. The date may be on another day and may
       end on a later day than it starts. Start and end are always written
       together, also for whole-day dates, whose own length is kept. What counts is what the calendar
       and the reminders show.
    b) Newer file: a changed date in the file wins over the stored one, also
       when it moves again or returns to its normal time or title. A date
       that is removed in Tide and changed in the file stays removed and is
       reported.
    c) What a changed date cannot hold in Tide (own notes or place different
       from the series, a switch between whole-day and timed) is reported as "changed-date" with its title; the
       rest of the date is imported. A switch between whole-day and timed
       leaves the date as the series has it.
    d) A changed date without a series in the file or in Tide (an invitation
       to one date only), or of a series whose rule Tide does not support, is
       imported as a single appointment with its own values and reminder. Its
       event_id is derived as in A.2.1 from `<UID>|<key>`, the key being the
       UTC instant `YYYYMMDDTHHMMSSZ` or the DATE of the RECURRENCE-ID. If it
       is the first date of an unsupported series, its values go to the one
       appointment of that series instead. A removed date without a series
       writes nothing.
    e) When the file moves the time of day of a series, dates changed or
       removed only in Tide keep their change on the same day (A.3.2): the
       old key is cancelled before the start changes and the values are
       written to the new key, so the date is shown once (DC-12 R1).
       Accepted limit: if a later file moves the series BACK to a time it
       had before, such a date is shown twice (once as its own appointment,
       DC-12 2.4). Nothing is lost; the extra one can be deleted.

A.6 REPEAT RULES WRITTEN DIFFERENTLY (narrows D4)
    Before validation the planner removes a part ONLY when the rule selects
    exactly the same dates without it:
      - WKST=MO always (the RFC default); any other WKST when INTERVAL is 1
        or absent, or FREQ is not WEEKLY; in a WEEKLY rule with a larger
        INTERVAL when every BYDAY day falls into the same week, seen from
        the start, with either week start (calendars set to Sunday write
        WKST=SU into an ordinary "every 2 weeks on Tuesday");
      - BYMONTHDAY equal to the start's day: in a MONTHLY rule, and in a
        YEARLY rule together with BYMONTH equal to the start's month, when
        BYDAY is absent;
      - BYMONTH equal to the start's month in a YEARLY rule without BYDAY.
    The stored-rule validator is not widened. Any other unsupported rule,
    for example "first Tuesday of the month", is still imported as ONE
    single appointment, and the report names it by title and says that it no
    longer repeats.

A.7 TIMES
    A.7.1 A Windows zone name (for example "W. Europe Standard Time") is
          translated with a fixed table from Unicode CLDR kept in the source.
          A zone that is still unknown falls back to UTC and is reported.
    A.7.2 A time without a zone and without Z is a local time of this device
          (RFC 5545 form 1), not UTC.
    A.7.3 DURATION is used when DTEND is absent.

    A.7.5 A repeating appointment from another zone. Tide stores a timed
          appointment in the zone of the device (every device its own; the
          zone is not part of the synchronised data). The importer therefore
          translates the series (a rule A.6 does not accept is not
          translated but reported as A.6 says):
          a) BYDAY days move by the same number of days (-1, 0, +1) by which
             the start's date moves. The moved rule must select the same
             dates (each moved by that number of days) as the original over
             the next ten years from the start. If it does not (for example
             the first Monday of a month, or the 31st moving to the 1st), it
             is reported as "repeat" and imported as a single appointment. UNTIL is an instant
             and must keep the same last date of the series. This holds in
             the same zone too: Tide stores the LOCAL last date.
          b) EXDATE and RECURRENCE-ID are matched in the zone of the FILE and
             written to the key of the SAME date of the series in Tide, also
             in weeks in which the two zones are an hour further apart,
             and for dates any number of years after the start.
          c) Where the zones change their clocks on different days, some
             dates are an hour off in Tide. If any date within the next two
             years from the start is, the appointment is reported under
             "hour-off" with its title and a sentence of its own. The
             series is still imported.
          d) The same zone, or two zones that never differ, changes nothing
             and reports nothing.

A.8 PLACE
    Tide has no field for a place. A LOCATION is written as the first line
    of the description (the notes field the user sees when the appointment is
    opened): `Location: <text>`, followed by the original notes. Line
    breaks in the place become ", ", so it is always one line. When
    the notes would pass their limit (DC-01 3.5) the place is left out and
    reported; the notes are never cut. When the file has a place but no
    notes, the notes in Tide stay (A.3.2): only the line `Location: ...` at
    their beginning is replaced or added.

A.9 REPORT
    A.9.1 Everything the PARSER ignored reaches the report. (Found
          2026-12-15: these entries are collected and then dropped, so a lost
          EXDATE, VALARM, LOCATION or zone is not shown. This breaks 3.1 and
          3.4 of the approved text.) Housekeeping properties without
          appointment content (CREATED, LAST-MODIFIED, TRANSP, CLASS,
          PRIORITY, STATUS other than CANCELLED, any X- property) appear in
          `notices` only and not in the window. Every other ignored property
          is a loss: RDATE counts as "extra-date", an unknown one as "other".
    A.9.2 The window shows in plain words: new, updated, unchanged, deleted
          earlier and left out, failed; the number of reminders taken over;
          then what could not be taken over, grouped by kind, each with the
          titles of the appointments (at most 5 per kind, then "and N
          more"). A failed appointment is listed with its reason. No UID and no internal term is shown.
          An appointment that fails counts once, with one reason in plain
          words. An appointment left out is named with its title and reason.
          The line about fresh ids and duplicates is removed.
    A.9.3 Attendees, organizer, attachments, categories and links are not
          imported; one grouped line each, with a count.

    A.9.6 Texts from the file are shown on one line and cut at 80 characters.
    A.9.7 An additional single date (RDATE) is reported as "extra-date". A
          first date that does not fit its own rule is reported as
          "first-date", because Tide shows only dates of the rule.
    A.9.4 A file that ends inside an appointment or a time zone block, or
          has one that is not closed, is reported as damaged.
    A.9.5 A whole-day appointment whose DTEND equals its DTSTART is one day
          long.

A.10 TESTS (block merge)
    M1  the same foreign file twice: no duplicate, second run writes 0
        change records
    M2  a newer file: changed, added and missing appointments behave as A.3
    M3  deleted in Tide, imported again: stays deleted, is reported
    M4  REAL TRANSPORT: two devices import the same file before their first
        sync -> one set of appointments, series and reminders, no conflict;
        with one edited copy -> one ordinary conflict, equal on both
    M5  REAL TRANSPORT: deleted on one device, imported on the other before
        they sync -> both devices end equal
    M6  every reminder form of A.4, several reminders, switched-off reminder
    M7  Tide -> file -> empty Tide: appointments, series, changed and removed
        dates and reminders equal, also for whole-day appointments
    M8  import of 500 past appointments with reminders: 0 notifications
    M9  EXDATE: UTC, zone and DATE forms, lists, no match
    M10 each simplification of A.6 gives the same dates as an independent
        RFC 5545 reference over at least 10 years, including day 29 to 31
        and 29 February; rules that must NOT be simplified stay single
    M11 Windows zones, floating time, DURATION
    M12 every parser skip is in the report
    M13 hostile input: oversized triggers, 10,000 alarms or EXDATEs in one
        VEVENT, malformed durations: bounded time, no crash; extreme
        INTERVAL values in every FREQ, alone and with EXDATE or another zone;
        thousands of series with EXDATE: cost grows with the file size
    M14 M2, M7 and M9 compare what the calendar SHOWS (the expansion the
        window uses), with dates changed in the form the window writes
    The author of the M4, M5 and M10 tests is not the author of the code.
    Manual acceptance (owner): one real export from another app into Tide
    and one Tide export into that app.

A.11 DECISIONS
    Decided by the owner 2026-12-15: standard VALARM plus a private field
    where it helps; closest reminder wins (A.4.5); the file wins, no reminder
    in the file keeps Tide's (A.3); derived id (A.2).
    Approved by the owner 2026-12-16: the whole appendix, with the place
    visible in the description of the opened appointment (A.8).

AMENDMENT 2026-12-25 (Android; not built yet, WP 9): On Android the file
comes from the system file picker or from "open with / share to Tide" as
a content address. The shell reads it as text (at most 8 MiB, as
import_ics) and passes it to the unchanged core operation. A file that
arrives from outside the app is imported only after the user confirms
(DC-29 §4.16b); its content is untrusted input as always (§3).
