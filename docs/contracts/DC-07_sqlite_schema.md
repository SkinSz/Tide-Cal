# TIDE DESIGN CONTRACT DC-07
# Exact SQLite Schema
Status: APPROVED by project owner (2026-08-25)
AMENDED (schema additions) by project owner (2026-11-14). See Appendix
        X (DC-27 P5, DC-28 P9).
AMENDED by project owner (2026-11-27, via DC-27 §4.16). See the A2 (F)
        amendment note (no table change; identity table in use;
        synchronous = FULL; allocator).
AMENDED 2026-11-27 (owner-approved design A1): schema version 14, local-only
        table local_notices (see the end of this file). Owner decision 2026-11-29: the table is kept
        but unused; nothing writes or reads it any more (see E.2).
AMENDED 2026-12-06 (batch B, design r5.3, owner approved): no schema change; 4.13
        sentence, 4.10 reasons, retention exemption (amendment H at the end).
AMENDED (unpair = direct link only, via DC-27 v4, project owner 2026-12-10): schema
        version 16 (CURRENT): peers.revoked_at INTEGER (epoch ms, NULL while trusted)
        is added; the tables revocation_records (4.9) and revocation_acks (Appendix
        X.1) are DROPPED. Migration and repair: DC-27 Appendix C.6.
AMENDED 2026-11-29 (owner-approved design B): schema version 15,
        local-only storage counts and refusal marks, quarantine origin
        columns, triggers (amendment G at the end of this file).

OWNER DECISION (2026-08-25), resolves the §12 encryption-at-rest open item:
The calendar database MUST be encrypted at rest using SQLCipher-style
AES-256 page-level encryption on all platforms (Windows, Android, Linux).
The database key is generated locally, held in OS-protected credential
storage with the same custody rules as the identity private key (DC-05
§2.3: never synchronized, never backed up, never leaves the device), and
is provided to SQLCipher at connection open. The accepted performance
overhead (~5-15% on this workload) is approved by the owner. Threat-model
note unchanged: this protects the dormant file, not a compromised running
session (DC-05 §8 N1).
Status note 2026-12-25: encryption is deferred on every platform (DC-17
is a backlogged draft); the Android database is unencrypted until DC-17
is approved and implemented. No schema change.
Depends on: Architecture Spec v0.3 §5, §6, §7, §8, §15, §30, §31;
            DC-01; DC-02; DC-03; DC-04; DC-05; DC-06
Unblocks: persistence layer implementation, sync protocol (deferred #11),
          full-state snapshot format (deferred #7)
Resolves: deferred decision #10 from Spec §30

==================================================
1. PURPOSE
==================================================

Defines the exact SQLite schema that stores Tide's authoritative local
state (Spec §5): calendar domain data, the change history in DC-01 shape,
knowledge state per DC-02, conflict records per DC-03, member tombstones
and quarantine per DC-04, trust/identity material per DC-05, and the
bookkeeping compaction needs per DC-06.

Core principle (Spec §5): "SQLite stores state. Synchronization exchanges
changes." The database file is the LOCAL SOURCE OF TRUTH on each device.
SQLite files are NEVER synchronized, replicated, or copied between devices
(INVARIANT 3). Only structured records (DC-01) travel over the wire.

This contract is DDL-level but implementation-neutral: any engine reading
this schema (Rust/sqlx/rusqlite, migration tooling, tests) must be able to
produce byte-equivalent logical databases from it.

==================================================
2. GENERAL PRINCIPLES
==================================================

2.1  Local authority. The SQLite file is authoritative local state
     (Spec §5, INVARIANT 2). It is never written by anything except this
     device's own domain/sync layers, and never leaves the device except
     as user-initiated backups (Spec §25: restore = new identity).

2.2  Stable IDs only. Every sync-relevant table is keyed by stable
     identifiers from DC-01: UUIDv4 entity_id, UUIDv4 member_id,
     "<device_id>:<local_seq>" change_id, cryptographic device_id
     (DC-05 §2.2). No positional/index-based keys anywhere (DC-04 §2.2).
     No network-derived values (INVARIANT 5).

2.3  Timestamp encoding.
     a) All synchronization/bookkeeping timestamps (hlc_timestamp,
        detected_at_hlc, deleted_at_hlc, received_at_hlc, paired_at,
        resolved_at_hlc) are stored as UTC epoch-millisecond INTEGERs.
     b) EXCEPTION — recurrence wall-clock fields (Spec §7, INVARIANT 9):
        timed events store their wall-clock datetime as TEXT plus a
        separate tz_id column holding an IANA timezone identifier string
        (e.g. "Europe/Berlin"). A fixed UTC offset MUST NOT replace the
        source timezone for recurring semantics. Derived UTC columns
        (utc_start, utc_end) exist ONLY for transport/comparison/indexing
        and are explicitly NON-AUTHORITATIVE (marked DERIVED below);
        they must always be recomputable from the wall-clock + tz_id pair.
     c) All-day events use date-only TEXT ("YYYY-MM-DD") plus an all_day
        flag; they carry no timezone.

2.4  Transactions. All multi-step writes run inside explicit
     transactions (section 7). SQLite runs in WAL mode with
     PRAGMA foreign_keys = ON set on every connection.

2.5  Schema versioning and migrations. A schema_version table holds the
     current integer version. Migrations for v1.x are ADDITIVE ONLY:
     new tables, new nullable/redefaulted columns, new indexes. Any
     destructive statement (DROP TABLE, DROP COLUMN, NOT NULL tightening,
     data rewriting) requires EXPLICIT owner authorization before it may
     ship — Spec §15 database safety rules and the agent safety rules
     apply: no implementation agent may invent or execute destructive
     migrations silently (INVARIANT 13).

