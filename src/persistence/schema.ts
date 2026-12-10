// Tide DC-07: SQLite schema DDL (APPROVED contract).
// One source of truth for table creation. Encryption-at-rest is applied at
// connection level (SQLCipher key pragma) by the caller, not here.

export const SCHEMA_VERSION = 15; // v2: TD-001 skipped_seqs; v3: TD-005 quarantine lifecycle (resolved_at_hlc, resolved_reason); v4: TD-006/DC-16 hard_blocks + peer_invalid_tally; v5: TD-005 quarantine_prune_stats (retention-cap bookkeeping); v6: Pkg1 entity_versions (durable per-entity version vectors, compaction-proof snapshots); v7: DC-21 peers.last_endpoint_host/port/seen (non-authoritative last-known endpoints); v8: GATE-2026-09-22 all-day end_date repair (exclusive-ms -> inclusive date, DC-07 'inclusive' semantics restored; no DDL change, data-only); v9: DC-27 revocation_records.revoked_after_seq (DC-05 Appendix A cutoff) + revocation_acks (DC-07 Appendix X.1 persisted ACK store); v10: DC-28 peers.announced_name (the name a peer announced at pairing; display_name becomes the local nickname, "" = none); v11: held_changes (hold counter for the "waiting on a change" notice); v12: LOCAL-ONLY tables delivered_reminders + peer_last_sync (DC-07 C.1-C.3); v13: reminders.at_time + LOCAL-ONLY table reminder_first_seen (DC-07 amendment D); v14: LOCAL-ONLY table local_notices (DC-07 amendment E); v15: LOCAL-ONLY storage counts producer_bytes + refusal marks producer_refusals, quarantine origin columns (origin_device_id, origin_seq, charged_to) with an index, counting triggers (DC-07 amendment G)

/** DC-07 G.5: the counted bytes of one stored row, written ONCE (tests recount with the same formula). */
const BLOB = (c: string): string => `length(CAST(${c} AS BLOB))`;
const changesBytes = (r: string): string =>
  `${BLOB(r + ".payload")} + ${BLOB(r + ".causality_clock")} + ${BLOB(r + ".change_id")} + ${BLOB(r + ".entity_id")} + ${BLOB(r + ".field_path")} + 64`;
const pendingBytes = (r: string): string => `${BLOB(r + ".record_payload")} + 64`;
const quarantineBytes = (r: string): string => `${BLOB(r + ".raw_record")} + 64`;

function counterTriggers(): string {
  const add = (origin: string, bytes: string): string =>
    `INSERT INTO producer_bytes (origin, bytes) VALUES (${origin}, ${bytes}) ON CONFLICT(origin) DO UPDATE SET bytes = bytes + excluded.bytes;
     INSERT INTO producer_bytes (origin, bytes) VALUES ('*all', ${bytes}) ON CONFLICT(origin) DO UPDATE SET bytes = bytes + excluded.bytes;`;
  const sub = (origin: string, bytes: string): string =>
    `UPDATE producer_bytes SET bytes = bytes - (${bytes}) WHERE origin = ${origin};
     UPDATE producer_bytes SET bytes = bytes - (${bytes}) WHERE origin = '*all';`;
  const t = (name: string, ev: string, table: string, when: string, body: string): string =>
    `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${ev} ON ${table} ${when} BEGIN ${body} END;`;
  return [
    t("trg_bytes_changes_ins", "INSERT", "changes", "", add("NEW.device_id", changesBytes("NEW"))),
    t("trg_bytes_changes_del", "DELETE", "changes", "", sub("OLD.device_id", changesBytes("OLD"))),
    t("trg_bytes_pending_ins", "INSERT", "pending_changes", "", add("NEW.device_id", pendingBytes("NEW"))),
    t("trg_bytes_pending_del", "DELETE", "pending_changes", "", sub("OLD.device_id", pendingBytes("OLD"))),
    t("trg_bytes_quarantine_ins", "INSERT", "quarantine", "WHEN NEW.charged_to IS NOT NULL", add("NEW.charged_to", quarantineBytes("NEW"))),
    t("trg_bytes_quarantine_del", "DELETE", "quarantine", "WHEN OLD.charged_to IS NOT NULL", sub("OLD.charged_to", quarantineBytes("OLD"))),
  ].join("\n");
}

