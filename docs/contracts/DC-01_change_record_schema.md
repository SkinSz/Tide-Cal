# TIDE DESIGN CONTRACT DC-01
# Field-Level Change Record Schema
Status: APPROVED by project owner (2026-08-25)
AMENDED 2026-12-06 (batch B, design r5.3, owner approved): 3.5 f (repair of an
        over-limit stored value).
Depends on: Architecture Spec v0.3 §6, §8, §9, §13, §14
Unblocks: DC-02 (vector clocks), conflict detection, sync protocol

==================================================
1. PURPOSE
==================================================

Defines the exact structure of a Change Record — the unit that devices
exchange during synchronization (Spec frozen decision [03], [16], [22]).

A change record describes ONE logical modification to ONE field or
collection member of ONE entity. It never describes a whole entity blob,
and never contains database-file data.

==================================================
2. CHANGE RECORD FIELDS
==================================================

change_id          string   Globally unique ID of this change.
                            Format: "<device_id>:<local_seq>"
                            (device_id + colon + monotonically increasing
                            integer). Deterministic, unique, sortable.

device_id          string   Cryptographic device identity (DC-05) of the
                            device that PRODUCED the change. Never derived
                            from IP/hostname/MAC (Spec [11]).

local_seq          integer  Producer's monotonically increasing sequence
                            number. Gap-free per device. Never reused.

entity_id          string   Stable identifier of the affected calendar
                            entity (event, calendar, series, override).
                            UUIDv4, generated once at entity creation,
                            stable across all devices forever.

entity_type        enum     One of:
                              "calendar"
                              "event"
                              "series"            (recurrence base)
                              "occurrence_override"
                              "reminder"          (collection member)
                              "tombstone-marker"  (see section 6)

field_path         string   Logical field modified. Dot notation.
                            Examples:
                              "title"
                              "description"
                              "start"
                              "end"
                              "all_day"
                              "timezone"
                              "recurrence_rule"
                              "reminders.<member_id>"   (collection member)

operation          enum     "set"      — create or overwrite scalar field
                              "remove"   — delete scalar field / member
                              "member_add"    — add collection member
                              "member_update" — modify collection member
                              "member_remove" — remove collection member

payload            object   The changed data. Structure depends on
                            operation:
                              set:           { "value": <json> }
                              remove:        {} (empty)
                              member_add:    { "member_id": ..., "value": ... }
                              member_update: { "member_id": ..., "value": ... }
                              member_remove: { "member_id": ... }

hlc_timestamp      integer  Hybrid Logical Clock timestamp (millisecond UTC
                            + logical counter). Ordering aid ONLY.
                            NEVER used to decide conflict winners.

causality_clock    object   Vector clock of the producing device AT THE
                            MOMENT the change was created:
                              { "<device_id>": <seq>, ... }
                            This is what makes concurrency detection
                            possible (formalized in DC-02).

schema_version     integer  Wire/schema version of this record. Starts 1.

==================================================
3. IDENTIFIER RULES
==================================================

3.1  occurrence overrides are identified by composite identity:
       entity_id = <series_uuid>
       field_path includes recurrence_id: e.g.
         "overrides.<recurrence_id>.start"
     This satisfies Spec §8 (series_id + recurrence_id) while keeping
     every override its own conflict entity ([24]).

3.2  Collection members (e.g., reminders) MUST carry an explicit stable
     member_id chosen at creation time (UUIDv4). Position/index is never
     used as identity ([23]).

3.3  change_ids are never regenerated. A retransmitted change carries the
     same change_id; receivers deduplicate on change_id (Spec §14).