2.6  JSON columns. Fields whose content is defined as JSON objects by
     other contracts (payload, causality_clock, last_known_clock,
     resolved_value, raw_record) are stored as TEXT containing canonical
     compact JSON. Their internal shape is owned by the source contract
     (DC-01..DC-06), not by this schema.

==================================================
3. DOMAIN TABLES (calendar model, Spec §6)
==================================================

CREATE TABLE calendars (
    calendar_id   TEXT PRIMARY KEY,            -- UUIDv4, stable forever
    title         TEXT NOT NULL,
    color         TEXT,                         -- presentation hint
    created_hlc   INTEGER NOT NULL,             -- UTC epoch ms
    updated_hlc   INTEGER NOT NULL              -- UTC epoch ms
);

CREATE TABLE events (
    event_id      TEXT PRIMARY KEY,             -- UUIDv4, stable forever
    calendar_id   TEXT NOT NULL REFERENCES calendars(calendar_id),
    title         TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    all_day       INTEGER NOT NULL CHECK (all_day IN (0, 1)),
    -- ALL-DAY representation: date-only strings, no timezone.
    start_date    TEXT,                         -- 'YYYY-MM-DD' when all_day=1
    end_date      TEXT,                         -- inclusive, when all_day=1
    -- TIMED representation: wall-clock + IANA zone per Spec §7.
    start_wall    TEXT,                         -- 'YYYY-MM-DDTHH:MM[:SS]'
                  -- local wall-clock start when all_day=0
    end_wall      TEXT,                         -- local wall-clock end
    tz_id         TEXT,                         -- IANA identifier, e.g.
                  -- 'Europe/Berlin'; NEVER a bare fixed offset
    -- DERIVED, NON-AUTHORITATIVE (Spec §7): recomputed from wall+tz_id,
    -- used only for transport/comparison/indexing. Must never be read
    -- back as the recurrence-authoritative time.
    utc_start_ms  INTEGER,                      -- DERIVED
    utc_end_ms    INTEGER,                      -- DERIVED
    created_hlc   INTEGER NOT NULL,
    updated_hlc   INTEGER NOT NULL,
    CHECK ((all_day = 1 AND start_date IS NOT NULL AND end_date IS NOT NULL
               AND start_wall IS NULL AND end_wall IS NULL AND tz_id IS NULL)
        OR (all_day = 0 AND start_wall IS NOT NULL AND end_wall IS NOT NULL
               AND tz_id IS NOT NULL AND start_date IS NULL
               AND end_date IS NULL))
);

CREATE TABLE series (
    series_id         TEXT PRIMARY KEY,         -- UUIDv4; also the entity_id
                      -- of recurrence-rule changes (DC-01 §3.1)
    base_event_id     TEXT NOT NULL UNIQUE REFERENCES events(event_id),
    recurrence_rule   TEXT NOT NULL,            -- RRULE-string form; its own
                      -- conflict entity (series_id, "recurrence_rule")
    created_hlc       INTEGER NOT NULL,
    updated_hlc       INTEGER NOT NULL
);

CREATE TABLE occurrence_overrides (
    series_id     TEXT NOT NULL REFERENCES series(series_id),
    recurrence_id TEXT NOT NULL,                -- identifies the ORIGINAL
                  -- occurrence (Spec §8); composite identity
                  -- series_id + recurrence_id (DC-01 §3.1)
    cancelled     INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0,1)),
    title         TEXT,
    start_wall    TEXT,                          -- override wall-clock, if moved
    end_wall      TEXT,
    tz_id         TEXT,                          -- IANA id; wall clock preserved
    utc_start_ms  INTEGER,                       -- DERIVED, non-authoritative
    utc_end_ms    INTEGER,                       -- DERIVED, non-authoritative
    updated_hlc   INTEGER NOT NULL,
    PRIMARY KEY (series_id, recurrence_id)
);

CREATE TABLE reminders (
    member_id       TEXT PRIMARY KEY,           -- UUIDv4 (DC-01 §3.2)
    entity_id       TEXT NOT NULL,              -- owning event
    collection_path TEXT NOT NULL DEFAULT 'reminders',
    minutes_before  INTEGER NOT NULL CHECK (minutes_before >= 0),
    updated_hlc     INTEGER NOT NULL,
    UNIQUE (entity_id, collection_path, member_id)
);

CREATE TABLE attendees (
    member_id       TEXT PRIMARY KEY,           -- UUIDv4 (DC-01 §3.2)
    entity_id       TEXT NOT NULL,
    collection_path TEXT NOT NULL DEFAULT 'attendees',
    display_name    TEXT,
    role            TEXT,                        -- opaque to sync (DC-04 §10)
    updated_hlc     INTEGER NOT NULL,
    UNIQUE (entity_id, collection_path, member_id)
);

Notes:
- Reminders and attendees are COLLECTION MEMBERS with explicit UUIDv4
  member_id chosen at creation (DC-04 §2.2); position is never stored
  as semantic content. There is no table-level operation corresponding
  to "set whole collection" — application code enforces DC-04 §4.1;
  the schema cannot express it because members are independent rows.
- occurrence_overrides carries no FK to a precomputed occurrence list;
  recurrence_id is an opaque occurrence identifier per Spec §8.

==================================================
4. SYNCHRONIZATION STATE TABLES
==================================================

4.1  Entity tombstones (DC-01 §6 tombstone-marker shape)

CREATE TABLE entities_tombstones (
    entity_id        TEXT NOT NULL,
    entity_type      TEXT NOT NULL CHECK (entity_type IN
                         ('calendar','event','series','occurrence_override')),
    producer_device_id TEXT NOT NULL,
    seq              INTEGER NOT NULL,           -- producer's local_seq of
                     -- the deletion record
    causality_clock  TEXT NOT NULL,              -- JSON {device_id: seq}
    deleted_at_hlc   INTEGER NOT NULL,
    PRIMARY KEY (entity_id, producer_device_id, seq)
);