/** DC-07 G.2/G.3/G.4/G.5: everything of schema v15 that is not a column of an existing table. Idempotent SQL. */
export const STORAGE_V15_SQL = `
CREATE TABLE IF NOT EXISTS producer_bytes (
    origin TEXT PRIMARY KEY,
    bytes  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS producer_refusals (
    origin   TEXT PRIMARY KEY,
    kind     TEXT NOT NULL,
    since_ms INTEGER NOT NULL,
    refused  INTEGER NOT NULL DEFAULT 0,
    trip_seq INTEGER
);
CREATE INDEX IF NOT EXISTS idx_quarantine_origin ON quarantine(origin_device_id, origin_seq);
-- Apply cost must not grow with the size of the history (batch B, design 6.8): the series of a base event
-- (conflict_state.seriesOfBase) and the separate-appointment index (Hist.sepIndex) read these instead of scanning changes.
CREATE INDEX IF NOT EXISTS idx_changes_series_base ON changes (json_extract(payload, '$.base_event_id'))
  WHERE entity_type = 'series' AND field_path = 'recurrence_rule';
CREATE INDEX IF NOT EXISTS idx_changes_type_entity ON changes (entity_type, entity_id, field_path);
${counterTriggers()}`;

/** Rebuild producer_bytes and the "*all" row from the stored rows (upgrade and repair). */
export const RECOUNT_PRODUCER_BYTES_SQL = `
DELETE FROM producer_bytes;
INSERT INTO producer_bytes (origin, bytes)
  SELECT k, SUM(n) FROM (
    SELECT device_id AS k, ${changesBytes("changes")} AS n FROM changes
    UNION ALL SELECT device_id, ${pendingBytes("pending_changes")} FROM pending_changes
    UNION ALL SELECT charged_to, ${quarantineBytes("quarantine")} FROM quarantine WHERE charged_to IS NOT NULL
  ) GROUP BY k;
INSERT INTO producer_bytes (origin, bytes) SELECT '*all', COALESCE(SUM(bytes), 0) FROM producer_bytes;`;

/** The identity predicate of design 2.2.4 step 2 as SQL (json_valid first; never a plain json_extract). */
const HEX64 = "[0-9a-f]".repeat(64);
export const BACKFILL_QUARANTINE_ORIGIN_SQL = `
UPDATE quarantine SET
  origin_device_id = CASE WHEN json_valid(raw_record) THEN (CASE WHEN json_type(raw_record, '$.device_id') = 'text'
      AND json_extract(raw_record, '$.device_id') GLOB 'd-${HEX64}'
      AND json_type(raw_record, '$.local_seq') = 'integer' AND json_extract(raw_record, '$.local_seq') > 0
      THEN json_extract(raw_record, '$.device_id') END) END,
  origin_seq = CASE WHEN json_valid(raw_record) THEN (CASE WHEN json_type(raw_record, '$.device_id') = 'text'
      AND json_extract(raw_record, '$.device_id') GLOB 'd-${HEX64}'
      AND json_type(raw_record, '$.local_seq') = 'integer' AND json_extract(raw_record, '$.local_seq') > 0
      THEN json_extract(raw_record, '$.local_seq') END) END;
UPDATE quarantine SET charged_to = COALESCE(origin_device_id, 'unattributed:legacy') WHERE charged_to IS NULL;`;