3.5  Limits and formats (AMENDMENT 2026-11-29, batch B, owner approved).
     The record limit below is confirmed by the owner 2026-12-03 after
     measurement (design B test 25).
     a) Identifier format: device_id and EVERY key of causality_clock
        (and the device_id of a stub, DC-08 C.9) have the format
        d-<64 lowercase hex> (^d-[0-9a-f]{64}$; DC-05 2.2). A record
        whose device_id or clock key does not have this format is
        invalid (DC-08 C.9; DC-16 2.1).
     b) Field limits, counted in UTF-16 code units: event title 500;
        event notes (description) 5,000 (owner decision 2026-11-29);
        occurrence title 500; calendar title 200; colour 64; recurrence
        rule 1,000; entity_id, member_id, recurrence_id 128;
        field_path 256; tz_id 64; wall-clock and date strings 32;
        nesting depth of payload values at most 8. A record with a
        field over its limit is invalid ("field_too_long"). Nesting is
        checked first, before any size is measured, and anywhere in the
        record (the record itself is one level, so no part of it may be
        deeper than 9).
     c) No limit applies to the number of entries of causality_clock
        (one entry per device identity ever seen). The size of one whole
        record is limited instead: MAX_RECORD_BYTES = 131,072 (128 KiB
        of wire JSON; confirmed by the owner 2026-12-03 after measurement,
        design B test 25). A record over it is never stored whole; it is replaced
        by a stub (DC-08 C.9).
     d) recordBytes(record) is normative: the UTF-8 length of the
        compact JSON text of the record (RFC 8259, no whitespace between
        tokens; minimal string escapes: '"', '\', and the controls
        U+0000-U+001F as \b \f \n \r \t or \u00XX; no escaping of any
        other character; lone surrogates as \udXXX; numbers as
        JavaScript prints them). The result is independent of member
        order. Every implementation (including a future Android peer)
        MUST compute the same number.
     e) A device refuses its OWN save that would break a limit: nothing
        is written, no number is used, no clock advance. A limit refusal
        of a received record is DC-04 4.3b / DC-08 C.9.
     f) REPAIR OF AN OVER-LIMIT STORED VALUE (AMENDMENT 2026-12-06, batch
        B, design r5.3; owner decisions 2026-12-06: the old Sync errors
        entry closes by itself (DC-08 D.7); nothing is written
        automatically and no hint is shown, one plain Save repairs).
        Definitions. A stored change is VALID iff it would pass the
        receive validation today: the format checks of this contract
        followed by the limit checks of 3.5 a-d (DC-08 C.9), applied to
        the stored record with its ids and clock. A WHOLE-APPOINTMENT
        RECORD is a change with entity_type "event", field_path "event",
        operation "set" and the full event value {title, description,
        startMs, endMs, allDay} (the creating form). A SERIES CREATING
        FORM is a change with entity_type "series", field_path
        "recurrence_rule", operation "set" and payload {value,
        base_event_id}.
        f1) REPAIR PENDING. An appointment X has a repair pending iff
            (1) at least one stored change of X (entity_type "event",
            field_path "title", "description", "schedule" or "event",
            operation "set") is not valid because of 3.5 b, and (2) no
            stored VALID whole-appointment record of X has a causality
            clock that covers that change. The series of the base
            appointment has a RULE repair pending iff a stored
            recurrence_rule set of that series is not valid and no
            stored valid series creating form has a clock that covers
            it. Pending is computed from the stored history ONLY, never
            from the current row: the row can be short while the repair
            is still pending. Once a valid covering record is stored on
            a device (written there or received) the repair is no
            longer pending there and later saves are ordinary
            field-group records again.
        f2) WHEN THE WHOLE-APPOINTMENT RECORD IS WRITTEN. On a save of X
            (the edit dialog, an ICS re-import that updates X, or a
            series base save) the device writes ONE whole-appointment
            record INSTEAD of one record per changed field group iff ALL
            hold: (a) the repair is pending; (b) the record built from
            the values the save leaves passes the limit checks of 3.5
            (otherwise nothing changes from 3.5 e: field groups as
            before, an over-limit group is refused, nothing is
            written); (c) something changed OR the repair is pending (a
            plain Save with nothing typed writes the record alone; with
            nothing changed and no pending repair nothing is written);
            (d) no stored delete of the appointment is outstanding (that
            save is the restore bundle, which already contains a
            whole-appointment record); (e) none of title, notes and time
            of X has an open conflict at that moment (otherwise the save
            goes out as field groups and the repair stays pending: the
            record would answer the open question silently, DC-03
            [A1]-2.1, DC-01 4.4); (f) X is not a separate appointment
            (id prefix "evt-sep-"). The record is built in memory
            without clock or ids for the limit test (size test of the
            record without clock plus the field limits); the real size
            test happens when it is written (3.5 e applies).
        f3) AFTER A QUESTION IS SETTLED. When an answer to a question on
            title, notes or time (the resolution record is written as
            before) or an ordinary edit settles the last open question
            on title, notes or time, and the repair is pending, none of
            the three fields is open any more and the record built from
            the values the rows now show passes 3.5, the device writes
            the whole-appointment record in the same transaction, after
            the resolution or the field groups, so that it covers them.
            If a question on another of the three fields is still open,
            nothing extra is written and the repair stays pending until
            the last is answered. A winner that carries over-limit text
            is refused as a limit refusal (3.5 e); the user shortens
            first.
        f4) CONTENT AND ORDER WITH A TIME CHANGE. The record carries the
            start and end of the STORED row, never a time changed in the
            same save. A changed time is written as its own schedule
            record (field_path "schedule", operation "set") right after
            it in the same transaction, so that it covers the
            whole-appointment record. The whole-appointment record never
            carries a "follow" marker; a series pattern change of the
            same save keeps its marker (design Q1a, when built) and the
            whole-appointment record and the plain schedule record below
            are not pattern changes (not numbered, not marked).
        f5) REPAIR PENDING TOGETHER WITH A REPEAT-PATTERN CHANGE. When a
            repair of X is pending and one save writes any pattern
            change (repeat rule, or start/schedule of the base), the
            device writes FIRST, in this order of preference: (i) the
            whole-appointment record, if f2 b, d and e hold; (ii) else,
            if the save itself writes a start change, nothing extra
            (that start change is the valid start); (iii) else a plain
            schedule record with the stored time, ONLY IF the time
            field has no open question; (iv) else nothing. Only then
            the pattern change(s) follow, each covering the first
            record. In case (iv) (open time question, rule-only save)
            the pattern change has no valid start in its causal past and
            decides nothing (DC-12 R1); the "follow" choice is lost for
            that save; the user can repeat the save after answering
            (accepted residual). Rule repair: when a RULE repair is
            pending and the new rule fits 3.5 b, the save writes the
            series creating form (value and base_event_id) instead of
            the plain rule edit; for a start-only pattern save the
            series creating form is written first and MUST carry a
            fitting rule (if the new rule does not fit, nothing is
            written and the start change decides nothing); when the
            creating form is itself the save's rule pattern change it
            carries the marker of that change.
            WAITS FOR Q1A (not built yet): everything in f5 that
            concerns a "follow" marker or the "follow" choice, that is
            (1) the sentence "the 'follow' choice is lost for that save"
            in case (iv), (2) "decides nothing (DC-12 R1)" for a pattern
            change without a valid start, and (3) the creating form
            that carries the marker of the save's rule pattern change.
            NOT BUILT YET (no contract question, only not written): (a)
            a repeat-rule save by itself (updateSeriesRule) writes no
            whole-appointment record and no schedule record first
            (cases i-iv apply to a save of the appointment that also
            changes the pattern); (b) a start-only pattern save writes
            no series creating form first; (c) case (iii), the plain
            schedule record with the stored time.
            Built now: cases (i), (ii) and (iv) for a save of the
            appointment, "each covering the first record", and the
            rule repair in a save that changes the rule (series
            creating form with a fitting rule, nothing written when it
            does not fit).
            An open question on the repeat rule does not stop a creating
            form that carries a rule the user changed in this save (a
            typed value closes the question); when the save did not
            change the rule, the creating form is not written while
            that question is open.
        f6) NOTHING AUTOMATIC. A device never writes a whole-appointment
            record at start-up or at any time other than a user save or
            the settling in f3; it shows no hint about a pending repair.
            A device that has a pending repair because the long value
            was shortened BEFORE the update stays pending until the
            user opens the appointment and saves once (nothing needs to
            be typed). Until then devices that refused the long record
            lack the appointment (DC-04 4.3 f).
        f7) EFFECT ON RECEIVERS. A receiver applies the record as any
            creating form: it creates the appointment when the row is
            missing, and it is an ordinary candidate of conflicts on
            title, notes and time (DC-03 [A1]-2.1; a concurrent
            different edit of one of them opens the usual question for
            that field only; equal values are not a conflict). The
            record is never held for want of its target. Records already
            set aside under 3.5 b are never applied later, on any
            device. Everything that derives a separate appointment from
            stored changes (DC-12 R1) reads only VALID stored changes
            (this section, definitions), on every device whether or not
            it stored the invalid record.
        f8) CONVERGENCE CHANGE. A later change of any limit of 3.5 or of
            the receive validation changes which stored records are
            valid, and therefore what holders and refusers derive; it is
            a convergence change and requires a new sync protocol tag
            (DC-08).