4.2  Member tombstones (DC-04 §5)

CREATE TABLE member_tombstones (
    entity_id        TEXT NOT NULL,
    collection_path  TEXT NOT NULL,
    member_id        TEXT NOT NULL,
    producer_device_id TEXT NOT NULL,
    seq              INTEGER NOT NULL,
    causality_clock  TEXT NOT NULL,             -- JSON
    PRIMARY KEY (entity_id, collection_path, member_id,
                 producer_device_id, seq)
);

4.3  Local change history (exact DC-01 §2 record shape)

CREATE TABLE changes (
    change_id        TEXT PRIMARY KEY,          -- "<device_id>:<local_seq>"
                     -- UNIQUE mirrors DC-01 TR-1 / dedupe key
    device_id        TEXT NOT NULL,
    local_seq        INTEGER NOT NULL CHECK (local_seq > 0),
    entity_id        TEXT NOT NULL,
    entity_type      TEXT NOT NULL CHECK (entity_type IN
                         ('calendar','event','series','occurrence_override',
                          'reminder','tombstone-marker')),
    field_path       TEXT NOT NULL,
    operation        TEXT NOT NULL CHECK (operation IN
                         ('set','remove','member_add','member_update',
                          'member_remove')),
    payload          TEXT NOT NULL,             -- JSON per DC-01 §2 payload
    hlc_timestamp    INTEGER NOT NULL,          -- presentation-only (DC-03 §5)
    causality_clock  TEXT NOT NULL,             -- JSON per DC-02
    schema_version   INTEGER NOT NULL DEFAULT 1,
    UNIQUE (device_id, local_seq)               -- change_id == this pair
);

Note: 'attendee' changes ride under entity_type 'reminder' semantics via
field_path ("attendees.<member_id>") OR, if the implementation prefers,
the enum gains an 'attendee' value in an additive migration — either is
DC-01-compatible since DC-01 fixes the six-value enum for wire records;
locally stored copies of attendee records use whatever entity_type the
wire record carried. No local-only rewriting of entity_type is allowed.

4.4  Own device_clock map (DC-02 §2.1)

CREATE TABLE device_clock (
    peer_device_id TEXT PRIMARY KEY,            -- includes SELF entry
    max_seq        INTEGER NOT NULL CHECK (max_seq > 0)
);

Absence of a row means "no knowledge of that device" — never stored as 0
(DC-02 §2.1b).

4.5  applied_upto (DC-02 §2.2)

CREATE TABLE applied_upto (
    producer_device_id TEXT PRIMARY KEY,
    applied_through    INTEGER NOT NULL CHECK (applied_through >= 0)
);

4.6  Pending out-of-order remote changes (DC-02 §2.2 pending set)

CREATE TABLE pending_changes (
    device_id       TEXT NOT NULL,
    local_seq       INTEGER NOT NULL CHECK (local_seq > 0),
    record_payload  TEXT NOT NULL,              -- full DC-01 record verbatim
                    -- so drain re-runs normal application unchanged
    received_at_hlc INTEGER NOT NULL,
    PRIMARY KEY (device_id, local_seq)
);

4.7  Conflicts (DC-03 §4 record shape)

CREATE TABLE conflicts (
    conflict_id      TEXT PRIMARY KEY,          -- UUIDv4, stable forever
    entity_id        TEXT NOT NULL,
    field_path       TEXT NOT NULL,             -- together == DC-03 §2.1
                     -- conflict entity
    status           TEXT NOT NULL CHECK (status IN
                         ('unresolved','resolved_keep_local',
                          'resolved_keep_incoming','resolved_custom')),
    detected_at_hlc  INTEGER NOT NULL,
    resolved_value   TEXT,                      -- nullable JSON; required
                     -- (NOT NULL-enforced in code) when resolved_custom
    resolved_at_hlc  INTEGER,                   -- nullable; present iff resolved
    CHECK ((status = 'unresolved' AND resolved_value IS NULL
               AND resolved_at_hlc IS NULL)
        OR (status LIKE 'resolved_%'))
);

CREATE TABLE conflict_participants (
    conflict_id     TEXT NOT NULL REFERENCES conflicts(conflict_id),
    change_id       TEXT NOT NULL,
    device_id       TEXT NOT NULL,
    local_seq       INTEGER NOT NULL,
    causality_clock TEXT NOT NULL,              -- JSON
    payload         TEXT NOT NULL,              -- JSON, verbatim participant
    PRIMARY KEY (conflict_id, change_id)
);
-- Participants are recomputed from stored history (DC-03 3.8); the rows of
-- an open conflict equal its current participant set.

4.8  Peers / trust store (DC-05 §3.1 + DC-06 §2.1 lastKnownClock(P))

CREATE TABLE peers (
    device_id        TEXT PRIMARY KEY,
    public_key       BLOB NOT NULL,             -- Ed25519 pk; SHA-256(pk)
                     -- digest must equal device_id (verified on load,
                     -- DC-05 TR-13)
    display_name     TEXT NOT NULL,
    paired_at        INTEGER NOT NULL,          -- UTC epoch ms
    status           TEXT NOT NULL CHECK (status IN ('trusted','revoked')),
    last_known_clock TEXT NOT NULL DEFAULT '{}' -- JSON map per DC-06
                     -- §2.1 lastKnownClock(P); updated ONLY from
                     -- authenticated advertisements (DC-06 §6.4)
);
-- status transitions trusted->revoked only; enforced in code (DC-05 §7.2).

4.9  Revocation records (DC-05 §7)
     WITHDRAWN in schema 16 (DC-27 v4): the table below is dropped. The
     unpair is stored as peers.status = 'revoked' plus peers.revoked_at.