export const DDL = `
CREATE TABLE calendars (
    calendar_id   TEXT PRIMARY KEY,
    title         TEXT NOT NULL,
    color         TEXT,
    created_hlc   INTEGER NOT NULL,
    updated_hlc   INTEGER NOT NULL
);

CREATE TABLE events (
    event_id      TEXT PRIMARY KEY,
    calendar_id   TEXT NOT NULL REFERENCES calendars(calendar_id),
    title         TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    all_day       INTEGER NOT NULL CHECK (all_day IN (0, 1)),
    start_date    TEXT,
    end_date      TEXT,
    start_wall    TEXT,
    end_wall      TEXT,
    tz_id         TEXT,
    utc_start_ms  INTEGER,
    utc_end_ms    INTEGER,
    created_hlc   INTEGER NOT NULL,
    updated_hlc   INTEGER NOT NULL,
    CHECK ((all_day = 1 AND start_date IS NOT NULL AND end_date IS NOT NULL
               AND start_wall IS NULL AND end_wall IS NULL AND tz_id IS NULL)
        OR (all_day = 0 AND start_wall IS NOT NULL AND end_wall IS NOT NULL
               AND tz_id IS NOT NULL AND start_date IS NULL
               AND end_date IS NULL))
);

CREATE TABLE series (
    series_id         TEXT PRIMARY KEY,
    base_event_id     TEXT NOT NULL UNIQUE REFERENCES events(event_id),
    recurrence_rule   TEXT NOT NULL,
    created_hlc       INTEGER NOT NULL,
    updated_hlc       INTEGER NOT NULL
);

CREATE TABLE occurrence_overrides (
    series_id     TEXT NOT NULL REFERENCES series(series_id),
    recurrence_id TEXT NOT NULL,
    cancelled     INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0,1)),
    title         TEXT,
    start_wall    TEXT,
    end_wall      TEXT,
    tz_id         TEXT,
    utc_start_ms  INTEGER,
    utc_end_ms    INTEGER,
    updated_hlc   INTEGER NOT NULL,
    PRIMARY KEY (series_id, recurrence_id)
);

CREATE TABLE reminders (
    member_id       TEXT PRIMARY KEY,
    entity_id       TEXT NOT NULL,
    collection_path TEXT NOT NULL DEFAULT 'reminders',
    minutes_before  INTEGER NOT NULL CHECK (minutes_before >= 0),
    updated_hlc     INTEGER NOT NULL,
    UNIQUE (entity_id, collection_path, member_id)
);
-- DC-22 §2.4/D5: disabled reminders are STORED but INACTIVE (replicate,
-- merge, show in UI; never scheduled). NULL/1 = active; 0 = disabled.
ALTER TABLE reminders ADD COLUMN enabled INTEGER CHECK (enabled IN (0, 1));
-- DC-22 C.1 / DC-07 amendment D.1: time of day ("HH:MM") of a whole-day reminder; NULL = none chosen (counts as the default at fire time).
ALTER TABLE reminders ADD COLUMN at_time TEXT;

-- DC-22 §5.4/D2: per-event day-before reminder time for all-day events
-- ("HH:MM"). NULL = reminder not configured (opt-in per event, no default).
ALTER TABLE events ADD COLUMN all_day_reminder_time TEXT;

CREATE TABLE attendees (
    member_id       TEXT PRIMARY KEY,
    entity_id       TEXT NOT NULL,
    collection_path TEXT NOT NULL DEFAULT 'attendees',
    display_name    TEXT,
    role            TEXT,
    updated_hlc     INTEGER NOT NULL,
    UNIQUE (entity_id, collection_path, member_id)
);

CREATE TABLE entities_tombstones (
    entity_id          TEXT NOT NULL,
    entity_type        TEXT NOT NULL CHECK (entity_type IN
                           ('calendar','event','series','occurrence_override')),
    producer_device_id TEXT NOT NULL,
    seq                INTEGER NOT NULL,
    causality_clock    TEXT NOT NULL,
    deleted_at_hlc     INTEGER NOT NULL,
    PRIMARY KEY (entity_id, producer_device_id, seq)
);

CREATE TABLE member_tombstones (
    entity_id          TEXT NOT NULL,
    collection_path    TEXT NOT NULL,
    member_id          TEXT NOT NULL,
    producer_device_id TEXT NOT NULL,
    seq                INTEGER NOT NULL,
    causality_clock    TEXT NOT NULL,
    PRIMARY KEY (entity_id, collection_path, member_id, producer_device_id, seq)
);

CREATE TABLE changes (
    change_id       TEXT PRIMARY KEY,
    device_id       TEXT NOT NULL,
    local_seq       INTEGER NOT NULL CHECK (local_seq > 0),
    entity_id       TEXT NOT NULL,
    entity_type     TEXT NOT NULL CHECK (entity_type IN
                        ('calendar','event','series','occurrence_override',
                         'reminder','tombstone-marker')),
    field_path      TEXT NOT NULL,
    operation       TEXT NOT NULL CHECK (operation IN
                        ('set','remove','member_add','member_update',
                         'member_remove')),
    payload         TEXT NOT NULL,
    hlc_timestamp   INTEGER NOT NULL,
    causality_clock TEXT NOT NULL,
    schema_version  INTEGER NOT NULL DEFAULT 1,
    UNIQUE (device_id, local_seq)
);

CREATE TABLE entity_versions (
    -- Pkg1 (QA C-1): durable per-entity version state. The entity's version
    -- vector and latest-producer identity were previously derivable ONLY by
    -- aggregating the changes log; DC-06 compaction deletes those records,
    -- which collapsed live entities to an empty version clock and made the DC-09
    -- snapshot pipeline omit / absence-tombstone them. This table is STATE
    -- (mirrors what the deleted history represented), not history: sweep()
    -- never touches it.
    entity_id          TEXT PRIMARY KEY,
    entity_type        TEXT NOT NULL,
    version            TEXT NOT NULL, -- JSON VectorClock: element-wise max of causality_clocks over all changes applied to the entity
    latest_producer    TEXT NOT NULL, -- producer of the latest contributing change
    latest_seq         INTEGER NOT NULL,
    latest_hlc         INTEGER NOT NULL,
    updated_hlc        INTEGER NOT NULL
);

CREATE TABLE device_clock (
    peer_device_id TEXT PRIMARY KEY,
    max_seq        INTEGER NOT NULL CHECK (max_seq > 0)
);

CREATE TABLE applied_upto (
    producer_device_id TEXT PRIMARY KEY,
    applied_through    INTEGER NOT NULL CHECK (applied_through >= 0)
);

CREATE TABLE pending_changes (
    device_id       TEXT NOT NULL,
    local_seq       INTEGER NOT NULL CHECK (local_seq > 0),
    record_payload  TEXT NOT NULL,
    received_at_hlc INTEGER NOT NULL,
    PRIMARY KEY (device_id, local_seq)
);

CREATE TABLE conflicts (
    conflict_id      TEXT PRIMARY KEY,
    entity_id        TEXT NOT NULL,
    field_path       TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN
                         ('unresolved','resolved_keep_local',
                          'resolved_keep_incoming','resolved_custom',
                          'obsolete')),
    detected_at_hlc  INTEGER NOT NULL,
    resolved_value   TEXT,
    resolved_at_hlc  INTEGER,
    CHECK ((status = 'unresolved' AND resolved_value IS NULL AND resolved_at_hlc IS NULL)
        OR (status LIKE 'resolved_%')
        OR (status = 'obsolete'))
);

CREATE TABLE conflict_participants (
    conflict_id     TEXT NOT NULL REFERENCES conflicts(conflict_id),
    change_id       TEXT NOT NULL,
    device_id       TEXT NOT NULL,
    local_seq       INTEGER NOT NULL,
    causality_clock TEXT NOT NULL,
    payload         TEXT NOT NULL,
    PRIMARY KEY (conflict_id, change_id)
);

CREATE TABLE peers (
    device_id        TEXT PRIMARY KEY,
    public_key       BLOB NOT NULL,
    display_name     TEXT NOT NULL,
    paired_at        INTEGER NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('trusted','revoked')),
    last_known_clock TEXT NOT NULL DEFAULT '{}',
    last_endpoint_host TEXT,
    last_endpoint_port INTEGER,
    last_endpoint_seen INTEGER,
    -- DC-28 §4.9: what the peer called itself at pairing (validated, or
    -- NULL). display_name keeps its DC-05 §3.1 meaning: the label the
    -- user assigned on THIS device (the nickname); "" = none.
    announced_name   TEXT
);

CREATE TABLE revocation_records (
    revoked_device_id    TEXT NOT NULL,
    revoked_by_device_id TEXT NOT NULL,
    revoked_at_hlc       INTEGER NOT NULL,
    reason               TEXT,
    record_bytes         BLOB NOT NULL,
    signature            BLOB NOT NULL,
    verification_state   TEXT NOT NULL CHECK
                         (verification_state IN ('pending','valid','invalid')),
    received_at_hlc      INTEGER NOT NULL,
    -- DC-27 P12 / DC-05 Appendix A: history cutoff carried in the signed
    -- record (NULL for records signed without the field).
    revoked_after_seq    INTEGER,
    PRIMARY KEY (revoked_device_id, revoked_by_device_id, revoked_at_hlc)
);

-- DC-27 P5 / DC-07 Appendix X.1: which revocation records each peer has
-- ACKed (DC-10 §2.5 revocation_ack[peer][triple]). Never reset except by
-- local data loss. Knowledge only: never feeds enforcement.
CREATE TABLE revocation_acks (
    peer_device_id       TEXT NOT NULL,
    revoked_device_id    TEXT NOT NULL,
    revoked_by_device_id TEXT NOT NULL,
    revoked_at_hlc       INTEGER NOT NULL,
    acked_at             INTEGER NOT NULL,
    PRIMARY KEY (peer_device_id, revoked_device_id, revoked_by_device_id,
                 revoked_at_hlc)
);

CREATE TABLE quarantine (
    quarantine_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    quarantine_reason TEXT NOT NULL,
    received_at_hlc   INTEGER NOT NULL,
    sender_device_id  TEXT NOT NULL,
    raw_record        TEXT NOT NULL,
    -- TD-005 lifecycle: NULL = still active. Rows are NEVER deleted;
    -- resolution is archival, written only when the record applies.
    resolved_at_hlc   INTEGER,
    resolved_reason   TEXT,
    -- DC-07 amendment G.4 (v15): the origin of the record when it has a usable identity, and who its bytes are
    -- charged to (the origin, else "unattributed:<delivering peer>").
    origin_device_id  TEXT,
    origin_seq        INTEGER,
    charged_to        TEXT
);

-- TD-001: producer seqs that were quarantined and are thereby resolved for
-- sequence progress. One row per (producer, seq); compaction: rows <= the
-- producer's applied_upto are GC'd on frontier advance.
CREATE TABLE skipped_seqs (
    producer_device_id TEXT NOT NULL,
    local_seq          INTEGER NOT NULL CHECK (local_seq > 0),
    PRIMARY KEY (producer_device_id, local_seq)
);

-- Changes held because a change they depend on has not arrived: how many
-- sessions each has been held at session end (drives the "waiting" notice)
-- and when the hold started. One row per (producer, seq); removed when the
-- change applies, is counted done, is quarantined or is skipped.
CREATE TABLE held_changes (
    producer_device_id TEXT NOT NULL,
    local_seq          INTEGER NOT NULL CHECK (local_seq > 0),
    sessions_held      INTEGER NOT NULL CHECK (sessions_held > 0),
    first_held_at      INTEGER NOT NULL,
    PRIMARY KEY (producer_device_id, local_seq)
);

-- LOCAL-ONLY TABLES (DC-07 C.1): describe this device only. Never part of a change record, never
-- sent, exported or included in a full-state copy.
-- Reminders whose delivery was confirmed (DC-22 B.1): one row per OCCURRENCE; removed once the
-- occurrence has ended or its appointment is deleted.
CREATE TABLE delivered_reminders (
    schedule_key    TEXT PRIMARY KEY,
    event_id        TEXT NOT NULL,
    ends_at_ms      INTEGER NOT NULL,
    delivered_at_ms INTEGER NOT NULL
);

-- Reminder times that reached this device after their moment (DC-22 C.6, DC-07 amendment D.3).
-- Written only inside the transaction that applies a change; removed once the occurrence has ended
-- or its appointment is deleted. A key without a row counts as seen long ago.
CREATE TABLE reminder_first_seen (
    schedule_key  TEXT PRIMARY KEY,
    event_id      TEXT NOT NULL,
    first_seen_ms INTEGER NOT NULL,
    ends_at_ms    INTEGER NOT NULL
);

-- One-time notices for this device only (DC-07 amendment E): a date that became its own appointment because of a
-- change from another device. Never synced.
CREATE TABLE local_notices (
    notice_id  TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen       INTEGER NOT NULL DEFAULT 0
);

-- Last sync outcome per paired device (TD-117), so the device line is right after a restart.
CREATE TABLE peer_last_sync (
    device_id  TEXT PRIMARY KEY,
    at_ms      INTEGER NOT NULL,
    pull_state TEXT NOT NULL CHECK (pull_state IN ('complete','incomplete','failed')),
    needed     INTEGER,
    received   INTEGER,
    reason     TEXT,
    message    TEXT,
    peer_state TEXT NOT NULL CHECK (peer_state IN ('complete','may_not_have_all','unknown'))
);

-- TD-006 / DC-16 §2.4 Tier 2: DURABLE hard block (NOT self-clearing).
-- Survives restart; removed ONLY by explicit user Unblock (§4.2) or
-- unpair/revocation. While a row exists, intake drops everything from that
-- producer before validation/parsing.
CREATE TABLE hard_blocks (
    producer_device_id TEXT PRIMARY KEY,
    first_triggered_at INTEGER NOT NULL,
    last_triggered_at  INTEGER NOT NULL,
    trigger_count      INTEGER NOT NULL CHECK (trigger_count > 0)
);

-- TD-006 / DC-16 §2.3: small durable per-producer tally (total invalid +
-- last-seen). Informs UI history across restarts ONLY; it NEVER triggers
-- blocking on its own — thresholds on the live in-memory window decide.
CREATE TABLE peer_invalid_tally (
    producer_device_id TEXT PRIMARY KEY,
    total_invalid      INTEGER NOT NULL CHECK (total_invalid >= 0),
    last_invalid_at    INTEGER NOT NULL
);

CREATE TABLE quarantine_prune_stats (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    total_pruned  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE identity (
    singleton  INTEGER PRIMARY KEY CHECK (singleton = 1),
    device_id  TEXT NOT NULL,
    public_key BLOB NOT NULL
);

CREATE TABLE schema_version (
    version        INTEGER PRIMARY KEY CHECK (version > 0),
    applied_at_hlc INTEGER NOT NULL
);

${STORAGE_V15_SQL}

CREATE INDEX idx_changes_device_seq ON changes(device_id, local_seq);
CREATE INDEX idx_changes_entity ON changes(entity_id, field_path);
CREATE INDEX idx_etomb_producer_seq ON entities_tombstones(producer_device_id, seq);
CREATE INDEX idx_mtomb_producer_seq ON member_tombstones(producer_device_id, seq);
CREATE INDEX idx_conflicts_status ON conflicts(status, detected_at_hlc);
CREATE INDEX idx_cparticipants_change ON conflict_participants(change_id);
CREATE INDEX idx_events_calendar ON events(calendar_id, utc_start_ms);
CREATE INDEX idx_overrides_series ON occurrence_overrides(series_id);
`;