==================================================
4. ORDERING AND IDEMPOTENCY RULES
==================================================

4.1  Changes from one device apply in local_seq order. local_seq is
     gap-free; a gap means changes are missing and must be fetched.

4.2  Applying the same change twice is a no-op (dedupe by change_id).

4.3  Applying changes out of order across devices must be safe: each
     change's causality_clock carries enough information to detect
     whether a causally-later change has already been applied. Formal
     rules live in DC-02.

4.4  hlc_timestamp breaks presentation ties only. It MUST NOT select a
     winner between concurrent writes ([21] — no silent LWW).
     AMENDMENT 2026-11-29 (batch B, owner approved): there is ONE
     exception. The runaway rule of DC-16 2.6 compares the hlc_timestamp
     of two numbers of one origin. It uses the hlc only for a
     non-negative span; a negative span (the origin's clock went
     backwards) is ignored. The hlc is monotone only within one run of a
     device, never across restarts or clock changes (the ticker starts
     at 0 in every process and follows the wall clock).

==================================================
5. WHAT A CHANGE RECORD IS NOT
==================================================

- Not a database row dump. Only the touched logical field.
- Not a command with side effects ("ring alarm"). Data only.
- Not trust-bearing. Records are untrusted until received over the
  authenticated transport (Spec §20).