CREATE TABLE revocation_records (
    revoked_device_id    TEXT NOT NULL,
    revoked_by_device_id TEXT NOT NULL,
    revoked_at_hlc       INTEGER NOT NULL,
    reason               TEXT,
    record_bytes         BLOB NOT NULL,         -- signed record VERBATIM
    signature            BLOB NOT NULL,         -- Ed25519 detached sig
    verification_state   TEXT NOT NULL CHECK
                         (verification_state IN ('pending','valid','invalid')),
    received_at_hlc      INTEGER NOT NULL,
    PRIMARY KEY (revoked_device_id, revoked_by_device_id, revoked_at_hlc)
);

4.10 Quarantine (DC-04 §4.3)

CREATE TABLE quarantine (
    quarantine_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    quarantine_reason TEXT NOT NULL,            -- machine-readable code,
                     -- e.g. 'whole_collection_replacement',
                     -- 'member_id_mismatch', 'invalid_member_id'
    received_at_hlc  INTEGER NOT NULL,
    sender_device_id TEXT NOT NULL,
    raw_record       TEXT NOT NULL              -- verbatim record JSON; a record
                     -- over the size limit is stored as its stub (DC-08 C.9)
                     -- Schema v15 adds origin_device_id, origin_seq, charged_to
                     -- and an index (amendment G).
);

4.11 Identity (single-row; PUBLIC material only)

CREATE TABLE identity (
    singleton   INTEGER PRIMARY KEY CHECK (singleton = 1),
    device_id   TEXT NOT NULL,
    public_key  BLOB NOT NULL                   -- own Ed25519 public key
);

HARD RULE (restating DC-05 §2.3): the PRIVATE KEY NEVER ENTERS SQLITE.
It lives exclusively in OS-protected credential storage (or the documented
weak fallback file), outside the database, outside backups. This table
stores public material and derived device_id only.

4.12 Meta / schema version

CREATE TABLE schema_version (
    version       INTEGER PRIMARY KEY CHECK (version > 0),
    applied_at_hlc INTEGER NOT NULL
);
-- One row holds the current version. Fresh DBs initialize at version 1
-- inside the same transaction that creates all tables above.

4.13 Held changes (schema version 11)

A change whose target row is missing and whose prerequisites (the changes
its causality clock covers) have not all arrived is held: it is not stored,
and the per-producer read position does not move past it. This table counts
how many sessions each held change was still held at session end, so a
visible "waiting on a change" notice can appear after a fixed number of
sessions, also after a restart.

CREATE TABLE held_changes (
    producer_device_id TEXT NOT NULL,
    local_seq          INTEGER NOT NULL CHECK (local_seq > 0),
    sessions_held      INTEGER NOT NULL CHECK (sessions_held > 0),
    first_held_at      INTEGER NOT NULL,        -- epoch ms of the first hold
    PRIMARY KEY (producer_device_id, local_seq)
);
-- Device-local, never replicated. Cleanup: a row is removed when the change
-- applies, is counted done, is quarantined or is skipped, and any row at or
-- below the producer's applied position is removed at session end.

==================================================
5. INDEXES (with justification)
==================================================

-- DC-06 §5.2 primary sweep index: compaction candidates are ordered and
-- range-scanned by (producer, seq) against lastKnownClock comparisons.
CREATE INDEX idx_changes_device_seq ON changes(device_id, local_seq);

-- DC-03 §2.2 participant lookup: detection scans applied uncompacted
-- history touching a conflict entity (entity_id, field_path prefix).
CREATE INDEX idx_changes_entity ON changes(entity_id, field_path);

-- Batch B (schema 15): applying a change must cost the same on a large history. The series that belongs to a base event
-- is found through an expression index on the series-creating change; the separate-appointment index is read from a
-- covering index by entity type (index-only, proportional to the override rows, not to all rows).
CREATE INDEX idx_changes_series_base ON changes (json_extract(payload, '$.base_event_id'))
    WHERE entity_type = 'series' AND field_path = 'recurrence_rule';
CREATE INDEX idx_changes_type_entity ON changes (entity_type, entity_id, field_path);

-- Tombstone lookup during anti-entropy and sweep (per-producer seq ranges).
CREATE INDEX idx_etomb_producer_seq
    ON entities_tombstones(producer_device_id, seq);
CREATE INDEX idx_mtomb_producer_seq
    ON member_tombstones(producer_device_id, seq);

-- Conflict UI and sync gating enumerate unresolved conflicts fast;
-- also lets sweeps cheaply test "participates_in_unresolved_conflict"
-- via joins through conflict_participants(change_id).
CREATE INDEX idx_conflicts_status ON conflicts(status, detected_at_hlc);
CREATE INDEX idx_cparticipants_change ON conflict_participants(change_id);

-- DC-06 §5.3 per-producer MIN-uncompacted-seq summary: no dedicated
-- table is REQUIRED — it is derivable via
--   SELECT device_id, MIN(local_seq) FROM changes GROUP BY device_id
-- (and equivalently over the tombstone tables), which the
-- idx_changes_device_seq index supports as an index-only scan. If
-- profiling shows this query matters at scale, a materialized summary
-- table MAY be added in an additive migration (v1.x), not before.
-- Requirement: whichever mechanism ships MUST keep the sweep predicate
-- expressible without full-table scans.

-- Calendar/event browsing (UI-facing, cheap insurance).
CREATE INDEX idx_events_calendar ON events(calendar_id, utc_start_ms);
CREATE INDEX idx_overrides_series ON occurrence_overrides(series_id);

Justification summary: every index maps 1:1 to a named access path from a
prior contract (sweep ordering, participant detection, tombstone range
scans, conflict enumeration) or to a hot UI path; none is speculative.

==================================================
6. INVARIANT-ENFORCING CONSTRAINTS
==================================================

6.1  CHECK constraints enforce all enums fixed by prior contracts:
     changes.operation (DC-01 §2), changes.entity_type (DC-01 §2),
     entities_tombstones.entity_type, conflicts.status (DC-03 §4),
     peers.status (DC-05 §3.1), revocation_records.verification_state,
     events all_day/timed mutual exclusion (section 3), positive seqs.

6.2  NOT NULL covers every field mandated by a source contract:
     all DC-01 record fields, causality clocks, trust-store fields
     (public_key/display_name/paired_at/status), quarantine fields
     (reason/received_at_hlc/sender_device_id/raw_record).

6.3  UNIQUE constraints mirror TRs: changes.change_id PK +
     UNIQUE(device_id, local_seq) (DC-01 TR-1); pending_changes
     composite PK (dedupe key DC-02 §7.1); conflicts.conflict_id PK
     (DC-03 TR-8 no duplicate conflict_id); conflict_participants
     (conflict_id, change_id) PK (no duplicate participants, DC-03 §4);
     occurrence_overrides (series_id, recurrence_id) PK (Spec §8).

6.4  Foreign keys: ON DELETE RESTRICT for domain references
     (events->calendars, series->events, overrides->series). Sync-state
     tables deliberately do NOT FK to domain rows: change history and
     tombstones must OUTLIVE the rows they describe (that is their
     purpose), and pending/conflict records reference possibly not-yet-
     present entities. This asymmetry is intentional.

6.5  What the schema deliberately does NOT enforce (owned elsewhere):
     vector-clock comparison semantics (DC-02), gap-free local_seq per
     producer (application layer), trusted->revoked transition direction
     (sync/security layer), private-key custody (OS keystore). SQLite
     constraints guard STRUCTURE; SEMANTICS stay in the contracts' layers.

==================================================
7. TRANSACTION BOUNDARIES (MANDATORY)
==================================================

The following operations MUST each execute inside ONE transaction
(BEGIN ... COMMIT; WAL rollback guarantees atomicity):

T1  CREATE LOCAL CHANGE (Spec §5 pipeline):
    entity/calendar/series/override/member mutation
    + INSERT INTO changes
    + UPSERT device_clock[SELF] = new_local_seq (DC-02 §4.1)
    — atomic, so a crash can never strand a mutated entity without its
    change record or advance the clock without the record.

T2  APPLY REMOTE CHANGE (DC-02 §7):
    dedupe check -> entity/state mutation (or no-op)
    + delete-from-pending OR insert-into-pending (gap buffering)
    + UPSERT applied_upto[producer] (+ drain consecutive pending rows, stepping over numbers with a skip row; one transaction)
    + element-wise-max merge of causality_clock into device_clock
    — atomic per DC-02 §7 reorder/idempotency requirements.

T3  CONFLICT DETECTION RESULT: insert/update conflicts row +
    insert conflict_participants rows atomically (a conflict record
    must never exist without its participants, DC-03 §4).

T4  COMPACTION SWEEP (DC-06 §6): knowledge-bookkeeping update (if any)
    + deletion of the victim batch (members first, then entity records,
    then tombstones) in a SINGLE transaction; kill mid-sweep rolls back
    fully (DC-06 TR-6).

T5  PAIRING / TRUST WRITES (DC-05): inserting a peer entry after
    successful ceremony, or flipping status='revoked' + inserting the
    revocation_records row, are single transactions — zero partial
    trust-store mutation on any failure (DC-05 §6.3 fail-closed rule).

T6  REVOCATION RECORD ACCEPTANCE: verification_state update + any
    dependent peers.status flip happen together or not at all.

T7  SCHEMA INITIALIZATION/MIGRATION: create-all-tables or apply-migration
    + schema_version update in one transaction (fresh DB is never left
    half-created).

Resolution writes (DC-03 §4.4: winning value becomes a NEW normal change
record) reuse T1 followed by the conflicts.status update — both within
one transaction.

==================================================
8. MIGRATION POLICY
==================================================

8.1  schema_version holds the current integer version (starts at 1).
     Each migration N -> N+1 is a named, code-reviewed function.

8.2  v1.x migrations are ADDITIVE ONLY: CREATE TABLE / CREATE INDEX /
     ALTER TABLE ADD COLUMN (nullable or WITH DEFAULT) / INSERT of
     derived backfill rows. They must leave every pre-existing row
     logically untouched.

8.3  DESTRUCTIVE migrations (DROP TABLE/COLUMN, type changes, NOT NULL
     tightening requiring rewrite) require EXPLICIT project-owner
     approval documented in the migration itself. No agent invents,
     schedules, or executes them autonomously (Spec §15 database-safety
     posture; INVARIANT 13).

8.4  Every migration runs inside T7-style transactions; a failed
     migration rolls back completely and the app refuses to open a DB
     at an unknown/higher schema_version (fail closed, forward-only).

==================================================
9. EXAMPLES
==================================================

9.1  Storing the DC-01 §7 title-change record:

INSERT INTO changes VALUES (
  'd-phone:184', 'd-phone', 184, 'e-a1b2...', 'event', 'title', 'set',
  '{"value":"Dentist"}', 1724600000123,
  '{"d-phone":184,"d-desktop":72}', 1);
-- rejected if d-phone already has local_seq 184 (UNIQUE), even though a
-- different change_id string would be needed to violate the PK too.

9.2  DST-correct timed event (Spec §7):

INSERT INTO events (event_id, calendar_id, title, all_day,
  start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms, ...)
VALUES ('e-...', 'c-...', 'Standup', 0,
  '2026-10-25T09:00', '2026-10-25T09:30', 'Europe/Berlin',
  <derived>, <derived>, ...);