- Not self-interpreting for UI. Conflict display is a separate contract.

==================================================
6. DELETIONS
==================================================

Deleting an event produces operation="remove" records for its fields /
a tombstone record per Spec §12. Tombstone record shape:

  entity_type: "tombstone-marker"
  field_path:  "entity"
  payload:     { "deleted_entity_type": ..., "deleted_at_hlc": ... }

Tombstone compaction timing is DC-06, not here.

==================================================
7. EXAMPLES
==================================================

Title change on phone:
{
  "change_id": "d-9f2c...:184",
  "device_id": "d-9f2c...",
  "local_seq": 184,
  "entity_id": "e-a1b2...",
  "entity_type": "event",
  "field_path": "title",
  "operation": "set",
  "payload": { "value": "Dentist" },
  "hlc_timestamp": 1724600000123,
  "causality_clock": { "d-9f2c...": 184, "d-desktop": 71 },
  "schema_version": 1
}

Add reminder to an event:
{ "...", "field_path": "reminders.r-88a1...", "operation": "member_add",
  "payload": { "member_id": "r-88a1...",
               "value": { "minutes_before": 30 } }, ... }

Cancel one occurrence of a recurring series:
{ "...", "entity_type": "occurrence_override",
  "field_path": "overrides.20260902T090000.cancelled",
  "operation": "set", "payload": { "value": true }, ... }

==================================================
8. TESTABLE REQUIREMENTS
==================================================

TR-1  change_id uniqueness: no two distinct changes share a change_id;
      identical change_id implies byte-identical record content.
TR-2  local_seq is gap-free per device under any edit workload.
TR-3  Serialization round-trips through JSON without loss.
TR-4  Duplicate application is idempotent (no double effect).
TR-5  Occurrence override records always carry both series identity and
      recurrence_id.
TR-6  Collection member operations always carry explicit member_id.
TR-7  No record ever contains IP/hostname/MAC-derived identity.

==================================================
9. OPEN ITEMS OWNED ELSEWHERE
==================================================

- Concurrency/comparison semantics of causality_clock -> DC-02
- Conflict detection using these records   -> DC-03
- Exact SQLite tables storing records      -> deferred decision #10
- Wire envelope/framing between devices    -> deferred decision #11

==================================================
AMENDMENT 2026-11-23 (B) (approved by project owner) - REMINDER MEMBER VALUE GAINS at_time (TD-081). Append to section 2.
==================================================

"Reminder member value (entity_type "reminder", operations member_add / member_update):
`{ minutes_before: integer >= 0, enabled: 0|1|bool, at_time?: "HH:MM" | null }`. `at_time` is
optional; absent and null both mean 'no time chosen'. Unknown extra keys are ignored by receivers."