-- 2026-10-25 is a fall-back day in Berlin (03:00 -> 02:00 CEST->CET).
-- Authoritative storage keeps the WALL time 09:00 + 'Europe/Berlin';
-- utc_start_ms is recomputed via chrono-tz/TZif and lands on the CET
-- offset (+01:00) for that date. A weekly series recurring across this
-- boundary keeps 09:00 wall clock on every occurrence — the DERIVED
-- utc columns shift with the offset and are never fed back into
-- recurrence expansion (INVARIANT 9).

9.3  All-day event:
    all_day=1, start_date='2026-12-24', end_date='2026-12-26',
    start_wall/end_wall/tz_id all NULL (CHECK-enforced).

9.4  Buffered out-of-order arrival: Tablet receives (d-phone,185) while
    applied_upto[d-phone]=182 ->
    INSERT INTO pending_changes VALUES('d-phone',185,'<full record>',...);
    after fetching 183–184, T2 drains all three and deletes the pending
    row in the same transaction.

==================================================
10. TESTABLE REQUIREMENTS
==================================================

TR-1  CLEAN CREATE: executing the DDL of sections 3–5 against an empty
      SQLite file (foreign_keys=ON, WAL mode) completes without error;
      sqlite_master contains exactly the declared tables/indexes;
      schema_version contains exactly one row, version 1.

TR-2  ROUND-TRIP FIDELITY: for every record shape defined by DC-01
      (all five operations incl. tombstone-marker), DC-02 (device_clock/
      applied_upto/pending entries), DC-03 (conflict + participants),
      DC-04 (member tombstone, quarantine entry), DC-05 (peer entry,
      revocation record, identity row), serializing to these tables and
      reading back reconstructs the record byte-identically modulo
      JSON key order; a property test round-trips >=1000 randomized
      instances per shape.

TR-3  UNIQUENESS REJECTION: inserting a second row into changes with an
      existing change_id OR an existing (device_id, local_seq) pair
      fails with a UNIQUE constraint violation; same for duplicate
      conflict_id and duplicate (device_id, local_seq) in
      pending_changes.

TR-4  ENUM CHECKS: inserts violating any CHECK enum — operation='upsert',
      entity_type='blob', status='blocked', verification_state='maybe',
      events with all_day=0 and NULL tz_id, negative local_seq — are
      rejected; valid enum values insert cleanly.

TR-5  TIME REPRESENTATION CORRECTNESS:
      a) all-day events reject wall/tz columns and vice versa (CHECK);
      b) a timed event at '2026-10-25T09:00 Europe/Berlin' (fall-back
         day) stores wall clock + IANA id, and its utc_* DERIVED columns
         equal the instants computed independently by chrono-tz (or an
         equally established library); recompute-after-load matches the
         stored values; the following week's occurrence expands to 09:00
         WALL time with the shifted UTC instant;
      c) no code path writes a numeric UTC offset into tz_id (test greps
         rejects /^\+|-?\d\d:\d\d$/ forms and asserts round-trips through
         chrono-tz).

TR-6  FK INTEGRITY: with foreign_keys=ON, inserting an event for a
      nonexistent calendar, or an override for a nonexistent series,
      fails; deleting a referenced calendar is refused (RESTRICT).

TR-7  TRANSACTIONAL ATOMICITY: for each mandatory transaction T1–T7,
      simulate process death (kill -9 or fault-injected abort) at every
      step boundary: on reopen, the DB is consistent per DC-06 §6 —
      e.g., after mid-T1 death there is EITHER (old state, old clock)
      OR (new state, new change, advanced clock), never a mixture; a
      killed T4 sweep leaves all victims intact and reruns identically.

TR-8  SWEEP INDEX SUPPORT: EXPLAIN QUERY PLAN for the DC-06 §5.3
      min-uncompacted-seq derivation uses indexes (no full table scan)
      at >=10^5 change rows; candidate enumeration for a sweep touches
      idx_changes_device_seq ranges, not the whole table.

TR-9  MIGRATION v1->v2 ADDITIVE EXAMPLE: a reference additive migration
      (ALTER TABLE events ADD COLUMN notes TEXT;) applies inside one
      transaction on a populated v1 DB: all pre-existing rows survive
      with identical field values (new column NULL), schema_version
      advances exactly one step, and reopening with v1 code still works
      (ignored extra column). A simulated destructive variant is proven
      BLOCKED by policy review (not present in shipped migrations).

TR-10 QUARANTINE DURABILITY: a DC-04-invalid record inserted into
      quarantine survives restart with raw_record verbatim and remains
      countable per reason code (supports DC-04 TR-7 observability).

TR-11 IDENTITY PRIVACY: static assertion/test that the identity table
      schema contains NO private-key column and that no write path in
      the persistence layer accepts private key material (DC-05 §2.3).

==================================================
11. OUT OF SCOPE
==================================================

- Wire envelope / sync message framing          -> deferred decision #11
- Full-state snapshot format & thresholds       -> deferred decision #7
- Trust-revocation propagation algorithm        -> deferred decision #8
- Conflict-resolution UI / flows                -> deferred #12
- Recurrence-specific conflict semantics        -> deferred #5
- UI concerns, Tauri command surface exposing
  these tables                                  -> separate contracts /
                                                   implementation tasks
- Encryption-at-rest: RESOLVED by owner decision 2026-08-25 — SQLCipher-
  style AES-256 page encryption is MANDATORY on all platforms; key custody
  per DC-05 §2.3. Recorded in the status block above and in section 2.4a
  below.
- Query planner tuning beyond the indexes mandated here (profiling-driven,
  additive migrations only).
- Backup-file format (Spec §25 mechanics) beyond stating the private key
  and this DB's relationship: restore = new identity.

==================================================
12. OPEN ITEMS OWNED ELSEWHERE
==================================================

- Encryption-at-rest choice (plaintext SQLite relying on platform disk
  encryption vs SQLCipher vs OS-level DPAPI container) -> RESOLVED by
  owner decision 2026-08-25: SQLCipher-style AES-256 page-level
  encryption is mandatory on all platforms; DB key custody per DC-05
  §2.3 (OS keystore, never synced, never backed up). See the owner
  decision block in the status header.
- Whether a materialized per-producer min-uncompacted-seq table is
  warranted (section 5 note) -> profiling follow-up, additive migration.
- Whether attendee records need a distinct entity_type enum value on the
  wire (currently stored as carried) -> DC-01 revision if ever needed.
- Retention policy for quarantine rows -> future housekeeping contract.
  Since schema v15 (amendment G) the growth is BOUNDED: every quarantined row
  is counted against its origin's allowance and the global ceiling (DC-08
  Appendix F); unresolved rows are never removed automatically, and the
  retention cap never prunes the rows listed in amendment H.2.
- Exact connection/pool configuration for Tauri (WAL checkpoint cadence,
  busy_timeout) -> implementation task constrained by section 2.4.

==================================================================
APPENDIX X — SCHEMA ADDITIONS (owner-approved 2026-11-14)
==================================================================

X.1  WITHDRAWN in schema 16 (DC-27 v4): the revocation ACK store is dropped.
     Former text: DC-27 P5: a persisted revocation ACK store, one row per
     (peer device_id, revocation triple) a peer has acknowledged
     (DC-10 §2.5: never reset except by local data loss). Additive
     table; exact DDL fixed at implementation, with a migration test.
X.2  DC-28 P9: peers.announced_name TEXT NULL holds the name a peer
     announced for itself; peers.display_name keeps its meaning as the
     local user's label (nickname). Migration moves existing values
     into announced_name and clears id-prefix placeholders.

==================================================
AMENDMENT 2026-11-23 (approved by project owner) — LOCAL-ONLY TABLES, SCHEMA VERSION 12 (TD-117, TD-080)
==================================================

C.1 New heading "LOCAL-ONLY TABLES": tables that describe this device only. They are never part of a
    change record, never sent to another device, never exported and never included in a full-state
    copy. Schema version 12; created in the fresh schema and by the migration, with an idempotent
    repair at the current-version branch (project convention).

C.2 delivered_reminders (DC-22 B.1)
      schedule_key  TEXT PRIMARY KEY   -- one occurrence (DC-22 B.1), never the plain event id
      event_id      TEXT NOT NULL
      ends_at_ms    INTEGER NOT NULL   -- end of the appointment occurrence; removal time
      delivered_at_ms INTEGER NOT NULL

C.3 peer_last_sync (TD-117): the last sync outcome per paired device, so the device line and the
    toolbar status are right after a restart.
      device_id   TEXT PRIMARY KEY     -- a paired device
      at_ms       INTEGER NOT NULL
      pull_state  TEXT NOT NULL CHECK (pull_state IN ('complete','incomplete','failed'))
      needed      INTEGER, received INTEGER, reason TEXT, message TEXT
      peer_state  TEXT NOT NULL CHECK (peer_state IN ('complete','may_not_have_all','unknown'))
    Written at the same moment the in-memory outcome is set today (one row per device, replaced);
    read at start-up; removed when the device is unpaired (DC-27).
    Requirement L1: after an app restart the device line shows the last outcome with its original
    time (e.g. "Last sync 14:02: complete"), and the toolbar status uses it unchanged.


AMENDMENT 2026-11-23 (B) (approved by project owner) - SCHEMA VERSION 13: reminders.at_time, reminder_first_seen (TD-081)
==================================================

D.1 `ALTER TABLE reminders ADD COLUMN at_time TEXT` (nullable; validated by the application per C.1).
D.2 `events.all_day_reminder_time` stays, unused (2.5).
D.3 LOCAL-ONLY table (joins C.1-C.3 of the Step A amendment), never synced/exported/full-state:
      reminder_first_seen
        schedule_key    TEXT PRIMARY KEY   -- one occurrence + fire instant (DC-22 8.1, B.1)
        event_id        TEXT NOT NULL
        first_seen_ms   INTEGER NOT NULL   -- this device's clock when an applied change made the key appear late (DC-22 C.6); only late keys have a row
        ends_at_ms      INTEGER NOT NULL   -- removal time (occurrence end)
D.4 Fresh DDL (schema.ts), migration 12 -> 13, and idempotent repair at the current-version branch
    (project convention) for BOTH D.1 and D.3. No data rewriting. The migration inserts NO rows into
    reminder_first_seen: reminders that exist before the upgrade have no note and count as seen long
    ago (DC-22 C.6), so none of them is silenced by the upgrade.

==================================================
AMENDMENT 2026-11-27 (owner-approved design A1) - SCHEMA VERSION 14: local_notices
==================================================

E.1 LOCAL-ONLY table (joins C.1-C.3 and D.3), never part of a change record, never synced, never
    exported, never included in a full-state copy:
      local_notices
        notice_id   TEXT PRIMARY KEY   -- stable per notice (the id of the separate appointment it is about)
        kind        TEXT NOT NULL      -- "separate_appointment" (DC-12 R1)
        created_at  INTEGER NOT NULL   -- this device's clock, epoch ms
        seen        INTEGER NOT NULL DEFAULT 0  -- 0 = not shown yet, 1 = shown once
E.2 Owner decision 2026-11-29: the notice is removed. The table stays in the schema (version 14, no migration)
    but is unused: no row is written on any device (not when a separate appointment appears because of a
    change from another device, not at start-up, not at save) and the application shows no note. The
    separate appointment itself is unchanged (DC-12 R1).
E.3 Fresh DDL (schema.ts), migration 13 -> 14, and idempotent repair at the current-version branch
    (project convention). Additive only (8.2); no data rewriting; the migration inserts no rows.
E.4 The comment under conflict_participants (4.7) was rewritten in place: participants are recomputed from stored history (DC-03 3.8).

==================================================
AMENDMENT 2026-11-27 (owner-approved design A2) — NO TABLE CHANGE
==================================================

F.1 No table change. The `identity` table (§4.11) is now written: it is
    bound at first start (on existing installations, to the key loaded at
    that moment) and after Start fresh (DC-27 §4.16 e).
F.2 `PRAGMA synchronous = FULL` is set on every connection that writes,
    directly after `journal_mode = WAL`, so a committed change survives a
    power cut.
F.3 Allocator: the next own local_seq = max(MAX own local_seq,
    device_clock[self], high-water number) + 1, where the high-water
    number is the local file described in DC-27 §4.16 f. If that file is
    ahead of the database, own rows can have a gap; this is safe only
    because sync is paused first (the same start-up check raises the
    warning before any session).
F.4 T1 (CREATE LOCAL CHANGE) refuses while the restore warning is active
    ("Editing is off until you Start fresh.").

==================================================
AMENDMENT 2026-11-29 (owner-approved design B) - SCHEMA VERSION 15: storage counts, refusal marks, quarantine origin columns
==================================================
(Designed as "amendment F" in design B; lettered G here because F is the A2 amendment above.)

G.1 SCHEMA_VERSION = 15 (schema.ts). Additive only (8.2). All new objects are LOCAL: never part of a change record, never
    synced, never exported, never included in a full-state copy.
G.2 LOCAL-ONLY table producer_bytes(origin TEXT PRIMARY KEY, bytes INTEGER NOT NULL). Key = the origin device id of a stored
    record, or "unattributed:<delivering peer>" for a record without a usable origin (bucket "unattributed:legacy" for pre-v15
    rows). ONE fixed row "*all" holds the sum over all origins, so the global total is one row read.
G.3 LOCAL-ONLY table producer_refusals(origin TEXT PRIMARY KEY, kind TEXT, since_ms INTEGER, refused INTEGER, trip_seq INTEGER).
    kind is "budget" or "haywire" (user-visible name "runaway", DC-16 2.6). One fixed row "*global" is the global-ceiling mark.
    Rows exist only for origins refused for their own data. A haywire mark is durable and never cleared by restart,
    compaction or unpair; a budget mark clears at the next session start only when the origin's count is at most 90 percent of
    its allowance (DC-06 4.4).
G.4 quarantine gets origin_device_id TEXT, origin_seq INTEGER, charged_to TEXT and an index on (origin_device_id, origin_seq).
    They are set at insert from the identity predicate (device_id matches ^d-[0-9a-f]{64}$ and local_seq is an integer above 0;
    one definition used by arrival, backfill, serving and de-duplication, with json_valid and json_type checks, never a plain
    json_extract); charged_to is the origin when usable, else "unattributed:<delivering peer>". The duplicate test of
    quarantine uses the new columns.
    (Build rounds 3-4) The check "a refused number of this origin is at or below a needed number" reads the origin columns by
    index (idx_quarantine_origin) and skipped_seqs only. A row without usable origin columns (the number is not an integer
    above 0, or the raw record cannot be read) proves nothing about the well-formed device id it names and is not a refused
    number of that device; the check for an origin that is not a device id (never taken from a validated record) alone still reads the record text, without an index. Rows from before v15 get their origin columns from the
    back-fill and so stay found.
G.5 TRIGGERS AFTER INSERT and AFTER DELETE on changes (origin = device_id; counted bytes = lengths of payload +
    causality_clock + change_id + entity_id + field_path as blobs + 64), on pending_changes (device_id; length of
    record_payload + 64) and on quarantine (charged_to; length of raw_record + 64) adjust the origin's producer_bytes row and
    "*all" in the same transaction. Every storing or removing path is covered without call-site code. The formula is written
    once (schema.ts); tests recount with it.
G.6 Upgrade 14 -> 15, in ONE transaction and in this order: create tables, columns and triggers first; then backfill the
    quarantine origin columns and charged_to with the G.4 predicate (UPDATE does not fire the INSERT/DELETE triggers; charged_to
    of a pre-v15 row = its origin when usable, else "unattributed:legacy"); then rebuild producer_bytes and "*all" by a full
    recount. An idempotent repair at the "== SCHEMA_VERSION" branch (project convention) creates anything missing and
    recounts whenever producer_bytes had to be created.
G.7 The numeric limits (per-origin allowance, global ceiling, 1 MiB unattributed bucket) are normative in DC-08 Appendix F, not
    in the schema.

==================================================
AMENDMENT 2026-12-06 (batch B, design r5.3, owner approved) - NO SCHEMA CHANGE: held changes, quarantine reasons, retention exemption
==================================================
H.1 4.13 (held changes), one clarifying sentence: a whole-appointment record (DC-01 3.5 f, the creating form of an
    appointment) is not held for want of its target; it creates the target. SCHEMA_VERSION stays 15; no new table or column.
H.2 Quarantine rows (4.10). Reasons used by batch B: "invalid_change_record:*" (a record set aside for a limit or format)
    and "depends_on_quarantined_change" (a record set aside only because its target does not exist). The new resolved
    reason "replaced_by_newer_version" marks a row of the first kind that a valid covering whole-appointment record or series
    creating form made stale (DC-08 D.7). The retention cap MUST NEVER prune a resolved row whose change is not in the change
    history and whose reason is "invalid_change_record:*" or "depends_on_quarantined_change" (as it already exempts a row the
    user skipped); otherwise the origin's number loses its stored original and third devices see a break in the unbroken run
    of that origin (DC-08 D.2 C1, not servable). The exemption does not change what counts against the origin's allowance
    (Appendix F).
