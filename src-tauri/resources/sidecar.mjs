// src/application/build_info.ts
function getBuildInfo() {
  return {
    version: "0.2.0",
    commit: "4c6c77c84b1c0b5b146e7ad7263266411b5b8e83",
    dirty: !0,
    label: "4c6c77c84b1c-dirty"
  };
}

// src/persistence/bridges/sidecar_server.ts
import { createInterface } from "node:readline";

// src/persistence/bridges/event_core.ts
import { createHash as createHash2, randomUUID as randomUUID2 } from "node:crypto";

// src/persistence/database.ts
import Database from "better-sqlite3";

// src/persistence/schema.ts
var BLOB = (c) => `length(CAST(${c} AS BLOB))`, changesBytes = (r) => `${BLOB(r + ".payload")} + ${BLOB(r + ".causality_clock")} + ${BLOB(r + ".change_id")} + ${BLOB(r + ".entity_id")} + ${BLOB(r + ".field_path")} + 64`, pendingBytes = (r) => `${BLOB(r + ".record_payload")} + 64`, quarantineBytes = (r) => `${BLOB(r + ".raw_record")} + 64`;
function counterTriggers() {
  let add2 = (origin, bytes) => `INSERT INTO producer_bytes (origin, bytes) VALUES (${origin}, ${bytes}) ON CONFLICT(origin) DO UPDATE SET bytes = bytes + excluded.bytes;
     INSERT INTO producer_bytes (origin, bytes) VALUES ('*all', ${bytes}) ON CONFLICT(origin) DO UPDATE SET bytes = bytes + excluded.bytes;`, sub = (origin, bytes) => `UPDATE producer_bytes SET bytes = bytes - (${bytes}) WHERE origin = ${origin};
     UPDATE producer_bytes SET bytes = bytes - (${bytes}) WHERE origin = '*all';`, t = (name, ev, table, when, body) => `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${ev} ON ${table} ${when} BEGIN ${body} END;`;
  return [
    t("trg_bytes_changes_ins", "INSERT", "changes", "", add2("NEW.device_id", changesBytes("NEW"))),
    t("trg_bytes_changes_del", "DELETE", "changes", "", sub("OLD.device_id", changesBytes("OLD"))),
    t("trg_bytes_pending_ins", "INSERT", "pending_changes", "", add2("NEW.device_id", pendingBytes("NEW"))),
    t("trg_bytes_pending_del", "DELETE", "pending_changes", "", sub("OLD.device_id", pendingBytes("OLD"))),
    t("trg_bytes_quarantine_ins", "INSERT", "quarantine", "WHEN NEW.charged_to IS NOT NULL", add2("NEW.charged_to", quarantineBytes("NEW"))),
    t("trg_bytes_quarantine_del", "DELETE", "quarantine", "WHEN OLD.charged_to IS NOT NULL", sub("OLD.charged_to", quarantineBytes("OLD")))
  ].join(`
`);
}
var STORAGE_V15_SQL = `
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
${counterTriggers()}`, RECOUNT_PRODUCER_BYTES_SQL = `
DELETE FROM producer_bytes;
INSERT INTO producer_bytes (origin, bytes)
  SELECT k, SUM(n) FROM (
    SELECT device_id AS k, ${changesBytes("changes")} AS n FROM changes
    UNION ALL SELECT device_id, ${pendingBytes("pending_changes")} FROM pending_changes
    UNION ALL SELECT charged_to, ${quarantineBytes("quarantine")} FROM quarantine WHERE charged_to IS NOT NULL
  ) GROUP BY k;
INSERT INTO producer_bytes (origin, bytes) SELECT '*all', COALESCE(SUM(bytes), 0) FROM producer_bytes;`, HEX64 = "[0-9a-f]".repeat(64), BACKFILL_QUARANTINE_ORIGIN_SQL = `
UPDATE quarantine SET
  origin_device_id = CASE WHEN json_valid(raw_record) THEN (CASE WHEN json_type(raw_record, '$.device_id') = 'text'
      AND json_extract(raw_record, '$.device_id') GLOB 'd-${HEX64}'
      AND json_type(raw_record, '$.local_seq') = 'integer' AND json_extract(raw_record, '$.local_seq') > 0
      THEN json_extract(raw_record, '$.device_id') END) END,
  origin_seq = CASE WHEN json_valid(raw_record) THEN (CASE WHEN json_type(raw_record, '$.device_id') = 'text'
      AND json_extract(raw_record, '$.device_id') GLOB 'd-${HEX64}'
      AND json_type(raw_record, '$.local_seq') = 'integer' AND json_extract(raw_record, '$.local_seq') > 0
      THEN json_extract(raw_record, '$.local_seq') END) END;
UPDATE quarantine SET charged_to = COALESCE(origin_device_id, 'unattributed:legacy') WHERE charged_to IS NULL;`, DDL = `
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
-- DC-22 \xA72.4/D5: disabled reminders are STORED but INACTIVE (replicate,
-- merge, show in UI; never scheduled). NULL/1 = active; 0 = disabled.
ALTER TABLE reminders ADD COLUMN enabled INTEGER CHECK (enabled IN (0, 1));
-- DC-22 C.1 / DC-07 amendment D.1: time of day ("HH:MM") of a whole-day reminder; NULL = none chosen (counts as the default at fire time).
ALTER TABLE reminders ADD COLUMN at_time TEXT;

-- DC-22 \xA75.4/D2: per-event day-before reminder time for all-day events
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
    -- DC-28 \xA74.9: what the peer called itself at pairing (validated, or
    -- NULL). display_name keeps its DC-05 \xA73.1 meaning: the label the
    -- user assigned on THIS device (the nickname); "" = none.
    announced_name   TEXT,
    -- DC-27 v4: when the user unpaired this device on THIS device (ms); NULL while trusted.
    revoked_at       INTEGER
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

-- TD-006 / DC-16 \xA72.4 Tier 2: DURABLE hard block (NOT self-clearing).
-- Survives restart; removed ONLY by explicit user Unblock (\xA74.2) or
-- unpair/revocation. While a row exists, intake drops everything from that
-- producer before validation/parsing.
CREATE TABLE hard_blocks (
    producer_device_id TEXT PRIMARY KEY,
    first_triggered_at INTEGER NOT NULL,
    last_triggered_at  INTEGER NOT NULL,
    trigger_count      INTEGER NOT NULL CHECK (trigger_count > 0)
);

-- TD-006 / DC-16 \xA72.3: small durable per-producer tally (total invalid +
-- last-seen). Informs UI history across restarts ONLY; it NEVER triggers
-- blocking on its own \u2014 thresholds on the live in-memory window decide.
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

// src/domain/device_names.ts
var EDGE_ZS = /^\p{Zs}+|\p{Zs}+$/gu, RUN_ZS = /\p{Zs}+/gu, CC = /\p{Cc}/u, ZL_ZP = /[\p{Zl}\p{Zp}]/u, CO = /\p{Co}/u, CS = /\p{Cs}/u, CF_EXCEPT_ZWJ = /(?![‌‍])\p{Cf}/u;
function utf8Length(s) {
  let n2 = 0;
  for (let ch of s) {
    let cp = ch.codePointAt(0);
    n2 += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
  }
  return n2;
}
function codePointLength(s) {
  let n2 = 0;
  for (let _ of s) n2++;
  return n2;
}
function validateName(input) {
  if (typeof input != "string") return { ok: !1, rule: "not_string" };
  if (CS.test(input)) return { ok: !1, rule: "surrogate" };
  let s = input.normalize("NFC").replace(EDGE_ZS, "").replace(RUN_ZS, " ");
  return s === "" ? { ok: !0, name: null } : CC.test(s) ? { ok: !1, rule: "control" } : ZL_ZP.test(s) ? { ok: !1, rule: "line_separator" } : CO.test(s) ? { ok: !1, rule: "private_use" } : CF_EXCEPT_ZWJ.test(s) ? { ok: !1, rule: "format" } : codePointLength(s) > 32 ? { ok: !1, rule: "too_many_characters" } : utf8Length(s) > 64 ? { ok: !1, rule: "too_many_bytes" } : { ok: !0, name: s };
}
function announcedNameFromPeer(raw, senderDeviceId) {
  if (raw == null) return { name: null };
  let r = validateName(raw);
  return r.ok ? r.name === null ? { name: null } : senderDeviceId.startsWith(r.name) ? { name: null, ignored: "id_prefix" } : { name: r.name } : { name: null, ignored: r.rule };
}
var SYNC_DEVICE_ID = /^d-[0-9a-f]{64}$/;
function shortId(deviceId) {
  let id = typeof deviceId == "string" ? deviceId : "";
  return SYNC_DEVICE_ID.test(id) ? id.slice(2, 10) : id.slice(0, 8);
}
var SELF_LABEL = "This device";
function usable(v) {
  if (v == null || v === "") return null;
  let r = validateName(v);
  return r.ok ? r.name : null;
}
function deviceLabel(p) {
  return p.self_device_id && p.device_id === p.self_device_id ? SELF_LABEL : usable(p.nickname) ?? usable(p.announced_name) ?? `Device ${shortId(p.device_id)}`;
}
function disambiguateLabels(items) {
  let idsByLabel = /* @__PURE__ */ new Map();
  for (let it of items) {
    let ids = idsByLabel.get(it.label);
    ids === void 0 && idsByLabel.set(it.label, ids = /* @__PURE__ */ new Set()), ids.add(it.device_id);
  }
  return items.map(
    (it) => (idsByLabel.get(it.label)?.size ?? 0) > 1 ? `${it.label} (${shortId(it.device_id)})` : it.label
  );
}
function deviceNameViews(rows, selfDeviceId) {
  let base = rows.map((r) => {
    let nickname = usable(r.display_name), announced = usable(r.announced_name);
    return {
      device_id: r.device_id,
      short_id: shortId(r.device_id),
      announced_name: announced,
      nickname,
      label: deviceLabel({
        device_id: r.device_id,
        self_device_id: selfDeviceId,
        nickname,
        announced_name: announced
      })
    };
  }), labels = disambiguateLabels(base);
  return base.map((b, i) => ({ ...b, label: labels[i] }));
}

// src/application/reminder_engine.ts
var DEFAULT_ALL_DAY_REMINDER_TIME = "20:00";
var FIRST_SEEN_MARGIN_MS = 3e4;
function rebuildSchedule(events, reminders, nowMs, lastTickMs, onTimeFromMs, firstSeen) {
  let lateKey = (key2, fireAt) => {
    let seen = firstSeen?.get(key2);
    return seen !== void 0 && seen - fireAt > FIRST_SEEN_MARGIN_MS;
  }, out = [], byEntity = new Map(events.map((e) => [e.entity_id, e]));
  for (let rem of reminders) {
    let ev = byEntity.get(rem.entity_id);
    if (ev === void 0) continue;
    let startMs = ev.all_day === 1 || ev.utc_start_ms == null ? wallToMs(ev.start_wall) : ev.utc_start_ms;
    if (!Number.isFinite(startMs)) continue;
    let endMsFor = (fallbackMs) => ev.utc_end_ms != null ? ev.utc_end_ms : fallbackMs, fireAt;
    if (ev.all_day === 1) {
      let at = rem.at_time ?? DEFAULT_ALL_DAY_REMINDER_TIME;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) continue;
      let first = new Date(startMs), dayBefore = new Date(first.getFullYear(), first.getMonth(), first.getDate() - 1);
      if (fireAt = wallToMs(`${isoDate(dayBefore)}T${at}`), !Number.isFinite(fireAt)) continue;
      let endMs2 = endMsFor(startMs + 864e5);
      if (fireAt > nowMs)
        out.push(makeFire(rem, ev, fireAt, !1, endMs2));
      else if (endMs2 > nowMs) {
        if (lateKey(fireKey(rem, fireAt), fireAt)) continue;
        out.push(makeFire(rem, ev, fireAt, onTimeFromMs !== void 0 ? fireAt < onTimeFromMs : !0, endMs2));
      }
      continue;
    }
    if (fireAt = startMs - rem.minutes_before * 6e4, fireAt > nowMs) {
      out.push(makeFire(rem, ev, fireAt, !1, endMsFor(startMs + 36e5)));
      continue;
    }
    if (lateKey(fireKey(rem, fireAt), fireAt)) continue;
    let endMs = endMsFor(startMs + 36e5);
    if (endMs > nowMs) {
      let onTime = onTimeFromMs !== void 0 ? fireAt >= onTimeFromMs : lastTickMs != null && lastTickMs < fireAt;
      out.push(makeFire(rem, ev, fireAt, !onTime, endMs));
    }
  }
  return out.sort((a, b) => a.fire_at_ms - b.fire_at_ms);
}
function fireKey(rem, fireAtMs) {
  return `${rem.member_id}|${rem.entity_id}|${fireAtMs}`;
}
function makeFire(rem, ev, fireAtMs, missed, eventEndMs) {
  return {
    key: fireKey(rem, fireAtMs),
    member_id: rem.member_id,
    entity_id: rem.entity_id,
    title: ev.title,
    // pkg10 F4 (D6): all-day events have no meaningful time-of-day — label
    // the DAY, not a fabricated "00:00".
    event_start_label: ev.all_day === 1 ? ev.start_wall.replace("T", " ").slice(0, 10) : ev.start_wall.replace("T", " "),
    lead_text: ev.all_day === 1 ? "is tomorrow" : leadText(rem.minutes_before),
    fire_at_ms: fireAtMs,
    missed,
    event_end_ms: eventEndMs
  };
}
function leadText(minutes) {
  let parts = [["day", Math.floor(minutes / 1440)], ["hour", Math.floor(minutes % 1440 / 60)], ["minute", minutes % 60]].filter(([, n2]) => n2 > 0).map(([unit, n2]) => `${n2} ${unit}${n2 === 1 ? "" : "s"}`);
  return parts.length === 0 ? "starts now" : `starts in ${parts.join(" ")}`;
}
function wallToMs(wall) {
  let m = wall.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  return m ? new Date(
    +m[1],
    +m[2] - 1,
    +m[3],
    +m[4],
    +m[5],
    0,
    0
  ).getTime() : NaN;
}
function isoDate(d) {
  let p = (n2) => String(n2).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function filterDelivered(schedule, delivered) {
  return schedule.filter((f) => !delivered.has(f.key));
}
function renderNotification(f) {
  return f.missed ? {
    summary: `Missed reminder: ${f.title}`,
    body: `Was due ${f.event_start_label}`
  } : {
    summary: `${f.title} ${f.lead_text}`,
    body: `Starts ${f.event_start_label}`
  };
}

// src/domain/recurrence_conflicts.ts
var DAY_NAMES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"], JS_DAY_TO_NAME = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
function parseRule(rule) {
  let parts = rule.split(";").map((p) => p.trim()), freq = "DAILY", interval = 1, byDay = [], count = null, until = null;
  for (let part of parts) {
    let eq = part.indexOf("=");
    if (eq < 0) continue;
    let key2 = part.slice(0, eq).toUpperCase(), value = part.slice(eq + 1).trim();
    switch (key2) {
      case "FREQ": {
        let f = value.toUpperCase();
        (f === "DAILY" || f === "WEEKLY" || f === "MONTHLY" || f === "YEARLY") && (freq = f);
        break;
      }
      case "INTERVAL":
        interval = Math.max(1, parseInt(value, 10) || 1);
        break;
      case "BYDAY":
        byDay = value.split(",").map((d) => d.trim().toUpperCase()).filter((d) => DAY_NAMES.includes(d));
        break;
      case "COUNT":
        count = Math.max(1, parseInt(value, 10) || 1);
        break;
      case "UNTIL":
        until = value.replace(/[-T:]/g, "").slice(0, 8);
        break;
    }
  }
  return { freq, interval, byDay, count, until };
}
function pad(n2, width) {
  return String(n2).padStart(width, "0");
}
function formatId(d) {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}T${pad(d.getUTCHours(), 2)}${pad(d.getUTCMinutes(), 2)}${pad(d.getUTCSeconds(), 2)}`;
}
function dateOnlyId(d) {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}`;
}
function expandOccurrences(series, windowStartId, windowEndId, stats) {
  let rule = parseRule(series.recurrence_rule), m = series.base_start_wall.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/
  );
  if (!m) throw new Error(`bad base_start_wall: ${series.base_start_wall}`);
  let base = new Date(
    Date.UTC(
      +m[1],
      +m[2] - 1,
      +m[3],
      +m[4],
      +m[5],
      m[6] ? +m[6] : 0
    )
  ), winLoDate = windowStartId.replace(/\D/g, "").slice(0, 8), winHiDate = windowEndId.replace(/\D/g, "").slice(0, 8), winLo = `${winLoDate}T000000`, winHi = `${winHiDate}T235959`, out = [], hardCap = 1e4, maxOccurrences = rule.count ?? hardCap, generated = 0, emit = (d) => {
    let id = formatId(d);
    return generated++, stats && stats.generated++, id >= winLo && id <= winHi && out.push(id), generated >= maxOccurrences;
  }, baseWeek = ((d) => Math.floor((d.getTime() / 864e5 - 4) / 7))(base), baseDayName = JS_DAY_TO_NAME[base.getUTCDay()], examined = () => {
    stats && stats.generated++;
  }, pastWindow = (d) => dateOnlyId(d) > winHiDate, baseMidnight = Date.UTC(
    base.getUTCFullYear(),
    base.getUTCMonth(),
    base.getUTCDate()
  ), baseTOD = base.getTime() - baseMidnight;
  if (rule.freq === "DAILY") {
    for (let step = 0; ; step += rule.interval) {
      let d = new Date(base.getTime() + step * 864e5);
      if (rule.until !== null && dateOnlyId(d) > rule.until || step > 0 && d.getTime() - base.getTime() > hardCap * 864e5) break;
      if (pastWindow(d)) {
        examined();
        break;
      }
      if (emit(d)) break;
    }
    return out;
  }
  if (rule.freq === "WEEKLY") {
    let days = rule.byDay.length > 0 ? rule.byDay : [baseDayName], nameToOffset = {
      MO: 0,
      TU: 1,
      WE: 2,
      TH: 3,
      FR: 4,
      SA: 5,
      SU: 6
    }, offsets = days.map((n2) => nameToOffset[n2]).filter((o) => o !== void 0).sort((a, b) => a - b);
    for (let w = 0; ; w += rule.interval) {
      let weekStart = new Date((4 + (baseWeek + w) * 7) * 864e5 + baseTOD);
      if (rule.until !== null && dateOnlyId(weekStart) > rule.until || weekStart.getTime() - base.getTime() > hardCap * 864e5 || pastWindow(weekStart)) break;
      for (let off of offsets) {
        let d = new Date(weekStart.getTime() + off * 864e5);
        if (d.getTime() < base.getTime()) {
          examined();
          continue;
        }
        if (rule.until !== null && dateOnlyId(d) > rule.until) break;
        if (pastWindow(d))
          return examined(), out;
        if (emit(d)) return out;
      }
    }
    return out;
  }
  if (rule.freq === "YEARLY") {
    for (let yi = 0; ; yi += rule.interval) {
      let d = new Date(
        Date.UTC(
          base.getUTCFullYear() + yi,
          base.getUTCMonth(),
          1,
          base.getUTCHours(),
          base.getUTCMinutes(),
          base.getUTCSeconds()
        )
      );
      if (d.setUTCDate(base.getUTCDate()), Number.isNaN(d.getTime()) || yi > hardCap * rule.interval) break;
      if (d.getUTCDate() !== base.getUTCDate()) {
        examined();
        continue;
      }
      if (rule.until !== null && dateOnlyId(d) > rule.until) break;
      if (pastWindow(d)) {
        examined();
        break;
      }
      if (emit(d)) break;
    }
    return out;
  }
  let dayOfMonth = base.getUTCDate();
  for (let mi = 0; ; mi += rule.interval) {
    let d = new Date(
      Date.UTC(
        base.getUTCFullYear(),
        base.getUTCMonth() + mi,
        1,
        base.getUTCHours(),
        base.getUTCMinutes(),
        base.getUTCSeconds()
      )
    );
    if (d.setUTCDate(dayOfMonth), Number.isNaN(d.getTime()) || mi > hardCap * rule.interval) break;
    if (d.getUTCDate() !== dayOfMonth) {
      examined();
      continue;
    }
    if (rule.until !== null && dateOnlyId(d) > rule.until || mi > hardCap * rule.interval) break;
    if (pastWindow(d)) {
      examined();
      break;
    }
    if (emit(d)) break;
  }
  return out;
}

// src/domain/wall_time.ts
function pad2(n2) {
  return String(n2).padStart(2, "0");
}
function msFromWallId(id) {
  let digits = id.replace(/\D/g, ""), y = +digits.slice(0, 4), mo = +digits.slice(4, 6), dd = +digits.slice(6, 8), hh = +digits.slice(8, 10) || 0, mi = +digits.slice(10, 12) || 0, ss = +digits.slice(12, 14) || 0;
  return new Date(y, mo - 1, dd, hh, mi, ss, 0).getTime();
}
function baseStartWall(ms) {
  let d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// src/application/reminder_tick.ts
function formatTickProblem(p) {
  return `[tide] reminder schedule: recurring event not expanded (${p.errorName}); only its first occurrence can fire: series=${p.seriesId} event=${p.eventId}`;
}
function allDayEndMs(endDate, startMs) {
  let m = endDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3] + 1).getTime() : new Date(new Date(startMs).getFullYear(), new Date(startMs).getMonth(), new Date(startMs).getDate() + 1).getTime();
}
function allDaySpanDays(startDate, endDate) {
  let a = startDate?.match(/^(\d{4})-(\d{2})-(\d{2})/), b = endDate?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!a || !b) return 1;
  let days = Math.round((Date.UTC(+b[1], +b[2] - 1, +b[3]) - Date.UTC(+a[1], +a[2] - 1, +a[3])) / 864e5) + 1;
  return Math.max(days, 1);
}
function buildTickSchedule(db, nowMs, lastTickMs, onProblem, onTimeFromMs, opts = {}) {
  let baseEvents = db.prepare(
    `SELECT e.event_id AS entity_id, e.title,
              e.utc_start_ms, e.utc_end_ms,
              COALESCE(e.start_wall, e.start_date || 'T00:00') AS start_wall,
              COALESCE(e.end_wall, e.end_date || 'T23:59')      AS end_wall,
              e.all_day, e.start_date, e.end_date
       FROM events e
       WHERE EXISTS (SELECT 1 FROM reminders r WHERE r.entity_id = e.event_id AND (r.enabled IS NULL OR r.enabled = 1))${opts.eventId !== void 0 ? " AND e.event_id = ?" : ""}`
  ).all(...opts.eventId !== void 0 ? [opts.eventId] : []), seriesRows = db.prepare("SELECT s.series_id, s.base_event_id, s.recurrence_rule FROM series s").all(), seriesByBase = new Map(seriesRows.map((s) => [s.base_event_id, s])), overridesFor = db.prepare(
    `SELECT recurrence_id, cancelled, title, start_wall, end_wall
     FROM occurrence_overrides WHERE series_id = ?`
  ), WIN_LO = `${new Date(nowMs - 25 * 36e5).getFullYear()}0101T000000`, WIN_HI = `${new Date(nowMs).getFullYear() + 1}1231T235959`, events = [], occurrencesOf = /* @__PURE__ */ new Map();
  for (let ev0 of baseEvents) {
    let allDay = ev0.all_day === 1, timed = !allDay && ev0.utc_start_ms != null, ev = timed ? { ...ev0, start_wall: baseStartWall(ev0.utc_start_ms) } : ev0, spanDays = allDay ? allDaySpanDays(ev0.start_date, ev0.end_date) : 1;
    allDay && (ev = { ...ev, utc_start_ms: null, utc_end_ms: allDayEndMs(ev0.end_date, wallMs(ev0.start_wall)) });
    let row = seriesByBase.get(ev.entity_id);
    if (!row || !(timed || allDay)) {
      events.push(ev);
      continue;
    }
    let occIds = [];
    try {
      occIds = expandOccurrences(
        {
          series_id: row.series_id,
          base_start_wall: ev.start_wall,
          // full "YYYY-MM-DDTHH:MM", as the calendar builds it
          tz_id: "local",
          recurrence_rule: row.recurrence_rule
        },
        WIN_LO,
        WIN_HI
      );
    } catch (err2) {
      onProblem?.({
        kind: "series_expansion_failed",
        seriesId: row.series_id,
        eventId: ev.entity_id,
        errorName: err2 instanceof Error ? err2.name : "Error"
      }), events.push(ev);
      continue;
    }
    if (occIds.length === 0) {
      events.push(ev);
      continue;
    }
    let overrides = new Map(
      overridesFor.all(row.series_id).map((o) => [o.recurrence_id, o])
    ), durMs = Math.max((ev.utc_end_ms ?? 0) - ev.utc_start_ms, 0), kept = [];
    for (let occId of occIds) {
      let ov = overrides.get(occId);
      if (ov?.cancelled) continue;
      let startMs = ov?.start_wall ? msFromWallId(ov.start_wall) : msFromWallId(occId), id = `${ev.entity_id}#${occId}`;
      if (kept.push(id), allDay) {
        let d0 = new Date(startMs), endMs2 = ov?.end_wall ? msFromWallId(ov.end_wall) : new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + spanDays).getTime();
        events.push({
          ...ev,
          entity_id: id,
          title: ov?.title ?? ev.title,
          start_wall: baseStartWall(startMs),
          utc_start_ms: null,
          utc_end_ms: endMs2
        });
        continue;
      }
      let endMs = ov?.end_wall ? msFromWallId(ov.end_wall) : startMs + durMs;
      events.push({
        ...ev,
        entity_id: id,
        title: ov?.title ?? ev.title,
        start_wall: baseStartWall(startMs),
        utc_start_ms: startMs,
        utc_end_ms: endMs
      });
    }
    occurrencesOf.set(ev.entity_id, kept);
  }
  let baseReminders = db.prepare(
    // DC-22 D5: disabled reminders (enabled = 0) are stored but INACTIVE
    // (NULL/1 = active). at_time: whole-day reminder time (DC-22 C.1).
    `SELECT member_id, entity_id, minutes_before, at_time FROM reminders
       WHERE (enabled IS NULL OR enabled = 1)${opts.eventId !== void 0 ? " AND entity_id = ?" : ""}`
  ).all(...opts.eventId !== void 0 ? [opts.eventId] : []), reminders = [];
  for (let rem of baseReminders) {
    let occ = occurrencesOf.get(rem.entity_id);
    if (occ === void 0) reminders.push(rem);
    else for (let id of occ) reminders.push({ ...rem, entity_id: id });
  }
  let firstSeen = opts.ignoreNotes === !0 ? void 0 : loadFirstSeen(db);
  return rebuildSchedule(events, reminders, nowMs, lastTickMs, onTimeFromMs, firstSeen);
}
function loadFirstSeen(db) {
  let rows = db.prepare("SELECT schedule_key, first_seen_ms FROM reminder_first_seen").all();
  return new Map(rows.map((r) => [r.schedule_key, r.first_seen_ms]));
}
function wallMs(wall) {
  return msFromWallId(wall);
}
function computeDueReminders(db, nowMs, lastTickMs, delivered, onProblem, onTimeFromMs) {
  let schedule = buildTickSchedule(db, nowMs, lastTickMs, onProblem, onTimeFromMs);
  return filterDelivered(schedule, delivered).filter((f) => f.fire_at_ms <= nowMs);
}
function computeUpcomingReminders(db, nowMs, delivered, limit, onProblem, onTimeFromMs) {
  let schedule = buildTickSchedule(db, nowMs, null, onProblem, onTimeFromMs);
  return filterDelivered(schedule, delivered).sort((a, b) => a.fire_at_ms - b.fire_at_ms || (a.key < b.key ? -1 : 1)).slice(0, limit);
}

// src/persistence/reminder_first_seen.ts
function affectedEvent(db, record) {
  switch (record.entity_type) {
    case "event":
    case "reminder":
      return record.entity_id;
    case "series": {
      let base = record.payload.base_event_id;
      return typeof base == "string" ? base : db.prepare("SELECT base_event_id FROM series WHERE series_id = ?").get(record.entity_id)?.base_event_id ?? null;
    }
    case "occurrence_override":
      return db.prepare("SELECT base_event_id FROM series WHERE series_id = ?").get(record.entity_id)?.base_event_id ?? null;
    default:
      return null;
  }
}
function scheduledTimes(db, eventId, nowMs) {
  if (!(db.prepare("SELECT 1 FROM reminders WHERE entity_id = ? LIMIT 1").get(eventId) !== void 0)) return /* @__PURE__ */ new Map();
  let out = /* @__PURE__ */ new Map();
  for (let f of buildTickSchedule(db, nowMs, null, void 0, void 0, { eventId, ignoreNotes: !0 }))
    out.set(f.key, f);
  return out;
}
function applyWithFirstSeen(db, record, apply) {
  if (!db.inTransaction) throw new Error("applyWithFirstSeen must run inside the apply transaction");
  let nowMs = Date.now(), eventBefore = affectedEvent(db, record);
  db.exec("SAVEPOINT first_seen_apply");
  let result, eventAfter, candidates;
  try {
    if (result = apply(), eventAfter = affectedEvent(db, record) ?? eventBefore, candidates = [], eventAfter !== null)
      for (let [key2, f] of scheduledTimes(db, eventAfter, nowMs)) {
        if (nowMs - f.fire_at_ms <= FIRST_SEEN_MARGIN_MS) continue;
        let end = f.event_end_ms;
        end === void 0 || end <= nowMs || candidates.push([key2, f]);
      }
    if (candidates.length === 0)
      return db.exec("RELEASE first_seen_apply"), result;
    db.exec("ROLLBACK TO first_seen_apply");
    let before = eventBefore === null ? /* @__PURE__ */ new Map() : scheduledTimes(db, eventBefore, nowMs);
    result = apply(), db.exec("RELEASE first_seen_apply");
    let insert = db.prepare(
      "INSERT OR IGNORE INTO reminder_first_seen (schedule_key, event_id, first_seen_ms, ends_at_ms) VALUES (?,?,?,?)"
    );
    for (let [key2, f] of candidates)
      before.has(key2) || insert.run(key2, eventAfter, nowMs, f.event_end_ms);
    return result;
  } catch (err2) {
    try {
      db.exec("ROLLBACK TO first_seen_apply"), db.exec("RELEASE first_seen_apply");
    } catch {
    }
    throw err2;
  }
}

// src/sync/record_limits.ts
var LIMITS = {
  recordBytes: 131072,
  title: 500,
  notes: 5e3,
  occurrenceTitle: 500,
  calendarTitle: 200,
  color: 64,
  recurrenceRule: 1e3,
  idField: 128,
  fieldPath: 256,
  tzId: 64,
  wallString: 32,
  nesting: 8,
  originBytes: 301989888,
  globalBytes: 2415919104,
  unattributedBytes: 1048576,
  haywireCount: 1e5,
  haywireWindowMs: 864e5
}, ID_RE = /^d-[0-9a-f]{64}$/;
function isDeviceId(s) {
  return typeof s == "string" && ID_RE.test(s);
}
function recordBytes(record) {
  let n2 = jsonBytes(record);
  return n2 >= 0 ? n2 : Buffer.byteLength(JSON.stringify(record), "utf8");
}
function jsonBytes(v) {
  if (v === null) return 4;
  switch (typeof v) {
    case "boolean":
      return v ? 4 : 5;
    case "number":
      return Number.isFinite(v) ? String(v).length : 4;
    case "string":
      return stringBytes(v);
    case "object": {
      if (typeof v.toJSON == "function") return -1;
      let total = 2;
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          let n2 = jsonBytes(v[i]);
          if (n2 < 0) return -1;
          total += n2 + (i > 0 ? 1 : 0);
        }
        return total;
      }
      let first = !0;
      for (let k of Object.keys(v)) {
        let val = v[k];
        if (val === void 0 || typeof val == "function" || typeof val == "symbol") return -1;
        let n2 = jsonBytes(val);
        if (n2 < 0) return -1;
        total += stringBytes(k) + 1 + n2 + (first ? 0 : 1), first = !1;
      }
      return total;
    }
    default:
      return -1;
  }
}
function stringBytes(s) {
  let n2 = 2;
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c === 34 || c === 92 || c === 8 || c === 12 || c === 10 || c === 13 || c === 9) n2 += 2;
    else if (c < 32) n2 += 6;
    else if (c < 128) n2 += 1;
    else if (c < 2048) n2 += 2;
    else if (c >= 55296 && c <= 56319) {
      let d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      d >= 56320 && d <= 57343 ? (n2 += 4, i++) : n2 += 6;
    } else c >= 56320 && c <= 57343 ? n2 += 6 : n2 += 3;
  }
  return n2;
}
function usableOrigin(raw) {
  if (typeof raw != "object" || raw === null || Array.isArray(raw)) return null;
  let r = raw;
  return !isDeviceId(r.device_id) || typeof r.local_seq != "number" || !Number.isInteger(r.local_seq) || r.local_seq <= 0 ? null : { origin: r.device_id, seq: r.local_seq };
}
var isObj = (v) => typeof v == "object" && v !== null && !Array.isArray(v);
function depthOf(v, cap) {
  let max = 0, stack = [[v, 1]];
  for (; stack.length > 0; ) {
    let [cur, d] = stack.pop();
    if (!(typeof cur != "object" || cur === null)) {
      if (d > max && (max = d), max > cap) return max;
      for (let c of Array.isArray(cur) ? cur : Object.values(cur)) stack.push([c, d + 1]);
    }
  }
  return max;
}
function fieldViolation(rec) {
  let L2 = LIMITS, over = (field, s, limit) => typeof s == "string" && s.length > limit ? { kind: "field_too_long", field, limit, actual: s.length } : null, v = over("entity_id", rec.entity_id, L2.idField) ?? over("field_path", rec.field_path, L2.fieldPath);
  if (v !== null) return v;
  let payload = isObj(rec.payload) ? rec.payload : {}, value = payload.value, path = typeof rec.field_path == "string" ? rec.field_path : "", type = rec.entity_type, eventFields2 = (o) => over("title", o.title, L2.title) ?? over("description", o.description, L2.notes) ?? over("tz_id", o.tz_id, L2.tzId) ?? over("start_wall", o.start_wall, L2.wallString) ?? over("end_wall", o.end_wall, L2.wallString) ?? over("start_date", o.start_date, L2.wallString) ?? over("end_date", o.end_date, L2.wallString);
  if (type === "event")
    path === "title" ? v = over("title", value, L2.title) : path === "description" ? v = over("description", value, L2.notes) : isObj(value) && (v = eventFields2(value));
  else if (type === "calendar")
    path === "title" ? v = over("calendar_title", value, L2.calendarTitle) : path === "color" && (v = over("color", value, L2.color));
  else if (type === "series")
    path === "recurrence_rule" && (v = over("recurrence_rule", value, L2.recurrenceRule));
  else if (type === "occurrence_override") {
    let m = /^overrides\.([^.]+)\.([a-z_]+)$/.exec(path);
    if (m !== null && (v = over("recurrence_id", m[1], L2.idField), v === null)) {
      let f = m[2];
      v = f === "title" ? over("title", value, L2.occurrenceTitle) : f === "tz_id" ? over("tz_id", value, L2.tzId) : f === "start_wall" || f === "end_wall" ? over(f, value, L2.wallString) : null;
    }
  } else if (type === "reminder") {
    let m = /^reminders\.(.+)$/.exec(path);
    m !== null && (v = over("member_id", m[1], L2.idField)), v = v ?? over("member_id", payload.member_id, L2.idField);
  }
  return v !== null ? v : null;
}
var MEASURE_DEPTH = 64;
function measuredBytes(record) {
  return depthOf(record, MEASURE_DEPTH) > MEASURE_DEPTH ? 1 / 0 : recordBytes(record);
}
function depthViolation(record) {
  let cap = LIMITS.nesting + 1, whole = depthOf(record, cap);
  if (whole <= cap) return null;
  let payload = isObj(record) ? depthOf(record.payload, LIMITS.nesting) : 0;
  return payload > LIMITS.nesting ? { kind: "field_too_long", field: "payload", limit: LIMITS.nesting, actual: payload } : { kind: "field_too_long", field: "record", limit: cap, actual: whole };
}
function checkRecordLimits(record, opts = {}) {
  let deep = depthViolation(record);
  if (deep !== null) return deep;
  let size = recordBytes(record);
  if (size > LIMITS.recordBytes) return { kind: "record_too_large", field: "record", limit: LIMITS.recordBytes, actual: size };
  if (!isObj(record)) return null;
  if (opts.ids === !1) return fieldViolation(record);
  if (!isDeviceId(record.device_id)) return { kind: "bad_id", field: "device_id", limit: 66, actual: String(record.device_id).length };
  let clock = record.causality_clock;
  if (isObj(clock)) {
    for (let k of Object.keys(clock)) if (!isDeviceId(k)) return { kind: "bad_id", field: "causality_clock", limit: 66, actual: k.length };
  }
  return fieldViolation(record);
}
var n = (x) => x.toLocaleString("en-US"), RecordLimitError = class extends Error {
  constructor(message, violation, entityId, untyped) {
    super(message);
    this.violation = violation;
    this.entityId = entityId;
    this.untyped = untyped;
    this.name = "RecordLimitError";
  }
  violation;
  entityId;
  untyped;
};
function limitError(v, entityId, clockEntries) {
  let generic = "This change is too big to keep and share. Shorten the text and save again.", untypedGeneric = (t) => `Tide could not finish this: a change to "${t}" is too big to keep and share. Shorten the text first, then try again.`;
  if (clockEntries !== null) {
    let m = `Tide cannot save changes right now: this device's list of other devices has grown to an unusual size (${n(clockEntries)} entries; a normal group has fewer than 20). This points to a damaged or hostile paired device. Nothing was saved. Your calendar stays readable.`;
    return new RecordLimitError(m, v, entityId, () => m);
  }
  if (v.kind === "record_too_large") return new RecordLimitError(generic, v, entityId, untypedGeneric);
  let untyped = (word) => (t) => `Tide could not finish this: the ${word} of "${t}" is longer than the limit (${n(v.actual)} characters, the most is ${n(v.limit)}). Shorten the ${word} first, then try again.`;
  return v.field === "title" ? new RecordLimitError(`The title is too long: ${n(v.actual)} characters, the most is ${n(v.limit)}.`, v, entityId, untyped("title")) : v.field === "calendar_title" ? new RecordLimitError(`The calendar name is too long: ${n(v.actual)} characters, the most is ${n(v.limit)}.`, v, entityId, untyped("name")) : v.field === "description" ? new RecordLimitError(
    `The notes are too long: ${n(v.actual)} characters, the most Tide can keep and share is ${n(v.limit)}. Shorten them and save again. Nothing was saved.`,
    v,
    entityId,
    untyped("notes")
  ) : v.field === "recurrence_rule" ? new RecordLimitError("The repeat pattern is too long to keep and share.", v, entityId, untyped("repeat pattern")) : new RecordLimitError(generic, v, entityId, untypedGeneric);
}

// src/sync/change_record.ts
function changeId(deviceId, localSeq) {
  return `${deviceId}:${localSeq}`;
}
var ChangeRecordError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "ChangeRecordError";
  }
  code;
}, OPERATIONS = [
  "set",
  "remove",
  "member_add",
  "member_update",
  "member_remove"
], ENTITY_TYPES = [
  "calendar",
  "event",
  "series",
  "occurrence_override",
  "reminder",
  "tombstone-marker"
];
function validateChangeRecord(r) {
  if (typeof r != "object" || r === null)
    throw new ChangeRecordError("missing_field", "record is not an object");
  let rec = r;
  if (rec.tide_stub === "too_large")
    throw typeof rec.size != "number" || !Number.isInteger(rec.size) || rec.size < 0 ? new ChangeRecordError("missing_field", "stub size must be a non-negative integer") : rec.device_id !== void 0 && !isDeviceId(rec.device_id) ? new ChangeRecordError("bad_id", "bad_id: stub device_id has the wrong format") : rec.local_seq !== void 0 && (typeof rec.local_seq != "number" || !Number.isInteger(rec.local_seq) || rec.local_seq <= 0) ? new ChangeRecordError("bad_seq", "stub local_seq must be a positive integer") : rec.change_id !== void 0 && (typeof rec.device_id != "string" || rec.change_id !== changeId(rec.device_id, rec.local_seq)) ? new ChangeRecordError("id_mismatch", "stub change_id does not match its device and number") : new ChangeRecordError("record_too_large", `record_too_large: ${rec.size} bytes`);
  for (let key2 of [
    "change_id",
    "device_id",
    "entity_id",
    "field_path"
  ])
    if (typeof rec[key2] != "string" || rec[key2].length === 0)
      throw new ChangeRecordError("missing_field", `invalid ${key2}`);
  if (typeof rec.local_seq != "number" || !Number.isInteger(rec.local_seq) || rec.local_seq <= 0)
    throw new ChangeRecordError("bad_seq", "local_seq must be a positive integer");
  if (typeof rec.operation != "string" || !OPERATIONS.includes(rec.operation))
    throw new ChangeRecordError("bad_operation", `invalid operation ${String(rec.operation)}`);
  if (typeof rec.entity_type != "string" || !ENTITY_TYPES.includes(rec.entity_type))
    throw new ChangeRecordError("bad_entity_type", `invalid entity_type ${String(rec.entity_type)}`);
  let cc = rec.causality_clock;
  if (typeof cc != "object" || cc === null || Array.isArray(cc))
    throw new ChangeRecordError("missing_field", "causality_clock must be an object");
  for (let [k, v] of Object.entries(cc))
    if (typeof k != "string" || typeof v != "number" || !Number.isInteger(v) || v < 0)
      throw new ChangeRecordError("missing_field", `causality_clock[${k}] invalid`);
  if (typeof rec.hlc_timestamp != "number" || !Number.isFinite(rec.hlc_timestamp))
    throw new ChangeRecordError("missing_field", "hlc_timestamp must be a finite number");
  {
    let stack = [rec.payload];
    for (; stack.length > 0; ) {
      let cur = stack.pop();
      if (typeof cur == "number" && !Number.isFinite(cur))
        throw new ChangeRecordError(
          "missing_field",
          "payload contains a non-finite number (NaN/Infinity from 1e999-style JSON overflow)"
        );
      Array.isArray(cur) ? stack.push(...cur) : typeof cur == "object" && cur !== null && stack.push(...Object.values(cur));
    }
  }
  let expected = changeId(rec.device_id, rec.local_seq);
  if (rec.change_id !== expected)
    throw new ChangeRecordError("id_mismatch", `change_id ${rec.change_id} != ${expected}`);
  let violation = checkRecordLimits(rec);
  if (violation !== null)
    throw new ChangeRecordError(
      violation.kind,
      `${violation.kind}: ${violation.field} ${violation.actual} (limit ${violation.limit})`
    );
  return Object.freeze({ ...rec });
}

// src/persistence/conflict_state.ts
import { randomUUID } from "node:crypto";

// src/persistence/prepared.ts
var prepared = /* @__PURE__ */ new WeakMap();
function prep(db, sql) {
  let m = prepared.get(db);
  m === void 0 && prepared.set(db, m = /* @__PURE__ */ new Map());
  let st = m.get(sql);
  return st === void 0 && m.set(sql, st = db.prepare(sql)), st;
}

// src/persistence/separation.ts
import { createHash } from "node:crypto";
function sepIdFor(seriesId, rid) {
  return "evt-sep-" + createHash("sha256").update(`tide-sep-v1|${seriesId}|${rid}`).digest("hex").slice(0, 32);
}
var memberIdFor = (sepId, baseMember) => "rem-sep-" + createHash("sha256").update(`${sepId}|${baseMember}`).digest("hex").slice(0, 32), byId = (a, b) => a.change_id < b.change_id ? -1 : a.change_id > b.change_id ? 1 : 0, maximal = (xs) => xs.filter((x) => !xs.some((y) => covers(y, x))).sort(byId);
function pad3(n2, w = 2) {
  return String(n2).padStart(w, "0");
}
function wallStr(ms) {
  let d = new Date(ms);
  return `${d.getFullYear()}-${pad3(d.getMonth() + 1)}-${pad3(d.getDate())}T${pad3(d.getHours())}:${pad3(d.getMinutes())}:${pad3(d.getSeconds())}`;
}
function wallToMs2(s) {
  let a = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(s) ?? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  return a ? new Date(+a[1], +a[2] - 1, +a[3], +a[4], +a[5], a[6] ? +a[6] : 0).getTime() : null;
}
var startOf = (c) => {
  let v = c.payload.value;
  return v && typeof v.startMs == "number" ? v.startMs : null;
}, ruleOf = (c) => {
  let v = c.payload.value;
  return typeof v == "string" ? v : null;
}, planMemo = /* @__PURE__ */ new WeakMap();
function separatedDates(h2, sid) {
  let memo = planMemo.get(h2);
  memo === void 0 && planMemo.set(h2, memo = /* @__PURE__ */ new Map());
  let hit = memo.get(sid);
  if (hit !== void 0) return hit;
  let chain = [];
  for (let s = sid; s !== void 0 && !memo.has(s); s = parentSeries(h2, s))
    memo.set(s, []), chain.push(s);
  for (let s of chain.reverse()) memo.set(s, compute(h2, s));
  return memo.get(sid);
}
function parentSeries(h2, sid) {
  let c = creatingChange(h2, sid, !0), base = c === null ? "" : c.payload.base_event_id;
  return base.startsWith("evt-sep-") ? h2.sepIndex(sepIdFor).get(base)?.seriesId : void 0;
}
function compute(h2, sid) {
  if (!h2.changes(sid).some((c) => c.entity_type === "occurrence_override" && c.operation === "set")) return [];
  let creating = creatingChange(h2, sid, !0);
  if (creating === null) return [];
  let baseId = creating.payload.base_event_id;
  if (baseId.startsWith("evt-sep-") && sepInfoOf(h2, baseId) === null) return [];
  let sc = h2.validChanges(sid), ovs = sc.filter((c) => c.entity_type === "occurrence_override" && c.operation === "set");
  if (ovs.length === 0) return [];
  let ruleChanges = sc.filter((c) => c.entity_type === "series" && c.field_path === "recurrence_rule" && c.operation === "set" && ruleOf(c) !== null), startChanges = h2.validChanges(baseId).filter((c) => c.entity_type === "event" && c.operation === "set" && (c.field_path === "schedule" || c.field_path === "event") && startOf(c) !== null);
  if (ruleChanges.length === 0 || startChanges.length === 0) return [];
  let RS = [...ruleChanges, ...startChanges], expMemo = /* @__PURE__ */ new Map(), expansion = (rule, startMs) => {
    let key2 = `${rule}|${startMs}`, s = expMemo.get(key2);
    if (s === void 0) {
      let wall = wallStr(startMs), pr = parseRule(rule), baseYear = +wall.slice(0, 4), endYear = pr.until ? Math.max(baseYear, +pr.until.slice(0, 4)) + 1 : baseYear + 10;
      s = new Set(expandOccurrences({ series_id: sid, base_start_wall: wall, tz_id: "", recurrence_rule: rule }, `${baseYear}0101T000000`, `${endYear}1231T235959`)), expMemo.set(key2, s);
    }
    return s;
  }, expOf = /* @__PURE__ */ new Map(), expansionAt = (R) => {
    let e = expOf.get(R.change_id);
    if (e === void 0) {
      let isRule = R.entity_type === "series", pastRules = isRule ? [R] : maximal(ruleChanges.filter((y) => covers(R, y))), pastStarts = isRule ? maximal(startChanges.filter((y) => covers(R, y))) : [R];
      e = pastRules[0] === void 0 || pastStarts[0] === void 0 ? null : expansion(ruleOf(pastRules[0]), startOf(pastStarts[0])), expOf.set(R.change_id, e);
    }
    return e;
  }, wholeOf = /* @__PURE__ */ new Map(), holdsWhole = (R) => {
    let w = wholeOf.get(R.change_id);
    return w === void 0 && (w = baseId.startsWith("evt-sep-") || h2.validChanges(baseId).some((y) => y.entity_type === "event" && y.field_path === "event" && y.operation === "set" && (y.change_id === R.change_id || covers(R, y))), wholeOf.set(R.change_id, w)), w;
  }, ruleSeenBy = (R, o) => {
    if (R.entity_type === "series" || !holdsWhole(R)) return null;
    let r = maximal(ruleChanges.filter((y) => covers(o, y)))[0];
    return r === void 0 ? null : expansion(ruleOf(r), startOf(R));
  }, rids = /* @__PURE__ */ new Set();
  for (let o of ovs) {
    let m = /^overrides\.([^.]+)\./.exec(o.field_path);
    m && rids.add(m[1]);
  }
  let out = [];
  for (let rid of [...rids].sort()) {
    let mine = ovs.filter((o) => o.field_path.startsWith(`overrides.${rid}.`)), ex = RS.filter(
      (R) => mine.some((o) => {
        if (covers(o, R)) return !1;
        let e = expansionAt(R) ?? ruleSeenBy(R, o);
        return e !== null && !e.has(rid);
      })
    ).sort(byId);
    if (ex.length === 0) continue;
    let perField = /* @__PURE__ */ new Map();
    for (let o of mine) {
      let f = o.field_path.slice(`overrides.${rid}.`.length);
      perField.set(f, [...perField.get(f) ?? [], o]);
    }
    let content = !1;
    for (let [f, cs] of perField) f !== "cancelled" && maximal(cs).length > 0 && (content = !0);
    out.push({ seriesId: sid, rid, baseId, sepId: sepIdFor(sid, rid), anchor: ex[0], appointment: content });
  }
  return out;
}
function sepInfoOf(h2, id) {
  if (!id.startsWith("evt-sep-")) return null;
  let e = h2.sepIndex(sepIdFor).get(id);
  return e === void 0 ? null : separatedDates(h2, e.seriesId).find((s) => s.rid === e.rid && s.appointment) ?? null;
}
var baseMemo = /* @__PURE__ */ new WeakMap();
function baseAt(h2, info) {
  let hit = baseMemo.get(info.anchor);
  if (hit !== void 0) return hit;
  let pick = (field) => {
    let cs = candidatesOf(h2, info.baseId, field).filter(
      (x) => !x.entityRemove && h2.valid(x.c) && (x.c.change_id === info.anchor.change_id || covers(info.anchor, x.c))
    );
    return cs.filter((x) => !cs.some((y) => y !== x && covers(y.c, x.c))).sort((a, b2) => byId(a.c, b2.c))[0];
  }, sched = pick("schedule")?.value, b = {
    title: pick("title")?.value ?? "",
    description: pick("description")?.value ?? "",
    allDay: sched?.allDay === !0,
    length: sched ? sched.endMs - sched.startMs : 36e5
  };
  return baseMemo.set(info.anchor, b), b;
}
function ridStart(info, b) {
  let ms = wallToMs2(info.rid) ?? 0;
  if (!b.allDay) return ms;
  let d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function scheduleFrom(info, b, startWall, endWall) {
  let start = ridStart(info, b);
  if (startWall !== void 0) {
    let ms = wallToMs2(startWall);
    if (ms !== null) {
      let d = new Date(ms);
      start = b.allDay ? new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() : ms;
    }
  }
  let end = start + b.length;
  if (endWall !== void 0) {
    let ms = wallToMs2(endWall);
    ms !== null && ms >= start && (end = ms);
  }
  return scheduleValue({ startMs: start, endMs: end, allDay: b.allDay });
}
var defaultsMemo = /* @__PURE__ */ new WeakMap();
function sepDefaults(h2, info) {
  let hit = defaultsMemo.get(info.anchor);
  if (hit !== void 0 && hit.sepId === info.sepId) return hit;
  let b = baseAt(h2, info), fields = /* @__PURE__ */ new Map();
  fields.set("title", mkDefault(info.anchor, b.title)), fields.set("description", mkDefault(info.anchor, b.description)), fields.set("schedule", mkDefault(info.anchor, scheduleFrom(info, b, void 0, void 0)));
  let members = /* @__PURE__ */ new Map(), perMember = /* @__PURE__ */ new Map();
  for (let c of h2.validChanges(info.baseId))
    c.entity_type !== "reminder" || !c.field_path.startsWith("reminders.") || (c.change_id === info.anchor.change_id || covers(info.anchor, c)) && perMember.set(c.field_path, [...perMember.get(c.field_path) ?? [], c]);
  for (let [field, cs] of perMember) {
    let top = maximal(cs)[0];
    if (top === void 0 || top.operation === "member_remove") continue;
    let v = reminderValue(top.payload.value);
    members.set(memberIdFor(info.sepId, field.slice(10)), mkDefault(info.anchor, v));
  }
  let d = { fields, members, sepId: info.sepId };
  return defaultsMemo.set(info.anchor, d), d;
}
function sepCandidates(h2, info, field) {
  let b = baseAt(h2, info), sc = h2.validChanges(info.seriesId), prefix = `overrides.${info.rid}.`, mine = sc.filter((o) => o.entity_type === "occurrence_override" && o.operation === "set" && o.field_path.startsWith(prefix)), out = [];
  if (field === "title")
    for (let o of mine) {
      let v = o.payload.value;
      o.field_path === `${prefix}title` && typeof v == "string" && out.push(mkValueCand(v, o, { value: v }, "override"));
    }
  else if (field === "schedule")
    for (let o of mine) {
      let f = o.field_path.slice(prefix.length);
      if (f !== "start_wall" && f !== "end_wall" && f !== "tz_id") continue;
      let past = mine.filter((x) => x.change_id === o.change_id || covers(o, x)), latest = (name) => {
        let m = maximal(past.filter((x) => x.field_path === `${prefix}${name}`))[0], v = m && m.payload.value;
        return typeof v == "string" ? v : void 0;
      }, value = scheduleFrom(info, b, latest("start_wall"), latest("end_wall"));
      out.push(mkValueCand(value, o, { value }, "override"));
    }
  for (let o of mine)
    o.field_path === `${prefix}cancelled` && o.payload.value === !0 && !mine.some((u) => u.field_path === `${prefix}cancelled` && u.payload.value === !1 && covers(u, o)) && out.push(mkRemove(o, "cancel"));
  for (let d of sc)
    d.entity_type === "series" && d.field_path === "*" && d.operation === "remove" && covers(d, info.anchor) && mine.every((o) => covers(d, o)) && out.push(mkRemove(d, "series-delete"));
  return out;
}
function forceOverrideRow(cx, info) {
  let { db } = cx;
  if (db.prepare("SELECT 1 FROM series WHERE series_id = ?").get(info.seriesId) === void 0) return;
  let row = db.prepare("SELECT cancelled, title, start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?").get(info.seriesId, info.rid);
  if (row === void 0) {
    db.prepare("INSERT INTO occurrence_overrides (series_id, recurrence_id, cancelled, updated_hlc) VALUES (?, ?, 1, ?)").run(
      info.seriesId,
      info.rid,
      info.anchor.hlc_timestamp
    );
    return;
  }
  (row.cancelled !== 1 || row.title !== null || row.start_wall !== null || row.end_wall !== null || row.tz_id !== null || row.utc_start_ms !== null || row.utc_end_ms !== null) && db.prepare(
    "UPDATE occurrence_overrides SET cancelled = 1, title = NULL, start_wall = NULL, end_wall = NULL, tz_id = NULL, utc_start_ms = NULL, utc_end_ms = NULL WHERE series_id = ? AND recurrence_id = ?"
  ).run(info.seriesId, info.rid);
}
function reconcileSeparation(cx, _sid, list) {
  for (let info of list)
    cx.mutate !== void 0 && forceOverrideRow(cx, info), info.appointment && reconcileEventGroup(cx, info.sepId);
}

// src/persistence/conflict_state.ts
var PROJECTED_FIELDS = ["title", "description", "schedule"], DELETED_KEY = "\0deleted", selfByDb = /* @__PURE__ */ new WeakMap();
function registerSelfDevice(db, deviceId) {
  selfByDb.set(db, deviceId);
}
function selfDeviceOf(db) {
  return selfByDb.get(db) ?? "";
}
var sepIndexByDb = /* @__PURE__ */ new WeakMap(), Hist = class {
  constructor(db) {
    this.db = db;
  }
  db;
  byEntity = /* @__PURE__ */ new Map();
  sepIndexCache = null;
  validMemo = /* @__PURE__ */ new Map();
  fitsMemo = /* @__PURE__ */ new Map();
  /** DC-12 R1: the stored change would pass today's receive validation (structure, then DC-01 3.5 limits). */
  valid(c) {
    let v = this.validMemo.get(c.change_id);
    if (v === void 0) {
      try {
        validateChangeRecord(c), v = !0;
      } catch {
        v = !1;
      }
      this.validMemo.set(c.change_id, v);
    }
    return v;
  }
  /** DC-01 3.5 f: the stored change passes the size and field limits (the repair test; an id-format breach cannot be repaired by a new record). */
  fits(c) {
    let v = this.fitsMemo.get(c.change_id);
    return v === void 0 && this.fitsMemo.set(c.change_id, v = checkRecordLimits(c, { ids: !1 }) === null), v;
  }
  validChanges(entityId) {
    return this.changes(entityId).filter((c) => this.valid(c));
  }
  changes(entityId) {
    let v = this.byEntity.get(entityId);
    return v === void 0 && (v = prep(
      this.db,
      `SELECT change_id, device_id, local_seq, entity_id, entity_type, field_path, operation, payload,
                  hlc_timestamp, causality_clock, schema_version FROM changes WHERE entity_id = ? ORDER BY rowid`
    ).all(entityId).map(parseRow), this.byEntity.set(entityId, v)), v;
  }
  /** separate-appointment id -> (series, recurrence id), from the stored date changes. */
  sepIndex(hash) {
    if (this.sepIndexCache === null) {
      let kept = sepIndexByDb.get(this.db);
      kept !== void 0 && prep(this.db, "SELECT change_id || '|' || hlc_timestamp AS c FROM changes WHERE rowid = ?").get(kept.rowid)?.c !== kept.changeId && (kept = void 0);
      let m = kept?.map ?? /* @__PURE__ */ new Map(), rows = prep(
        this.db,
        "SELECT DISTINCT entity_id, field_path FROM changes NOT INDEXED WHERE rowid > ? AND entity_type = 'occurrence_override'"
      ).all(kept?.rowid ?? 0);
      for (let r of rows) {
        let mm = /^overrides\.([^.]+)\./.exec(r.field_path);
        mm && m.set(hash(r.entity_id, mm[1]), { seriesId: r.entity_id, rid: mm[1] });
      }
      let last = prep(this.db, "SELECT rowid AS r, change_id || '|' || hlc_timestamp AS c FROM changes ORDER BY rowid DESC LIMIT 1 OFFSET 1").get();
      last !== void 0 && sepIndexByDb.set(this.db, { rowid: last.r, changeId: last.c, map: m }), this.sepIndexCache = m;
    }
    return this.sepIndexCache;
  }
};
function parseRow(r) {
  return {
    change_id: r.change_id,
    device_id: r.device_id,
    local_seq: r.local_seq,
    entity_id: r.entity_id,
    entity_type: r.entity_type,
    field_path: r.field_path,
    operation: r.operation,
    payload: JSON.parse(r.payload),
    hlc_timestamp: r.hlc_timestamp,
    causality_clock: JSON.parse(r.causality_clock),
    schema_version: r.schema_version
  };
}
function covers(y, x) {
  return y.change_id !== x.change_id && (y.causality_clock[x.device_id] ?? 0) >= x.local_seq;
}
function concurrentChanges(a, b) {
  return a.change_id !== b.change_id && !covers(a, b) && !covers(b, a);
}
function cj(v) {
  if (v === void 0) return "undefined";
  if (v === null || typeof v != "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(cj).join(",")}]`;
  let o = v;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${cj(o[k])}`).join(",")}}`;
}
function mkValue(value, c, payload, mapped) {
  return { c, deleted: !1, entityRemove: !1, value, key: cj(value), payload, ...mapped ? { mapped } : {} };
}
var mkValueCand = mkValue;
function mkRemove(c, mapped) {
  return { c, deleted: !0, entityRemove: !0, value: void 0, key: DELETED_KEY, payload: {}, ...mapped ? { mapped } : {} };
}
function mkDefault(c, value) {
  return mkValue(value, c, { value }, "default");
}
function scheduleValue(v) {
  if (!(!v || typeof v.startMs != "number" || typeof v.endMs != "number"))
    return { startMs: v.startMs, endMs: Math.max(v.endMs, v.startMs), allDay: v.allDay === !0 };
}
function reminderValue(v) {
  let o = v ?? {};
  return { minutes_before: o.minutes_before, enabled: !(o.enabled === 0 || o.enabled === !1), at_time: o.at_time ?? null };
}
function ownCand(c) {
  if (c.operation === "remove" || c.operation === "member_remove")
    return { c, deleted: !0, entityRemove: c.field_path === "*", value: void 0, key: DELETED_KEY, payload: c.payload };
  let pv = c.payload.value;
  return c.entity_type === "reminder" ? mkValue(reminderValue(pv), c, c.payload) : c.entity_type === "event" && c.field_path === "schedule" ? mkValue(scheduleValue(pv) ?? pv, c, c.payload) : mkValue(pv, c, c.payload);
}
function projection(c, field) {
  let v = c.payload.value;
  if (!v || typeof v != "object") return null;
  if (field === "title") return typeof v.title == "string" ? mkValue(v.title, c, { value: v.title }, "event-set") : null;
  if (field === "description") {
    let d = typeof v.description == "string" ? v.description : "";
    return mkValue(d, c, { value: d }, "event-set");
  }
  let sv = scheduleValue(v);
  return sv === void 0 ? null : mkValue(sv, c, { value: sv }, "event-set");
}
function candidatesOf(h2, id, field) {
  let out = [];
  for (let c of h2.changes(id))
    if (c.field_path === field) out.push(ownCand(c));
    else if (c.field_path === "*" && c.operation === "remove") {
      if (c.entity_type === "series" && field.startsWith("overrides.")) continue;
      out.push(mkRemove(c));
    } else if (c.entity_type === "event" && c.field_path === "event" && c.operation === "set" && PROJECTED_FIELDS.includes(field)) {
      let p = projection(c, field);
      p && out.push(p);
    }
  let sep = sepInfoOf(h2, id);
  if (sep !== null && out.push(...sepCandidates(h2, sep, field)), field === "recurrence_rule") {
    let base = baseEventOf(h2, id, "series");
    if (base !== null) {
      for (let c of h2.changes(base))
        c.entity_type === "event" && c.field_path === "*" && c.operation === "remove" && out.push(mkRemove(c));
      let bsep = sepInfoOf(h2, base);
      if (bsep !== null) {
        let seen = new Set(out.map((x) => x.c.change_id));
        for (let m of sepCandidates(h2, bsep, "title"))
          m.entityRemove && !seen.has(m.c.change_id) && out.push(mkRemove(m.c, m.mapped));
      }
    }
  }
  return out;
}
function stateOf(h2, id, field) {
  let cands = candidatesOf(h2, id, field), M2 = cands.filter((x) => !cands.some((y) => y !== x && covers(y.c, x.c))).sort((a, b) => a.c.change_id < b.c.change_id ? -1 : a.c.change_id > b.c.change_id ? 1 : 0), open = M2.length >= 2 && new Set(M2.map((x) => x.key)).size > 1 && !M2.every((x) => x.mapped === "override"), typed = cands.find((x) => !x.entityRemove && x.mapped === void 0) ?? cands.find((x) => !x.entityRemove) ?? cands[0], etype = field.startsWith("reminders.") ? "reminder" : field === "recurrence_rule" ? "series" : field.startsWith("overrides.") ? "occurrence_override" : typed?.c.entity_type === "calendar" ? "calendar" : "event";
  return { id, field, etype, cands, M: M2, open };
}
function refreshRecord(db, st, closedBy) {
  let existing = prep(
    db,
    "SELECT conflict_id FROM conflicts WHERE entity_id = ? AND field_path = ? AND status = 'unresolved'"
  ).get(st.id, st.field);
  if (!st.open) {
    existing !== void 0 && db.prepare(
      "UPDATE conflicts SET status = 'obsolete', resolved_value = ?, resolved_at_hlc = ? WHERE conflict_id = ?"
    ).run(JSON.stringify({ closed_by: closedBy ?? st.M[0]?.c.change_id ?? null }), Date.now(), existing.conflict_id);
    return;
  }
  let conflictId = existing?.conflict_id;
  conflictId === void 0 && (conflictId = randomUUID(), db.prepare(
    "INSERT INTO conflicts (conflict_id, entity_id, field_path, status, detected_at_hlc) VALUES (?, ?, ?, 'unresolved', ?)"
  ).run(conflictId, st.id, st.field, Date.now()));
  let have = new Set(
    db.prepare("SELECT change_id FROM conflict_participants WHERE conflict_id = ?").all(conflictId).map(
      (r) => r.change_id
    )
  ), want = new Set(st.M.map((m) => m.c.change_id));
  for (let id of have) want.has(id) || db.prepare("DELETE FROM conflict_participants WHERE conflict_id = ? AND change_id = ?").run(conflictId, id);
  let ins = db.prepare(
    `INSERT OR REPLACE INTO conflict_participants (conflict_id, change_id, device_id, local_seq, causality_clock, payload)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (let m of st.M)
    ins.run(conflictId, m.c.change_id, m.c.device_id, m.c.local_seq, JSON.stringify(m.c.causality_clock), JSON.stringify(m.payload));
}
function makeCtx(db, mutate, opts = {}) {
  return {
    db,
    h: new Hist(db),
    ...mutate ? { mutate } : {},
    self: selfDeviceOf(db),
    ...opts.incoming ? { incoming: opts.incoming } : {},
    absent: !1,
    created: []
  };
}
function write(cx, rec) {
  if (cx.mutate === void 0) return;
  let res = cx.mutate(cx.db, rec);
  return res === "target_absent" && cx.incoming !== void 0 && rec.change_id === cx.incoming.change_id && (cx.absent = !0), res;
}
function rowKey(db, st) {
  let { id, field, etype } = st;
  if (etype === "calendar") {
    let r = prep(db, "SELECT title, color FROM calendars WHERE calendar_id = ?").get(id);
    return r ? cj(field === "color" ? r.color : r.title) : null;
  }
  if (field === "title" || field === "description" || field === "schedule") {
    let r = prep(
      db,
      "SELECT title, description, all_day, utc_start_ms, utc_end_ms FROM events WHERE event_id = ?"
    ).get(id);
    return r ? cj(field === "title" ? r.title : field === "description" ? r.description : { startMs: r.utc_start_ms, endMs: r.utc_end_ms, allDay: r.all_day === 1 }) : null;
  }
  if (field.startsWith("reminders.")) {
    let r = prep(
      db,
      "SELECT entity_id, minutes_before, enabled, at_time FROM reminders WHERE member_id = ?"
    ).get(field.slice(10));
    return !r || r.entity_id !== id ? null : cj({ minutes_before: r.minutes_before, enabled: r.enabled !== 0, at_time: r.at_time ?? null });
  }
  if (field === "recurrence_rule") {
    let r = prep(db, "SELECT recurrence_rule FROM series WHERE series_id = ?").get(id);
    return r ? cj(r.recurrence_rule) : null;
  }
  let m = /^overrides\.([^.]+)\.([a-z_]+)$/.exec(field);
  if (m) {
    let r = prep(db, "SELECT * FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?").get(id, m[1]);
    if (!r) return null;
    let col = r[m[2]];
    return m[2] === "cancelled" ? cj(col === 1) : col == null ? null : cj(col);
  }
  return null;
}
function synth(st, t) {
  if (t === "absent")
    return { ...st.M[0]?.c ?? st.cands[0].c, entity_id: st.id, entity_type: "reminder", field_path: st.field, operation: "member_remove", payload: { value: null } };
  let c = t.c;
  return t.deleted ? { ...c, entity_id: st.id, entity_type: st.etype, field_path: st.field, operation: "member_remove", payload: { value: null } } : st.etype === "event" ? { ...c, entity_id: st.id, entity_type: "event", field_path: st.field, operation: "set", payload: { value: t.value } } : st.etype === "series" ? { ...c, entity_id: st.id, entity_type: "series", field_path: st.field, operation: "set", payload: { value: t.value } } : st.etype === "reminder" && t.mapped === "default" ? { ...c, entity_id: st.id, entity_type: "reminder", field_path: st.field, operation: "member_update", payload: { value: t.value } } : c;
}
function fieldTarget(st, o) {
  let { M: M2, open } = st;
  if (open) {
    if (!o.restoring) return null;
    let nd = M2.filter((c) => !c.deleted);
    return nd.length === 0 ? null : nd.find((c) => c.c.device_id === o.self) ?? nd[0];
  }
  if (M2.length === 0) return o.defaultCand ?? null;
  let m = M2[0];
  if (!m.deleted) return m;
  if (m.entityRemove) {
    if (!o.entityExists) return null;
    let rest = st.cands.filter((c) => !c.entityRemove), pick = rest.filter((x) => !rest.some((y) => y !== x && covers(y.c, x.c))).sort((a, b) => a.c.change_id < b.c.change_id ? -1 : 1)[0];
    return pick === void 0 ? o.defaultCand ?? null : pick.deleted ? "absent" : pick;
  }
  return "absent";
}
function ensureFieldRow(cx, st, o) {
  if (cx.mutate === void 0) return;
  let t = fieldTarget(st, o);
  if (t === null) return;
  let forced = t !== "absent" && cx.incoming !== void 0 && t.c.change_id === cx.incoming.change_id;
  if (o.onlyIncoming === !0 && !forced) return;
  let cur = rowKey(cx.db, st);
  if (t === "absent") {
    cur !== null && write(cx, synth(st, t));
    return;
  }
  cur !== t.key && write(cx, synth(st, t));
}
var rowExists = (db, table, col, id) => prep(db, `SELECT 1 FROM ${table} WHERE ${col} = ?`).get(id) !== void 0, noSeries = /* @__PURE__ */ new WeakMap();
function seriesOfBase(db, eventId) {
  let neg = noSeries.get(db);
  if (neg === void 0 && noSeries.set(db, neg = /* @__PURE__ */ new Set()), neg.has(eventId)) return null;
  let row = prep(db, "SELECT series_id FROM series WHERE base_event_id = ?").get(eventId);
  if (row !== void 0) return row.series_id;
  let r = prep(
    db,
    "SELECT entity_id FROM changes WHERE entity_type = 'series' AND field_path = 'recurrence_rule' AND json_extract(payload, '$.base_event_id') = ? LIMIT 1"
  ).get(eventId);
  return r === void 0 && neg.add(eventId), r?.entity_id ?? null;
}
function creatingChange(h2, seriesId, validOnly = !1) {
  return h2.changes(seriesId).find((c) => c.entity_type === "series" && c.field_path === "recurrence_rule" && typeof c.payload.base_event_id == "string" && (!validOnly || h2.valid(c))) ?? null;
}
function repairPendingIn(h2, id, isTarget, isCover) {
  let all = h2.changes(id), bad = all.filter((c) => c.operation === "set" && isTarget(c) && !h2.fits(c));
  if (bad.length === 0) return !1;
  let covering = all.filter((c) => isCover(c) && h2.fits(c));
  return bad.some((b) => !covering.some((s) => covers(s, b)));
}
function eventRepairPending(h2, eventId) {
  return repairPendingIn(
    h2,
    eventId,
    (c) => c.entity_type === "event" && ["title", "description", "schedule", "event"].includes(c.field_path),
    (c) => c.entity_type === "event" && c.field_path === "event" && c.operation === "set"
  );
}
function ruleRepairPending(h2, sid) {
  return repairPendingIn(
    h2,
    sid,
    (c) => c.entity_type === "series" && c.field_path === "recurrence_rule",
    (c) => c.entity_type === "series" && c.field_path === "recurrence_rule" && c.operation === "set" && typeof c.payload.base_event_id == "string"
  );
}
function eventFieldList(h2, id, sep) {
  let set = /* @__PURE__ */ new Set(), hasSet = !1;
  for (let c of h2.changes(id))
    c.field_path === "event" && c.operation === "set" ? hasSet = !0 : c.field_path !== "*" && set.add(c.field_path);
  if (hasSet || sep !== null) for (let f of PROJECTED_FIELDS) set.add(f);
  if (sep !== null) for (let f of sepDefaults(h2, sep).members.keys()) set.add(`reminders.${f}`);
  return [...set];
}
function ruleConcurrent(cx, eventId, r) {
  let sid = seriesOfBase(cx.db, eventId);
  return sid === null ? !1 : cx.h.changes(sid).some((y) => y.field_path === "recurrence_rule" && y.operation === "set" && concurrentChanges(y, r));
}
function liveMappedRemoves(h2, id, sep) {
  let all = h2.changes(id), dateCands = [...sepCandidates(h2, sep, "title"), ...sepCandidates(h2, sep, "schedule")], out = [];
  for (let m of dateCands)
    !m.entityRemove || out.some((x) => x.change_id === m.c.change_id) || all.some((y) => covers(y, m.c)) || dateCands.some((y) => y.c.change_id !== m.c.change_id && covers(y.c, m.c)) || out.push(m.c);
  return out;
}
function liveRemoves(cx, id, sep) {
  let all = cx.h.changes(id), out = [], seen = /* @__PURE__ */ new Set();
  for (let r of all)
    r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r)) && (out.push(r), seen.add(r.change_id));
  if (sep !== null)
    for (let r of liveMappedRemoves(cx.h, id, sep))
      seen.has(r.change_id) || sepUncancelled(cx, sep, r) || (out.push(r), seen.add(r.change_id));
  return out;
}
function sepUncancelled(cx, sep, cancel) {
  return cx.h.changes(sep.seriesId).some((o) => o.field_path === `overrides.${sep.rid}.cancelled` && o.payload.value === !1 && covers(o, cancel));
}
function dropSeparateRows(db, id) {
  for (let r of db.prepare("SELECT series_id FROM series WHERE base_event_id = ?").all(id)) {
    for (let f of db.prepare("SELECT DISTINCT field_path FROM changes WHERE entity_id = ? AND entity_type = 'occurrence_override'").all(r.series_id)) {
      let rid = /^overrides\.([^.]+)\./.exec(f.field_path)?.[1], child = rid === void 0 ? null : sepIdFor(r.series_id, rid);
      child !== null && rowExists(db, "events", "event_id", child) && dropSeparateRows(db, child);
    }
    db.prepare("DELETE FROM occurrence_overrides WHERE series_id = ?").run(r.series_id), db.prepare("DELETE FROM series WHERE series_id = ?").run(r.series_id);
  }
  db.prepare("DELETE FROM reminders WHERE entity_id = ?").run(id), db.prepare("DELETE FROM events WHERE event_id = ?").run(id);
}
function resetOverrideRow(db, sid, rid) {
  db.prepare(
    "UPDATE occurrence_overrides SET cancelled = 0, title = NULL, start_wall = NULL, end_wall = NULL, tz_id = NULL, utc_start_ms = NULL, utc_end_ms = NULL WHERE series_id = ? AND recurrence_id = ?"
  ).run(sid, rid);
}
function reconcileEvent(cx, id, viaSeries = !1) {
  let { db, h: h2 } = cx, sep = sepInfoOf(h2, id), fields = eventFieldList(h2, id, sep), states = /* @__PURE__ */ new Map();
  for (let f of fields) {
    let st = stateOf(h2, id, f);
    states.set(f, st), refreshRecord(db, st);
  }
  if (cx.mutate === void 0) return;
  if (sep !== null) {
    let wanted = new Set(fields.filter((f) => f.startsWith("reminders.")).map((f) => f.slice(10)));
    for (let r of db.prepare("SELECT member_id FROM reminders WHERE entity_id = ? AND member_id LIKE 'rem-sep-%'").all(id))
      wanted.has(r.member_id) || db.prepare("DELETE FROM reminders WHERE member_id = ?").run(r.member_id);
  }
  if (sep === null && id.startsWith("evt-sep-")) {
    if (rowExists(db, "events", "event_id", id)) {
      dropSeparateRows(db, id);
      let e = h2.sepIndex(sepIdFor).get(id);
      e !== void 0 && !separatedDates(h2, e.seriesId).some((s) => s.rid === e.rid) && (resetOverrideRow(db, e.seriesId, e.rid), viaSeries || reconcileSeries(cx, e.seriesId));
    } else
      for (let st of states.values()) ensureFieldRow(cx, st, { restoring: !1, entityExists: !0, self: cx.self, onlyIncoming: !0 });
    return;
  }
  let live = liveRemoves(cx, id, sep), heldBy = (r) => {
    for (let st of states.values()) if (st.open && st.M.some((m) => m.c.change_id === r.change_id)) return !0;
    if (sep === null) return ruleConcurrent(cx, id, r);
    let own = seriesOfBase(db, id);
    if (own === null) return !1;
    let rs = stateOf(h2, own, "recurrence_rule");
    return rs.open && rs.M.some((m) => m.c.change_id === r.change_id);
  }, removed = live.filter((r) => r.device_id === cx.self || !heldBy(r)), exists = rowExists(db, "events", "event_id", id);
  if (removed.length > 0) {
    let r = removed.find((x) => x.change_id === cx.incoming?.change_id) ?? removed[0], rec = r.entity_id === id && r.entity_type === "event" ? r : { ...r, entity_id: id, entity_type: "event", field_path: "*", operation: "remove", payload: {} };
    (exists || sep === null && cx.incoming?.change_id === r.change_id) && write(cx, rec);
    return;
  }
  let restoring = !1;
  if (!exists) {
    let content = {}, defaults2 = sep === null ? null : sepDefaults(h2, sep);
    for (let f of PROJECTED_FIELDS) {
      let st = states.get(f), t = st ? fieldTarget(st, { restoring: !0, entityExists: !0, defaultCand: defaults2?.fields.get(f), self: cx.self }) : null;
      if (t === null || t === "absent") {
        for (let [f2, st2] of states) ensureFieldRow(cx, st2, { restoring: !1, entityExists: !0, self: cx.self, onlyIncoming: !0 });
        return;
      }
      content[f] = t.value;
    }
    let sched = content.schedule, tmpl = sep !== null ? sep.anchor : [...h2.changes(id)].reverse().find((c) => c.field_path === "event" && c.operation === "set") ?? h2.changes(id)[0];
    if (tmpl === void 0) return;
    let rec = {
      ...tmpl,
      entity_id: id,
      entity_type: "event",
      field_path: "event",
      operation: "set",
      payload: { value: { title: content.title, description: content.description, startMs: sched.startMs, endMs: sched.endMs, allDay: sched.allDay } }
    };
    if (cx.mutate(db, rec) === "target_absent") {
      cx.incoming && (cx.incoming.entity_id === id || rec.change_id === cx.incoming.change_id) && (cx.absent = !0);
      return;
    }
    restoring = !0, exists = !0, sep !== null && cx.created.push(id);
  }
  let defaults = sep === null ? null : sepDefaults(h2, sep);
  for (let [f, st] of states) {
    let dc = f.startsWith("reminders.") ? defaults?.members.get(f.slice(10)) : defaults?.fields.get(f);
    ensureFieldRow(cx, st, { restoring, entityExists: !0, defaultCand: dc, self: cx.self });
  }
}
function reconcileSeries(cx, sid) {
  let { db, h: h2 } = cx, creating = creatingChange(h2, sid), all = h2.changes(sid), ruleSt = stateOf(h2, sid, "recurrence_rule"), sepList = separatedDates(h2, sid), sepRids = new Set(sepList.map((s) => s.rid)), ovFields = /* @__PURE__ */ new Set();
  for (let c of all) c.entity_type === "occurrence_override" && ovFields.add(c.field_path);
  let ovStates = [];
  for (let f of ovFields) {
    let mm = /^overrides\.([^.]+)\./.exec(f);
    if (mm && sepRids.has(mm[1])) {
      refreshRecord(db, stateOf(h2, sid, f));
      continue;
    }
    ovStates.push(stateOf(h2, sid, f));
  }
  refreshRecord(db, ruleSt);
  for (let st of ovStates) refreshRecord(db, st);
  if (cx.mutate !== void 0) {
    let listed = new Set(sepList.filter((s) => s.appointment).map((s) => s.rid));
    for (let f of ovFields) {
      let rid = /^overrides\.([^.]+)\./.exec(f)?.[1];
      rid !== void 0 && !listed.has(rid) && rowExists(db, "events", "event_id", sepIdFor(sid, rid)) && reconcileEvent(cx, sepIdFor(sid, rid), !0);
    }
    for (let f of ovFields) {
      let rid = /^overrides\.([^.]+)\./.exec(f)?.[1];
      rid === void 0 || sepRids.has(rid) || ovFields.has(`overrides.${rid}.cancelled`) || !f.startsWith(`overrides.${rid}.`) || f.endsWith(".cancelled") || prep(
        db,
        "SELECT 1 FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ? AND cancelled = 1 AND title IS NULL AND start_wall IS NULL AND end_wall IS NULL AND tz_id IS NULL AND utc_start_ms IS NULL AND utc_end_ms IS NULL"
      ).get(sid, rid) !== void 0 && resetOverrideRow(db, sid, rid);
    }
    let live = all.filter((r) => r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r))), baseKept = creating !== null && rowExists(db, "events", "event_id", creating.payload.base_event_id), removed = live.filter(
      (r) => r.device_id === cx.self || !(ruleSt.open && ruleSt.M.some((m) => m.c.change_id === r.change_id) || baseKept)
    ), exists = rowExists(db, "series", "series_id", sid), restoring = !1;
    if (removed.length > 0) {
      let r = removed.find((x) => x.change_id === cx.incoming?.change_id) ?? removed[0];
      (exists || cx.incoming?.change_id === r.change_id) && write(cx, r), exists = !1;
    } else if (!exists && creating !== null) {
      let t = fieldTarget(ruleSt, { restoring: !0, entityExists: !0, self: cx.self });
      if (t !== null && t !== "absent") {
        let rec = { ...creating, payload: { value: t.value, base_event_id: creating.payload.base_event_id } };
        cx.mutate(db, rec) === "target_absent" ? cx.incoming?.change_id === creating.change_id && (cx.absent = !0) : (exists = !0, restoring = !0);
      }
    }
    if (exists || removed.length === 0) {
      ensureFieldRow(cx, ruleSt, { restoring, entityExists: !0, self: cx.self });
      for (let st of ovStates) ensureFieldRow(cx, st, { restoring, entityExists: !0, self: cx.self });
    }
  }
  reconcileSeparation(cx, sid, sepList);
}
function reconcileCalendar(cx, id) {
  for (let f of ["title", "color"]) {
    let st = stateOf(cx.h, id, f);
    st.cands.length !== 0 && (refreshRecord(cx.db, st), ensureFieldRow(cx, st, { restoring: !1, entityExists: !0, self: cx.self }));
  }
}
function reconcileEventGroup(cx, eventId) {
  reconcileEvent(cx, eventId);
  let sid = seriesOfBase(cx.db, eventId);
  sid !== null && reconcileSeries(cx, sid);
}
function reconcileSeriesGroup(cx, seriesId) {
  let creating = creatingChange(cx.h, seriesId), base = creating === null ? null : creating.payload.base_event_id;
  base !== null && reconcileEvent(cx, base), reconcileSeries(cx, seriesId);
}
function postStore(db, c, mutate) {
  let created = c.payload.base_event_id;
  c.entity_type === "series" && typeof created == "string" && noSeries.get(db)?.delete(created);
  let cx = makeCtx(db, mutate, { incoming: c });
  switch (c.entity_type) {
    case "event":
    case "reminder":
      reconcileEventGroup(cx, c.entity_id);
      break;
    case "series":
    case "occurrence_override":
      reconcileSeriesGroup(cx, c.entity_id);
      break;
    case "calendar":
      reconcileCalendar(cx, c.entity_id);
      break;
    default:
      break;
  }
  return cx.absent ? "target_absent" : void 0;
}
function recordsAfterLocal(db, c) {
  postStore(db, c, void 0);
}
function backfillConflictState(db, mutate) {
  let created = [];
  return db.transaction(() => {
    let ids = db.prepare("SELECT DISTINCT entity_id, entity_type FROM changes WHERE entity_type IN ('event','reminder','series','occurrence_override','calendar')").all(), done = /* @__PURE__ */ new Set(), cx = makeCtx(db, mutate);
    for (let { entity_id, entity_type } of ids) {
      if (entity_type === "calendar") {
        reconcileCalendar(cx, entity_id);
        continue;
      }
      let key2 = entity_type === "series" || entity_type === "occurrence_override" ? `s:${entity_id}` : `e:${entity_id}`;
      done.has(key2) || (done.add(key2), key2.startsWith("s:") ? reconcileSeriesGroup(cx, entity_id) : reconcileEventGroup(cx, entity_id));
    }
    created.push(...cx.created);
    let open = db.prepare("SELECT conflict_id, entity_id, field_path FROM conflicts WHERE status = 'unresolved'").all(), h2 = new Hist(db);
    for (let r of open) {
      if (r.field_path === "*" || r.field_path === "event") {
        db.prepare("UPDATE conflicts SET status = 'obsolete', resolved_value = ?, resolved_at_hlc = ? WHERE conflict_id = ?").run(
          JSON.stringify({ closed_by: null }),
          Date.now(),
          r.conflict_id
        );
        continue;
      }
      refreshRecord(db, stateOf(h2, r.entity_id, r.field_path));
    }
  })(), { separated: created };
}
var RestoreRefused = class extends Error {
  constructor() {
    super("Decide the other differences first"), this.name = "RestoreRefused";
  }
};
function baseEventOf(h2, entityId, etype) {
  if (etype === "series" || etype === "occurrence_override") {
    let cr2 = creatingChange(h2, entityId);
    return cr2 === null ? null : cr2.payload.base_event_id;
  }
  return etype === "event" || etype === "reminder" ? entityId : null;
}
function hasLiveDelete(h2, eventId) {
  let live = (id) => {
    let all = h2.changes(id);
    return all.some((r) => r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r)));
  };
  if (live(eventId)) return !0;
  let sep = sepInfoOf(h2, eventId);
  if (sep !== null && liveMappedRemoves(h2, eventId, sep).length > 0) return !0;
  let sid = seriesOfBase(h2.db, eventId);
  return sid !== null && live(sid);
}
function uniqueMaximal(cands) {
  let live = cands.filter((c) => !c.entityRemove), max = live.filter((x) => !live.some((y) => y !== x && covers(y.c, x.c)));
  if (max.length === 0) return null;
  if (new Set(max.map((m) => m.key)).size > 1) throw new RestoreRefused();
  return [...max].sort((a, b) => a.c.change_id < b.c.change_id ? -1 : 1)[0];
}
function planRestore(h2, eventId, ov) {
  let plan = { event: null, rule: null, members: [] }, sep = sepInfoOf(h2, eventId), defaults = sep === null ? null : sepDefaults(h2, sep), hasSet = sep !== null || h2.changes(eventId).some((c) => c.field_path === "event" && c.operation === "set"), content = {}, complete = hasSet;
  for (let f of PROJECTED_FIELDS) {
    if (ov.fields && f in ov.fields) {
      content[f] = ov.fields[f];
      continue;
    }
    let u = uniqueMaximal(candidatesOf(h2, eventId, f)) ?? defaults?.fields.get(f) ?? null;
    u === null ? complete = !1 : content[f] = u.value;
  }
  if (complete || ov.fields && Object.keys(ov.fields).length > 0 && PROJECTED_FIELDS.every((f) => f in content)) {
    let s = content.schedule;
    plan.event = { title: content.title, description: content.description, startMs: s.startMs, endMs: s.endMs, allDay: s.allDay };
  }
  let sid = seriesOfBase(h2.db, eventId);
  if (sid !== null) {
    let value = ov.rule ?? uniqueMaximal(candidatesOf(h2, sid, "recurrence_rule"))?.value;
    typeof value == "string" && (plan.rule = { seriesId: sid, baseEventId: eventId, value });
  }
  let memberFields = /* @__PURE__ */ new Set();
  for (let c of h2.changes(eventId)) c.entity_type === "reminder" && c.field_path.startsWith("reminders.") && memberFields.add(c.field_path);
  for (let f of ov.members?.keys() ?? []) memberFields.add(f);
  if (defaults !== null) for (let m of defaults.members.keys()) memberFields.add(`reminders.${m}`);
  for (let f of memberFields) {
    if (ov.members?.has(f)) {
      let v = ov.members.get(f);
      v && plan.members.push({ field: f, value: v });
      continue;
    }
    let cands = candidatesOf(h2, eventId, f).filter((c) => !c.entityRemove), max = cands.filter((x) => !cands.some((y) => y !== x && covers(y.c, x.c)));
    if (max.length === 0) {
      let d = defaults?.members.get(f.slice(10));
      d !== void 0 && plan.members.push({ field: f, value: d.value });
      continue;
    }
    if (new Set(max.map((m) => m.key)).size > 1) throw new RestoreRefused();
    let top = [...max].sort((a, b) => a.c.change_id < b.c.change_id ? -1 : 1)[0];
    top.deleted || plan.members.push({ field: f, value: top.value });
  }
  return plan;
}

// src/persistence/storage_bounds.ts
var GLOBAL_ORIGIN = "*global", ALL = "*all";
function markOf(db, origin) {
  return prep(db, "SELECT kind, trip_seq FROM producer_refusals WHERE origin = ?").get(origin);
}
function counterOf(db, origin) {
  return prep(db, "SELECT bytes FROM producer_bytes WHERE origin = ?").get(origin)?.bytes ?? 0;
}
function foreignTotal(db, self2) {
  return counterOf(db, ALL) - counterOf(db, self2);
}
function setBudgetMark(db, origin) {
  db.prepare("INSERT OR IGNORE INTO producer_refusals (origin, kind, since_ms, refused, trip_seq) VALUES (?, 'budget', ?, 0, NULL)").run(origin, Date.now());
}
function countRefused(db, origin, n2) {
  n2 > 0 && db.prepare("UPDATE producer_refusals SET refused = refused + ? WHERE origin = ?").run(n2, origin);
}
function refusedByMark(db, origin, seq) {
  let m = markOf(db, origin);
  return m !== void 0 && (m.kind === "budget" || m.trip_seq !== null && seq > m.trip_seq) ? !0 : markOf(db, GLOBAL_ORIGIN) !== void 0;
}
function isExcludedFromPull(db, origin) {
  let m = markOf(db, origin);
  return m !== void 0 ? m.kind === "haywire" ? "runaway" : "storage_limit" : markOf(db, GLOBAL_ORIGIN) !== void 0 ? "storage_limit" : void 0;
}
function clearBudgetMarks(db, self2) {
  let marks = db.prepare("SELECT origin FROM producer_refusals WHERE kind = 'budget'").all();
  for (let { origin } of marks) {
    let used = origin === GLOBAL_ORIGIN ? foreignTotal(db, self2) : counterOf(db, origin), limit = origin === GLOBAL_ORIGIN ? LIMITS.globalBytes : LIMITS.originBytes;
    used <= 0.9 * limit && db.prepare("DELETE FROM producer_refusals WHERE origin = ?").run(origin);
  }
}
function hlcNear(db, origin, n2) {
  let lo = Math.max(1, n2 - 16);
  if (n2 < lo) return;
  let found = /* @__PURE__ */ new Map();
  for (let r of prep(db, "SELECT local_seq AS s, hlc_timestamp AS h FROM changes WHERE device_id = ? AND local_seq BETWEEN ? AND ?").all(origin, lo, n2))
    found.set(r.s, r.h);
  for (let r of db.prepare(
    `SELECT origin_seq AS s, json_extract(raw_record, '$.hlc_timestamp') AS h FROM quarantine
       WHERE origin_device_id = ? AND origin_seq BETWEEN ? AND ?
         AND json_valid(raw_record) AND json_type(raw_record, '$.hlc_timestamp') IN ('integer', 'real')`
  ).all(origin, lo, n2))
    found.has(r.s) || found.set(r.s, r.h);
  for (let k = n2; k >= lo; k--) {
    let h2 = found.get(k);
    if (h2 !== void 0) return h2;
  }
}
var skippedLogged = 0;
function evaluateRunaway(db, origin, seq, hlc, self2) {
  let C2 = LIMITS.haywireCount;
  if (origin === self2 || seq <= C2) return null;
  let existing = markOf(db, origin);
  if (existing?.kind === "haywire" && existing.trip_seq !== null && existing.trip_seq <= seq) return null;
  let h2 = hlc ?? hlcNear(db, origin, seq), h0 = hlcNear(db, origin, seq - C2);
  if (h2 === void 0 || h0 === void 0) return null;
  let d = h2 - h0;
  return d < 0 ? (skippedLogged++, (skippedLogged <= 5 || skippedLogged % 1e3 === 0) && console.error(`[tide] runaway check skipped: clock went backwards (origin ${origin.slice(2, 10)}, ${skippedLogged} so far)`), null) : d >= LIMITS.haywireWindowMs ? null : (db.prepare(
    `INSERT INTO producer_refusals (origin, kind, since_ms, refused, trip_seq) VALUES (?, 'haywire', ?, 0, ?)
     ON CONFLICT(origin) DO UPDATE SET
       trip_seq = CASE WHEN kind = 'haywire' AND trip_seq IS NOT NULL THEN MIN(trip_seq, excluded.trip_seq) ELSE excluded.trip_seq END,
       kind = 'haywire'`
  ).run(origin, Date.now(), seq), db.prepare("DELETE FROM pending_changes WHERE device_id = ? AND local_seq > ?").run(origin, seq), console.error(`[tide] runaway: origin ${origin.slice(2, 10)} produced more than ${C2} changes within its window; nothing above number ${seq} is accepted`), seq);
}
function auditRunaway(db, self2) {
  let C2 = LIMITS.haywireCount, origins = db.prepare("SELECT device_id AS d FROM changes GROUP BY device_id HAVING COUNT(*) > ?").all(C2);
  for (let { d } of origins) {
    if (d === self2) continue;
    let hl = /* @__PURE__ */ new Map();
    for (let r of db.prepare("SELECT local_seq AS s, hlc_timestamp AS h FROM changes WHERE device_id = ? ORDER BY local_seq").iterate(d)) hl.set(r.s, r.h);
    let near = (n2) => {
      for (let k = n2; k >= Math.max(1, n2 - 16); k--) {
        let v = hl.get(k);
        if (v !== void 0) return v;
      }
    }, trip = null, backward = 0;
    for (let [s, h2] of hl) {
      if (s <= C2) continue;
      let h0 = near(s - C2);
      if (h0 === void 0) continue;
      let span = h2 - h0;
      span < 0 ? backward++ : span < LIMITS.haywireWindowMs && trip === null && (trip = s);
    }
    let short = d.slice(2, 10);
    console.error(trip === null ? `[tide] audit: runaway would not trip (origin ${short})` : `[tide] audit: runaway would trip at number ${trip} (origin ${short})`), backward > 0 && console.error(`[tide] audit: backward clock spans ${backward} (origin ${short})`);
  }
}
var CLOCK_KEYS_WARNING = 500;
function runStartupAudit(db, self2) {
  try {
    let over = 0, L2 = LIMITS, v = (path) => `length(json_extract(payload, '${path}'))`, candidates = db.prepare(
      `SELECT * FROM changes WHERE length(payload) + length(causality_clock) > @rec
           OR length(entity_id) > @id OR length(field_path) > @fp
           OR ${v("$.value.title")} > @title OR ${v("$.value.description")} > @notes
           OR ${v("$.value.tz_id")} > @tz OR ${v("$.value.start_wall")} > @wall OR ${v("$.value.end_wall")} > @wall
           OR ${v("$.value.start_date")} > @wall OR ${v("$.value.end_date")} > @wall
           OR (entity_type = 'event' AND field_path IN ('title', 'description') AND ${v("$.value")} > @title)
           OR (entity_type = 'calendar' AND (${v("$.value")} > @cal))
           OR (entity_type = 'series' AND ${v("$.value")} > @rule)
           OR (entity_type = 'occurrence_override' AND ${v("$.value")} > @wall)`
    ).iterate({ rec: L2.recordBytes - 1e3, id: L2.idField, fp: L2.fieldPath, title: Math.min(L2.title, L2.occurrenceTitle), notes: L2.notes, tz: L2.tzId, wall: L2.wallString, cal: Math.min(L2.calendarTitle, L2.color), rule: L2.recurrenceRule });
    for (let r of candidates)
      try {
        let rec = { ...r, payload: JSON.parse(r.payload), causality_clock: JSON.parse(r.causality_clock) };
        checkRecordLimits(rec, { ids: !1 }) !== null && over++;
      } catch {
        over++;
      }
    let badIds = db.prepare("SELECT DISTINCT device_id AS d FROM changes").all().filter((x) => !isDeviceId(x.d)).length;
    console.error(`[tide] audit: ${over} stored records over a limit, ${badIds} origins without the standard id format`);
    let keys = db.prepare("SELECT COUNT(*) AS n FROM device_clock").get().n;
    keys > CLOCK_KEYS_WARNING && console.error(
      `[tide] WARNING: this device's list of other devices holds ${keys} entries; a normal group has fewer than 20; saving will fail near 1,100; see TD-134`
    );
    for (let m of db.prepare("SELECT origin, kind, trip_seq FROM producer_refusals").all())
      console.error(`[tide] audit: ${m.kind} mark on ${m.origin === GLOBAL_ORIGIN ? "all other devices" : `origin ${m.origin.slice(2, 10)}`}${m.trip_seq !== null ? ` at number ${m.trip_seq}` : ""}`);
    auditRunaway(db, self2);
  } catch (err2) {
    console.error("[tide] audit failed:", err2 instanceof Error ? err2.message : String(err2));
  }
}

// src/sync/knowledge_state.ts
function emptyKnowledge() {
  return { appliedUpto: {}, pending: /* @__PURE__ */ new Map() };
}
function appliedThrough(k, deviceId) {
  return k.appliedUpto[deviceId] ?? 0;
}
function skippedOf(k, deviceId) {
  return k.skipped?.get(deviceId) ?? /* @__PURE__ */ new Set();
}
function nextExpected(k, deviceId) {
  let s = appliedThrough(k, deviceId) + 1, skipped = skippedOf(k, deviceId);
  for (; skipped.has(s); ) s += 1;
  return s;
}
function isDuplicate(k, deviceId, localSeq) {
  return localSeq <= appliedThrough(k, deviceId) || skippedOf(k, deviceId).has(localSeq) || // TD-001
  k.pending.get(deviceId)?.has(localSeq) === !0;
}
function classifyArrival(k, deviceId, localSeq) {
  let through = appliedThrough(k, deviceId);
  return skippedOf(k, deviceId).has(localSeq) || localSeq <= through ? "duplicate" : localSeq === nextExpected(k, deviceId) ? "apply" : k.pending.get(deviceId)?.has(localSeq) === !0 ? "duplicate" : "buffer";
}
function advanceApplied(k, deviceId, localSeq) {
  let drained = [];
  if (localSeq !== nextExpected(k, deviceId)) return drained;
  let next = localSeq, skipped = skippedOf(k, deviceId);
  drained.push({ device_id: deviceId, local_seq: localSeq });
  let pend = k.pending.get(deviceId);
  for (pend?.delete(localSeq); ; ) {
    let n2 = next + 1;
    for (; skipped.has(n2); ) n2 += 1;
    if (!pend?.has(n2)) break;
    next = n2, pend.delete(next), drained.push({ device_id: deviceId, local_seq: next });
  }
  if (pend && pend.size === 0 && k.pending.delete(deviceId), k.appliedUpto[deviceId] = next, k.skipped?.has(deviceId)) {
    let set = k.skipped.get(deviceId);
    for (let s of [...set])
      s <= next && set.delete(s);
    set.size === 0 && k.skipped.delete(deviceId);
  }
  return drained;
}
function neededRanges(k, advertised, selfDeviceId) {
  let need = [];
  for (let [d, advSeq] of Object.entries(advertised)) {
    if (selfDeviceId !== void 0 && d === selfDeviceId) continue;
    let have = appliedThrough(k, d);
    if (advSeq <= have) continue;
    let havePending = k.pending.get(d) ?? /* @__PURE__ */ new Set(), haveSkipped = skippedOf(k, d), nx = nextExpected(k, d), lo = have + 1;
    for (let s = have + 1; s <= advSeq + 1; s++)
      (s === advSeq + 1 || havePending.has(s) && s !== nx || haveSkipped.has(s)) && (lo < s && need.push({ device_id: d, lo, hi: s - 1 }), lo = s + 1);
  }
  return need;
}

// src/persistence/database.ts
function sqliteBindingOption() {
  if (process.env.TIDE_SQLITE_BINDING !== "1") return;
  let nativeBinding = globalThis.__tideSqliteBinding;
  if (!nativeBinding) throw new Error("TIDE_SQLITE_BINDING=1 but globalThis.__tideSqliteBinding is not set");
  return { nativeBinding };
}
function openDatabase(opts) {
  let db = new Database(opts.path, sqliteBindingOption());
  return db.pragma("journal_mode = WAL"), db.pragma("synchronous = FULL"), db.pragma("foreign_keys = ON"), initializeSchema(db, opts.selfDeviceId), db;
}
function initializeSchema(db, selfDeviceId) {
  let row;
  try {
    row = db.prepare("SELECT version FROM schema_version").get();
  } catch {
    row = void 0;
  }
  if (row === void 0)
    db.transaction(() => {
      db.exec(DDL), db.prepare(
        "INSERT INTO schema_version (version, applied_at_hlc) VALUES (?, ?)"
      ).run(16, Date.now());
    })();
  else {
    if (row.version > 16)
      throw new Error(
        `database schema_version ${row.version} newer than supported ${16}`
      );
    row.version === 16 ? (db.transaction(() => ensureReminderColumnsV7(db))(), db.transaction(() => ensurePeerNamesSchemaV10(db))(), db.transaction(() => ensureHeldChangesSchema(db))(), db.transaction(() => ensureLocalOnlyTablesV12(db))(), db.transaction(() => ensureReminderTimeSchemaV13(db))(), db.transaction(() => ensureLocalNoticesV14(db))(), db.transaction(() => ensureStorageSchemaV15(db))(), db.transaction(() => ensureDirectLinkV16(db, selfDeviceId))()) : row.version < 16 && db.transaction(() => {
      if (row.version < 2 && db.exec(`CREATE TABLE IF NOT EXISTS skipped_seqs (
          producer_device_id TEXT NOT NULL,
          local_seq          INTEGER NOT NULL CHECK (local_seq > 0),
          PRIMARY KEY (producer_device_id, local_seq))`), row.version < 3) {
        let cols = db.prepare("PRAGMA table_info(quarantine)").all().map((c) => c.name);
        cols.includes("resolved_at_hlc") || db.exec("ALTER TABLE quarantine ADD COLUMN resolved_at_hlc INTEGER"), cols.includes("resolved_reason") || db.exec("ALTER TABLE quarantine ADD COLUMN resolved_reason TEXT");
      }
      if (row.version < 4 && (db.exec(`CREATE TABLE IF NOT EXISTS hard_blocks (
          producer_device_id TEXT PRIMARY KEY,
          first_triggered_at INTEGER NOT NULL,
          last_triggered_at  INTEGER NOT NULL,
          trigger_count      INTEGER NOT NULL CHECK (trigger_count > 0))`), db.exec(`CREATE TABLE IF NOT EXISTS peer_invalid_tally (
          producer_device_id TEXT PRIMARY KEY,
          total_invalid      INTEGER NOT NULL CHECK (total_invalid >= 0),
          last_invalid_at    INTEGER NOT NULL)`)), row.version < 5 && db.exec(`CREATE TABLE IF NOT EXISTS quarantine_prune_stats (
          id            INTEGER PRIMARY KEY CHECK (id = 1),
          total_pruned  INTEGER NOT NULL DEFAULT 0)`), row.version < 6 && (db.exec(`CREATE TABLE IF NOT EXISTS entity_versions (
          entity_id          TEXT PRIMARY KEY,
          entity_type        TEXT NOT NULL,
          version            TEXT NOT NULL,
          latest_producer    TEXT NOT NULL,
          latest_seq         INTEGER NOT NULL,
          latest_hlc         INTEGER NOT NULL,
          updated_hlc        INTEGER NOT NULL)`), backfillEntityVersions(db)), row.version < 7) {
        let cols = db.prepare("PRAGMA table_info(peers)").all().map((c) => c.name);
        cols.includes("last_endpoint_host") || db.exec("ALTER TABLE peers ADD COLUMN last_endpoint_host TEXT"), cols.includes("last_endpoint_port") || db.exec("ALTER TABLE peers ADD COLUMN last_endpoint_port INTEGER"), cols.includes("last_endpoint_seen") || db.exec("ALTER TABLE peers ADD COLUMN last_endpoint_seen INTEGER"), ensureReminderColumnsV7(db);
      }
      row.version < 8 && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get() !== void 0 && db.exec(`
            UPDATE events SET
              end_date = strftime('%Y-%m-%d', (utc_end_ms - 1) / 1000, 'unixepoch', 'localtime')
            WHERE all_day = 1
              AND utc_end_ms IS NOT NULL
              AND utc_end_ms > 0
              AND end_date IS NOT NULL
              AND end_date != strftime('%Y-%m-%d', (utc_end_ms - 1) / 1000, 'unixepoch', 'localtime')
              -- Safety: never let the re-derivation move end_date BEFORE
              -- start_date (legacy shell-store rows carry utc_* = 0 and their
              -- truth lives in the date columns themselves).
              AND strftime('%Y-%m-%d', (utc_end_ms - 1) / 1000, 'unixepoch', 'localtime') >= start_date;
          `), ensureReminderColumnsV7(db), row.version < 10 && ensurePeerNamesSchemaV10(db), row.version < 11 && ensureHeldChangesSchema(db), row.version < 12 && ensureLocalOnlyTablesV12(db), row.version <= 13 && ensureReminderTimeSchemaV13(db), row.version < 14 && ensureLocalNoticesV14(db), row.version < 15 && ensureStorageSchemaV15(db), ensureDirectLinkV16(db, selfDeviceId), db.prepare("UPDATE schema_version SET version = ?").run(16);
    })();
  }
}
function ensureStorageSchemaV15(db) {
  let has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t) !== void 0;
  if (!has("changes") || !has("pending_changes") || !has("quarantine")) return;
  let hasBytes = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='producer_bytes'").get() !== void 0, cols = db.prepare("PRAGMA table_info(quarantine)").all().map((c) => c.name), added = !1;
  for (let [name, type] of [["origin_device_id", "TEXT"], ["origin_seq", "INTEGER"], ["charged_to", "TEXT"]])
    cols.includes(name) || (db.exec(`ALTER TABLE quarantine ADD COLUMN ${name} ${type}`), added = !0);
  db.exec(STORAGE_V15_SQL), added && db.exec(BACKFILL_QUARANTINE_ORIGIN_SQL), (added || !hasBytes) && db.exec(RECOUNT_PRODUCER_BYTES_SQL);
}
function ensureLocalNoticesV14(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_notices (
    notice_id  TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen       INTEGER NOT NULL DEFAULT 0)`);
}
function ensureReminderTimeSchemaV13(db) {
  db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reminders'").get() !== void 0 && (db.prepare("PRAGMA table_info(reminders)").all().map((c) => c.name).includes("at_time") || db.exec("ALTER TABLE reminders ADD COLUMN at_time TEXT")), db.exec(`CREATE TABLE IF NOT EXISTS reminder_first_seen (
    schedule_key  TEXT PRIMARY KEY,
    event_id      TEXT NOT NULL,
    first_seen_ms INTEGER NOT NULL,
    ends_at_ms    INTEGER NOT NULL)`);
}
function ensureLocalOnlyTablesV12(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivered_reminders (
    schedule_key    TEXT PRIMARY KEY,
    event_id        TEXT NOT NULL,
    ends_at_ms      INTEGER NOT NULL,
    delivered_at_ms INTEGER NOT NULL)`), db.exec(`CREATE TABLE IF NOT EXISTS peer_last_sync (
    device_id  TEXT PRIMARY KEY,
    at_ms      INTEGER NOT NULL,
    pull_state TEXT NOT NULL CHECK (pull_state IN ('complete','incomplete','failed')),
    needed     INTEGER,
    received   INTEGER,
    reason     TEXT,
    message    TEXT,
    peer_state TEXT NOT NULL CHECK (peer_state IN ('complete','may_not_have_all','unknown')))`);
}
function ensureHeldChangesSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS held_changes (
    producer_device_id TEXT NOT NULL,
    local_seq          INTEGER NOT NULL CHECK (local_seq > 0),
    sessions_held      INTEGER NOT NULL CHECK (sessions_held > 0),
    first_held_at      INTEGER NOT NULL,
    PRIMARY KEY (producer_device_id, local_seq))`);
}
function bumpHeldSessions(db, origin, seq) {
  return db.prepare(
    `INSERT INTO held_changes (producer_device_id, local_seq, sessions_held, first_held_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT(producer_device_id, local_seq) DO UPDATE SET sessions_held = sessions_held + 1`
  ).run(origin, seq, Date.now()), db.prepare("SELECT sessions_held AS n FROM held_changes WHERE producer_device_id = ? AND local_seq = ?").get(origin, seq).n;
}
function clearHeld(db, origin, seq) {
  db.prepare("DELETE FROM held_changes WHERE producer_device_id = ? AND local_seq = ?").run(origin, seq);
}
function gcHeldChanges(db) {
  db.prepare(
    `DELETE FROM held_changes WHERE EXISTS (
       SELECT 1 FROM applied_upto a
       WHERE a.producer_device_id = held_changes.producer_device_id
         AND a.applied_through >= held_changes.local_seq)`
  ).run();
}
function ensureReminderColumnsV7(db) {
  let colsOf = (table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== void 0 ? db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name) : [], remCols = colsOf("reminders");
  remCols.length > 0 && !remCols.includes("enabled") && db.exec("ALTER TABLE reminders ADD COLUMN enabled INTEGER CHECK (enabled IN (0, 1))");
  let evCols = colsOf("events");
  evCols.length > 0 && !evCols.includes("all_day_reminder_time") && db.exec("ALTER TABLE events ADD COLUMN all_day_reminder_time TEXT");
}
function ensureDirectLinkV16(db, selfDeviceId) {
  let has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t) !== void 0;
  if (has("peers")) {
    if (db.prepare("PRAGMA table_info(peers)").all().map((c) => c.name).includes("revoked_at") || db.exec("ALTER TABLE peers ADD COLUMN revoked_at INTEGER"), has("revocation_records")) {
      if (selfDeviceId === void 0 && db.prepare("SELECT COUNT(*) AS n FROM revocation_records").get().n > 0)
        throw new Error("schema 16 upgrade refused: this database holds revocation records and no device id was given");
      let rows = db.prepare("SELECT device_id, status FROM peers").all(), own = db.prepare(
        `SELECT MIN(revoked_at_hlc) AS t FROM revocation_records
          WHERE revoked_device_id = ? AND revoked_by_device_id = ? AND verification_state = 'valid'`
      ), any = db.prepare(
        "SELECT COUNT(*) AS n FROM revocation_records WHERE revoked_device_id = ? AND verification_state = 'valid'"
      ), set = db.prepare("UPDATE peers SET status = ?, revoked_at = ? WHERE device_id = ?");
      for (let r of rows) {
        let t = selfDeviceId === void 0 ? null : own.get(r.device_id, selfDeviceId).t;
        t !== null ? set.run("revoked", t, r.device_id) : r.status === "revoked" && any.get(r.device_id).n >= 1 && set.run("trusted", null, r.device_id);
      }
    }
    db.exec("UPDATE peers SET revoked_at = 0 WHERE status = 'revoked' AND revoked_at IS NULL");
  }
  db.exec("DROP TABLE IF EXISTS revocation_records; DROP TABLE IF EXISTS revocation_acks;");
}
function ensurePeerNamesSchemaV10(db) {
  if (!(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='peers'").get() !== void 0) || db.prepare("PRAGMA table_info(peers)").all().map(
    (c) => c.name
  ).includes("announced_name")) return !1;
  db.exec("ALTER TABLE peers ADD COLUMN announced_name TEXT");
  let rows = db.prepare("SELECT device_id, display_name FROM peers").all(), upd = db.prepare("UPDATE peers SET announced_name = ?, display_name = '' WHERE device_id = ?");
  for (let r of rows)
    upd.run(announcedNameFromPeer(r.display_name, r.device_id).name, r.device_id);
  return !0;
}
function backfillEntityVersions(db) {
  let rows = db.prepare(
    "SELECT entity_id, entity_type, causality_clock, device_id, local_seq, hlc_timestamp FROM changes ORDER BY hlc_timestamp ASC, local_seq ASC"
  ).all();
  for (let r of rows)
    recordEntityVersion(db, {
      change_id: changeId(r.device_id, r.local_seq),
      device_id: r.device_id,
      local_seq: r.local_seq,
      entity_id: r.entity_id,
      entity_type: r.entity_type,
      field_path: "",
      operation: "set",
      payload: {},
      hlc_timestamp: r.hlc_timestamp,
      causality_clock: JSON.parse(r.causality_clock),
      schema_version: 1
    });
}
function recordEntityVersion(db, record) {
  let existing = db.prepare(
    "SELECT version, latest_hlc, latest_seq, latest_producer FROM entity_versions WHERE entity_id = ?"
  ).get(record.entity_id), version = existing ? JSON.parse(existing.version) : {};
  version = mergeClocks(version, record.causality_clock);
  let producer = existing?.latest_producer ?? record.device_id, seq = existing?.latest_seq ?? record.local_seq, hlc = existing?.latest_hlc ?? record.hlc_timestamp;
  (record.hlc_timestamp > hlc || record.hlc_timestamp === hlc && record.local_seq > seq) && (producer = record.device_id, seq = record.local_seq, hlc = record.hlc_timestamp), db.prepare(`
    INSERT INTO entity_versions (entity_id, entity_type, version, latest_producer, latest_seq, latest_hlc, updated_hlc)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_id) DO UPDATE SET
      entity_type = excluded.entity_type,
      version = excluded.version,
      latest_producer = excluded.latest_producer,
      latest_seq = excluded.latest_seq,
      latest_hlc = excluded.latest_hlc,
      updated_hlc = excluded.updated_hlc`).run(
    record.entity_id,
    record.entity_type,
    JSON.stringify(version),
    producer,
    seq,
    hlc,
    record.hlc_timestamp
  );
}
function mergeClocks(a, b) {
  let out = { ...a };
  for (let [d, s] of Object.entries(b))
    out[d] = Math.max(out[d] ?? 0, s);
  return out;
}
var localWriteHooks = /* @__PURE__ */ new WeakMap();
function setLocalWriteHooks(db, hooks) {
  hooks === void 0 ? localWriteHooks.delete(db) : localWriteHooks.set(db, hooks);
}
var EditingOffError = class extends Error {
  constructor(message) {
    super(message), this.name = "EditingOffError";
  }
};
function assertEditingAllowed(db) {
  let refusal = localWriteHooks.get(db)?.editRefusal?.() ?? null;
  if (refusal !== null) throw new EditingOffError(refusal);
}
function createLocalChange(db, selfDeviceId, input, mutate) {
  assertEditingAllowed(db);
  let hooks = localWriteHooks.get(db), insertChange = db.prepare(`
    INSERT INTO changes (change_id, device_id, local_seq, entity_id,
      entity_type, field_path, operation, payload, hlc_timestamp,
      causality_clock, schema_version)
    VALUES (@change_id, @device_id, @local_seq, @entity_id, @entity_type,
      @field_path, @operation, @payload, @hlc_timestamp, @causality_clock,
      @schema_version)`), upsertClock = db.prepare(`
    INSERT INTO device_clock (peer_device_id, max_seq) VALUES (@d, @s)
    ON CONFLICT(peer_device_id) DO UPDATE SET
      max_seq = MAX(max_seq, excluded.max_seq)`), record;
  db.transaction(() => {
    let storedClock = getDeviceClock(db), nextSeq = Math.max(storedClock[selfDeviceId] ?? 0, getNextLocalSeq(db, selfDeviceId), hooks?.seqFloor?.() ?? 0) + 1, clock = { ...storedClock, [selfDeviceId]: nextSeq };
    record = {
      change_id: changeId(selfDeviceId, nextSeq),
      device_id: selfDeviceId,
      local_seq: nextSeq,
      entity_id: input.entity_id,
      entity_type: input.entity_type,
      field_path: input.field_path,
      operation: input.operation,
      payload: input.payload,
      hlc_timestamp: input.hlc_now(),
      causality_clock: clock,
      schema_version: 1
    };
    let broken = checkRecordLimits(record, { ids: !1 });
    if (broken !== null) {
      let bare = { ...record, causality_clock: { [selfDeviceId]: nextSeq } }, clockCaused = broken.kind === "record_too_large" && checkRecordLimits(bare, { ids: !1 }) === null;
      throw limitError(broken, record.entity_id, clockCaused ? Object.keys(clock).length : null);
    }
    mutate !== void 0 && applyWithFirstSeen(db, record, () => mutate(db, record)), insertChange.run(serializeChange(record)), recordEntityVersion(db, record), upsertClock.run({ d: selfDeviceId, s: nextSeq }), recordsAfterLocal(db, record);
  })();
  try {
    hooks?.afterCommit?.(record.local_seq, !db.inTransaction);
  } catch {
  }
  return record;
}
function serializeChange(r) {
  return {
    ...r,
    payload: JSON.stringify(r.payload),
    causality_clock: JSON.stringify(r.causality_clock)
  };
}
function getNextLocalSeq(db, deviceId) {
  return db.prepare(
    "SELECT MAX(local_seq) AS m FROM changes WHERE device_id = ?"
  ).get(deviceId)?.m ?? 0;
}
function getDeviceClock(db) {
  let rows = db.prepare(
    "SELECT peer_device_id, max_seq FROM device_clock"
  ).all(), clock = {};
  for (let r of rows) clock[r.peer_device_id] = r.max_seq;
  return clock;
}
function deserializeChangeRow(r) {
  return {
    change_id: r.change_id,
    device_id: r.device_id,
    local_seq: r.local_seq,
    entity_id: r.entity_id,
    entity_type: r.entity_type,
    field_path: r.field_path,
    operation: r.operation,
    payload: JSON.parse(r.payload),
    hlc_timestamp: r.hlc_timestamp,
    causality_clock: JSON.parse(r.causality_clock),
    schema_version: r.schema_version
  };
}
function isCausallyStale(db, record) {
  let rows = db.prepare(
    "SELECT causality_clock FROM changes WHERE entity_id = ? AND field_path = ? AND change_id != ?"
  ).all(record.entity_id, record.field_path, record.change_id);
  for (let r of rows)
    if ((JSON.parse(r.causality_clock)[record.device_id] ?? 0) >= record.local_seq) return !0;
  return !1;
}
var NotApplicableYet = class extends Error {
}, QuarantineRequest = class extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
  reason;
}, DUPLICATE_DIFFERENT_CONTENT_REASON = "duplicate_seq_different_content", DEPENDS_ON_QUARANTINED_REASON = "depends_on_quarantined_change", WAITING_ON_CHANGE_REASON = "waiting_on_change";
function prerequisiteState(db, record, opts = {}) {
  let appliedRow = db.prepare(
    "SELECT applied_through AS v FROM applied_upto WHERE producer_device_id = ?"
  ), heldRow = db.prepare("SELECT MAX(local_seq) AS v FROM changes WHERE device_id = ?"), skippedRow = db.prepare(
    "SELECT 1 FROM skipped_seqs WHERE producer_device_id = ? AND local_seq = ?"
  ), missingOrigin = null, need = /* @__PURE__ */ new Map();
  for (let [origin, seq] of Object.entries(record.causality_clock)) {
    let n2 = origin === record.device_id ? record.local_seq - 1 : seq;
    n2 > 0 && need.set(origin, n2);
  }
  !need.has(record.device_id) && record.local_seq > 1 && need.set(record.device_id, record.local_seq - 1);
  for (let [origin, n2] of need) {
    let covered = Math.max(
      appliedRow.get(origin)?.v ?? 0,
      heldRow.get(origin).v ?? 0
    );
    for (; covered < n2 && skippedRow.get(origin, covered + 1) !== void 0; ) covered++;
    covered < n2 && missingOrigin === null && (missingOrigin = origin);
  }
  let rejected = !1;
  if (missingOrigin === null) {
    for (let [origin, n2] of need)
      if (!(opts.rejectionIgnoresOwnOrigin && origin === record.device_id) && hasUnappliedRejectedSeq(db, origin, n2)) {
        rejected = !0;
        break;
      }
  }
  return { missingOrigin, rejectedPrerequisite: rejected };
}
function targetWasDeleted(db, record) {
  let type = record.entity_type, id = record.entity_id, creating = "";
  if (type === "reminder" || type === "event") {
    if (type === "event" && record.field_path === "event") return !1;
    type = "event", creating = "AND field_path = 'event' AND operation = 'set'";
  } else if (type === "occurrence_override")
    type = "series", creating = "AND field_path = 'recurrence_rule' AND json_extract(payload, '$.base_event_id') IS NOT NULL";
  else if (type === "series") {
    let base = record.payload.base_event_id;
    typeof base == "string" ? (type = "event", id = base, creating = "AND field_path = 'event' AND operation = 'set'") : creating = "AND field_path = 'recurrence_rule' AND json_extract(payload, '$.base_event_id') IS NOT NULL";
  } else
    return !1;
  return type === "event" && id.startsWith("evt-sep-") && sepInfoOf(new Hist(db), id) !== null ? !0 : db.prepare(`SELECT 1 FROM changes WHERE entity_type = ? AND entity_id = ? ${creating} AND change_id != ? LIMIT 1`).get(type, id, record.change_id) !== void 0;
}
function hasUnappliedRejectedSeq(db, origin, upTo) {
  return db.prepare("SELECT 1 FROM skipped_seqs WHERE producer_device_id = ? AND local_seq <= ? LIMIT 1").get(origin, upTo) !== void 0 || db.prepare(
    `SELECT 1 FROM quarantine q
         WHERE q.origin_device_id = ? AND q.origin_seq <= ? AND q.quarantine_reason NOT IN (?, ?)
           AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.device_id = q.origin_device_id AND c.local_seq = q.origin_seq)
         LIMIT 1`
  ).get(origin, upTo, DUPLICATE_DIFFERENT_CONTENT_REASON, WAITING_ON_CHANGE_REASON) !== void 0 ? !0 : isDeviceId(origin) ? !1 : db.prepare(
    `SELECT 1 FROM quarantine
         WHERE origin_device_id IS NULL AND json_valid(raw_record) AND json_extract(raw_record, '$.device_id') = ?
           AND quarantine_reason NOT IN (?, ?)
           AND json_type(raw_record, '$.local_seq') IN ('integer', 'real') AND json_extract(raw_record, '$.local_seq') <= ?
           AND NOT EXISTS (SELECT 1 FROM changes WHERE change_id = CASE WHEN json_type(raw_record, '$.change_id') = 'text'
                 THEN json_extract(raw_record, '$.change_id') ELSE ? || ':' || json_extract(raw_record, '$.local_seq') END)
         LIMIT 1`
  ).get(origin, DUPLICATE_DIFFERENT_CONTENT_REASON, WAITING_ON_CHANGE_REASON, upTo, origin) !== void 0;
}
function missingPrerequisiteOrigin(db, record) {
  return prerequisiteState(db, record).missingOrigin;
}
function resolveWaitingNotice(db, origin, seq, why) {
  db.prepare(
    `UPDATE quarantine SET resolved_at_hlc = ?, resolved_reason = ?
     WHERE quarantine_reason = ? AND resolved_at_hlc IS NULL
       AND json_extract(raw_record, '$.device_id') = ?
       AND json_extract(raw_record, '$.local_seq') = ?`
  ).run(Date.now(), why, WAITING_ON_CHANGE_REASON, origin, seq);
}
function recordWaitingNotice(db, record, missingOrigin) {
  if (db.prepare(
    `SELECT 1 FROM quarantine
       WHERE quarantine_reason = ? AND resolved_at_hlc IS NULL
         AND json_extract(raw_record, '$.device_id') = ?
         AND json_extract(raw_record, '$.local_seq') = ? LIMIT 1`
  ).get(WAITING_ON_CHANGE_REASON, record.device_id, record.local_seq) !== void 0) return;
  let usable2 = usableOrigin(record);
  db.prepare(
    `INSERT INTO quarantine (quarantine_reason, received_at_hlc, sender_device_id, raw_record, origin_device_id, origin_seq, charged_to)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    WAITING_ON_CHANGE_REASON,
    Date.now(),
    missingOrigin,
    JSON.stringify(record),
    usable2?.origin ?? null,
    usable2?.seq ?? null,
    usable2?.origin ?? `unattributed:${missingOrigin}`
  );
}
function canonicalJson(v) {
  if (v === null || typeof v != "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  let o = v;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
function contentKey(r) {
  return canonicalJson([
    r.change_id,
    r.entity_id,
    r.entity_type,
    r.field_path,
    r.operation,
    r.payload,
    r.hlc_timestamp,
    r.causality_clock,
    r.schema_version
  ]);
}
function recordIfDifferentDuplicate(db, incoming) {
  let stored, row = db.prepare(
    `SELECT change_id, device_id, local_seq, entity_id, entity_type,
              field_path, operation, payload, hlc_timestamp, causality_clock,
              schema_version
       FROM changes WHERE device_id = ? AND local_seq = ?`
  ).get(incoming.device_id, incoming.local_seq);
  if (row !== void 0)
    stored = {
      ...row,
      payload: JSON.parse(row.payload),
      causality_clock: JSON.parse(row.causality_clock)
    };
  else {
    let pend = db.prepare(
      "SELECT record_payload FROM pending_changes WHERE device_id = ? AND local_seq = ?"
    ).get(incoming.device_id, incoming.local_seq);
    pend !== void 0 && (stored = JSON.parse(pend.record_payload));
  }
  return stored === void 0 || contentKey(stored) === contentKey(incoming) ? !1 : (quarantineRecord(db, {
    reason: DUPLICATE_DIFFERENT_CONTENT_REASON,
    senderDeviceId: incoming.device_id,
    rawRecord: incoming
  }), !0);
}
function appliedFrontierOf(db, origin) {
  return db.prepare("SELECT applied_through AS v FROM applied_upto WHERE producer_device_id = ?").get(origin)?.v ?? 0;
}
function reapplyQuarantinedInPlace(db, record, mutate) {
  class Blocked extends Error {
  }
  try {
    return db.transaction(() => {
      if (db.prepare("SELECT 1 FROM changes WHERE device_id = ? AND local_seq = ?").get(
        record.device_id,
        record.local_seq
      ) !== void 0)
        return "duplicate";
      if (db.prepare(`
        INSERT INTO changes (change_id, device_id, local_seq, entity_id,
          entity_type, field_path, operation, payload, hlc_timestamp,
          causality_clock, schema_version)
        VALUES (@change_id, @device_id, @local_seq, @entity_id, @entity_type,
          @field_path, @operation, @payload, @hlc_timestamp, @causality_clock,
          @schema_version)`).run(serializeChange(record)), recordEntityVersion(db, record), applyWithFirstSeen(db, record, () => postStore(db, record, mutate)) === "target_absent") {
        let pre = prerequisiteState(db, record);
        if (pre.missingOrigin !== null || pre.rejectedPrerequisite && !targetWasDeleted(db, record)) throw new Blocked();
      }
      db.prepare("DELETE FROM skipped_seqs WHERE producer_device_id = ? AND local_seq = ?").run(
        record.device_id,
        record.local_seq
      );
      for (let [d, sq] of Object.entries(record.causality_clock))
        db.prepare(
          `INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?)
           ON CONFLICT(peer_device_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)`
        ).run(d, sq);
      return "applied";
    })();
  } catch (e) {
    if (e instanceof Blocked) return "blocked";
    throw e;
  }
}
function applyRemoteChangeDetailed(db, incoming, knowledge, mutate, guard) {
  let insertPending = prep(db, `
    INSERT INTO pending_changes (device_id, local_seq, record_payload, received_at_hlc)
    VALUES (?, ?, ?, ?)`), insertChange = prep(db, `
    INSERT INTO changes (change_id, device_id, local_seq, entity_id,
      entity_type, field_path, operation, payload, hlc_timestamp,
      causality_clock, schema_version)
    VALUES (@change_id, @device_id, @local_seq, @entity_id, @entity_type,
      @field_path, @operation, @payload, @hlc_timestamp, @causality_clock,
      @schema_version)`), setAppliedUpto = prep(db, `
    INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, ?)
    ON CONFLICT(producer_device_id) DO UPDATE SET
      applied_through = MAX(applied_through, excluded.applied_through)`), deletePending = prep(
    db,
    "DELETE FROM pending_changes WHERE device_id = ? AND local_seq = ?"
  ), loadAllPending = db.prepare(
    "SELECT device_id, local_seq, record_payload FROM pending_changes WHERE device_id = ?"
  ), upsertClockStmt = prep(db, `
    INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?)
    ON CONFLICT(peer_device_id) DO UPDATE SET
      max_seq = MAX(max_seq, excluded.max_seq)`);
  function mergeClocks2(clock) {
    for (let [d, s] of Object.entries(clock))
      upsertClockStmt.run(d, s);
  }
  let dbKnowledge;
  try {
    let outcome = db.transaction(() => {
      dbKnowledge = loadKnowledgeFromDb(db);
      let cls = classifyArrival(
        dbKnowledge,
        incoming.device_id,
        incoming.local_seq
      );
      if (cls === "duplicate")
        return mergeClocks2(incoming.causality_clock), recordIfDifferentDuplicate(db, incoming) ? "duplicate_different_content" : "duplicate";
      if (cls === "buffer")
        return insertPending.run(
          incoming.device_id,
          incoming.local_seq,
          JSON.stringify(incoming),
          Date.now()
        ), mergeClocks2(incoming.causality_clock), "buffered";
      let drained = advanceApplied(
        dbKnowledge,
        incoming.device_id,
        incoming.local_seq
      ), lastApplied = null, quarantinedIncoming = !1, targetGone = !1, appliedAny = !1, tripped = !1;
      for (let step of drained) {
        let record;
        if (step.device_id === incoming.device_id && step.local_seq === incoming.local_seq)
          record = incoming;
        else {
          let match = loadAllPending.all(step.device_id).find((r) => r.local_seq === step.local_seq);
          if (!match)
            throw new Error(
              `pending payload missing for ${step.device_id}:${step.local_seq}`
            );
          record = JSON.parse(match.record_payload);
        }
        try {
          db.transaction(() => {
            if (insertChange.run(serializeChange(record)), recordEntityVersion(db, record), applyWithFirstSeen(db, record, () => postStore(db, record, mutate)) === "target_absent") {
              let pre = prerequisiteState(db, record);
              if (pre.missingOrigin !== null) throw new NotApplicableYet();
              if (pre.rejectedPrerequisite && !targetWasDeleted(db, record))
                throw new QuarantineRequest(DEPENDS_ON_QUARANTINED_REASON);
              step === drained[0] && (targetGone = !0);
            }
            deletePending.run(step.device_id, step.local_seq), resolveWaitingNotice(db, record.device_id, record.local_seq, "applied"), clearHeld(db, record.device_id, record.local_seq);
          })();
        } catch (e) {
          if (e instanceof QuarantineRequest) {
            if (resolveWaitingNotice(db, record.device_id, record.local_seq, "quarantined"), quarantineRecord(db, {
              reason: e.reason,
              senderDeviceId: record.device_id,
              rawRecord: record
            }), markSeqSkipped(db, record.device_id, record.local_seq), deletePending.run(step.device_id, step.local_seq), step === drained[0] && (quarantinedIncoming = !0), lastApplied = step.local_seq, guard !== void 0 && evaluateRunaway(db, record.device_id, record.local_seq, record.hlc_timestamp, guard.self) !== null) {
              tripped = !0;
              break;
            }
            continue;
          }
          if (!(e instanceof NotApplicableYet)) throw e;
          deletePending.run(step.device_id, step.local_seq);
          break;
        }
        if (lastApplied = step.local_seq, appliedAny = !0, guard !== void 0 && evaluateRunaway(db, record.device_id, record.local_seq, record.hlc_timestamp, guard.self) !== null) {
          tripped = !0;
          break;
        }
      }
      return lastApplied === null ? (dbKnowledge = loadKnowledgeFromDb(db), "not_applicable") : (setAppliedUpto.run(incoming.device_id, lastApplied), prep(
        db,
        "DELETE FROM skipped_seqs WHERE producer_device_id = ? AND local_seq <= ?"
      ).run(incoming.device_id, lastApplied), (tripped || lastApplied !== drained[drained.length - 1].local_seq) && (dbKnowledge = loadKnowledgeFromDb(db)), !appliedAny || (mergeClocks2(incoming.causality_clock), quarantinedIncoming) ? "quarantined" : targetGone ? "target_gone" : "applied");
    })();
    return knowledge.appliedUpto = dbKnowledge.appliedUpto, knowledge.pending = dbKnowledge.pending, knowledge.skipped = dbKnowledge.skipped, outcome;
  } catch (err2) {
    if (isUniqueViolation(err2)) {
      let different = db.transaction(() => (mergeClocks2(incoming.causality_clock), recordIfDifferentDuplicate(db, incoming)))(), fresh = loadKnowledgeFromDb(db);
      return knowledge.appliedUpto = fresh.appliedUpto, knowledge.pending = fresh.pending, knowledge.skipped = fresh.skipped, different ? "duplicate_different_content" : "duplicate";
    }
    throw err2;
  }
}
function loadKnowledgeFromDb(db) {
  let k = emptyKnowledge();
  k.skipped = /* @__PURE__ */ new Map();
  for (let r of db.prepare(
    "SELECT producer_device_id, applied_through FROM applied_upto"
  ).all())
    k.appliedUpto[r.producer_device_id] = r.applied_through;
  for (let r of db.prepare(
    "SELECT device_id, local_seq FROM pending_changes"
  ).all()) {
    let set = k.pending.get(r.device_id);
    set || (set = /* @__PURE__ */ new Set(), k.pending.set(r.device_id, set)), set.add(r.local_seq);
  }
  for (let r of db.prepare(
    "SELECT producer_device_id, local_seq FROM skipped_seqs"
  ).all()) {
    let set = k.skipped.get(r.producer_device_id);
    set || (set = /* @__PURE__ */ new Set(), k.skipped.set(r.producer_device_id, set)), set.add(r.local_seq);
  }
  return k;
}
function isUniqueViolation(err2) {
  return (err2 instanceof Error ? err2.message : String(err2)).includes("UNIQUE constraint failed");
}
function quarantineRecord(db, opts) {
  let usable2 = usableOrigin(opts.rawRecord), rawText = JSON.stringify(opts.rawRecord);
  if (usable2 !== null) {
    let sameKindOnly = opts.reason === DUPLICATE_DIFFERENT_CONTENT_REASON;
    if (db.prepare(
      `SELECT 1 FROM quarantine
         WHERE origin_device_id = ? AND origin_seq = ?
           AND quarantine_reason != ?
           AND (? = 0 OR quarantine_reason = ?)
         LIMIT 1`
    ).get(usable2.origin, usable2.seq, WAITING_ON_CHANGE_REASON, sameKindOnly ? 1 : 0, DUPLICATE_DIFFERENT_CONTENT_REASON) !== void 0) return;
  } else if (opts.rawRecord?.tide_stub === void 0 && prep(db, "SELECT 1 FROM quarantine WHERE origin_device_id IS NULL AND raw_record = ? LIMIT 1").get(rawText) !== void 0)
    return;
  prep(db, `
    INSERT INTO quarantine
      (quarantine_reason, received_at_hlc, sender_device_id, raw_record, origin_device_id, origin_seq, charged_to)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    opts.reason,
    Date.now(),
    opts.senderDeviceId,
    rawText,
    usable2?.origin ?? null,
    usable2?.seq ?? null,
    usable2?.origin ?? `unattributed:${opts.deliveredBy ?? opts.senderDeviceId}`
  );
}
function countQuarantined(db, reason) {
  return reason === void 0 ? db.prepare("SELECT COUNT(*) AS c FROM quarantine").get()?.c ?? 0 : db.prepare(
    "SELECT COUNT(*) AS c FROM quarantine WHERE quarantine_reason = ?"
  ).get(reason)?.c ?? 0;
}
function markSeqSkipped(db, producerDeviceId, localSeq) {
  db.prepare(
    "INSERT OR IGNORE INTO skipped_seqs (producer_device_id, local_seq) VALUES (?, ?)"
  ).run(producerDeviceId, localSeq), clearHeld(db, producerDeviceId, localSeq);
}
function isSeqSkipped(db, producerDeviceId, localSeq) {
  return !!db.prepare(
    "SELECT 1 FROM skipped_seqs WHERE producer_device_id = ? AND local_seq = ?"
  ).get(producerDeviceId, localSeq);
}
function listQuarantine(db, opts) {
  return db.prepare(
    `SELECT quarantine_id, quarantine_reason, received_at_hlc,
              sender_device_id, raw_record,
              resolved_at_hlc, resolved_reason
       FROM quarantine ORDER BY quarantine_id DESC LIMIT ?`
  ).all(opts?.limit ?? 200);
}
function markQuarantineResolved(db, quarantineId, reason) {
  return db.prepare(
    `UPDATE quarantine
       SET resolved_at_hlc = ?, resolved_reason = ?
       WHERE quarantine_id = ? AND resolved_at_hlc IS NULL`
  ).run(Date.now(), reason, quarantineId).changes > 0;
}
function reconcileQuarantineResolutions(db) {
  let rows = db.prepare(
    // A duplicate-with-different-content warning is about a record whose
    // change_id IS in `changes` (the stored copy); it must not auto-resolve.
    "SELECT quarantine_id, raw_record FROM quarantine WHERE resolved_at_hlc IS NULL AND quarantine_reason != ? AND origin_device_id IS NULL"
  ).all(DUPLICATE_DIFFERENT_CONTENT_REASON), exists = db.prepare("SELECT 1 FROM changes WHERE change_id = ?"), marked = 0, known = db.prepare(
    `SELECT q.quarantine_id FROM quarantine q JOIN changes c ON c.change_id = q.origin_device_id || ':' || q.origin_seq
       WHERE q.resolved_at_hlc IS NULL AND q.quarantine_reason != ?`
  ).all(DUPLICATE_DIFFERENT_CONTENT_REASON), withOrigin = db.prepare("SELECT count(*) AS n FROM quarantine WHERE resolved_at_hlc IS NULL AND quarantine_reason != ? AND origin_device_id IS NOT NULL").get(DUPLICATE_DIFFERENT_CONTENT_REASON).n;
  for (let k of known) markQuarantineResolved(db, k.quarantine_id, "revalidated_on_restart") && marked++;
  for (let row of rows) {
    let deviceId, localSeq;
    try {
      let raw = JSON.parse(row.raw_record);
      deviceId = raw.device_id, localSeq = raw.local_seq;
    } catch {
      continue;
    }
    if (typeof deviceId != "string" || typeof localSeq != "number" || !Number.isInteger(localSeq)) continue;
    let changeIdStr = `${deviceId}:${localSeq}`;
    exists.get(changeIdStr) && markQuarantineResolved(db, row.quarantine_id, "revalidated_on_restart") && marked++;
  }
  return { examined: rows.length + withOrigin, marked };
}
function closeReplacedQuarantine(db) {
  let rows = db.prepare(
    `SELECT quarantine_id, origin_device_id AS o, origin_seq AS n, raw_record FROM quarantine
       WHERE resolved_at_hlc IS NULL AND substr(quarantine_reason, 1, 22) = 'invalid_change_record:'
         AND origin_device_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM changes c WHERE c.entity_id = json_extract(quarantine.raw_record, '$.entity_id') AND c.field_path IN ('event', 'recurrence_rule'))`
  ).all();
  if (rows.length === 0) return 0;
  let h2 = new Hist(db), closed = 0;
  for (let r of rows) {
    let raw;
    try {
      raw = JSON.parse(r.raw_record);
    } catch {
      continue;
    }
    if (typeof raw.entity_id != "string") continue;
    let event = raw.entity_type === "event" && ["title", "description", "schedule", "event"].includes(raw.field_path), rule = raw.entity_type === "series" && raw.field_path === "recurrence_rule";
    if (!event && !rule) continue;
    h2.changes(raw.entity_id).some(
      (c) => c.operation === "set" && (c.causality_clock[r.o] ?? 0) >= r.n && h2.valid(c) && (event ? c.entity_type === "event" && c.field_path === "event" : c.entity_type === "series" && c.field_path === "recurrence_rule" && typeof c.payload.base_event_id == "string")
    ) && markQuarantineResolved(db, r.quarantine_id, "replaced_by_newer_version") && closed++;
  }
  return closed;
}
function listQuarantineStats(db) {
  let row = db.prepare(
    `SELECT SUM(CASE WHEN resolved_at_hlc IS NULL THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN resolved_at_hlc IS NOT NULL THEN 1 ELSE 0 END) AS resolved,
              COUNT(*) AS total
       FROM quarantine`
  ).get(), pruned = db.prepare(
    "SELECT total_pruned FROM quarantine_prune_stats WHERE id = 1"
  ).get();
  return {
    active: row?.active ?? 0,
    resolved: row?.resolved ?? 0,
    total: row?.total ?? 0,
    total_pruned: pruned?.total_pruned ?? 0
  };
}
var QUARANTINE_RESOLVED_RETENTION_CAP = 1e3;
function pruneResolvedQuarantine(db, cap = QUARANTINE_RESOLVED_RETENTION_CAP) {
  if (!Number.isInteger(cap) || cap < 0)
    throw new Error(`invalid retention cap: ${cap}`);
  let pruned = 0;
  return db.transaction(() => {
    let prunable = `resolved_at_hlc IS NOT NULL
           AND COALESCE(resolved_reason, '') != 'user_deleted'
           AND json_valid(raw_record)
           AND NOT (COALESCE(resolved_reason, '') = 'retried_by_user'
                    AND quarantine_reason NOT IN (?, ?)
                    AND NOT EXISTS (SELECT 1 FROM changes c
                                    WHERE c.change_id = json_extract(raw_record, '$.change_id')))
           AND NOT ((quarantine_reason = ? OR substr(quarantine_reason, 1, 22) = 'invalid_change_record:')
                    AND NOT EXISTS (SELECT 1 FROM changes c
                                    WHERE c.change_id = json_extract(raw_record, '$.change_id')))`;
    pruned = db.prepare(
      `DELETE FROM quarantine
         WHERE ${prunable}
           AND quarantine_id NOT IN (
             SELECT quarantine_id FROM quarantine
             WHERE ${prunable}
             ORDER BY quarantine_id DESC LIMIT ?)`
    ).run(DUPLICATE_DIFFERENT_CONTENT_REASON, WAITING_ON_CHANGE_REASON, DEPENDS_ON_QUARANTINED_REASON, DUPLICATE_DIFFERENT_CONTENT_REASON, WAITING_ON_CHANGE_REASON, DEPENDS_ON_QUARANTINED_REASON, cap).changes, pruned > 0 && db.prepare(
      `INSERT INTO quarantine_prune_stats (id, total_pruned) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET
           total_pruned = total_pruned + excluded.total_pruned`
    ).run(pruned);
  })(), pruned;
}
function dismissQuarantineWarning(db, quarantineId) {
  let row = db.prepare("SELECT quarantine_reason FROM quarantine WHERE quarantine_id = ?").get(quarantineId);
  if (!row) throw new Error(`quarantine row ${quarantineId} not found`);
  if (row.quarantine_reason !== DUPLICATE_DIFFERENT_CONTENT_REASON)
    throw new Error("only a duplicate-content warning can be dismissed");
  return markQuarantineResolved(db, quarantineId, "dismissed_by_user"), { ok: !0 };
}
function deleteQuarantineByUser(db, quarantineId, opts) {
  if (opts?.confirm !== !0)
    throw new Error(
      "delete_quarantine requires explicit confirm: true (destructive action, DC-15 \xA73.5)"
    );
  let row = db.prepare(
    "SELECT raw_record, resolved_at_hlc, quarantine_reason FROM quarantine WHERE quarantine_id = ?"
  ).get(quarantineId);
  if (!row) throw new Error(`quarantine row ${quarantineId} not found`);
  if (row.quarantine_reason === DUPLICATE_DIFFERENT_CONTENT_REASON)
    throw new Error("a warning cannot be skipped; use dismiss_quarantine_warning");
  let producer = null, seq = null;
  try {
    let raw = JSON.parse(row.raw_record);
    typeof raw.device_id == "string" && raw.device_id.length > 0 && (producer = raw.device_id), typeof raw.local_seq == "number" && Number.isInteger(raw.local_seq) && raw.local_seq > 0 && (seq = raw.local_seq);
  } catch {
  }
  let skipRowPresent = !1, recreated = !1;
  return db.transaction(() => {
    row.resolved_at_hlc === null && markQuarantineResolved(db, quarantineId, "user_deleted"), producer !== null && seq !== null && (!!db.prepare("SELECT 1 FROM changes WHERE change_id = ?").get(`${producer}:${seq}`) ? skipRowPresent = !0 : (skipRowPresent = isSeqSkipped(db, producer, seq), skipRowPresent || (markSeqSkipped(db, producer, seq), recreated = !0), console.warn(
      `[tide][sync] change ${producer}#${seq} skipped on this device by the user; it will not be applied here`
    )));
  })(), {
    ok: !0,
    skip_row_present: skipRowPresent,
    skip_row_recreated: recreated
  };
}
var HARD_BLOCK_LOOKUP_SQL = "SELECT 1 FROM hard_blocks WHERE producer_device_id = ?";
function makeHardBlockCheck(db) {
  let stmt = db.prepare(HARD_BLOCK_LOOKUP_SQL);
  return (producerDeviceId) => !!stmt.get(producerDeviceId);
}
function hardBlockProducer(db, producerDeviceId) {
  let now = Date.now();
  db.prepare(
    `INSERT INTO hard_blocks
       (producer_device_id, first_triggered_at, last_triggered_at, trigger_count)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(producer_device_id) DO UPDATE SET
       last_triggered_at = excluded.last_triggered_at,
       trigger_count = trigger_count + 1`
  ).run(producerDeviceId, now, now);
}
function unhardBlockProducer(db, producerDeviceId) {
  return db.prepare("DELETE FROM hard_blocks WHERE producer_device_id = ?").run(producerDeviceId).changes > 0;
}
function listHardBlocks(db) {
  return db.prepare(`SELECT producer_device_id, first_triggered_at, last_triggered_at,
              trigger_count
       FROM hard_blocks ORDER BY last_triggered_at DESC`).all();
}
function appendInvalidTally(db, producerDeviceId) {
  db.prepare(
    `INSERT INTO peer_invalid_tally
       (producer_device_id, total_invalid, last_invalid_at)
     VALUES (?, 1, ?)
     ON CONFLICT(producer_device_id) DO UPDATE SET
       total_invalid = total_invalid + 1,
       last_invalid_at = excluded.last_invalid_at`
  ).run(producerDeviceId, Date.now());
}
function listPeerInvalidTally(db) {
  return db.prepare(`SELECT producer_device_id, total_invalid, last_invalid_at
       FROM peer_invalid_tally ORDER BY last_invalid_at DESC`).all();
}

// src/sync/vector_clock.ts
function get(clock, deviceId) {
  return clock[deviceId] ?? 0;
}
function dominates(a, b) {
  for (let d of Object.keys(b))
    if (get(a, d) < b[d]) return !1;
  return !0;
}
function merge(a, b) {
  let out = { ...a };
  for (let [d, s] of Object.entries(b))
    out[d] = Math.max(get(out, d), s);
  return out;
}
function advanceByMerge(target, incoming) {
  for (let [d, s] of Object.entries(incoming))
    target[d] = Math.max(get(target, d), s);
}

// src/sync/misbehavior.ts
var DEFAULT_MISBEHAVIOR_CONFIG = {
  windowMs: 6e5,
  tier1Count: 500,
  tier1Ratio: 0.5,
  tier2Count: 5e3,
  throttleBaseMs: 3e4,
  throttleCapMs: 6e5
}, LADDER_LABELS = {
  0: "observe",
  1: "warn",
  2: "throttle",
  3: "suspend"
};
function freshBook() {
  return {
    level: 0,
    levelSinceMs: 0,
    backoffUntilMs: 0,
    backoffMs: 0,
    droppedWhileThrottled: 0,
    recommendUnpair: !1,
    events: []
  };
}
var monotonicWallClock = () => performance.timeOrigin + performance.now(), PeerMisbehaviorTracker = class {
  constructor(cfg = DEFAULT_MISBEHAVIOR_CONFIG, now = monotonicWallClock, onHardBlock) {
    this.cfg = cfg;
    this.now = now;
    this.onHardBlock = onHardBlock;
  }
  cfg;
  now;
  onHardBlock;
  books = /* @__PURE__ */ new Map();
  // ------------------------------------------------------------------
  // Intake gate (called by sync_engine BEFORE validation/parsing)
  // ------------------------------------------------------------------
  /** True while that producer's incoming records must be dropped at intake. */
  isIntakeDropped(producer) {
    let b = this.books.get(producer);
    return b === void 0 ? !1 : b.level === 3 ? !0 : b.level === 2 && this.now() < b.backoffUntilMs;
  }
  /**
   * Count one record dropped at intake while throttled (Level 2). One
   * aggregated counter — never a per-packet quarantine row, skip entry, or
   * UI entry (DC-16 §3 Level 2). Dropped arrivals still count toward the
   * Tier-2 flood window: a peer already at throttle level that keeps
   * sending is presumptively flooding, so a line-rate burst trips the hard
   * block mid-burst even though nothing further is validated.
   */
  recordDropped(producer) {
    let b = this.bookFor(producer);
    return b.droppedWhileThrottled++, b.events.push({ t: this.now(), kind: "dropped" }), this.evaluate(producer, b, "dropped"), b.droppedWhileThrottled;
  }
  // ------------------------------------------------------------------
  // Outcome feed (called by sync_engine per applied-batch record)
  // ------------------------------------------------------------------
  /** A validation rejection reached the quarantine branch. */
  recordInvalid(producer) {
    let b = this.bookFor(producer);
    b.events.push({ t: this.now(), kind: "invalid" }), this.evaluate(producer, b, "invalid");
  }
  /** A record was processed without a validation rejection. */
  recordOk(producer) {
    let b = this.bookFor(producer);
    b.events.push({ t: this.now(), kind: "ok" }), this.evaluate(producer, b, "ok");
  }
  // ------------------------------------------------------------------
  // §4.2 manual override — one click, no confirmation, no restart
  // ------------------------------------------------------------------
  resetPeer(producer) {
    this.books.set(producer, freshBook());
  }
  /**
   * DC-27 §4.3 / DC-16 §2.4: unpair removes the producer's Tier-1 state
   * entirely (it is no longer listed; a later lookup starts at Level 0).
   */
  forget(producer) {
    this.books.delete(producer);
  }
  getState(producer) {
    return this.snapshot(producer, this.bookFor(producer));
  }
  /** All producers with any recorded bookkeeping (may include Level 0). */
  knownPeers() {
    return Array.from(this.books.keys()).sort();
  }
  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------
  bookFor(producer) {
    let b = this.books.get(producer);
    return b === void 0 && (b = freshBook(), this.books.set(producer, b)), b;
  }
  snapshot(producer, b) {
    let w = this.windowCounts(b);
    return {
      device_id: producer,
      level: b.level,
      recommend_unpair: b.recommendUnpair,
      window_invalid: w.invalid,
      window_total: w.total,
      window_ratio: w.total === 0 ? 0 : w.invalid / w.total,
      dropped_while_throttled: b.droppedWhileThrottled,
      level_since_ms: b.levelSinceMs,
      backoff_until_ms: b.backoffUntilMs
    };
  }
  /** Prune to the window and count. Tier-2 flood count = invalid + dropped. */
  windowCounts(b) {
    let cutoff = this.now() - this.cfg.windowMs;
    b.events = b.events.filter((e) => e.t > cutoff);
    let invalid = 0, dropped = 0;
    for (let e of b.events)
      e.kind === "invalid" ? invalid++ : e.kind === "dropped" && dropped++;
    return { invalid, dropped, total: b.events.length };
  }
  /**
   * Arrival-time evaluation (DC-16 §2.4: bursts trip mid-burst — this runs
   * on EVERY recorded event, never on a timer).
   */
  evaluate(producer, b, trigger) {
    let now = this.now(), w = this.windowCounts(b);
    if (w.invalid + w.dropped > this.cfg.tier2Count) {
      this.onHardBlock?.(producer);
      return;
    }
    if (w.invalid === 0 && w.dropped === 0 && b.level > 0) {
      b.level = 0, b.levelSinceMs = 0, b.backoffUntilMs = 0, b.backoffMs = 0, b.recommendUnpair = !1;
      return;
    }
    let ratio = w.total === 0 ? 0 : w.invalid / w.total;
    trigger === "invalid" && w.invalid > this.cfg.tier1Count && ratio > this.cfg.tier1Ratio && b.level < 3 && (b.level = b.level + 1, b.levelSinceMs = now, b.level === 2 && (b.backoffMs = this.cfg.throttleBaseMs, b.backoffUntilMs = now + b.backoffMs)), b.level === 3 && now - b.levelSinceMs >= this.cfg.windowMs && (b.recommendUnpair = !0);
  }
};

// src/sync/batch_split.ts
var EMPTY_BATCH_BYTES = Buffer.byteLength(
  JSON.stringify({ v: 1, type: "CHANGES_BATCH", changes: [] }),
  "utf8"
);
function splitChangesByBytes(records, targetBytes = 1048576, maxRecords = 256) {
  let out = [], cur = [], curBytes = EMPTY_BATCH_BYTES;
  for (let r of records) {
    let rb = Buffer.byteLength(JSON.stringify(r), "utf8"), added = rb + (cur.length > 0 ? 1 : 0);
    cur.length > 0 && (cur.length >= maxRecords || curBytes + added > targetBytes) ? (out.push(cur), cur = [], curBytes = EMPTY_BATCH_BYTES, curBytes += rb) : curBytes += added, cur.push(r);
  }
  return cur.length > 0 && out.push(cur), out;
}

// src/sync/full_state.ts
function localVersionClock(db, entityId) {
  let row = db.prepare(
    "SELECT version FROM entity_versions WHERE entity_id = ?"
  ).get(entityId);
  if (row) return JSON.parse(row.version);
  let rows = db.prepare(
    "SELECT causality_clock FROM changes WHERE entity_id = ?"
  ).all(entityId), v = {};
  for (let r of rows)
    v = merge(v, JSON.parse(r.causality_clock));
  return v;
}
function latestProducer(db, entityId) {
  let row = db.prepare(
    "SELECT latest_producer, latest_seq FROM entity_versions WHERE entity_id = ?"
  ).get(entityId);
  return row ? { device_id: row.latest_producer, local_seq: row.latest_seq } : db.prepare(
    `SELECT device_id, local_seq FROM changes WHERE entity_id = ?
       ORDER BY hlc_timestamp DESC, local_seq DESC LIMIT 1`
  ).get(entityId);
}
function recordSnapshotEntityVersion(db, entityId, entityType, clock, producer, seq) {
  let before = localVersionClock(db, entityId), merged = merge(before, clock), prev = db.prepare(
    "SELECT latest_producer, latest_seq FROM entity_versions WHERE entity_id = ?"
  ).get(entityId), out = prev ?? { latest_producer: producer, latest_seq: seq };
  (prev === void 0 || (clock[producer] ?? 0) > (before[prev.latest_producer] ?? 0)) && (out = { latest_producer: producer, latest_seq: seq }), db.prepare(`
    INSERT INTO entity_versions (entity_id, entity_type, version, latest_producer, latest_seq, latest_hlc, updated_hlc)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_id) DO UPDATE SET
      entity_type = excluded.entity_type,
      version = excluded.version,
      latest_producer = excluded.latest_producer,
      latest_seq = excluded.latest_seq,
      updated_hlc = excluded.updated_hlc`).run(
    entityId,
    entityType,
    JSON.stringify(merged),
    out.latest_producer,
    out.latest_seq,
    0,
    Date.now()
  );
}
function clearEntityVersion(db, entityId) {
  db.prepare("DELETE FROM entity_versions WHERE entity_id = ?").run(entityId);
}
function hasUnresolvedConflict(db, entityId) {
  return db.prepare(
    `SELECT 1 FROM conflicts
         WHERE entity_id = ? AND status = 'unresolved' LIMIT 1`
  ).get(entityId) !== void 0;
}
function localRowMatchesEntry(db, entry) {
  let table = entry.entity_type === "event" ? "events" : entry.entity_type === "calendar" ? "calendars" : null;
  if (table === null) return !1;
  let idColumn = entry.entity_type === "event" ? "event_id" : "calendar_id", row = db.prepare(
    `SELECT * FROM ${table} WHERE ${idColumn} = ?`
  ).get(entry.entity_id);
  if (row === void 0) return !1;
  let parsed;
  try {
    parsed = JSON.parse(entry.data);
  } catch {
    return !1;
  }
  if (entry.entity_type === "calendar") {
    let a = row, b = parsed;
    return a.title === b.title && a.color === b.color;
  }
  return canonicalJson2(row) === canonicalJson2(parsed);
}
function canonicalJson2(value) {
  return Array.isArray(value) ? `[${value.map(canonicalJson2).join(",")}]` : typeof value == "object" && value !== null ? `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson2(v)}`).join(",")}}` : JSON.stringify(value);
}
function buildSnapshot(db, emit, batchSize = 256) {
  let clockRows = db.prepare(
    "SELECT peer_device_id, max_seq FROM device_clock"
  ).all(), snapshot_clock = {};
  for (let r of clockRows) snapshot_clock[r.peer_device_id] = r.max_seq;
  let applied_upto = readAppliedUpto(db), events = db.prepare(
    "SELECT * FROM events ORDER BY event_id ASC"
  ).all(), calendars = db.prepare(
    "SELECT * FROM calendars ORDER BY calendar_id ASC"
  ).all(), buffer = [], flush = () => {
    buffer.length !== 0 && (emit({ snapshot_clock, applied_upto, entities: [...buffer], tombstones: [] }), buffer.length = 0);
  };
  for (let c of calendars) {
    let entityId = String(c.calendar_id), version = localVersionClock(db, entityId), winner = latestProducer(db, entityId);
    buffer.push({
      entity_id: entityId,
      entity_type: "calendar",
      data: JSON.stringify(c),
      producer_device_id: winner?.device_id ?? "_unversioned",
      producer_seq: winner?.local_seq ?? 0,
      causality_clock: version
    }), buffer.length >= batchSize && flush();
  }
  for (let e of events) {
    let entityId = e.event_id, version = localVersionClock(db, entityId), winner = latestProducer(db, entityId);
    buffer.push({
      entity_id: entityId,
      entity_type: "event",
      data: JSON.stringify(e),
      producer_device_id: winner?.device_id ?? "_unversioned",
      producer_seq: winner?.local_seq ?? 0,
      causality_clock: version
    }), buffer.length >= batchSize && flush();
  }
  let tombs = db.prepare("SELECT entity_id, entity_type, producer_device_id, seq, causality_clock, deleted_at_hlc FROM entities_tombstones").all();
  tombs.length > 0 && emit({
    snapshot_clock,
    applied_upto,
    entities: [],
    tombstones: tombs.map((t) => ({
      ...t,
      causality_clock: JSON.parse(t.causality_clock)
    }))
  }), flush();
}
function readAppliedUpto(db) {
  let rows = db.prepare(
    "SELECT producer_device_id AS d, applied_through AS a FROM applied_upto"
  ).all(), out = {};
  for (let r of rows) out[r.d] = r.a;
  return out;
}
var COMMIT_PAGE = 256, nextStreamId = 1, SnapshotStream = class {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS snapshot_stream_entities (
        stream_id INTEGER NOT NULL, entity_id TEXT NOT NULL,
        entity_type TEXT NOT NULL, data TEXT NOT NULL,
        producer_device_id TEXT NOT NULL, producer_seq INTEGER NOT NULL,
        causality_clock TEXT NOT NULL,
        PRIMARY KEY (stream_id, entity_id));
      CREATE TEMP TABLE IF NOT EXISTS snapshot_stream_tombstones (
        stream_id INTEGER NOT NULL, entity_id TEXT NOT NULL,
        entity_type TEXT NOT NULL, producer_device_id TEXT NOT NULL,
        seq INTEGER NOT NULL, causality_clock TEXT NOT NULL,
        deleted_at_hlc INTEGER NOT NULL,
        PRIMARY KEY (stream_id, entity_id, producer_device_id, seq))`);
  }
  db;
  id = nextStreamId++;
  head;
  /** Check and stage one message of the stream. */
  add(snapshot2) {
    let clockKey = canonicalJson2(snapshot2.snapshot_clock), declaredKey = snapshot2.applied_upto === void 0 ? "" : canonicalJson2(snapshot2.applied_upto);
    if (this.head === void 0)
      this.head = {
        clockKey,
        declaredKey,
        snapshot_clock: snapshot2.snapshot_clock,
        applied_upto: snapshot2.applied_upto
      };
    else if (this.head.clockKey !== clockKey || this.head.declaredKey !== declaredKey)
      return this.discard(), "malformed";
    let putEntity = this.db.prepare(`
      INSERT INTO temp.snapshot_stream_entities (stream_id, entity_id, entity_type,
        data, producer_device_id, producer_seq, causality_clock)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(stream_id, entity_id) DO UPDATE SET
        entity_type = excluded.entity_type, data = excluded.data,
        producer_device_id = excluded.producer_device_id,
        producer_seq = excluded.producer_seq,
        causality_clock = excluded.causality_clock`), putTombstone = this.db.prepare(`
      INSERT INTO temp.snapshot_stream_tombstones (stream_id, entity_id, entity_type,
        producer_device_id, seq, causality_clock, deleted_at_hlc)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(stream_id, entity_id, producer_device_id, seq) DO NOTHING`);
    return this.db.transaction(() => {
      for (let e of snapshot2.entities)
        putEntity.run(
          this.id,
          e.entity_id,
          e.entity_type,
          e.data,
          e.producer_device_id,
          e.producer_seq,
          JSON.stringify(e.causality_clock)
        );
      for (let t of snapshot2.tombstones)
        putTombstone.run(
          this.id,
          t.entity_id,
          t.entity_type,
          t.producer_device_id,
          t.seq,
          JSON.stringify(t.causality_clock),
          t.deleted_at_hlc
        );
    })(), "staged";
  }
  /** Drop this stream's staged rows (never touches live tables). */
  discard() {
    this.db.prepare("DELETE FROM temp.snapshot_stream_entities WHERE stream_id = ?").run(this.id), this.db.prepare("DELETE FROM temp.snapshot_stream_tombstones WHERE stream_id = ?").run(this.id);
  }
  /** Apply the whole staged stream as one unit (DC-09 §5.1), then discard it. */
  commit(knowledge) {
    try {
      return this.commitStaged(knowledge);
    } finally {
      this.head = void 0, this.discard();
    }
  }
  /** Staged entity rows in pages (keyset on rowid; bounded memory). */
  *stagedEntities() {
    let page = this.db.prepare(`SELECT rowid, entity_id, entity_type, data, producer_device_id, producer_seq,
         causality_clock FROM temp.snapshot_stream_entities
       WHERE stream_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`), after = 0;
    for (; ; ) {
      let rows = page.all(this.id, after, COMMIT_PAGE);
      if (rows.length === 0) return;
      for (let r of rows)
        yield {
          entity_id: r.entity_id,
          entity_type: r.entity_type,
          data: r.data,
          producer_device_id: r.producer_device_id,
          producer_seq: r.producer_seq,
          causality_clock: JSON.parse(r.causality_clock)
        };
      after = rows[rows.length - 1].rowid;
    }
  }
  commitStaged(knowledge) {
    let db = this.db, result = {
      appliedEntities: 0,
      inheritedTombstones: 0,
      survivedLocal: 0,
      absenceTombstones: 0,
      conflictPreserved: 0,
      declined: !1
    }, head = this.head;
    if (head === void 0) return result;
    let snapshotClock = head.snapshot_clock, insertTombstone = db.prepare(`
      INSERT INTO entities_tombstones (entity_id, entity_type, producer_device_id, seq, causality_clock, deleted_at_hlc)
      VALUES (@entity_id, @entity_type, @producer_device_id, @seq, @causality_clock, @deleted_at_hlc)
      ON CONFLICT(entity_id, producer_device_id, seq) DO NOTHING`), deleteEvent = db.prepare("DELETE FROM events WHERE event_id = ?"), advances = [];
    db.transaction(() => {
      db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS stage_entities (
          entity_id TEXT PRIMARY KEY, entity_type TEXT, data TEXT)`);
      for (let entry of this.stagedEntities()) {
        let localVersion = localVersionClock(db, entry.entity_id);
        if (!dominates(snapshotClock, localVersion)) {
          result.survivedLocal++;
          continue;
        }
        if (hasUnresolvedConflict(db, entry.entity_id)) {
          result.conflictPreserved++;
          continue;
        }
        localRowMatchesEntry(db, entry) || (db.prepare(
          `INSERT INTO temp.stage_entities (entity_id, entity_type, data) VALUES (?, ?, ?)
           ON CONFLICT(entity_id) DO UPDATE SET data = excluded.data`
        ).run(entry.entity_id, entry.entity_type, entry.data), recordSnapshotEntityVersion(
          db,
          entry.entity_id,
          entry.entity_type,
          entry.causality_clock,
          entry.producer_device_id,
          entry.producer_seq
        ), result.appliedEntities++);
      }
      let stagedPage = db.prepare(`SELECT rowid, data FROM temp.stage_entities
         WHERE entity_type = ? AND rowid > ? ORDER BY rowid LIMIT ?`), eachStaged = (type, apply) => {
        let after = 0;
        for (; ; ) {
          let rows = stagedPage.all(type, after, COMMIT_PAGE);
          if (rows.length === 0) return;
          for (let r of rows) apply(r.data);
          after = rows[rows.length - 1].rowid;
        }
      }, upsertEvent = db.prepare(`
        INSERT INTO events (event_id, calendar_id, title, description, all_day,
          start_date, end_date, start_wall, end_wall, tz_id, utc_start_ms,
          utc_end_ms, created_hlc, updated_hlc)
        VALUES (@event_id, @calendar_id, @title, @description, @all_day,
          @start_date, @end_date, @start_wall, @end_wall, @tz_id, @utc_start_ms,
          @utc_end_ms, @created_hlc, @updated_hlc)
        ON CONFLICT(event_id) DO UPDATE SET
          title=excluded.title, description=excluded.description,
          all_day=excluded.all_day, start_date=excluded.start_date,
          end_date=excluded.end_date, start_wall=excluded.start_wall,
          end_wall=excluded.end_wall, tz_id=excluded.tz_id,
          utc_start_ms=excluded.utc_start_ms, utc_end_ms=excluded.utc_end_ms,
          updated_hlc=excluded.updated_hlc`), upsertCalendar = db.prepare(`
        INSERT INTO calendars (calendar_id, title, color, created_hlc, updated_hlc)
        VALUES (@calendar_id, @title, @color, @created_hlc, @updated_hlc)
        ON CONFLICT(calendar_id) DO UPDATE SET
          title=excluded.title, color=excluded.color,
          updated_hlc=MAX(calendars.updated_hlc, excluded.updated_hlc)`);
      eachStaged("calendar", (raw) => {
        let data = JSON.parse(raw);
        upsertCalendar.run({
          calendar_id: data.calendar_id,
          title: data.title ?? "",
          color: data.color ?? null,
          created_hlc: data.created_hlc ?? 0,
          updated_hlc: data.updated_hlc ?? 0
        });
      }), eachStaged("event", (raw) => {
        upsertEvent.run(JSON.parse(raw));
      }), db.exec("DELETE FROM temp.stage_entities");
      let absentEvents = db.prepare(
        `SELECT event_id FROM events WHERE event_id NOT IN (
             SELECT entity_id FROM temp.snapshot_stream_entities WHERE stream_id = ?)`
      ).all(this.id);
      for (let le of absentEvents) {
        if (hasUnresolvedConflict(db, le.event_id)) {
          result.conflictPreserved++;
          continue;
        }
        let localVersion = localVersionClock(db, le.event_id);
        if (!dominates(snapshotClock, localVersion) || Object.keys(localVersion).length === 0) continue;
        let winner = latestProducer(db, le.event_id);
        insertTombstone.run({
          entity_id: le.event_id,
          entity_type: "event",
          producer_device_id: winner?.device_id ?? "_absence",
          seq: winner?.local_seq ?? 0,
          causality_clock: JSON.stringify(merge(localVersion, snapshotClock)),
          deleted_at_hlc: Date.now()
        }), deleteEvent.run(le.event_id), clearEntityVersion(db, le.event_id), result.absenceTombstones++;
      }
      let tombPage = db.prepare(`SELECT rowid, entity_id, entity_type, producer_device_id, seq, causality_clock,
           deleted_at_hlc FROM temp.snapshot_stream_tombstones
         WHERE stream_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`);
      for (let after = 0; ; ) {
        let rows = tombPage.all(this.id, after, COMMIT_PAGE);
        if (rows.length === 0) break;
        for (let { rowid: _rowid, ...t } of rows)
          insertTombstone.run(t), result.inheritedTombstones++;
        after = rows[rows.length - 1].rowid;
      }
      for (let [d, s] of Object.entries(snapshotClock)) {
        let current = db.prepare("SELECT applied_through FROM applied_upto WHERE producer_device_id = ?").get(d)?.applied_through ?? 0;
        db.prepare(`
          INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, ?)
          ON CONFLICT(producer_device_id) DO UPDATE SET applied_through = excluded.applied_through`).run(
          d,
          Math.max(current, s)
        ), db.prepare(
          "DELETE FROM pending_changes WHERE device_id = ? AND local_seq <= ?"
        ).run(d, Math.max(current, s)), db.prepare(
          "DELETE FROM skipped_seqs WHERE producer_device_id = ? AND local_seq <= ?"
        ).run(d, Math.max(current, s)), advances.push([d, s]);
      }
      for (let [d, s] of Object.entries(snapshotClock))
        db.prepare(`
          INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?)
          ON CONFLICT(peer_device_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)`).run(d, s);
    })();
    for (let [d, s] of advances) advanceAppliedIfContiguous(knowledge, d, s);
    return result;
  }
};
function advanceAppliedIfContiguous(k, deviceId, target) {
  let current = k.appliedUpto[deviceId] ?? 0;
  if (target > current) {
    k.appliedUpto[deviceId] = target;
    let pend = k.pending.get(deviceId);
    if (pend) {
      for (let s of [...pend])
        s <= target && pend.delete(s);
      pend.size === 0 && k.pending.delete(deviceId);
    }
    if (k.skipped?.has(deviceId)) {
      let set = k.skipped.get(deviceId);
      for (let s of [...set])
        s <= target && set.delete(s);
      set.size === 0 && k.skipped.delete(deviceId);
    }
  }
}

// src/sync/full_state_triggers.ts
function clampMaxIncrementalBacklog(value) {
  return Math.min(
    1e5,
    Math.max(100, value)
  );
}
function computeIncrementalCost(needed, info) {
  let total = 0;
  for (let r of needed) {
    let cap = info?.maxLocalSeq?.[r.device_id], hi = cap === void 0 ? r.hi : Math.min(cap, r.hi);
    if (hi < r.lo) continue;
    let floor = info?.retainedLo?.[r.device_id], lo = floor === void 0 ? r.lo : Math.max(floor, r.lo);
    hi < lo || (total += hi - lo + 1);
  }
  return total;
}
var TriggerStateTracker = class {
  streaks = /* @__PURE__ */ new Map();
  lastGapRoundAt = /* @__PURE__ */ new Map();
  now;
  limit;
  constructor(options = {}) {
    this.now = options.now ?? Date.now, this.limit = options.gapRoundLimit ?? 2;
  }
  key(peerId, direction) {
    return `${direction}|${peerId}`;
  }
  /**
   * Record one failed (unservable) round against peer/direction; returns the
   * new consecutive-streak length (DC-09 §3.1 pseudocode: streak += 1).
   */
  recordGapRound(peerId, direction = "OUTGOING") {
    let k = this.key(peerId, direction), streak = (this.streaks.get(k) ?? 0) + 1;
    return this.streaks.set(k, streak), this.lastGapRoundAt.set(k, this.now()), streak;
  }
  /**
   * Reset the streak after a servable outcome (DC-09 §3.1: any round with a
   * servable outcome resets; also used at session start).
   */
  resetStreak(peerId, direction = "OUTGOING") {
    let k = this.key(peerId, direction);
    this.streaks.set(k, 0), this.lastGapRoundAt.set(k, this.now());
  }
  /** Current consecutive unservable-round streak for peer/direction. */
  streak(peerId, direction = "OUTGOING") {
    return this.streaks.get(this.key(peerId, direction)) ?? 0;
  }
  /** Timestamp of last recorded/reset round (diagnostics; injectable clock). */
  lastActivityAt(peerId, direction = "OUTGOING") {
    return this.lastGapRoundAt.get(this.key(peerId, direction));
  }
  /** DC-09 §3.1 Trigger A gate: streak >= GAP_ROUND_LIMIT. Non-consuming. */
  shouldOfferTriggerA(peerId, direction = "OUTGOING") {
    return this.streak(peerId, direction) >= this.limit;
  }
  /** Convenience passthrough to the module-level cost estimator. */
  computeIncrementalCost(needed, info) {
    return computeIncrementalCost(needed, info);
  }
  /**
   * DC-09 §3.3 Trigger C gate: strictly greater-than (TR-3 boundary: exactly
   * MAX_INCREMENTAL_BACKLOG stays incremental). maxBacklog is the
   * user-adjustable setting value, clamped into [100, 100,000].
   */
  shouldOfferTriggerC(cost, maxBacklog = 1e3) {
    return cost > clampMaxIncrementalBacklog(maxBacklog);
  }
};
function offerSessionKey(localDeviceId, remoteDeviceId, direction) {
  return `${localDeviceId}|${remoteDeviceId}|${direction}`;
}
var OfferDedup = class {
  offered = /* @__PURE__ */ new Set();
  shouldOffer(key2, trigger) {
    return trigger === "USER_INITIATED" ? !0 : !this.offered.has(key2);
  }
  markOffered(key2) {
    this.offered.add(key2);
  }
  hasOffered(key2) {
    return this.offered.has(key2);
  }
  /** Session end clears dedup state (§3.5); next session re-evaluates. */
  reset() {
    this.offered.clear();
  }
};
function resolveOfferRace(myDeviceId, peerDeviceId) {
  return myDeviceId > peerDeviceId;
}

// src/sync/sync_engine.ts
var SYNC_IDLE_TIMEOUT_MS = 15e3, DRAIN_POST_ACK_POLLS = 10, IDLE_TICK = /* @__PURE__ */ Symbol("pkg4-idle-timeout"), SyncIdleTimeoutError = class extends Error {
  constructor(phase, idleMs) {
    super(
      `sync session timed out waiting for peer (no message for ${idleMs}ms in ${phase})`
    );
    this.phase = phase;
    this.idleMs = idleMs;
    this.name = "SyncIdleTimeoutError";
  }
  phase;
  idleMs;
}, PeerRevokedCutoff = class extends Error {
  constructor() {
    super("session ended: the peer was revoked during this session"), this.name = "PeerRevokedCutoff";
  }
}, PeerClosedBeforeHelloError = class extends Error {
  constructor() {
    super("protocol violation: expected HELLO, got closed"), this.name = "PeerClosedBeforeHelloError";
  }
}, RestoreSuspectedError = class extends Error {
  constructor(suspicion) {
    super("restore suspected: the peer remembers more of our changes than we hold");
    this.suspicion = suspicion;
    this.name = "RestoreSuspectedError";
  }
  suspicion;
}, helloClockAnomalyCount = 0;
var HELD_SESSIONS_BEFORE_NOTICE = 3, yieldToEventLoop = () => new Promise((r) => setImmediate(r));
function createSyncEngine(deps) {
  registerSelfDevice(deps.db, deps.selfDeviceId);
  let knowledge = deps.knowledge ?? loadKnowledgeFromDb2(deps.db);
  revalidateQuarantine(deps.db, deps.mutateEntity, knowledge), reconcileQuarantineResolutions(deps.db), closeReplacedQuarantine(deps.db), pruneResolvedQuarantine(deps.db);
  let holder = { knowledge }, maxBatch = deps.maxBatchRecords ?? 256, idleTimeoutMs = deps.idleTimeoutMs ?? SYNC_IDLE_TIMEOUT_MS, triggers = deps.triggers ?? new TriggerStateTracker(), sessionDedup = new OfferDedup(), misbehavior = deps.misbehavior ?? new PeerMisbehaviorTracker(DEFAULT_MISBEHAVIOR_CONFIG, monotonicWallClock);
  misbehavior.onHardBlock = (p) => hardBlockProducer(deps.db, p);
  let isHardBlocked = makeHardBlockCheck(deps.db);
  gcZombiePending();
  function nextMessage(transport) {
    let pending = null;
    return () => (pending === null && (pending = transport.receive().then(
      (msg) => (pending = null, msg),
      (err2) => {
        throw pending = null, err2;
      }
    )), pending);
  }
  async function receiveIdleBounded(getNext, phase) {
    let pending = getNext(), frames = () => sessionTransport?.receivedFrames?.(), seen = frames();
    for (; ; ) {
      let timer, idle = new Promise((resolve) => {
        timer = setTimeout(() => resolve(IDLE_TICK), idleTimeoutMs);
      }), msg;
      try {
        msg = await Promise.race([pending, idle]);
      } catch (e) {
        throw clearTimeout(timer), e;
      }
      if (clearTimeout(timer), msg !== IDLE_TICK) return msg;
      let now = frames();
      if (now !== void 0 && now !== seen) {
        seen = now;
        continue;
      }
      throw pending.catch(() => {
      }), new SyncIdleTimeoutError(phase, idleTimeoutMs);
    }
  }
  function gcZombiePending() {
    if (deps.db.prepare(
      `DELETE FROM pending_changes WHERE (device_id, local_seq) IN (
           SELECT p.device_id, p.local_seq FROM pending_changes p
           JOIN applied_upto a ON a.producer_device_id = p.device_id
           WHERE p.local_seq <= a.applied_through)`
    ).run().changes === 0) return;
    let fresh = loadKnowledgeFromDb2(deps.db);
    holder.knowledge.pending = fresh.pending;
  }
  function getDeviceClockDb() {
    let rows = deps.db.prepare("SELECT peer_device_id AS d, max_seq AS s FROM device_clock").all(), clock = {};
    for (let r of rows) clock[r.d] = r.s;
    return clock;
  }
  function noteHelloClockAnomaly(peerClock, peerKey, stats) {
    let advertised = peerClock[deps.selfDeviceId];
    if (typeof advertised != "number" || !Number.isFinite(advertised)) return;
    let own = getDeviceClockDb()[deps.selfDeviceId] ?? 0;
    advertised <= own || (helloClockAnomalyCount++, stats.helloClockAnomaly = !0, console.warn(
      `[tide][health] HELLO clock anomaly: peer session (${peerKey}) advertises device_clock[${deps.selfDeviceId}] = ${advertised} > our own ${own}. Impossible under honest operation (DC-02 \xA74.1) \u2014 indicates identity theft or a non-conformant same-id restore. Health cue only; no enforcement action taken (DC-16 v1).`
    ));
  }
  function mergeDeviceClock(db, clock) {
    let upsert = db.prepare(`
      INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?)
      ON CONFLICT(peer_device_id) DO UPDATE SET
        max_seq = MAX(max_seq, excluded.max_seq)`);
    for (let [d, s] of Object.entries(clock)) upsert.run(d, s);
  }
  function seedSelfAppliedFrontier() {
    let frontier = deps.db.prepare(
      `SELECT MAX(s) AS m FROM (
           SELECT MAX(local_seq) AS s FROM changes WHERE device_id = ?
           UNION ALL
           SELECT (SELECT max_seq FROM device_clock WHERE peer_device_id = ?)
         )`
    ).get(deps.selfDeviceId, deps.selfDeviceId)?.m ?? 0;
    !Number.isFinite(frontier) || frontier <= 0 || (deps.db.prepare(
      `INSERT INTO applied_upto (producer_device_id, applied_through) VALUES (?, ?)
         ON CONFLICT(producer_device_id) DO UPDATE SET
           applied_through = MAX(applied_through, excluded.applied_through)`
    ).run(deps.selfDeviceId, frontier), (holder.knowledge.appliedUpto[deps.selfDeviceId] ?? 0) < frontier && (holder.knowledge.appliedUpto[deps.selfDeviceId] = frontier));
  }
  let sessionHeld = /* @__PURE__ */ new Map(), appliedAtLastHold = -1, heldKey = (r) => `${r.device_id}#${r.local_seq}`;
  function noteHeldAtSessionEnd() {
    gcHeldChanges(deps.db);
    for (let record of sessionHeld.values())
      bumpHeldSessions(deps.db, record.device_id, record.local_seq) >= HELD_SESSIONS_BEFORE_NOTICE && recordWaitingNotice(
        deps.db,
        record,
        missingPrerequisiteOrigin(deps.db, record) ?? record.device_id
      );
    sessionHeld.clear();
  }
  let sessionTransport;
  async function runSession(transport) {
    sessionHeld.clear(), appliedAtLastHold = -1, sessionTransport = transport;
    let stats = {
      sent: 0,
      receivedApplied: 0,
      receivedBuffered: 0,
      receivedDuplicate: 0,
      receivedQuarantined: 0,
      receivedDroppedIntake: 0,
      requestsSent: 0
    };
    try {
      return await runSessionInner(transport, stats);
    } catch (err2) {
      if (!(err2 instanceof PeerRevokedCutoff))
        throw typeof err2 == "object" && err2 !== null && (err2.sessionStats = stats), err2;
      try {
        transport.close?.();
      } catch {
      }
      return stats.peerRevoked = !0, stats;
    } finally {
      dropSnapshotStream(), noteHeldAtSessionEnd();
    }
  }
  async function runSessionInner(transport, stats) {
    sessionDedup = new OfferDedup(), gapRounds = 0, stashed.length = 0, peerAckSeen = !1, snapshotStreamDeclined = !1, seedSelfAppliedFrontier(), gcZombiePending(), clearBudgetMarks(deps.db, deps.selfDeviceId);
    let hello = {
      v: 1,
      type: "HELLO",
      device_clock: getDeviceClockDb(),
      servable_upto: computeServableUpto()
    };
    await transport.send(hello), stats.sent++;
    let peerHello = await expectType(
      () => receiveIdleBounded(nextMessage(transport), "HELLO"),
      "HELLO"
    );
    assertServableUpto(peerHello.servable_upto), checkRestoreRule(peerHello), advancePeerKnowledge(peerHello.device_clock);
    let peerKey = deps.peerDeviceId ?? derivePeerKey(peerHello.device_clock);
    triggers.resetStreak(peerKey), noteHelloClockAnomaly(peerHello.device_clock, peerKey, stats);
    let target = pullTarget(peerHello.servable_upto), neededTotal = missingNumbers(target), unservable = 0, interrupted, missingBefore = neededTotal;
    for (; ; ) {
      let ranges = neededRanges(holder.knowledge, target, deps.selfDeviceId).filter(
        (r) => r.device_id === deps.selfDeviceId || isExcludedFromPull(deps.db, r.device_id) === void 0
      );
      if (ranges.length === 0) break;
      let requestId = stats.requestsSent + 1;
      await transport.send({ v: 1, type: "CHANGES_REQUEST", request_id: requestId, ranges }), stats.sent++, stats.requestsSent++;
      let answer = await readAnswer(requestId, ranges, nextMessage(transport), transport, stats);
      if (answer.kind === "interrupted") {
        interrupted = { detail: answer.detail };
        break;
      }
      unservable += answer.unservable;
      let missingNow = missingNumbers(target);
      if (answer.unservable > 0 || missingNow >= missingBefore || sessionHeld.size > 0 && stats.receivedApplied === appliedAtLastHold) break;
      missingBefore = missingNow;
    }
    let missingAtEnd = missingNumbers(target), received = Math.max(0, neededTotal - missingAtEnd);
    if (interrupted !== void 0) {
      if (stats.outcome = missingAtEnd === 0 ? { state: "complete", needed: neededTotal, received } : {
        state: "incomplete",
        needed: neededTotal,
        received,
        reason: "interrupted",
        ...interrupted.detail !== void 0 ? { detail: interrupted.detail } : {}
      }, stats.connectionEnded = !0, missingAtEnd === 0)
        try {
          await transport.send({ v: 1, type: "CHANGES_ACK", applied_upto: snapshotAppliedUpto(), complete: !0 }), stats.sent++;
        } catch {
        }
      stats.peerReceived = "may_not_have_all";
      try {
        transport.close?.();
      } catch {
      }
      return stats;
    }
    deps.snapshots === !0 && unservable === 0 && hasKnowledgeGap(peerHello.device_clock, target) && recordGapRounds(peerKey);
    let limited = limitedByStorage(peerHello.servable_upto);
    if (unservable > 0)
      recordGapRounds(peerKey), stats.outcome = { state: "incomplete", needed: neededTotal, received, reason: "not_servable", unservable };
    else if (limited !== void 0)
      stats.outcome = {
        state: "incomplete",
        needed: neededTotal,
        received,
        reason: limited.reason,
        ...limited.overall ? { overall: !0 } : { limited_origin: limited.origin }
      };
    else if (missingAtEnd > 0 && sessionHeld.size === 0 && stats.receivedDroppedIntake + (stats.receivedDroppedBlocked ?? 0) > 0)
      stats.outcome = { state: "incomplete", needed: neededTotal, received, reason: "not_accepted" };
    else if (missingAtEnd > 0) {
      let heldRecord = sessionHeld.values().next().value;
      stats.outcome = {
        state: "incomplete",
        needed: neededTotal,
        received,
        reason: "held",
        held_origin: heldRecord !== void 0 ? missingPrerequisiteOrigin(deps.db, heldRecord) ?? heldRecord.device_id : deps.peerDeviceId
      };
    } else
      stats.outcome = { state: "complete", needed: neededTotal, received }, gapRounds === 0 && triggers.resetStreak(peerKey);
    if (deps.snapshots === !0 && gapRounds > 0 && triggers.shouldOfferTriggerA(peerKey)) {
      let key2 = offerSessionKey(deps.selfDeviceId, peerKey, "OUTGOING");
      sessionDedup.shouldOffer(key2, "GAP_ROUNDS") && (sessionDedup.markOffered(key2), await emitFullStateOffer(transport, stats, !1, "GAP_ROUNDS"), await driveFullStateOffer(nextMessage(transport), transport, stats, !0));
    }
    let ack = {
      v: 1,
      type: "CHANGES_ACK",
      applied_upto: snapshotAppliedUpto(),
      // M4: true only when this side's pull COMPLETED; the serving side must
      // never report success for something this side did not get.
      complete: stats.outcome?.state === "complete"
    };
    await transport.send(ack), stats.sent++;
    try {
      await serveRequests(nextMessage(transport), transport, stats, 2, !0);
    } catch (e) {
      if (!(e instanceof SyncIdleTimeoutError)) throw e;
    } finally {
      try {
        transport.close?.();
      } catch {
      }
    }
    return peerAckSeen || (stats.peerReceived = "may_not_have_all"), stats;
  }
  async function serveRequests(nextMessage2, transport, stats, quietTicks = 2, untilPeerAck = !1) {
    let quiet = 0;
    for (; quiet < quietTicks; ) {
      let stashedMsg = drainStashed();
      if (stashedMsg !== null) {
        if (await handleBarrierMessage(
          stashedMsg,
          transport,
          stats,
          nextMessage2,
          untilPeerAck
        )) return;
        quiet = 0;
        continue;
      }
      let msg = untilPeerAck ? await receiveIdleBounded(() => nextMessage2(transport), "serve/barrier") : await receiveWithTimeout(() => nextMessage2(transport), 5);
      if (msg === null) {
        if (untilPeerAck)
          return;
        quiet++;
        continue;
      }
      if (quiet = 0, await handleBarrierMessage(
        msg,
        transport,
        stats,
        nextMessage2,
        untilPeerAck
      )) return;
    }
  }
  async function handleBarrierMessage(msg, transport, stats, nextMessage2, barrierMode) {
    switch (msg.type) {
      case "CHANGES_REQUEST":
        return await answerRequest(transport, msg, stats, !0), !1;
      case "CHANGES_BATCH":
        return applyBatch(msg.changes, stats), await yieldToEventLoop(), !1;
      case "FULL_STATE_OFFER":
        return await handleIncomingOffer(msg, () => nextMessage2(transport), transport, stats), !1;
      case "FULL_STATE_SNAPSHOT":
        return applyIncomingSnapshot(msg, stats), !1;
      case "CHANGES_ACK":
        return noteAck(msg, stats), barrierMode ? (await drainPostAck(nextMessage2, transport, stats), !0) : !1;
      case "HELLO":
        return advancePeerKnowledge(msg.device_clock), !1;
      default:
        return !1;
    }
  }
  async function drainPostAck(nextMessage2, transport, stats) {
    for (let poll = 0; poll < DRAIN_POST_ACK_POLLS; poll++) {
      let msg = await receiveWithTimeout(() => nextMessage2(transport), 5);
      if (msg === null) return;
      msg.type === "CHANGES_REQUEST" ? await answerRequest(transport, msg, stats, !0) : msg.type === "CHANGES_BATCH" ? (applyBatch(msg.changes, stats), await yieldToEventLoop()) : msg.type === "CHANGES_ACK" ? noteAck(msg, stats) : msg.type === "HELLO" ? advancePeerKnowledge(msg.device_clock) : msg.type === "FULL_STATE_SNAPSHOT" ? applyIncomingSnapshot(msg, stats) : msg.type;
    }
  }
  let peerAckSeen = !1, stashed = [], snapshotStreamDeclined = !1, snapshotStream;
  function dropSnapshotStream() {
    snapshotStream?.discard(), snapshotStream = void 0;
  }
  function drainStashed() {
    return stashed.shift() ?? null;
  }
  async function readAnswer(requestId, asked, firstNext, transport, stats) {
    let batchRecords = 0, nextMessage2 = firstNext;
    for (; ; ) {
      let msg;
      if (stashed.length > 0)
        msg = drainStashed();
      else
        try {
          msg = await receiveIdleBounded(nextMessage2, "pull/CHANGES_BATCH");
        } catch (e) {
          if (e instanceof PeerRevokedCutoff) throw e;
          return { kind: "interrupted", detail: e instanceof Error ? e.message : String(e) };
        }
      if (msg === null) return { kind: "interrupted" };
      if (msg.type === "CHANGES_BATCH" && msg.v === 1) {
        if (msg.request_id !== requestId || !Array.isArray(msg.changes))
          throw new Error("protocol violation: CHANGES_BATCH does not belong to the open request");
        batchRecords += msg.changes.length, applyBatch(msg.changes, stats), await yieldToEventLoop();
      } else if (msg.type === "CHANGES_END" && msg.v === 1) {
        if (msg.request_id !== requestId)
          throw new Error("protocol violation: CHANGES_END does not belong to the open request");
        return { kind: "end", unservable: checkEnd(msg, asked, batchRecords) };
      } else msg.type === "CHANGES_REQUEST" ? await answerRequest(transport, msg, stats, !1) : msg.type === "HELLO" ? advancePeerKnowledge(msg.device_clock) : msg.type === "CHANGES_ACK" ? noteAck(msg, stats) : msg.type === "FULL_STATE_OFFER" ? await handleIncomingOffer(msg, nextMessage2, transport, stats) : msg.type === "FULL_STATE_SNAPSHOT" && applyIncomingSnapshot(msg, stats);
    }
  }
  function checkEnd(end, asked, batchRecords) {
    if (!Array.isArray(end.ranges)) throw new Error("protocol violation: CHANGES_END without ranges");
    let unservable = 0, counted = 0;
    for (let r of asked) {
      let e = end.ranges.find((x) => x?.device_id === r.device_id && x.lo === r.lo && x.hi === r.hi), size = r.hi - r.lo + 1;
      if (e === void 0 || !Number.isInteger(e.count) || e.count < 0 || e.count > size || !Number.isInteger(e.served_upto))
        throw new Error("protocol violation: CHANGES_END does not answer the requested range");
      counted += e.count, unservable += size - e.count;
    }
    if (counted !== batchRecords)
      throw new Error("protocol violation: CHANGES_END count differs from the records received");
    return unservable;
  }
  function noteAck(msg, stats) {
    if (typeof msg.complete != "boolean")
      throw new Error("protocol violation: CHANGES_ACK without a complete flag");
    peerAckSeen = !0, stats.peerReceived = msg.complete ? "complete" : "may_not_have_all", mergeAckIntoLastKnownClock(msg.applied_upto);
  }
  function computeServableUpto() {
    let out = {}, rows = deps.db.prepare(
      `SELECT d, MIN(s) AS mn, MAX(s) AS mx, COUNT(*) AS n FROM (
           SELECT device_id AS d, local_seq AS s FROM changes
           UNION
           SELECT origin_device_id, origin_seq FROM quarantine
            WHERE origin_device_id IS NOT NULL AND origin_device_id != ?
              AND (quarantine_reason LIKE 'invalid_change_record:%' OR quarantine_reason = ?)
         ) GROUP BY d`
    ).all(deps.selfDeviceId, DEPENDS_ON_QUARANTINED_REASON), appliedAt = deps.db.prepare("SELECT 1 FROM changes WHERE device_id = ? AND local_seq = ?"), seqsOf = deps.db.prepare(
      `SELECT s FROM (
         SELECT local_seq AS s FROM changes WHERE device_id = @d
         UNION
         SELECT origin_seq FROM quarantine WHERE origin_device_id = @d AND @d != @self
           AND (quarantine_reason LIKE 'invalid_change_record:%' OR quarantine_reason = @dq)
       ) ORDER BY s`
    );
    for (let r of rows) {
      if (r.mn > 1 && appliedAt.get(r.d, r.mn) === void 0) continue;
      if (r.n === r.mx - r.mn + 1) {
        out[r.d] = r.mx;
        continue;
      }
      let end = r.mn;
      for (let row of seqsOf.iterate({ d: r.d, self: deps.selfDeviceId, dq: DEPENDS_ON_QUARANTINED_REASON })) {
        if (row.s > end + 1) break;
        end = row.s;
      }
      out[r.d] = end;
    }
    return out;
  }
  function recordGapRounds(peerKey) {
    gapRounds = 2;
    for (let i = 0; i < 2; i++) triggers.recordGapRound(peerKey);
  }
  let gapRounds = 0;
  function hasKnowledgeGap(peerClock, target) {
    for (let [d, n2] of Object.entries(peerClock))
      if (d !== deps.selfDeviceId && n2 > Math.max(target[d] ?? 0, appliedThrough(holder.knowledge, d)))
        return !0;
    return !1;
  }
  function checkRestoreRule(peerHello) {
    if (deps.onRestoreSuspected === void 0) return;
    let entry = (v) => {
      if (typeof v != "object" || v === null) return 0;
      let n2 = v[deps.selfDeviceId];
      return typeof n2 == "number" && Number.isFinite(n2) ? n2 : 0;
    }, peerClaim = Math.max(entry(peerHello.device_clock), entry(peerHello.servable_upto));
    if (peerClaim === 0) return;
    let ownMax = deps.db.prepare("SELECT COALESCE(MAX(local_seq), 0) AS m FROM changes WHERE device_id = ?").get(deps.selfDeviceId).m;
    if (peerClaim <= ownMax) return;
    let suspicion = { peerId: deps.peerDeviceId ?? null, peerClaim, ownMax };
    throw deps.onRestoreSuspected(suspicion), new RestoreSuspectedError(suspicion);
  }
  function assertServableUpto(v) {
    if (typeof v != "object" || v === null || Array.isArray(v))
      throw new Error("protocol violation: HELLO without servable_upto");
    for (let n2 of Object.values(v))
      if (typeof n2 != "number" || !Number.isInteger(n2) || n2 < 0)
        throw new Error("protocol violation: HELLO servable_upto is malformed");
  }
  function limitedByStorage(servable) {
    let found;
    for (let [d, n2] of Object.entries(servable)) {
      if (d === deps.selfDeviceId) continue;
      let why = isExcludedFromPull(deps.db, d);
      if (why === void 0 || missingNumbers({ [d]: n2 }) === 0) continue;
      let overall = why === "storage_limit" && markOf(deps.db, d) === void 0;
      (found === void 0 || why === "runaway" && found.reason !== "runaway") && (found = { reason: why, origin: d, overall });
    }
    return found;
  }
  function pullTarget(servable) {
    let out = {};
    for (let [d, n2] of Object.entries(servable))
      d !== deps.selfDeviceId && isExcludedFromPull(deps.db, d) !== void 0 || (out[d] = n2);
    return out;
  }
  function missingNumbers(target) {
    let total = 0;
    for (let [d, t] of Object.entries(target)) {
      if (d === deps.selfDeviceId) continue;
      let have = appliedThrough(holder.knowledge, d);
      if (t <= have) continue;
      let n2 = t - have, skipped = holder.knowledge.skipped?.get(d);
      if (skipped !== void 0) for (let q of skipped) q > have && q <= t && n2--;
      total += n2;
    }
    return total;
  }
  async function emitFullStateOffer(transport, stats, userInitiated = !1, reason) {
    await transport.send({
      v: 1,
      type: "FULL_STATE_OFFER",
      snapshot_clock: getDeviceClockDb(),
      applied_upto: readAppliedUpto(deps.db),
      // DC-08 Appendix B
      sender_device_id: deps.selfDeviceId,
      ...userInitiated ? { user_initiated: !0 } : {},
      ...reason ? { reason } : {}
    }), stats.sent++;
  }
  async function streamFullStateSnapshot(transport, stats) {
    assertPeerNotRevoked();
    let chunks = [];
    buildSnapshot(deps.db, (s) => chunks.push(s)), chunks.length === 0 && chunks.push({
      snapshot_clock: getDeviceClockDb(),
      applied_upto: readAppliedUpto(deps.db),
      entities: [],
      tombstones: []
    });
    for (let i = 0; i < chunks.length; i++) {
      let chunkMsg = chunks[i];
      await transport.send({
        v: 1,
        type: "FULL_STATE_SNAPSHOT",
        snapshot_clock: chunkMsg.snapshot_clock,
        applied_upto: chunkMsg.applied_upto,
        // DC-08 Appendix B
        entities: chunkMsg.entities,
        tombstones: chunkMsg.tombstones,
        final: i === chunks.length - 1
      }), stats.sent++;
    }
  }
  function applyIncomingSnapshot(msg, stats) {
    if (assertPeerNotRevoked(), deps.snapshots !== !0) {
      stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1, console.warn("[tide][sync] full-state snapshot message dropped: snapshots are off in this version");
      return;
    }
    if (snapshotStreamDeclined) {
      stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1, msg.final && (snapshotStreamDeclined = !1);
      return;
    }
    if (snapshotStream ??= new SnapshotStream(deps.db), snapshotStream.add({
      snapshot_clock: msg.snapshot_clock,
      applied_upto: msg.applied_upto,
      entities: msg.entities,
      tombstones: msg.tombstones ?? []
    }) !== "staged") {
      snapshotStream = void 0, snapshotStreamDeclined = msg.final !== !0;
      return;
    }
    if (msg.final !== !0) return;
    let stream = snapshotStream;
    snapshotStream = void 0;
    let result = stream.commit(holder.knowledge);
    stats.receivedApplied += result.appliedEntities, stats.snapshotDeletions = (stats.snapshotDeletions ?? 0) + result.absenceTombstones + result.inheritedTombstones;
  }
  async function acceptOffer(offer, getNext, transport, stats) {
    await transport.send({
      v: 1,
      type: "FULL_STATE_ACCEPT",
      offer_snapshot_clock_digest: JSON.stringify(offer.snapshot_clock)
    }), stats.sent++, await receiveAndApplySnapshots(getNext, stats);
  }
  async function receiveAndApplySnapshots(getNext, stats) {
    for (let poll = 0; poll < 20; poll++) {
      let msg = await receiveWithTimeout(getNext, 5);
      if (msg === null) return;
      if (msg.type === "FULL_STATE_SNAPSHOT") {
        if (applyIncomingSnapshot(msg, stats), msg.final) return;
        continue;
      }
      stashed.push(msg);
    }
  }
  async function driveFullStateOffer(getNext, transport, stats, ourOfferGapTriggered = !1) {
    for (let poll = 0; poll < 10; poll++) {
      let msg = await receiveWithTimeout(getNext, 5);
      if (msg === null) return;
      if (msg.type === "FULL_STATE_ACCEPT") {
        await streamFullStateSnapshot(transport, stats);
        return;
      }
      if (msg.type === "FULL_STATE_OFFER") {
        if (ourOfferGapTriggered) {
          await acceptOffer(msg, getNext, transport, stats);
          return;
        }
        if (resolveOfferRace(deps.selfDeviceId, msg.sender_device_id ?? ""))
          continue;
        await acceptOffer(msg, getNext, transport, stats);
        return;
      }
      stashed.push(msg);
    }
  }
  async function handleIncomingOffer(offer, getNext, transport, stats) {
    if (deps.snapshots !== !0) {
      stats.snapshotsDeclined = (stats.snapshotsDeclined ?? 0) + 1;
      return;
    }
    if (offer.reason === "GAP_ROUNDS") {
      let key2 = offerSessionKey(deps.selfDeviceId, offer.sender_device_id ?? "", "OUTGOING");
      if (sessionDedup.shouldOffer(key2, "GAP_ROUNDS")) {
        sessionDedup.markOffered(key2), await emitFullStateOffer(transport, stats), await driveFullStateOffer(getNext, transport, stats);
        return;
      }
    }
    let sender = offer.sender_device_id;
    if (sender !== void 0 && resolveOfferRace(deps.selfDeviceId, sender)) {
      sessionDedup.markOffered(
        offerSessionKey(deps.selfDeviceId, sender, "OUTGOING")
      ), await emitFullStateOffer(transport, stats), await driveFullStateOffer(getNext, transport, stats);
      return;
    }
    await acceptOffer(offer, getNext, transport, stats);
  }
  async function answerRequest(transport, req, stats, countSent) {
    if (!Number.isInteger(req.request_id) || !Array.isArray(req.ranges))
      throw new Error("protocol violation: malformed CHANGES_REQUEST");
    assertPeerNotRevoked();
    let all = [], info = [];
    for (let r of req.ranges) {
      if (typeof r?.device_id != "string" || !Number.isInteger(r.lo) || !Number.isInteger(r.hi) || r.lo < 1 || r.hi < r.lo)
        throw new Error("protocol violation: malformed CHANGES_REQUEST range");
      let recs = fetchRange(r);
      all.push(...recs), info.push({
        device_id: r.device_id,
        lo: r.lo,
        hi: r.hi,
        served_upto: recs.length === 0 ? r.lo - 1 : recs[recs.length - 1].local_seq,
        count: recs.length
      });
    }
    if (all.length > 0)
      for (let slice of splitChangesByBytes(all, 1048576, maxBatch))
        await transport.send({ v: 1, type: "CHANGES_BATCH", request_id: req.request_id, changes: slice }), countSent && stats.sent++;
    await transport.send({ v: 1, type: "CHANGES_END", request_id: req.request_id, ranges: info }), countSent && stats.sent++;
  }
  async function receiveWithTimeout(nextMessage2, maxPolls) {
    for (let i = 0; i < maxPolls; i++) {
      let msg = await Promise.race([
        nextMessage2(),
        new Promise(
          (resolve) => setTimeout(() => resolve("timeout"), 2)
        )
      ]);
      if (msg !== "timeout") return msg;
    }
    return null;
  }
  function assertPeerNotRevoked() {
    if (deps.peerDeviceId !== void 0 && deps.isPeerRevoked?.(deps.peerDeviceId) === !0)
      throw new PeerRevokedCutoff();
  }
  function storageRefusal(usable2, charge) {
    let db = deps.db;
    if (usable2 !== null)
      return refusedByMark(db, usable2.origin, usable2.seq) ? usable2.origin : counterOf(db, usable2.origin) + charge > LIMITS.originBytes ? (setBudgetMark(db, usable2.origin), usable2.origin) : foreignTotal(db, deps.selfDeviceId) + charge > LIMITS.globalBytes ? (setBudgetMark(db, GLOBAL_ORIGIN), GLOBAL_ORIGIN) : null;
    let bucket = `unattributed:${deps.peerDeviceId ?? "unknown"}`;
    return markOf(db, GLOBAL_ORIGIN) !== void 0 || counterOf(db, bucket) + charge > LIMITS.unattributedBytes ? bucket : null;
  }
  function makeStub(raw, size, usable2) {
    if (usable2 === null) return { tide_stub: "too_large", size };
    let stub = { tide_stub: "too_large", size, device_id: usable2.origin, local_seq: usable2.seq };
    return raw.change_id === `${usable2.origin}:${usable2.seq}` && (stub.change_id = `${usable2.origin}:${usable2.seq}`), stub;
  }
  function applyBatch(changes, stats) {
    assertPeerNotRevoked();
    let refusedPerOrigin = /* @__PURE__ */ new Map();
    try {
      applyBatchRecords(changes, stats, refusedPerOrigin);
    } finally {
      for (let [origin, n2] of refusedPerOrigin) countRefused(deps.db, origin, n2);
    }
  }
  function applyBatchRecords(changes, stats, refusedPerOrigin) {
    for (let raw of changes) {
      let rawDevice = raw?.device_id, producer = typeof rawDevice == "string" && rawDevice.length > 0 ? rawDevice : deps.peerDeviceId ?? "unknown";
      if (isHardBlocked(producer)) {
        stats.receivedDroppedBlocked = (stats.receivedDroppedBlocked ?? 0) + 1;
        continue;
      }
      if (misbehavior.isIntakeDropped(producer)) {
        misbehavior.recordDropped(producer), stats.receivedDroppedIntake++;
        continue;
      }
      let usable2 = usableOrigin(raw), measured = measuredBytes(raw), size = Number.isFinite(measured) ? measured : LIMITS.recordBytes + 1;
      if ((usable2 === null || usable2.origin !== deps.selfDeviceId) && !(usable2 !== null && isDuplicate(holder.knowledge, usable2.origin, usable2.seq))) {
        let charge = size > LIMITS.recordBytes ? 300 : size, refusedAt = storageRefusal(usable2, charge);
        if (refusedAt !== null) {
          stats.refusedStorage = (stats.refusedStorage ?? 0) + 1, refusedPerOrigin.set(refusedAt, (refusedPerOrigin.get(refusedAt) ?? 0) + 1);
          continue;
        }
      }
      let item = size > LIMITS.recordBytes ? makeStub(raw, Number.isFinite(measured) ? size : 0, usable2) : raw, rawProducer = raw?.device_id, rawSeq = raw?.local_seq;
      if (typeof rawProducer == "string" && rawProducer.length > 0 && typeof rawSeq == "number" && Number.isInteger(rawSeq) && rawSeq > 0 && isSeqSkipped(deps.db, rawProducer, rawSeq)) {
        let cc = raw.causality_clock;
        item === raw && checkRecordLimits(raw) === null && typeof cc == "object" && cc !== null && !Array.isArray(cc) && Object.entries(cc).every(
          ([k, v]) => isDeviceId(k) && typeof v == "number" && Number.isInteger(v) && v >= 0
        ) && mergeDeviceClock(deps.db, cc), stats.receivedDuplicate++, misbehavior.recordOk(producer);
        continue;
      }
      let record;
      try {
        record = validateChangeRecord(item);
      } catch (e) {
        quarantineRecord(deps.db, {
          reason: INVALID_RECORD_REASON_PREFIX + (e instanceof Error ? e.message.slice(0, 120) : String(e).slice(0, 120)),
          senderDeviceId: deps.selfDeviceId,
          rawRecord: item,
          deliveredBy: deps.peerDeviceId ?? "unknown"
        });
        let resolved = usableOrigin(item);
        if (resolved !== null) {
          let skippedProducer = resolved.origin, seq = resolved.seq;
          markSeqSkipped(deps.db, skippedProducer, seq), holder.knowledge.skipped || (holder.knowledge.skipped = /* @__PURE__ */ new Map());
          let set = holder.knowledge.skipped.get(skippedProducer);
          set || (set = /* @__PURE__ */ new Set(), holder.knowledge.skipped.set(skippedProducer, set)), set.add(seq);
          let h2 = item.hlc_timestamp;
          evaluateRunaway(deps.db, skippedProducer, seq, typeof h2 == "number" && Number.isFinite(h2) ? h2 : void 0, deps.selfDeviceId);
        }
        stats.receivedQuarantined++, misbehavior.recordInvalid(producer), appendInvalidTally(deps.db, producer);
        continue;
      }
      let outcome = applyRemoteChangeDetailed(
        deps.db,
        record,
        holder.knowledge,
        deps.mutateEntity,
        { self: deps.selfDeviceId }
      );
      (outcome === "applied" || outcome === "target_gone" || outcome === "quarantined") && sessionHeld.delete(heldKey(record)), outcome === "applied" ? stats.receivedApplied++ : outcome === "buffered" ? stats.receivedBuffered++ : outcome === "quarantined" ? (stats.receivedQuarantined++, console.warn(
        `[tide][sync] change ${record.device_id}#${record.local_seq} (${record.entity_type} ${record.entity_id}) quarantined: a change it depends on was quarantined here`
      )) : outcome === "target_gone" ? (stats.receivedTargetGone = (stats.receivedTargetGone ?? 0) + 1, console.warn(
        `[tide][sync] change ${record.device_id}#${record.local_seq} (${record.entity_type} ${record.entity_id} ${record.field_path}) counted as done: its target no longer exists here`
      )) : outcome === "duplicate_different_content" ? (stats.receivedDuplicate++, stats.receivedDuplicateDifferentContent = (stats.receivedDuplicateDifferentContent ?? 0) + 1, console.warn(
        `[tide][sync] WARNING: change ${record.device_id}#${record.local_seq} arrived again with DIFFERENT content than the stored copy; stored copy kept, incoming copy recorded in the quarantine list`
      )) : outcome === "not_applicable" ? (stats.receivedNotApplicableYet = (stats.receivedNotApplicableYet ?? 0) + 1, sessionHeld.set(heldKey(record), record), appliedAtLastHold = stats.receivedApplied, console.warn(
        `[tide][sync] change ${record.device_id}#${record.local_seq} (${record.entity_type} ${record.entity_id} ${record.field_path}) not applicable yet: a change it depends on has not arrived; read position held`
      )) : stats.receivedDuplicate++, misbehavior.recordOk(producer);
    }
    retryHeld(stats);
  }
  function retryHeld(stats) {
    for (; ; ) {
      let progress = !1;
      for (let record of [...sessionHeld.values()]) {
        let outcome = applyRemoteChangeDetailed(deps.db, record, holder.knowledge, deps.mutateEntity, { self: deps.selfDeviceId });
        outcome !== "not_applicable" && (sessionHeld.delete(heldKey(record)), progress = !0, outcome === "applied" ? stats.receivedApplied++ : outcome === "buffered" ? stats.receivedBuffered++ : outcome === "quarantined" ? stats.receivedQuarantined++ : outcome === "target_gone" ? stats.receivedTargetGone = (stats.receivedTargetGone ?? 0) + 1 : stats.receivedDuplicate++);
      }
      if (!progress) break;
    }
    sessionHeld.size > 0 && (appliedAtLastHold = stats.receivedApplied);
  }
  function fetchRange(r) {
    let applied = fetchApplied(r);
    if (r.device_id === deps.selfDeviceId) return applied;
    let have = new Set(applied.map((x) => x.local_seq)), extra = [], rowsQ = deps.db.prepare(
      `SELECT origin_seq AS s, raw_record FROM quarantine
         WHERE origin_device_id = ? AND origin_seq >= ? AND origin_seq <= ?
           AND (quarantine_reason LIKE 'invalid_change_record:%' OR quarantine_reason = ?)
         ORDER BY origin_seq, quarantine_id`
    ).all(r.device_id, r.lo, r.hi, DEPENDS_ON_QUARANTINED_REASON);
    for (let q of rowsQ)
      have.has(q.s) || (have.add(q.s), extra.push(JSON.parse(q.raw_record)));
    return extra.length === 0 ? applied : [...applied, ...extra].sort((a, b) => a.local_seq - b.local_seq);
  }
  function fetchApplied(r) {
    return deps.db.prepare(
      `SELECT change_id, device_id, local_seq, entity_id, entity_type,
                field_path, operation, payload, hlc_timestamp, causality_clock,
                schema_version
         FROM changes WHERE device_id = ? AND local_seq >= ? AND local_seq <= ?
         ORDER BY local_seq`
    ).all(r.device_id, r.lo, r.hi).map((row) => ({
      ...row,
      payload: JSON.parse(row.payload),
      causality_clock: JSON.parse(row.causality_clock)
    }));
  }
  function advancePeerKnowledge(peerClock) {
    advanceByMerge(holder.knowledge.peerAdvertised ?? (holder.knowledge.peerAdvertised = {}), peerClock);
  }
  function mergeAckIntoLastKnownClock(applied) {
    advanceByMerge(
      holder.knowledge.peerAdvertised ?? (holder.knowledge.peerAdvertised = {}),
      applied
    );
  }
  function snapshotAppliedUpto() {
    let rows = deps.db.prepare("SELECT producer_device_id AS d, applied_through AS a FROM applied_upto").all(), out = {};
    for (let r of rows) out[r.d] = r.a;
    return out;
  }
  return { runSession };
}
async function expectType(nextMessage, type) {
  let msg = await nextMessage();
  if (msg === null && type === "HELLO") throw new PeerClosedBeforeHelloError();
  if (msg === null || msg.type !== type || msg.v !== 1)
    throw new Error(`protocol violation: expected ${type}, got ${msg?.type ?? "closed"}`);
  return msg;
}
function loadKnowledgeFromDb2(db) {
  let k = emptyKnowledge();
  k.skipped = /* @__PURE__ */ new Map();
  let upto = db.prepare(
    "SELECT producer_device_id AS d, applied_through AS a FROM applied_upto"
  ).all();
  for (let r of upto) k.appliedUpto[r.d] = r.a;
  let pend = db.prepare("SELECT device_id AS d, local_seq AS s FROM pending_changes").all();
  for (let r of pend) {
    let set = k.pending.get(r.d);
    set || (set = /* @__PURE__ */ new Set(), k.pending.set(r.d, set)), set.add(r.s);
  }
  let skipped = db.prepare(
    "SELECT producer_device_id AS d, local_seq AS s FROM skipped_seqs"
  ).all();
  for (let r of skipped) {
    let set = k.skipped.get(r.d);
    set || (set = /* @__PURE__ */ new Set(), k.skipped.set(r.d, set)), set.add(r.s);
  }
  return k;
}
var knownInvalid = /* @__PURE__ */ new WeakMap(), isKnownInvalid = (db, id) => knownInvalid.get(db)?.has(id) === !0;
function rememberInvalid(db, id) {
  let set = knownInvalid.get(db);
  set === void 0 && knownInvalid.set(db, set = /* @__PURE__ */ new Set()), set.add(id);
}
function markStillInvalidQuarantine(db) {
  let rows = db.prepare(
    `SELECT quarantine_id, raw_record FROM quarantine
       WHERE resolved_at_hlc IS NULL AND substr(quarantine_reason, 1, ?) = ?`
  ).all(INVALID_RECORD_REASON_PREFIX.length, INVALID_RECORD_REASON_PREFIX);
  for (let r of rows)
    try {
      validateChangeRecord(JSON.parse(r.raw_record));
    } catch {
      rememberInvalid(db, r.quarantine_id);
    }
  return rows.length;
}
function revalidateOneQuarantineRaw(db, rawRecord, mutate, knowledge, reason) {
  let record;
  try {
    record = validateChangeRecord(JSON.parse(rawRecord));
  } catch {
    return { outcome: "invalid" };
  }
  if (reason === DEPENDS_ON_QUARANTINED_REASON && appliedFrontierOf(db, record.device_id) >= record.local_seq) {
    let r = reapplyQuarantinedInPlace(db, record, mutate);
    return r === "applied" ? { outcome: "applied" } : r === "duplicate" ? { outcome: "duplicate" } : { outcome: "failed" };
  }
  try {
    let outcome;
    return db.transaction(() => {
      db.prepare(
        "DELETE FROM skipped_seqs WHERE producer_device_id = ? AND local_seq = ?"
      ).run(record.device_id, record.local_seq);
      let k = knowledge ?? loadKnowledgeFromDb2(db);
      outcome = applyRemoteChangeDetailed(db, record, k, mutate);
    })(), outcome === "applied" || outcome === "target_gone" ? { outcome: "applied" } : outcome === "buffered" ? { outcome: "buffered" } : outcome === "not_applicable" || outcome === "quarantined" ? (reason !== WAITING_ON_CHANGE_REASON && markSeqSkipped(db, record.device_id, record.local_seq), { outcome: "failed" }) : { outcome: "duplicate" };
  } catch {
    return markSeqSkipped(db, record.device_id, record.local_seq), { outcome: "failed" };
  }
}
function retryQuarantineRecord(db, quarantineId, mutate) {
  let row = db.prepare(
    "SELECT raw_record, resolved_at_hlc, quarantine_reason FROM quarantine WHERE quarantine_id = ?"
  ).get(quarantineId);
  if (!row) return { outcome: "not_found", resolved: !1 };
  if (row.resolved_at_hlc !== null)
    return { outcome: "already_resolved", resolved: !1 };
  if (row.quarantine_reason === DUPLICATE_DIFFERENT_CONTENT_REASON)
    return { outcome: "failed", resolved: !1 };
  let res = revalidateOneQuarantineRaw(
    db,
    row.raw_record,
    mutate,
    void 0,
    row.quarantine_reason
  );
  if (res.outcome === "invalid" || res.outcome === "failed")
    return { outcome: res.outcome, resolved: !1 };
  let resolved = markQuarantineResolved(db, quarantineId, "retried_by_user");
  return { outcome: res.outcome, resolved };
}
var INVALID_RECORD_REASON_PREFIX = "invalid_change_record:";
function revalidateQuarantine(db, mutate, knowledge) {
  let rows = db.prepare(
    `SELECT quarantine_id, quarantine_reason FROM quarantine
       WHERE resolved_at_hlc IS NULL
         AND (quarantine_reason = ? OR substr(quarantine_reason, 1, ?) = ?)
       ORDER BY quarantine_id`
  ).all(
    DEPENDS_ON_QUARANTINED_REASON,
    INVALID_RECORD_REASON_PREFIX.length,
    INVALID_RECORD_REASON_PREFIX
  ), rawOf = db.prepare("SELECT raw_record FROM quarantine WHERE quarantine_id = ?"), result = {
    examined: 0,
    revalidated: 0,
    stillInvalid: 0
  };
  for (let row of rows) {
    if (isKnownInvalid(db, row.quarantine_id)) {
      result.stillInvalid++;
      continue;
    }
    result.examined++;
    let res = revalidateOneQuarantineRaw(
      db,
      rawOf.get(row.quarantine_id).raw_record,
      mutate,
      knowledge,
      row.quarantine_reason
    );
    res.outcome === "applied" ? result.revalidated++ : (res.outcome === "invalid" || res.outcome === "failed") && (res.outcome === "invalid" && rememberInvalid(db, row.quarantine_id), result.stillInvalid++);
  }
  return result;
}
function derivePeerKey(clock) {
  let producers = Object.keys(clock).sort();
  return producers.length > 0 ? producers.join(",") : "unknown";
}

// src/persistence/bridges/reminder_apply.ts
var MEMBER_PATH = /^reminders\.(.+)$/;
function reminderMemberId(fieldPath) {
  let m = MEMBER_PATH.exec(fieldPath);
  return m ? m[1] : null;
}
function applyReminderChangeDetailed(db, record) {
  let memberId = reminderMemberId(record.field_path);
  if (memberId === null) return "ignored";
  let eventId = record.entity_id;
  if (!db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId))
    return "target_absent";
  let row = db.prepare("SELECT entity_id, minutes_before, enabled, updated_hlc, at_time FROM reminders WHERE member_id = ?").get(memberId);
  if (record.operation === "member_remove")
    return row === void 0 || row.entity_id !== eventId ? "unchanged" : (deleteReminderRow(db, memberId), "written");
  if (record.operation !== "member_add" && record.operation !== "member_update") return "ignored";
  let v = record.payload.value;
  if (!v || typeof v != "object") return "ignored";
  let minutes = v.minutes_before;
  if (typeof minutes != "number" || !Number.isInteger(minutes) || minutes < 0) return "ignored";
  let enabled = v.enabled !== 0 && v.enabled !== !1;
  if (v.at_time !== void 0 && v.at_time !== null && !isReminderTime(v.at_time)) return "ignored";
  let atTime = v.at_time ?? null;
  if (row !== void 0) {
    if (row.entity_id !== eventId) return "ignored";
    if (row.minutes_before === minutes && row.enabled !== 0 === enabled && (row.at_time ?? null) === atTime && row.updated_hlc === record.hlc_timestamp)
      return "unchanged";
  }
  return upsertReminderRow(db, { memberId, eventId, minutesBefore: minutes, enabled, hlc: record.hlc_timestamp, atTime }), "written";
}
function applyReminderChange(db, record) {
  return applyReminderChangeDetailed(db, record) === "target_absent" ? "target_absent" : void 0;
}

// src/persistence/reminder_replay.ts
var NoNetChange = class extends Error {
};
function snapshot(db, eventId) {
  let rows = eventId === void 0 ? db.prepare("SELECT member_id, entity_id, minutes_before, enabled, updated_hlc, at_time FROM reminders").all() : prep(db, "SELECT member_id, entity_id, minutes_before, enabled, updated_hlc, at_time FROM reminders WHERE entity_id = ?").all(eventId);
  return new Map(
    rows.map((r) => [r.member_id, `${r.entity_id}|${r.minutes_before}|${r.enabled}|${r.updated_hlc}|${r.at_time}`])
  );
}
function replayReminderHistory(db, opts = {}) {
  let res = { examined: 0, applied: 0, skippedStale: 0, eventGone: 0, inConflict: 0, unresolved: 0 }, rows = (opts.eventId === void 0 ? prep(db, "SELECT * FROM changes WHERE entity_type = 'reminder' ORDER BY rowid") : prep(db, "SELECT * FROM changes WHERE entity_type = 'reminder' AND entity_id = ? ORDER BY rowid")).all(...opts.eventId === void 0 ? [] : [opts.eventId]);
  if (rows.length === 0) return res;
  let conflicted = prep(
    db,
    "SELECT 1 FROM conflicts WHERE entity_id = ? AND field_path = ? AND status = 'unresolved' LIMIT 1"
  ), unresolved = [];
  try {
    db.transaction(() => {
      let before = snapshot(db, opts.eventId);
      for (let r of rows) {
        res.examined++;
        let rec = deserializeChangeRow(r);
        if (reminderMemberId(rec.field_path) !== null) {
          if (conflicted.get(rec.entity_id, rec.field_path) !== void 0) {
            res.inConflict++;
            continue;
          }
          if (isCausallyStale(db, rec)) {
            res.skippedStale++;
            continue;
          }
          if (applyReminderChangeDetailed(db, rec) === "target_absent") {
            let pre = prerequisiteState(db, rec);
            pre.missingOrigin !== null || pre.rejectedPrerequisite && !targetWasDeleted(db, rec) ? (res.unresolved++, unresolved.push(rec.change_id)) : res.eventGone++;
          }
        }
      }
      let after = snapshot(db, opts.eventId);
      for (let [id, v] of after) before.get(id) !== v && res.applied++;
      for (let id of before.keys()) after.has(id) || res.applied++;
      if (res.applied === 0) throw new NoNetChange();
    })();
  } catch (e) {
    if (!(e instanceof NoNetChange)) throw e;
  }
  return unresolved.length > 0 && console.error(
    `[tide] reminder replay: ${unresolved.length} change(s) not applicable now, kept in history for the next run: ${unresolved.slice(0, 10).join(", ")}`
  ), res;
}

// src/persistence/bridges/sync_service.ts
function existingText(db, eventId, col) {
  let row = db.prepare("SELECT title, description FROM events WHERE event_id = ?").get(eventId);
  return row ? col === "title" ? row.title : row.description : "";
}
function eventRowExists(db, eventId) {
  return !!prep(db, "SELECT 1 FROM events WHERE event_id = ?").get(eventId);
}
var ABSENT = "target_absent", overrideFieldSet = null, isOverrideField = (f) => (overrideFieldSet ??= new Set(OVERRIDE_FIELDS)).has(f);
function seriesRowExists(db, seriesId) {
  return !!db.prepare("SELECT 1 FROM series WHERE series_id = ?").get(seriesId);
}
function applySeries(db, record) {
  let id = record.entity_id;
  if (record.operation === "remove") {
    if (seriesRowExists(db, id)) {
      db.prepare("DELETE FROM occurrence_overrides WHERE series_id = ?").run(id), db.prepare("DELETE FROM series WHERE series_id = ?").run(id);
      return;
    }
    return ABSENT;
  }
  if (record.field_path !== "recurrence_rule") return;
  let p = record.payload;
  if (typeof p.value == "string") {
    if (typeof p.base_event_id == "string") {
      if (seriesRowExists(db, id)) return;
      if (!eventRowExists(db, p.base_event_id))
        return ABSENT;
      let other = db.prepare("SELECT series_id FROM series WHERE base_event_id = ?").get(p.base_event_id);
      if (other !== void 0) {
        console.error(`[series] dropped creating change for ${id}: event ${p.base_event_id} already has series ${other.series_id}`);
        return;
      }
      db.prepare(
        `INSERT INTO series (series_id, base_event_id, recurrence_rule, created_hlc, updated_hlc)
       VALUES (?, ?, ?, ?, ?)`
      ).run(id, p.base_event_id, p.value, record.hlc_timestamp, record.hlc_timestamp);
      return;
    }
    if (!seriesRowExists(db, id)) return ABSENT;
    db.prepare("UPDATE series SET recurrence_rule = ?, updated_hlc = ? WHERE series_id = ?").run(
      p.value,
      record.hlc_timestamp,
      id
    );
  }
}
function applyOverride(db, record) {
  let m = /^overrides\.([^.]+)\.([a-z_]+)$/.exec(record.field_path);
  if (!m || record.operation !== "set") return;
  let [, rid, field] = m;
  if (!isOverrideField(field)) return;
  let seriesId = record.entity_id;
  if (!seriesRowExists(db, seriesId)) return ABSENT;
  let value = record.payload.value, col = field === "cancelled" ? value === !0 ? 1 : value === !1 ? 0 : null : value;
  col === null && field === "cancelled" || field !== "cancelled" && typeof col != "string" || (db.prepare(
    `INSERT INTO occurrence_overrides (series_id, recurrence_id, updated_hlc)
     VALUES (?, ?, ?) ON CONFLICT(series_id, recurrence_id) DO NOTHING`
  ).run(seriesId, rid, record.hlc_timestamp), db.prepare(
    `UPDATE occurrence_overrides SET ${field} = ?, updated_hlc = ?
     WHERE series_id = ? AND recurrence_id = ?`
  ).run(col, record.hlc_timestamp, seriesId, rid));
}
function applyCalendar(db, record) {
  if (record.operation !== "set" || record.field_path !== "title" && record.field_path !== "color") return;
  let value = record.payload.value;
  if (typeof value != "string" && !(record.field_path === "color" && value === null)) return;
  let id = record.entity_id;
  if (!!db.prepare("SELECT 1 FROM calendars WHERE calendar_id = ?").get(id)) {
    db.prepare(`UPDATE calendars SET ${record.field_path} = ?, updated_hlc = ? WHERE calendar_id = ?`).run(
      value,
      record.hlc_timestamp,
      id
    );
    return;
  }
  if (record.field_path !== "title") return ABSENT;
  let pre = prerequisiteState(db, record, { rejectionIgnoresOwnOrigin: !0 });
  if (pre.missingOrigin !== null || pre.rejectedPrerequisite) return ABSENT;
  db.prepare(
    `INSERT INTO calendars (calendar_id, title, color, created_hlc, updated_hlc)
     VALUES (?, ?, NULL, ?, ?) ON CONFLICT(calendar_id) DO NOTHING`
  ).run(id, value, record.hlc_timestamp, record.hlc_timestamp);
}
function makeEntityMutator() {
  return (db, record) => {
    if (record.entity_type === "series") return applySeries(db, record);
    if (record.entity_type === "occurrence_override") return applyOverride(db, record);
    if (record.entity_type === "calendar") return applyCalendar(db, record);
    if (record.entity_type === "reminder") return applyReminderChange(db, record);
    if (record.entity_type !== "event") return;
    let absent = () => ABSENT;
    if (record.operation === "remove") {
      if (!eventRowExists(db, record.entity_id)) return absent();
      let series = db.prepare("SELECT series_id FROM series WHERE base_event_id = ?").get(record.entity_id);
      deleteEventRows(db, record.entity_id, series?.series_id);
      return;
    }
    if (record.field_path === "title") {
      if (typeof record.payload.value != "string") return;
      if (!eventRowExists(db, record.entity_id)) return absent();
      db.prepare(
        "UPDATE events SET title = ?, updated_hlc = ? WHERE event_id = ?"
      ).run(record.payload.value, record.hlc_timestamp, record.entity_id);
      return;
    }
    if (record.field_path === "description") {
      if (typeof record.payload.value != "string") return;
      if (!eventRowExists(db, record.entity_id)) return absent();
      db.prepare(
        "UPDATE events SET description = ?, updated_hlc = ? WHERE event_id = ?"
      ).run(record.payload.value, record.hlc_timestamp, record.entity_id);
      return;
    }
    if (record.field_path === "schedule") {
      let v2 = record.payload.value;
      if (!v2 || typeof v2.startMs != "number" || typeof v2.endMs != "number")
        return;
      if (!eventRowExists(db, record.entity_id)) return absent();
      insertEventRow(
        db,
        {
          id: record.entity_id,
          title: existingText(db, record.entity_id, "title"),
          description: existingText(db, record.entity_id, "description"),
          startMs: v2.startMs,
          endMs: Math.max(v2.endMs, v2.startMs),
          allDay: v2.allDay === !0
        },
        record.hlc_timestamp,
        !0
        // upsert
      );
      return;
    }
    let value = record.payload.value;
    if (!value || typeof value != "object") return;
    let v = value;
    if (typeof v.title != "string" || typeof v.startMs != "number" || typeof v.endMs != "number")
      return;
    let allDay = v.allDay === !0;
    if (!db.prepare("SELECT 1 FROM calendars WHERE calendar_id = ?").get(DEFAULT_CALENDAR_ID))
      return ABSENT;
    let restoring = !eventRowExists(db, record.entity_id);
    insertEventRow(
      db,
      {
        id: typeof v.id == "string" ? v.id : record.entity_id,
        title: v.title,
        description: typeof v.description == "string" ? v.description : "",
        startMs: v.startMs,
        endMs: Math.max(v.endMs, v.startMs),
        allDay
      },
      record.hlc_timestamp,
      !0
      // upsert
    ), restoring && replayReminderHistory(db, { eventId: record.entity_id });
  };
}

// src/persistence/bridges/event_core.ts
var makeSeriesId = (eventId) => "ser-mk-" + createHash2("sha256").update(`tide-mk-v1|${eventId}`).digest("hex").slice(0, 32), DEFAULT_CALENDAR_ID = "local", HlcTicker = class {
  last = 0;
  now() {
    let wall = Date.now();
    return this.last = wall > this.last ? wall : this.last + 1, this.last;
  }
};
function localDateStr(ms) {
  let d = new Date(ms), p = (n2) => String(n2).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function localWallStr(ms) {
  let d = new Date(ms), p = (n2) => String(n2).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function inclusiveEndDateFromExclusiveMs(endMs) {
  return localDateStr(endMs - 1);
}
var tzCache = null;
function timezoneId() {
  if (tzCache !== null && tzCache.env === process.env.TZ) return tzCache.id;
  let id;
  try {
    id = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    id = "UTC";
  }
  return tzCache = { env: process.env.TZ, id }, id;
}
function assertNoInjectedId(input, op) {
  if (input !== null && typeof input == "object" && "id" in input)
    throw new Error(
      `${op}_event: input.id is not accepted \u2014 event ids are assigned by the sidecar (update targets come from the op's id argument) and a client-injected id is rejected without any state change`
    );
}
var MAX_EVENT_MS = 864e13;
function validateEventValues(input, op) {
  for (let k of ["startMs", "endMs"]) {
    let v = input[k];
    if (typeof v != "number" || !Number.isInteger(v))
      throw new Error(
        `${op}: input.${k} must be an integer number of epoch milliseconds (fractional/non-numeric values are rejected, never coerced)`
      );
    if (Math.abs(v) > MAX_EVENT_MS)
      throw new Error(
        `${op}: input.${k} ${v} is outside the epoch-ms domain (+/-${MAX_EVENT_MS}); values beyond it are rejected because Date-derived columns and exact JSON round-trips cannot represent them`
      );
  }
  if (input.endMs < input.startMs)
    throw new Error(
      `${op}: input.endMs (${input.endMs}) must be >= input.startMs (${input.startMs}) \u2014 inverted ranges are rejected without any state change`
    );
}
var RRULE_FREQS = /* @__PURE__ */ new Set(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]), RRULE_KEYS = /* @__PURE__ */ new Set(["FREQ", "INTERVAL", "BYDAY", "COUNT", "UNTIL"]), RRULE_DAYS = /* @__PURE__ */ new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]), RECURRENCE_ID_RE = /^\d{8}T\d{6}$/;
function validateRRule(rule, op) {
  if (typeof rule != "string" || rule.trim().length === 0)
    throw new Error(`${op}: recurrence_rule must be a non-empty RRULE string`);
  if (rule.length > LIMITS.recurrenceRule)
    throw limitError({ kind: "field_too_long", field: "recurrence_rule", limit: LIMITS.recurrenceRule, actual: rule.length }, "", null);
  let segments = rule.split(";"), sawFreq = !1;
  for (let seg of segments) {
    let eq = seg.indexOf("=");
    if (eq <= 0)
      throw new Error(
        `${op}: recurrence_rule segment "${seg}" is not KEY=VALUE \u2014 the rule must be a semicolon-separated RFC 5545 RRULE`
      );
    let key2 = seg.slice(0, eq).trim().toUpperCase(), value = seg.slice(eq + 1).trim();
    if (!RRULE_KEYS.has(key2))
      throw new Error(
        `${op}: recurrence_rule key "${key2}" is not supported \u2014 allowed: FREQ, INTERVAL, BYDAY, COUNT, UNTIL`
      );
    if (value.length === 0)
      throw new Error(`${op}: recurrence_rule key "${key2}" has an empty value`);
    switch (key2) {
      case "FREQ": {
        let f = value.toUpperCase();
        if (!RRULE_FREQS.has(f))
          throw new Error(
            `${op}: recurrence_rule FREQ "${value}" is not supported \u2014 allowed: DAILY, WEEKLY, MONTHLY, YEARLY`
          );
        sawFreq = !0;
        break;
      }
      case "INTERVAL": {
        let n2 = Number(value);
        if (!Number.isInteger(n2) || n2 < 1)
          throw new Error(
            `${op}: recurrence_rule INTERVAL "${value}" must be an integer >= 1`
          );
        break;
      }
      case "COUNT": {
        let n2 = Number(value);
        if (!Number.isInteger(n2) || n2 < 1)
          throw new Error(
            `${op}: recurrence_rule COUNT "${value}" must be an integer >= 1`
          );
        break;
      }
      case "UNTIL": {
        if (!/^\d{8}$/.test(value) && !/^\d{8}T\d{6}Z$/.test(value))
          throw new Error(
            `${op}: recurrence_rule UNTIL "${value}" must be YYYYMMDD or YYYYMMDDTHHMMSSZ (RFC 5545 \xA73.3.10)`
          );
        break;
      }
      case "BYDAY": {
        for (let d of value.split(","))
          if (!RRULE_DAYS.has(d.trim().toUpperCase()))
            throw new Error(
              `${op}: recurrence_rule BYDAY value "${d}" is not a weekday (MO TU WE TH FR SA SU)`
            );
        break;
      }
    }
  }
  if (!sawFreq)
    throw new Error(`${op}: recurrence_rule is missing required FREQ`);
  return rule;
}
function validateRecurrenceId(rid, op) {
  if (typeof rid != "string" || !RECURRENCE_ID_RE.test(rid))
    throw new Error(
      `${op}: recurrence_id must be the canonical wall-clock form "YYYYMMDDTHHMMSS" (DC-12 \xA72.3), got: ${JSON.stringify(rid)}`
    );
  return rid;
}
var OVERRIDE_FIELDS = [
  "cancelled",
  "title",
  "start_wall",
  "end_wall",
  "tz_id"
];
function deleteEventRows(db, eventId, seriesId) {
  seriesId !== void 0 && (db.prepare("DELETE FROM occurrence_overrides WHERE series_id = ?").run(seriesId), db.prepare("DELETE FROM series WHERE series_id = ?").run(seriesId)), db.prepare("DELETE FROM reminders WHERE entity_id = ?").run(eventId), db.prepare("DELETE FROM events WHERE event_id = ?").run(eventId);
}
function isReminderTime(v) {
  return typeof v == "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}
function upsertReminderRow(db, r) {
  db.prepare(
    `INSERT INTO reminders (member_id, entity_id, collection_path, minutes_before, enabled, updated_hlc, at_time)
     VALUES (?, ?, 'reminders', ?, ?, ?, ?)
     ON CONFLICT(member_id) DO UPDATE SET
       minutes_before = excluded.minutes_before,
       enabled = excluded.enabled,
       updated_hlc = excluded.updated_hlc,
       at_time = excluded.at_time
     WHERE reminders.entity_id = excluded.entity_id`
  ).run(r.memberId, r.eventId, r.minutesBefore, r.enabled ? 1 : 0, r.hlc, r.atTime ?? null);
}
function deleteReminderRow(db, memberId) {
  db.prepare("DELETE FROM reminders WHERE member_id = ?").run(memberId);
}
var EventCore = class {
  db;
  dbPath;
  deviceId;
  hlc = new HlcTicker();
  mutate = makeEntityMutator();
  /**
   * DC-27 V3: the ONE hybrid logical clock of this process, the same ticker
   * that stamps local change records (revoked_at_hlc must come from it).
   */
  hlcNow() {
    return this.hlc.now();
  }
  constructor(dbPath, deviceId, opts = {}) {
    this.dbPath = dbPath, this.db = openDatabase({ path: dbPath, selfDeviceId: deviceId }), this.deviceId = deviceId, registerSelfDevice(this.db, this.deviceId), opts.silentDefaultCalendar === !0 ? this.ensureDefaultCalendarSilently() : this.ensureDefaultCalendar();
  }
  /**
   * A2 (Start fresh): the first start of a NEW identity writes no change at all (its calendar must hold exactly what
   * the other devices send back, none under the new id). The default calendar row, which events reference, is created
   * without a change record and with hlc 0, so the calendar change that arrives from the other devices wins.
   */
  ensureDefaultCalendarSilently() {
    this.db.prepare(
      `INSERT INTO calendars (calendar_id, title, color, created_hlc, updated_hlc)
         VALUES (?, 'My Calendar', NULL, 0, 0) ON CONFLICT(calendar_id) DO NOTHING`
    ).run(DEFAULT_CALENDAR_ID);
  }
  get selfDeviceId() {
    return this.deviceId;
  }
  // -------------------------------------------------------------------------
  // DC-22: reminder members (collection members; replicate per D5).
  // -------------------------------------------------------------------------
  /**
   * Read the event's reminder the dialog shows, or null. An event can hold
   * several reminders (two devices adding offline); the dialog shows the one
   * with the LOWEST member_id, the same on every device.
   */
  reminderFor(eventId) {
    let row = this.db.prepare(
      "SELECT minutes_before, enabled, at_time FROM reminders WHERE entity_id = ? ORDER BY member_id LIMIT 1"
    ).get(eventId);
    return row === void 0 ? null : { minutesBefore: row.minutes_before, enabled: row.enabled !== 0, atTime: row.at_time ?? null };
  }
  /** How many reminders the event holds (the dialog warns when more than one). */
  reminderCountFor(eventId) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE entity_id = ?").get(eventId)?.n ?? 0;
  }
  /** Member ids of the event's reminders, lowest first (the dialog rule's order). */
  reminderMemberIds(eventId) {
    return this.db.prepare(
      "SELECT member_id FROM reminders WHERE entity_id = ? ORDER BY member_id"
    ).all(eventId).map((r) => r.member_id);
  }
  /**
   * Set this event's reminder (v1 UI: one reminder shown per event). Updates
   * the lowest-member_id reminder (member_update) or creates one (member_add).
   * Any EXTRA reminders (added concurrently on other devices) are removed as
   * ordinary member_remove changes, so saving keeps exactly one everywhere.
   */
  setReminder(eventId, reminder, newMemberId) {
    if (!Number.isInteger(reminder.minutesBefore) || reminder.minutesBefore < 0)
      throw new Error("setReminder: minutes_before must be a non-negative integer");
    let atTime = reminder.atTime ?? null;
    if (atTime !== null && !isReminderTime(atTime))
      throw new Error("setReminder: at_time must be HH:MM (24-hour) or empty");
    if (this.getEventRow(eventId) === void 0)
      throw new Error(`setReminder: event not found: ${eventId}`);
    let ids = this.reminderMemberIds(eventId), value = {
      minutes_before: reminder.minutesBefore,
      enabled: reminder.enabled ? 1 : 0,
      ...atTime !== null ? { at_time: atTime } : {}
    }, keep = ids[0], memberId = keep ?? newMemberId ?? `rem-${randomUUID2()}`, hlc = this.hlc.now();
    if (this.liveDeleteFor(eventId)) {
      this.writeBundle(eventId, {
        members: /* @__PURE__ */ new Map([[`reminders.${memberId}`, { minutes_before: reminder.minutesBefore, enabled: reminder.enabled, at_time: atTime }]])
      });
      for (let extra of ids.slice(1)) this.removeReminderMember(eventId, extra);
      return;
    }
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: eventId,
        entity_type: "reminder",
        field_path: `reminders.${memberId}`,
        operation: keep !== void 0 ? "member_update" : "member_add",
        payload: { value },
        hlc_now: () => hlc
      },
      (db) => {
        upsertReminderRow(db, { memberId, eventId, minutesBefore: reminder.minutesBefore, enabled: reminder.enabled, hlc, atTime });
      }
    );
    for (let extra of ids.slice(1)) this.removeReminderMember(eventId, extra);
  }
  /** Remove ALL of the event's reminders (member_remove each). Idempotent. */
  clearReminder(eventId) {
    assertEditingAllowed(this.db);
    let ids = this.reminderMemberIds(eventId);
    this.db.transaction(() => {
      ids.length > 0 && this.liveDeleteFor(eventId) && this.writeBundle(eventId, { members: new Map(ids.map((m) => [`reminders.${m}`, null])) });
      for (let memberId of ids) this.removeReminderMember(eventId, memberId);
    })();
  }
  removeReminderMember(eventId, memberId) {
    let hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: eventId,
        entity_type: "reminder",
        field_path: `reminders.${memberId}`,
        operation: "member_remove",
        payload: { value: null },
        hlc_now: () => hlc
      },
      (db) => {
        deleteReminderRow(db, memberId);
      }
    );
  }
  /**
   * Bootstrap the shell-local calendar through the same T1 path so even
   * this bootstrap produces an auditable change record.
   *
   * Pkg6 (QA-2 F-1): the bootstrap change is emitted ONLY when the calendar
   * row is MISSING. Previously the T1 ran unconditionally, so every
   * sidecar restart emitted a fresh authoritative "title='My Calendar'"
   * change for an entity that already existed — a spurious change per
   * restart (QA-2 s5_cycles.json: changes_delta=1 x N). Beyond noise, that
   * is a latent LWW data-loss trap: once calendar rename ships, a restart
   * would re-assert the DEFAULT title over a peer-renamed calendar. An
   * existing row (local or synced) is left completely untouched — no
   * change record, no device_clock advance, no updated_hlc churn.
   */
  ensureDefaultCalendar() {
    if (this.db.prepare(
      "SELECT 1 FROM calendars WHERE calendar_id = ?"
    ).get(DEFAULT_CALENDAR_ID) !== void 0) return;
    let hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: DEFAULT_CALENDAR_ID,
        entity_type: "calendar",
        field_path: "title",
        operation: "set",
        payload: { value: "My Calendar" },
        hlc_now: () => hlc
      },
      (db) => {
        db.prepare(
          `INSERT INTO calendars (calendar_id, title, color, created_hlc, updated_hlc)
           VALUES (?, ?, NULL, ?, ?)
           ON CONFLICT(calendar_id) DO NOTHING`
        ).run(DEFAULT_CALENDAR_ID, "My Calendar", hlc, hlc);
      }
    );
  }
  listEvents(range) {
    let rows;
    return range?.fromMs != null && range?.toMs != null ? rows = this.db.prepare(
      `SELECT event_id, title, description, all_day, start_date, end_date,
                  start_wall, end_wall, utc_start_ms, utc_end_ms
           FROM events WHERE utc_start_ms IS NOT NULL
             AND utc_start_ms < ?
             AND (utc_end_ms > ?
                  OR event_id IN (SELECT base_event_id FROM series))
           ORDER BY utc_start_ms`
    ).all(range.toMs, range.fromMs) : rows = this.db.prepare(
      `SELECT event_id, title, description, all_day, start_date, end_date,
                  start_wall, end_wall, utc_start_ms, utc_end_ms
           FROM events ORDER BY utc_start_ms`
    ).all(), rows.map(rowToEvent).sort(byStart);
  }
  /** The series row + its change record (own conflict entity, DC-12 §3); shared by every path that makes a series. */
  insertSeries(baseEventId, rule) {
    let seriesId = makeSeriesId(baseEventId), seriesHlc = this.hlc.now();
    return createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: seriesId,
        entity_type: "series",
        field_path: "recurrence_rule",
        operation: "set",
        // base_event_id lets a receiving device materialize the series row.
        payload: { value: rule, base_event_id: baseEventId },
        hlc_now: () => seriesHlc
      },
      (db) => {
        db.prepare(
          `INSERT INTO series (series_id, base_event_id, recurrence_rule, created_hlc, updated_hlc)
           VALUES (?, ?, ?, ?, ?)`
        ).run(seriesId, baseEventId, rule, seriesHlc, seriesHlc);
      }
    ), seriesId;
  }
  /** Make an existing single appointment repeat: same series change record as a create-time rule; the event is untouched. */
  makeSeries(eventId, rule) {
    if (typeof eventId != "string" || eventId.length === 0) throw new Error("make_series: event_id must be a non-empty string");
    let validated = validateRRule(rule, "make_series");
    if (this.getEventRow(eventId) === void 0) throw new Error(`make_series: event not found: ${eventId}`);
    if (this.db.prepare("SELECT 1 FROM series WHERE base_event_id = ?").get(eventId) !== void 0)
      throw new Error(`make_series: event already repeats: ${eventId}`);
    return { seriesId: this.insertSeries(eventId, validated), recurrenceRule: validated };
  }
  createEvent(input) {
    assertNoInjectedId(input, "create");
    let rule = input.recurrenceRule !== void 0 ? validateRRule(input.recurrenceRule, "create_event") : void 0, event = {
      id: `evt-${randomUUID2()}`,
      title: input.title,
      description: input.description,
      startMs: input.startMs,
      endMs: input.endMs,
      allDay: input.allDay
    };
    validateEventValues(event, "create_event");
    let hlc = this.hlc.now();
    return createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: event.id,
        entity_type: "event",
        field_path: "event",
        operation: "set",
        payload: { value: eventFields(event) },
        hlc_now: () => hlc
      },
      (db, _record) => {
        insertEventRow(db, event, hlc);
      }
    ), rule !== void 0 && this.insertSeries(event.id, rule), event;
  }
  /**
   * DC-23 §4 Case B: create an event with a CALLER-SUPPLIED canonical Tide
   * id (import identity resolution). Same T1/validation machinery as
   * createEvent — the ONLY difference is the id source. Guard: the id must
   * match the canonical evt-<uuid> shape AND not already exist (a collision
   * is a hard error, never a silent upsert). Non-canonical ids are refused
   * here so the M-1 invariant (core-owned identity) keeps holding for the
   * ordinary createEvent path — this method exists for the importer only
   * and is NOT exposed on any surface op.
   */
  createEventWithId(id, input) {
    if (!/^evt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new Error(`create_event_with_id: id is not canonical evt-<uuid> shape: ${id}`);
    if (assertNoInjectedId(input, "create"), this.getEventRow(id) !== void 0)
      throw new Error(`create_event_with_id: event already exists: ${id}`);
    let rule = input.recurrenceRule !== void 0 ? validateRRule(input.recurrenceRule, "create_event") : void 0, event = {
      id,
      title: input.title,
      description: input.description,
      startMs: input.startMs,
      endMs: input.endMs,
      allDay: input.allDay
    };
    validateEventValues(event, "create_event");
    let hlc = this.hlc.now();
    return createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: event.id,
        entity_type: "event",
        field_path: "event",
        operation: "set",
        payload: { value: eventFields(event) },
        hlc_now: () => hlc
      },
      (db, _record) => {
        insertEventRow(db, event, hlc);
      }
    ), rule !== void 0 && this.insertSeries(event.id, rule), event;
  }
  updateEvent(id, input) {
    assertNoInjectedId(input, "update");
    let existing = this.getEventRow(id);
    if (!existing) throw new Error(`event not found: ${id}`);
    let before = rowToEvent(existing), updated = {
      id,
      title: input.title,
      description: input.description,
      startMs: input.startMs,
      endMs: input.endMs,
      allDay: input.allDay
    };
    validateEventValues(updated, "update_event");
    let groups = [
      {
        field_path: "title",
        value: input.title,
        changed: before.title !== input.title
      },
      {
        field_path: "description",
        value: input.description,
        changed: before.description !== input.description
      },
      {
        field_path: "schedule",
        value: { startMs: input.startMs, endMs: input.endMs, allDay: input.allDay },
        changed: before.startMs !== input.startMs || before.endMs !== input.endMs || before.allDay !== input.allDay
      }
    ], changed = groups.filter((g) => g.changed), settles = this.settlesOf(id, changed.map((g) => g.field_path)), separated = 0;
    return this.db.transaction(() => {
      let live = this.liveDeleteFor(id), whole = !live && this.repairWanted(id, { title: input.title, description: input.description, startMs: before.startMs, endMs: before.endMs, allDay: before.allDay }), wroteWhole = whole;
      if (whole) {
        this.writeWhole(id, { title: input.title, description: input.description, startMs: before.startMs, endMs: before.endMs, allDay: before.allDay });
        let t = groups[2];
        t.changed && this.writeGroup(updated, t.field_path, t.value);
      } else if (changed.length > 0 && live) {
        let fields = {};
        for (let g of changed) fields[g.field_path] = g.value;
        this.writeBundle(id, { fields });
      } else {
        for (let g of changed) this.writeGroup(updated, g.field_path, g.value);
        if (settles.length > 0) {
          let r = this.getEventRow(id);
          if (r) {
            let v = rowToEvent(r), val = { title: v.title, description: v.description, startMs: v.startMs, endMs: v.endMs, allDay: v.allDay };
            this.repairWanted(id, val) && (this.writeWhole(id, val), wroteWhole = !0);
          }
        }
      }
      (wroteWhole || changed.some((g) => g.field_path === "schedule")) && (separated = this.reconcileGroup(id, "event"));
    })(), settles.length > 0 || separated > 0 ? { ...updated, ...settles.length > 0 ? { settles } : {}, ...separated > 0 ? { separated } : {} } : updated;
  }
  /** One field-group record plus its row rewrite (the existing per-group write). */
  writeGroup(updated, fieldPath, value) {
    let hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      { entity_id: updated.id, entity_type: "event", field_path: fieldPath, operation: "set", payload: { value }, hlc_now: () => hlc },
      // Row rewrite inside the same transaction as each change record; updated_hlc mirrors the record's HLC timestamp.
      (db) => insertEventRow(db, updated, hlc, !0)
    );
  }
  /** The whole-appointment record (the creating form) of `id` with `v`; the row follows it. */
  writeWhole(id, v) {
    let hlc = this.hlc.now();
    createLocalChange(
      this.db,
      this.deviceId,
      { entity_id: id, entity_type: "event", field_path: "event", operation: "set", payload: { value: v }, hlc_now: () => hlc },
      (db) => insertEventRow(db, { id, ...v }, hlc, !0)
    );
  }
  /**
   * DC-01 3.5 f (design B r5.3 1.1): write the whole-appointment record now? The repair of `id` is pending (history test, no
   * row test), `id` is not a separate appointment, title, notes and time have no open question, and the record built from
   * `v` fits the limits. A save without a pending repair never gets here.
   */
  repairWanted(id, v) {
    return id.startsWith("evt-sep-") || !eventRepairPending(new Hist(this.db), id) || this.settlesOf(id, ["title", "description", "schedule"]).length > 0 ? !1 : checkRecordLimits({ entity_type: "event", entity_id: id, field_path: "event", operation: "set", payload: { value: v } }, { ids: !1 }) === null;
  }
  deleteEvent(id) {
    this.getEventRow(id) && this.deleteBundle(id);
  }
  /**
   * The delete of an appointment: event `*` remove, plus the series `*` remove when it has a repeat (DC-12 4.2 D7).
   * Also the winner of a resolution toward a delete (design-A1 6.4), where the rows may already be gone here.
   * Returns the last change written.
   */
  deleteBundle(id) {
    let series = this.seriesForBaseEvent(id), seriesId = series?.series_id ?? seriesOfBase(this.db, id) ?? void 0, hlc = this.hlc.now(), last = createLocalChange(
      this.db,
      this.deviceId,
      {
        entity_id: id,
        entity_type: "event",
        field_path: "*",
        operation: "remove",
        payload: {},
        hlc_now: () => hlc
      },
      (db) => {
        deleteEventRows(db, id, series?.series_id);
      }
    );
    if (seriesId !== void 0) {
      let seriesHlc = this.hlc.now();
      last = createLocalChange(
        this.db,
        this.deviceId,
        {
          entity_id: seriesId,
          entity_type: "series",
          field_path: "*",
          operation: "remove",
          payload: {},
          hlc_now: () => seriesHlc
        },
        (db) => {
          db.prepare("DELETE FROM occurrence_overrides WHERE series_id = ?").run(seriesId), db.prepare("DELETE FROM series WHERE series_id = ?").run(seriesId);
        }
      );
    }
    return this.reconcileGroup(id, "event"), last;
  }
  // -------------------------------------------------------------------------
  // design-A1 6.5 (W1-W4): restore bundle, resolution writer, settles
  // -------------------------------------------------------------------------
  /** W1: the appointment (or its series) has a stored delete that nothing has superseded. */
  liveDeleteFor(eventId) {
    return hasLiveDelete(new Hist(this.db), eventId);
  }
  /** Fields with an OPEN conflict that a write to `fields` of `id` settles (reported to the dialog, 6.11). */
  settlesOf(id, fields) {
    return fields.length === 0 ? [] : this.db.prepare("SELECT field_path FROM conflicts WHERE entity_id = ? AND status = 'unresolved'").all(id).map((r) => r.field_path).filter((f) => fields.includes(f));
  }
  /**
   * The restore bundle (6.5), in ONE transaction, each change through createLocalChange WITH the entity mutator:
   * the whole appointment from history (with the value being written applied on top), the repeat's creating form with
   * the old series id, one explicit reminder re-assertion per reminder. Refused (nothing written) when a field, the
   * rule or a reminder is disputed (W3). Returns the last change written.
   */
  writeBundle(eventId, ov) {
    let plan = planRestore(new Hist(this.db), eventId, ov), last, put = (input) => {
      let hlc = this.hlc.now();
      last = createLocalChange(this.db, this.deviceId, { ...input, hlc_now: () => hlc }, (db, rec) => this.mutate(db, rec));
    };
    if (this.db.transaction(() => {
      plan.event !== null && put({ entity_id: eventId, entity_type: "event", field_path: "event", operation: "set", payload: { value: plan.event } }), plan.rule !== null && put({ entity_id: plan.rule.seriesId, entity_type: "series", field_path: "recurrence_rule", operation: "set", payload: { value: plan.rule.value, base_event_id: plan.rule.baseEventId } });
      for (let m of plan.members)
        put({
          entity_id: eventId,
          entity_type: "reminder",
          field_path: m.field,
          operation: "member_update",
          payload: { value: { minutes_before: m.value.minutes_before, enabled: m.value.enabled ? 1 : 0, ...m.value.at_time !== null ? { at_time: m.value.at_time } : {} } }
        });
      reconcileEventGroup(makeCtx(this.db, this.mutate), eventId);
    })(), last === void 0) throw new RestoreRefused();
    return last;
  }
  /**
   * Resolution writer (6.3, 6.4): write the chosen participant's own change (same type, entity, field, operation and
   * payload) through the entity mutator, so the resolver's own row changes in the same transaction. A winner that is
   * a delete writes the appointment's remove and the repeat's remove. A write against an appointment with a stored,
   * unsuperseded delete goes out as the restore bundle (W1).
   */
  resolveWrite(spec) {
    if (spec.kind === "delete") return this.deleteBundle(spec.eventId);
    let h2 = new Hist(this.db), x = baseEventOf(h2, spec.entity_id, spec.entity_type);
    if (x !== null && hasLiveDelete(h2, x)) {
      let ov = {}, v = spec.payload.value;
      if (spec.entity_type === "event" && (spec.field_path === "title" || spec.field_path === "description" || spec.field_path === "schedule"))
        ov.fields = { [spec.field_path]: v };
      else if (spec.entity_type === "reminder") {
        let o = v ?? {};
        ov.members = /* @__PURE__ */ new Map([[spec.field_path, spec.operation === "member_remove" ? null : { minutes_before: o.minutes_before, enabled: !(o.enabled === 0 || o.enabled === !1), at_time: o.at_time ?? null }]]);
      } else spec.entity_type === "series" && spec.field_path === "recurrence_rule" && typeof v == "string" && (ov.rule = v);
      let last;
      return this.db.transaction(() => {
        last = this.writeBundle(x, ov), (spec.entity_type === "occurrence_override" || spec.entity_type === "reminder") && (last = this.writeSpec(spec)), this.reconcileAnswered(spec);
      })(), last;
    }
    return this.db.transaction(() => {
      let rec = this.writeSpec(spec);
      if (spec.entity_type === "event" && (spec.field_path === "title" || spec.field_path === "description" || spec.field_path === "schedule")) {
        let r = this.getEventRow(spec.entity_id);
        if (r) {
          let v = rowToEvent(r), val = { title: v.title, description: v.description, startMs: v.startMs, endMs: v.endMs, allDay: v.allDay };
          this.repairWanted(spec.entity_id, val) && this.writeWhole(spec.entity_id, val);
        }
      }
      return this.reconcileAnswered(spec), rec;
    })();
  }
  /** After an answer: the group of the appointment, reminder, repeat or date it is about follows history now, in the same transaction (not at the next start). */
  reconcileAnswered(spec) {
    spec.entity_type === "event" || spec.entity_type === "reminder" ? this.reconcileGroup(spec.entity_id, "event") : (spec.entity_type === "series" || spec.entity_type === "occurrence_override") && this.reconcileGroup(spec.entity_id, "series");
  }
  writeSpec(spec) {
    let hlc = this.hlc.now();
    return createLocalChange(
      this.db,
      this.deviceId,
      { entity_id: spec.entity_id, entity_type: spec.entity_type, field_path: spec.field_path, operation: spec.operation, payload: spec.payload, hlc_now: () => hlc },
      (db, rec) => this.mutate(db, rec)
    );
  }
  /** Bring the appointment's group (repeat, dates, separate appointments) to what history says; returns the separate appointments created. */
  reconcileGroup(id, type) {
    let cx = makeCtx(this.db, this.mutate);
    return type === "event" ? reconcileEventGroup(cx, id) : reconcileSeriesGroup(cx, id), cx.created.length;
  }
  getEventRow(id) {
    return this.db.prepare(
      `SELECT event_id, title, description, all_day, start_date, end_date,
                start_wall, end_wall, utc_start_ms, utc_end_ms
         FROM events WHERE event_id = ?`
    ).get(id);
  }
  seriesForBaseEvent(baseEventId) {
    return this.db.prepare(
      "SELECT series_id, recurrence_rule FROM series WHERE base_event_id = ?"
    ).get(baseEventId);
  }
  /**
   * DC-12 §2.1 / §3: edit the series' recurrence rule. Its own conflict
   * entity (series_id, "recurrence_rule"); stored VERBATIM (validated first).
   * No-op (no change record) when the rule is byte-identical.
   */
  updateSeriesRule(seriesId, rule) {
    if (typeof seriesId != "string" || seriesId.length === 0)
      throw new Error("update_series_rule: series_id must be a non-empty string");
    let validated = validateRRule(rule, "update_series_rule"), row = this.db.prepare(
      "SELECT series_id, recurrence_rule FROM series WHERE series_id = ?"
    ).get(seriesId);
    if (!row) throw new Error(`series not found: ${seriesId}`);
    if (row.recurrence_rule === validated)
      return { seriesId, recurrenceRule: validated, separated: 0 };
    let settles = this.settlesOf(seriesId, ["recurrence_rule"]), separated = 0;
    return this.db.transaction(() => {
      let x = baseEventOf(new Hist(this.db), seriesId, "series");
      if (x !== null && this.liveDeleteFor(x))
        this.writeBundle(x, { rule: validated });
      else {
        let hlc = this.hlc.now();
        createLocalChange(
          this.db,
          this.deviceId,
          {
            entity_id: seriesId,
            entity_type: "series",
            field_path: "recurrence_rule",
            operation: "set",
            // DC-01 3.5 f: a pending rule repair (history test) writes the creating form, so a device that refused the
            // original can create the series from it; the new rule fits (an own record over the limit is refused above)
            payload: ruleRepairPending(new Hist(this.db), seriesId) && x !== null ? { value: validated, base_event_id: x } : { value: validated },
            hlc_now: () => hlc
          },
          (db) => {
            db.prepare(
              "UPDATE series SET recurrence_rule = ?, updated_hlc = ? WHERE series_id = ?"
            ).run(validated, hlc, seriesId);
          }
        );
      }
      separated = this.reconcileGroup(seriesId, "series");
    })(), { seriesId, recurrenceRule: validated, separated, ...settles.length > 0 ? { settles } : {} };
  }
  /**
   * DC-12 §2.2/§2.3/§4.1: create or edit ONE occurrence override, keyed
   * (series_id, recurrence_id). recurrence_id is the canonical wall-clock
   * form of the ORIGINAL occurrence start (never rewritten — R2). Each
   * changed field is its own DC-03 conflict entity
   * (series_id, "overrides.<rid>.<field>") — exactly one change record per
   * field per DC-01 §3.1. Unchanged fields produce nothing (TR-8 idempotence).
   */
  updateOccurrence(seriesId, recurrenceId, patch) {
    if (typeof seriesId != "string" || seriesId.length === 0)
      throw new Error("update_occurrence: series_id must be a non-empty string");
    let rid = validateRecurrenceId(recurrenceId, "update_occurrence");
    if (patch === null || typeof patch != "object" || Array.isArray(patch))
      throw new Error("update_occurrence: patch must be an object");
    let unknown = Object.keys(patch).filter(
      (k) => !OVERRIDE_FIELDS.includes(k)
    );
    if (unknown.length > 0)
      throw new Error(
        `update_occurrence: unknown patch field(s): ${unknown.join(", ")} \u2014 allowed: ${OVERRIDE_FIELDS.join(", ")}`
      );
    if (Object.keys(patch).length === 0)
      throw new Error("update_occurrence: patch must set at least one field");
    for (let k of ["title", "start_wall", "end_wall", "tz_id"]) {
      let v = patch[k];
      if (v !== void 0 && typeof v != "string")
        throw new Error(`update_occurrence: patch.${k} must be a string`);
      if (typeof v == "string" && v.trim().length === 0)
        throw new Error(`update_occurrence: patch.${k} must be a non-empty string`);
    }
    if (patch.cancelled !== void 0 && typeof patch.cancelled != "boolean")
      throw new Error("update_occurrence: patch.cancelled must be a boolean");
    if (!this.db.prepare(
      "SELECT series_id FROM series WHERE series_id = ?"
    ).get(seriesId)) throw new Error(`series not found: ${seriesId}`);
    let existing = this.db.prepare(
      `SELECT series_id, recurrence_id, cancelled, title, start_wall,
                end_wall, tz_id, updated_hlc
         FROM occurrence_overrides WHERE series_id = ? AND recurrence_id = ?`
    ).get(seriesId, rid), wanted = {};
    patch.cancelled !== void 0 && (existing?.cancelled ?? 0) !== (patch.cancelled ? 1 : 0) && (wanted.cancelled = patch.cancelled);
    for (let k of ["title", "start_wall", "end_wall", "tz_id"])
      patch[k] !== void 0 && (existing?.[k] ?? null) !== patch[k] && (wanted[k] = patch[k]);
    if (Object.keys(wanted).length === 0)
      return { seriesId, recurrenceId: rid, changed: [] };
    let merged = {
      series_id: seriesId,
      recurrence_id: rid,
      cancelled: wanted.cancelled !== void 0 ? wanted.cancelled ? 1 : 0 : existing?.cancelled ?? 0,
      title: wanted.title ?? existing?.title ?? null,
      start_wall: wanted.start_wall ?? existing?.start_wall ?? null,
      end_wall: wanted.end_wall ?? existing?.end_wall ?? null,
      tz_id: wanted.tz_id ?? existing?.tz_id ?? null
    };
    return this.db.transaction(() => {
      {
        let x = baseEventOf(new Hist(this.db), seriesId, "series");
        x !== null && this.liveDeleteFor(x) && this.writeBundle(x, {});
      }
      for (let field of OVERRIDE_FIELDS) {
        if (!(field in wanted)) continue;
        let fieldHlc = this.hlc.now(), value = field === "cancelled" ? wanted.cancelled : wanted[field];
        createLocalChange(
          this.db,
          this.deviceId,
          {
            entity_id: seriesId,
            entity_type: "occurrence_override",
            field_path: `overrides.${rid}.${field}`,
            operation: "set",
            payload: { value },
            hlc_now: () => fieldHlc
          },
          (db) => {
            db.prepare(
              `INSERT INTO occurrence_overrides (series_id, recurrence_id, cancelled,
                title, start_wall, end_wall, tz_id, updated_hlc)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(series_id, recurrence_id) DO UPDATE SET
                cancelled = excluded.cancelled,
                title = excluded.title,
                start_wall = excluded.start_wall,
                end_wall = excluded.end_wall,
                tz_id = excluded.tz_id,
                updated_hlc = excluded.updated_hlc`
            ).run(
              seriesId,
              rid,
              merged.cancelled,
              merged.title,
              merged.start_wall,
              merged.end_wall,
              merged.tz_id,
              fieldHlc
            );
          }
        );
      }
      this.reconcileGroup(seriesId, "series");
    })(), {
      seriesId,
      recurrenceId: rid,
      changed: Object.keys(wanted)
    };
  }
  /**
   * READ-ONLY series listing for recurrence surfacing (DC-12 §2): every
   * series row with its verbatim RRULE joined to its occurrence_overrides.
   * No change records, no mutation — pure SELECT over stored state.
   */
  listSeries() {
    let rows = this.db.prepare("SELECT series_id, base_event_id, recurrence_rule FROM series").all(), overrides = this.db.prepare(
      `SELECT series_id, recurrence_id, cancelled, title, start_wall,
                end_wall, tz_id
         FROM occurrence_overrides ORDER BY recurrence_id`
    ).all(), bySeries = /* @__PURE__ */ new Map();
    for (let o of overrides) {
      let list = bySeries.get(o.series_id);
      list || bySeries.set(o.series_id, list = []), list.push({
        recurrenceId: o.recurrence_id,
        cancelled: o.cancelled !== 0,
        title: o.title,
        startWall: o.start_wall,
        endWall: o.end_wall,
        tzId: o.tz_id
      });
    }
    return rows.map((r) => ({
      seriesId: r.series_id,
      baseEventId: r.base_event_id,
      recurrenceRule: r.recurrence_rule,
      overrides: bySeries.get(r.series_id) ?? []
    }));
  }
};
function eventFields(e) {
  return {
    title: e.title,
    description: e.description,
    startMs: e.startMs,
    endMs: e.endMs,
    allDay: e.allDay
  };
}
function insertEventRow(db, e, hlc, upsert = !1) {
  let derived = derivedScheduleColumns(e);
  if (upsert) {
    !!prep(db, "SELECT 1 FROM events WHERE event_id = ?").get(e.id) ? updateEventRowDerived(db, e.id, e, hlc, derived) : insertNewEventRow(db, e, hlc, derived);
    return;
  }
  insertNewEventRow(db, e, hlc, derived);
}
function derivedScheduleColumns(e) {
  return {
    all_day: e.allDay ? 1 : 0,
    start_date: e.allDay ? localDateStr(e.startMs) : null,
    end_date: e.allDay ? inclusiveEndDateFromExclusiveMs(Math.max(e.endMs, e.startMs)) : null,
    start_wall: e.allDay ? null : localWallStr(e.startMs),
    end_wall: e.allDay ? null : localWallStr(e.endMs),
    tz_id: e.allDay ? null : timezoneId(),
    utc_start_ms: e.startMs,
    utc_end_ms: Math.max(e.endMs, e.startMs)
  };
}
function insertNewEventRow(db, e, hlc, d) {
  prep(db, `INSERT INTO events (event_id, calendar_id, title, description,
      all_day, start_date, end_date, start_wall, end_wall, tz_id,
      utc_start_ms, utc_end_ms, created_hlc, updated_hlc)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    e.id,
    DEFAULT_CALENDAR_ID,
    e.title,
    e.description,
    d.all_day,
    d.start_date,
    d.end_date,
    d.start_wall,
    d.end_wall,
    d.tz_id,
    d.utc_start_ms,
    d.utc_end_ms,
    hlc,
    hlc
  );
}
function updateEventRowDerived(db, eventId, e, hlc, d) {
  return db.prepare(`
    UPDATE events SET title = ?, description = ?, all_day = ?, start_date = ?,
      end_date = ?, start_wall = ?, end_wall = ?, tz_id = ?,
      utc_start_ms = ?, utc_end_ms = ?, updated_hlc = ?
    WHERE event_id = ?`).run(
    e.title,
    e.description,
    d.all_day,
    d.start_date,
    d.end_date,
    d.start_wall,
    d.end_wall,
    d.tz_id,
    d.utc_start_ms,
    d.utc_end_ms,
    hlc,
    eventId
  ).changes > 0;
}
function rowToEvent(r) {
  let startMs = r.utc_start_ms, endMs = r.utc_end_ms;
  return (startMs == null || endMs == null) && (r.all_day && r.start_date && r.end_date ? (startMs = (/* @__PURE__ */ new Date(`${r.start_date}T00:00:00`)).getTime(), endMs = (/* @__PURE__ */ new Date(`${r.end_date}T23:59:59.999`)).getTime()) : r.start_wall && r.end_wall && r.start_date ? (startMs = (/* @__PURE__ */ new Date(`${r.start_date}T${r.start_wall}`)).getTime(), endMs = (/* @__PURE__ */ new Date(`${r.start_date}T${r.end_wall}`)).getTime()) : (startMs = 0, endMs = 0)), {
    id: r.event_id,
    title: r.title,
    description: r.description,
    startMs,
    endMs,
    allDay: r.all_day !== 0
  };
}
function byStart(a, b) {
  return a.startMs - b.startMs || a.title.localeCompare(b.title);
}

// src/network/sync_runtime.ts
import { createServer, connect } from "node:net";
import { readFileSync as readFileSync3 } from "node:fs";
import { join as join3 } from "node:path";
import { networkInterfaces } from "node:os";

// src/security/identity.ts
import { randomBytes as randomBytes2 } from "node:crypto";

// node_modules/@noble/ed25519/index.js
var ed25519_CURVE = Object.freeze({
  p: 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffedn,
  n: 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn,
  h: 8n,
  a: 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffecn,
  d: 0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3n,
  Gx: 0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51an,
  Gy: 0x6666666666666666666666666666666666666666666666666666666666666658n
}), { p: P, n: N, Gx, Gy, a: _a, d: _d, h } = ed25519_CURVE, L = 32, captureTrace = (...args) => {
  "captureStackTrace" in Error && typeof Error.captureStackTrace == "function" && Error.captureStackTrace(...args);
}, err = (message = "") => {
  let e = new Error(message);
  throw captureTrace(e, err), e;
}, isBig = (n2) => typeof n2 == "bigint", isStr = (s) => typeof s == "string", isBytes = (a) => a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1, abytes = (value, length, title = "") => {
  let bytes = isBytes(value), len = value?.length, needsLen = length !== void 0;
  if (!bytes || needsLen && len !== length) {
    let prefix = title && `"${title}" `, ofLen = needsLen ? ` of length ${length}` : "", got = bytes ? `length=${len}` : `type=${typeof value}`, msg = prefix + "expected Uint8Array" + ofLen + ", got " + got;
    throw bytes ? new RangeError(msg) : new TypeError(msg);
  }
  return value;
}, u8n = (len) => new Uint8Array(len), u8fr = (buf) => Uint8Array.from(buf), padh = (n2, pad4) => n2.toString(16).padStart(pad4, "0"), bytesToHex = (b) => Array.from(abytes(b)).map((e) => padh(e, 2)).join(""), C = { _0: 48, _9: 57, A: 65, F: 70, a: 97, f: 102 }, _ch = (ch) => {
  if (ch >= C._0 && ch <= C._9)
    return ch - C._0;
  if (ch >= C.A && ch <= C.F)
    return ch - (C.A - 10);
  if (ch >= C.a && ch <= C.f)
    return ch - (C.a - 10);
}, hexToBytes = (hex) => {
  let e = "hex invalid";
  if (!isStr(hex))
    return err(e);
  let hl = hex.length, al = hl / 2;
  if (hl % 2)
    return err(e);
  let array = u8n(al);
  for (let ai = 0, hi = 0; ai < al; ai++, hi += 2) {
    let n1 = _ch(hex.charCodeAt(hi)), n2 = _ch(hex.charCodeAt(hi + 1));
    if (n1 === void 0 || n2 === void 0)
      return err(e);
    array[ai] = n1 * 16 + n2;
  }
  return array;
}, cr = () => globalThis?.crypto, subtle = () => cr()?.subtle ?? err("crypto.subtle must be defined, consider polyfill"), concatBytes = (...arrs) => {
  let len = 0;
  for (let a of arrs)
    len += abytes(a).length;
  let r = u8n(len), pad4 = 0;
  return arrs.forEach((a) => {
    r.set(a, pad4), pad4 += a.length;
  }), r;
};
var big = BigInt, assertRange = (n2, min, max, msg = "bad number: out of range") => {
  if (!isBig(n2))
    throw new TypeError(msg);
  if (min <= n2 && n2 < max)
    return n2;
  throw new RangeError(msg);
}, M = (a, b = P) => {
  let r = a % b;
  return r >= 0n ? r : b + r;
}, P_MASK = (1n << 255n) - 1n, modP = (num) => {
  num < 0n && err("negative coordinate");
  let r = (num >> 255n) * 19n + (num & P_MASK);
  return r = (r >> 255n) * 19n + (r & P_MASK), r % P;
}, modN = (a) => M(a, N), invert = (num, md) => {
  (num === 0n || md <= 0n) && err("no inverse n=" + num + " mod=" + md);
  let a = M(num, md), b = md, x = 0n, y = 1n, u = 1n, v = 0n;
  for (; a !== 0n; ) {
    let q = b / a, r = b % a, m = x - u * q, n2 = y - v * q;
    b = a, a = r, x = u, y = v, u = m, v = n2;
  }
  return b === 1n ? M(x, md) : err("no inverse");
}, callHash = (name) => {
  let fn = hashes[name];
  return typeof fn != "function" && err("hashes." + name + " not set"), fn;
}, checkDigest = (value) => abytes(value, 64, "digest");
var apoint = (p) => p instanceof Point ? p : err("Point expected"), B256 = 2n ** 256n, Point = class _Point {
  static BASE;
  static ZERO;
  X;
  Y;
  Z;
  T;
  // Constructor only bounds-checks and freezes XYZT coordinates; it does not prove the point is
  // on-curve or that T matches X*Y/Z.
  constructor(X, Y, Z, T) {
    let max = B256;
    this.X = assertRange(X, 0n, max), this.Y = assertRange(Y, 0n, max), this.Z = assertRange(Z, 1n, max), this.T = assertRange(T, 0n, max), Object.freeze(this);
  }
  static CURVE() {
    return ed25519_CURVE;
  }
  static fromAffine(p) {
    return new _Point(p.x, p.y, 1n, modP(p.x * p.y));
  }
  /** RFC8032 5.1.3: Bytes to Point. */
  static fromBytes(hex, zip215 = !1) {
    let d = _d, normed = u8fr(abytes(hex, L)), lastByte = hex[31];
    normed[31] = lastByte & -129;
    let y = bytesToNumberLE(normed);
    assertRange(y, 0n, zip215 ? B256 : P);
    let y2 = modP(y * y), u = M(y2 - 1n), v = modP(d * y2 + 1n), { isValid, value: x } = uvRatio(u, v);
    isValid || err("bad point: y not sqrt");
    let isXOdd = (x & 1n) === 1n, isLastByteOdd = (lastByte & 128) !== 0;
    return !zip215 && x === 0n && isLastByteOdd && err("bad point: x==0, isLastByteOdd"), isLastByteOdd !== isXOdd && (x = M(-x)), new _Point(x, y, 1n, modP(x * y));
  }
  static fromHex(hex, zip215) {
    return _Point.fromBytes(hexToBytes(hex), zip215);
  }
  get x() {
    return this.toAffine().x;
  }
  get y() {
    return this.toAffine().y;
  }
  /** Checks if the point is valid and on-curve. */
  assertValidity() {
    let a = _a, d = _d, p = this;
    if (p.is0())
      return err("bad point: ZERO");
    let { X, Y, Z, T } = p, X2 = modP(X * X), Y2 = modP(Y * Y), Z2 = modP(Z * Z), Z4 = modP(Z2 * Z2), aX2 = modP(X2 * a), left = modP(Z2 * (aX2 + Y2)), right = M(Z4 + modP(d * modP(X2 * Y2)));
    if (left !== right)
      return err("bad point: equation left != right (1)");
    let XY = modP(X * Y), ZT = modP(Z * T);
    return XY !== ZT ? err("bad point: equation left != right (2)") : this;
  }
  /** Equality check: compare points P&Q. */
  equals(other) {
    let { X: X1, Y: Y1, Z: Z1 } = this, { X: X2, Y: Y2, Z: Z2 } = apoint(other), X1Z2 = modP(X1 * Z2), X2Z1 = modP(X2 * Z1), Y1Z2 = modP(Y1 * Z2), Y2Z1 = modP(Y2 * Z1);
    return X1Z2 === X2Z1 && Y1Z2 === Y2Z1;
  }
  is0() {
    return this.equals(I);
  }
  /** Flip point over y coordinate. */
  negate() {
    return new _Point(M(-this.X), this.Y, this.Z, M(-this.T));
  }
  /** Point doubling. Complete formula. Cost: `4M + 4S + 1*a + 6add + 1*2`. */
  double() {
    let { X: X1, Y: Y1, Z: Z1 } = this, a = _a, A = modP(X1 * X1), B = modP(Y1 * Y1), C2 = modP(2n * Z1 * Z1), D = modP(a * A), x1y1 = M(X1 + Y1), E = M(modP(x1y1 * x1y1) - A - B), G2 = M(D + B), F = M(G2 - C2), H = M(D - B), X3 = modP(E * F), Y3 = modP(G2 * H), T3 = modP(E * H), Z3 = modP(F * G2);
    return new _Point(X3, Y3, Z3, T3);
  }
  /** Point addition. Complete formula. Cost: `8M + 1*k + 8add + 1*2`. */
  add(other) {
    let { X: X1, Y: Y1, Z: Z1, T: T1 } = this, { X: X2, Y: Y2, Z: Z2, T: T2 } = apoint(other), a = _a, d = _d, A = modP(X1 * X2), B = modP(Y1 * Y2), C2 = modP(modP(T1 * d) * T2), D = modP(Z1 * Z2), E = M(modP(M(X1 + Y1) * M(X2 + Y2)) - A - B), F = M(D - C2), G2 = M(D + C2), H = M(B - modP(a * A)), X3 = modP(E * F), Y3 = modP(G2 * H), T3 = modP(E * H), Z3 = modP(F * G2);
    return new _Point(X3, Y3, Z3, T3);
  }
  subtract(other) {
    return this.add(apoint(other).negate());
  }
  /**
   * Point-by-scalar multiplication. Safe mode requires `1 <= n < CURVE.n`.
   * Unsafe mode additionally permits `n = 0` and returns the identity point for that case.
   * Uses {@link wNAF} for base point.
   * Uses fake point to mitigate side-channel leakage.
   * @param n - scalar by which point is multiplied
   * @param safe - safe mode guards against timing attacks; unsafe mode is faster
   */
  multiply(n2, safe = !0) {
    if (!safe && n2 === 0n || (assertRange(n2, 1n, N), !safe && this.is0()))
      return I;
    if (n2 === 1n)
      return this;
    if (this.equals(G))
      return wNAF(n2).p;
    let p = I, f = G;
    for (let d = this; n2 > 0n; d = d.double(), n2 >>= 1n)
      n2 & 1n ? p = p.add(d) : safe && (f = f.add(d));
    return p;
  }
  multiplyUnsafe(scalar) {
    return this.multiply(scalar, !1);
  }
  /** Convert point to 2d xy affine point. (X, Y, Z) ∋ (x=X/Z, y=Y/Z) */
  toAffine() {
    let { X, Y, Z } = this;
    if (this.equals(I))
      return { x: 0n, y: 1n };
    let iz = invert(Z, P);
    modP(Z * iz) !== 1n && err("invalid inverse");
    let x = modP(X * iz), y = modP(Y * iz);
    return { x, y };
  }
  toBytes() {
    let { x, y } = this.toAffine(), b = numTo32bLE(y);
    return b[31] |= x & 1n ? 128 : 0, b;
  }
  toHex() {
    return bytesToHex(this.toBytes());
  }
  clearCofactor() {
    return this.multiply(big(h), !1);
  }
  isSmallOrder() {
    return this.clearCofactor().is0();
  }
  isTorsionFree() {
    let p = this.multiply(N / 2n, !1).double();
    return N % 2n && (p = p.add(this)), p.is0();
  }
}, G = new Point(Gx, Gy, 1n, M(Gx * Gy)), I = new Point(0n, 1n, 1n, 0n);
Point.BASE = G;
Point.ZERO = I;
var numTo32bLE = (num) => hexToBytes(padh(assertRange(num, 0n, B256), 64)).reverse(), bytesToNumberLE = (b) => big("0x" + bytesToHex(u8fr(abytes(b)).reverse())), pow2 = (x, power) => {
  let r = x;
  for (; power-- > 0n; )
    r = modP(r * r);
  return r;
}, pow_2_252_3 = (x) => {
  let x2 = modP(x * x), b2 = modP(x2 * x), b4 = modP(pow2(b2, 2n) * b2), b5 = modP(pow2(b4, 1n) * x), b10 = modP(pow2(b5, 5n) * b5), b20 = modP(pow2(b10, 10n) * b10), b40 = modP(pow2(b20, 20n) * b20), b80 = modP(pow2(b40, 40n) * b40), b160 = modP(pow2(b80, 80n) * b80), b240 = modP(pow2(b160, 80n) * b80), b250 = modP(pow2(b240, 10n) * b10);
  return { pow_p_5_8: modP(pow2(b250, 2n) * x), b2 };
}, RM1 = 0x2b8324804fc1df0b2b4d00993dfbd7a72f431806ad2fe478c4ee1b274a0ea0b0n, uvRatio = (u, v) => {
  let v3 = modP(v * modP(v * v)), v7 = modP(modP(v3 * v3) * v), pow3 = pow_2_252_3(modP(u * v7)).pow_p_5_8, x = modP(u * modP(v3 * pow3)), vx2 = modP(v * modP(x * x)), root1 = x, root2 = modP(x * RM1), useRoot1 = vx2 === u, useRoot2 = vx2 === M(-u), noRoot = vx2 === M(-u * RM1);
  return useRoot1 && (x = root1), (useRoot2 || noRoot) && (x = root2), (M(x) & 1n) === 1n && (x = M(-x)), { isValid: useRoot1 || useRoot2, value: x };
}, modL_LE = (hash) => modN(bytesToNumberLE(hash));
var sha512s = (...m) => checkDigest(callHash("sha512")(concatBytes(...m))), hash2extK = (hashed) => {
  let copy = u8fr(hashed), head = copy.slice(0, 32);
  head[0] &= 248, head[31] &= 127, head[31] |= 64;
  let prefix = copy.slice(32, 64), scalar = modL_LE(head), point = G.multiply(scalar), pointBytes = point.toBytes();
  return { head, prefix, scalar, point, pointBytes };
};
var getExtendedPublicKey = (secretKey) => hash2extK(sha512s(abytes(secretKey, L)));
var getPublicKey = (priv) => getExtendedPublicKey(priv).pointBytes;
var hashes = {
  sha512Async: async (message) => {
    let s = subtle(), m = concatBytes(message);
    return u8n(await s.digest("SHA-512", m.buffer));
  },
  sha512: void 0
};
var W = 8, scalarBits = 256, pwindows = Math.ceil(scalarBits / W) + 1, pwindowSize = 2 ** (W - 1), precompute = () => {
  let points = [], p = G, b = p;
  for (let w = 0; w < pwindows; w++) {
    b = p, points.push(b);
    for (let i = 1; i < pwindowSize; i++)
      b = b.add(p), points.push(b);
    p = b.double();
  }
  return points;
}, Gpows, ctneg = (cnd, p) => {
  let n2 = p.negate();
  return cnd ? n2 : p;
}, wNAF = (n2) => {
  let comp = Gpows || (Gpows = precompute()), p = I, f = G, pow_2_w = 2 ** W, maxNum = pow_2_w, mask = big(pow_2_w - 1), shiftBy = big(W);
  for (let w = 0; w < pwindows; w++) {
    let wbits = Number(n2 & mask);
    n2 >>= shiftBy, wbits > pwindowSize && (wbits -= maxNum, n2 += 1n);
    let off = w * pwindowSize, offF = off, offP = off + Math.abs(wbits) - 1, isEven = w % 2 !== 0, isNeg = wbits < 0;
    wbits === 0 ? f = f.add(ctneg(isEven, comp[offF])) : p = p.add(ctneg(isNeg, comp[offP]));
  }
  return n2 !== 0n && err("invalid wnaf"), { p, f };
};

// node_modules/@noble/hashes/_u64.js
var U32_MASK64 = BigInt(4294967295), _32n = /* @__PURE__ */ BigInt(32);
function fromBig(n2, le = !1) {
  return le ? { h: Number(n2 & U32_MASK64), l: Number(n2 >> _32n & U32_MASK64) } : { h: Number(n2 >> _32n & U32_MASK64) | 0, l: Number(n2 & U32_MASK64) | 0 };
}
function split(lst, le = !1) {
  let len = lst.length, Ah = new Uint32Array(len), Al = new Uint32Array(len);
  for (let i = 0; i < len; i++) {
    let { h: h2, l } = fromBig(lst[i], le);
    [Ah[i], Al[i]] = [h2, l];
  }
  return [Ah, Al];
}
var fromNumH = (n2) => n2 / 2 ** 32 | 0, fromNumL = (n2) => n2 >>> 0;
function setU64FromNum(view, byteOffset, n2, isLE) {
  let h2 = fromNumH(n2), l = fromNumL(n2);
  view.setUint32(byteOffset, isLE ? l : h2, isLE), view.setUint32(byteOffset + 4, isLE ? h2 : l, isLE);
}
var shrSH = (h2, _l, s) => h2 >>> s, shrSL = (h2, l, s) => h2 << 32 - s | l >>> s, rotrSH = (h2, l, s) => h2 >>> s | l << 32 - s, rotrSL = (h2, l, s) => h2 << 32 - s | l >>> s, rotrBH = (h2, l, s) => h2 << 64 - s | l >>> s - 32, rotrBL = (h2, l, s) => h2 >>> s - 32 | l << 64 - s;
function add(Ah, Al, Bh, Bl) {
  let l = (Al >>> 0) + (Bl >>> 0);
  return { h: Ah + Bh + (l / 2 ** 32 | 0) | 0, l: l | 0 };
}
var add3L = (Al, Bl, Cl) => (Al >>> 0) + (Bl >>> 0) + (Cl >>> 0), add3H = (low, Ah, Bh, Ch) => Ah + Bh + Ch + (low / 2 ** 32 | 0) | 0, add4L = (Al, Bl, Cl, Dl) => (Al >>> 0) + (Bl >>> 0) + (Cl >>> 0) + (Dl >>> 0), add4H = (low, Ah, Bh, Ch, Dh) => Ah + Bh + Ch + Dh + (low / 2 ** 32 | 0) | 0, add5L = (Al, Bl, Cl, Dl, El) => (Al >>> 0) + (Bl >>> 0) + (Cl >>> 0) + (Dl >>> 0) + (El >>> 0), add5H = (low, Ah, Bh, Ch, Dh, Eh) => Ah + Bh + Ch + Dh + Eh + (low / 2 ** 32 | 0) | 0;

// node_modules/@noble/hashes/utils.js
function isBytes2(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array" && "BYTES_PER_ELEMENT" in a && a.BYTES_PER_ELEMENT === 1;
}
var atitle = (title) => title ? `"${title}" ` : "";
function anumber(n2, title = "") {
  if (typeof n2 != "number")
    throw new TypeError(atitle(title) + "expected number, got " + typeof n2);
  if (!Number.isSafeInteger(n2) || n2 < 0)
    throw new RangeError(atitle(title) + "expected integer >= 0, got " + n2);
  return n2;
}
function abytes2(value, length, title = "") {
  if (isBytes2(value) && (length === void 0 || value.length === length))
    return value;
  length !== void 0 && anumber(length, "length");
  let bytes = isBytes2(value), ofLen = length !== void 0 ? ` of length ${length}` : "", got = bytes ? `length=${value.length}` : `type=${typeof value}`, message = atitle(title) + "expected Uint8Array" + ofLen + ", got " + got;
  throw bytes ? new RangeError(message) : new TypeError(message);
}
var aobject = (value, label) => {
  if (value === null || typeof value != "object" || Array.isArray(value))
    throw new TypeError((label === "object" ? "" : `"${label}" `) + "expected object, got type=" + typeof value);
};
function aexists(instance, checkFinished = !0) {
  if (instance.destroyed)
    throw new Error("hash was destroyed");
  if (checkFinished && instance.finished)
    throw new Error("digest() was already called");
}
function aoutput(out, instance) {
  abytes2(out, void 0, "output");
  let min = instance.outputLen;
  if (!(out.length >= min))
    throw new RangeError('"output" expected length >= ' + min);
}
function clean(...arrays) {
  for (let i = 0; i < arrays.length; i++)
    arrays[i].fill(0);
}
function createView(arr) {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}
function rotr(word, shift) {
  return word << 32 - shift | word >>> shift;
}
var hasHexBuiltin = /* @ts-ignore */ typeof Uint8Array.from([]).toHex == "function" && typeof Uint8Array.fromHex == "function", hexes = /* @__PURE__ */ Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
function bytesToHex2(bytes) {
  if (abytes2(bytes), hasHexBuiltin)
    return bytes.toHex();
  let hex = "";
  for (let i = 0; i < bytes.length; i++)
    hex += hexes[bytes[i]];
  return hex;
}
function asciiToBase16(ch) {
  return ch >= 48 && ch <= 57 ? ch - 48 : ch >= 65 && ch <= 70 ? ch - 55 : ch >= 97 && ch <= 102 ? ch - 87 : void 0;
}
function hexToBytes2(hex) {
  if (typeof hex != "string")
    throw new TypeError("hex string expected, got " + typeof hex);
  if (hasHexBuiltin)
    try {
      return Uint8Array.fromHex(hex);
    } catch (error) {
      throw error instanceof SyntaxError ? new RangeError(error.message) : error;
    }
  let hl = hex.length, al = hl / 2;
  if (hl % 2)
    throw new RangeError("hex string expected, got unpadded hex of length " + hl);
  let array = new Uint8Array(al);
  for (let ai = 0, hi = 0; ai < al; ai++, hi += 2) {
    let n1 = asciiToBase16(hex.charCodeAt(hi)), n2 = asciiToBase16(hex.charCodeAt(hi + 1));
    if (n1 === void 0 || n2 === void 0) {
      let char = hex[hi] + hex[hi + 1];
      throw new RangeError('hex string expected, got non-hex character "' + char + '" at index ' + hi);
    }
    array[ai] = n1 * 16 + n2;
  }
  return array;
}
function concatBytes2(...arrays) {
  let sum = 0;
  for (let i = 0; i < arrays.length; i++) {
    let a = arrays[i];
    abytes2(a), sum += a.length;
  }
  let res = new Uint8Array(sum);
  for (let i = 0, pad4 = 0; i < arrays.length; i++) {
    let a = arrays[i];
    res.set(a, pad4), pad4 += a.length;
  }
  return res;
}
function checkOpts(defaults, opts, title = "opts") {
  return aobject(defaults, "defaults"), opts !== void 0 && aobject(opts, title), Object.assign(defaults, opts);
}
function createHasher(hashCons, info = {}) {
  if (typeof hashCons != "function")
    throw new TypeError('"hashCons" expected function, got type=' + typeof hashCons);
  info = checkOpts({}, info, "info");
  let hashC = (msg, opts) => hashCons(opts).update(msg).digest(), tmp = hashCons(void 0);
  return hashC.outputLen = tmp.outputLen, hashC.blockLen = tmp.blockLen, hashC.canXOF = tmp.canXOF, hashC.create = (opts) => hashCons(opts), Object.assign(hashC, info), Object.freeze(hashC);
}
function randomBytes(bytesLength = 32) {
  anumber(bytesLength, "bytesLength");
  let cr2 = typeof globalThis == "object" ? globalThis.crypto : null;
  if (typeof cr2?.getRandomValues != "function")
    throw new Error("crypto.getRandomValues must be defined");
  if (bytesLength > 65536)
    throw new RangeError(`"bytesLength" expected <= 65536, got ${bytesLength}`);
  return cr2.getRandomValues(new Uint8Array(bytesLength));
}
var oidNist = (suffix) => ({
  // Current NIST hashAlgs suffixes used here fit in one DER subidentifier octet.
  // Larger suffix values would need base-128 OID encoding and a different length byte.
  oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, suffix])
});

// node_modules/@noble/hashes/_md.js
function Chi(a, b, c) {
  return a & b ^ ~a & c;
}
function Maj(a, b, c) {
  return a & b ^ a & c ^ b & c;
}
var HashMD = class {
  blockLen;
  outputLen;
  canXOF = !1;
  padOffset;
  isLE;
  // For partial updates less than block size
  buffer;
  view;
  finished = !1;
  length = 0;
  pos = 0;
  destroyed = !1;
  constructor(blockLen, outputLen, padOffset, isLE) {
    this.blockLen = blockLen, this.outputLen = outputLen, this.padOffset = padOffset, this.isLE = isLE, this.buffer = new Uint8Array(blockLen), this.view = createView(this.buffer);
  }
  update(data) {
    aexists(this), abytes2(data);
    let { view, buffer, blockLen } = this, len = data.length, processed = !1;
    for (let pos = 0; pos < len; ) {
      let take = Math.min(blockLen - this.pos, len - pos);
      if (take === blockLen) {
        let dataView = createView(data);
        for (; blockLen <= len - pos; pos += blockLen)
          this.process(dataView, pos);
        processed = !0;
        continue;
      }
      buffer.set(pos === 0 && take === len ? data : data.subarray(pos, pos + take), this.pos), this.pos += take, pos += take, this.pos === blockLen && (this.process(view, 0), this.pos = 0, processed = !0);
    }
    return this.length += data.length, processed && this.roundClean(), this;
  }
  digestInto(out) {
    aexists(this), aoutput(out, this), this.finished = !0;
    let { buffer, view, blockLen, isLE } = this, { pos } = this;
    buffer[pos++] = 128, buffer.fill(0, pos), this.padOffset > blockLen - pos && (this.process(view, 0), buffer.fill(0)), setU64FromNum(view, blockLen - 8, this.length * 8, isLE), this.process(view, 0), this.roundClean();
    let oview = out === buffer ? view : createView(out), len = this.outputLen, outLen = len / 4, state = this.get();
    if (len % 4 || outLen > state.length)
      throw new Error("invalid outputLen");
    for (let i = 0; i < outLen; i++)
      oview.setUint32(4 * i, state[i], isLE);
  }
  digest() {
    let { buffer, outputLen } = this;
    this.digestInto(buffer);
    let res = buffer.slice(0, outputLen);
    return this.destroy(), res;
  }
  _cloneIntoMeta(to) {
    let { buffer, length, finished, destroyed, pos } = this;
    return to.destroyed = destroyed, to.finished = finished, to.length = length, to.pos = pos, pos && to.buffer.set(buffer), to;
  }
  clone() {
    return this._cloneInto();
  }
}, SHA256_IV = /* @__PURE__ */ Uint32Array.from([
  1779033703,
  3144134277,
  1013904242,
  2773480762,
  1359893119,
  2600822924,
  528734635,
  1541459225
]);
var SHA512_IV = /* @__PURE__ */ Uint32Array.from([
  1779033703,
  4089235720,
  3144134277,
  2227873595,
  1013904242,
  4271175723,
  2773480762,
  1595750129,
  1359893119,
  2917565137,
  2600822924,
  725511199,
  528734635,
  4215389547,
  1541459225,
  327033209
]);

// node_modules/@noble/hashes/sha2.js
var SHA256_K = /* @__PURE__ */ Uint32Array.from([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]), SHA256_W = /* @__PURE__ */ new Uint32Array(64), SHA2_32B = class extends HashMD {
  // We cannot use array here since array allows indexing by variable
  // which means optimizer/compiler cannot use registers.
  // Numeric initializers matter: starting the fields as `undefined` changes
  // V8's field representation and makes sha256 3x slower (measured).
  A = 0;
  B = 0;
  C = 0;
  D = 0;
  E = 0;
  F = 0;
  G = 0;
  H = 0;
  constructor(outputLen, IV) {
    super(64, outputLen, 8, !1), this.A = IV[0] | 0, this.B = IV[1] | 0, this.C = IV[2] | 0, this.D = IV[3] | 0, this.E = IV[4] | 0, this.F = IV[5] | 0, this.G = IV[6] | 0, this.H = IV[7] | 0;
  }
  get() {
    let { A, B, C: C2, D, E, F, G: G2, H } = this;
    return [A, B, C2, D, E, F, G2, H];
  }
  // prettier-ignore
  set(A, B, C2, D, E, F, G2, H) {
    this.A = A | 0, this.B = B | 0, this.C = C2 | 0, this.D = D | 0, this.E = E | 0, this.F = F | 0, this.G = G2 | 0, this.H = H | 0;
  }
  _cloneInto(to) {
    return (to ||= new this.constructor()).set(...this.get()), this._cloneIntoMeta(to);
  }
  process(view, offset) {
    for (let i = 0; i < 16; i++, offset += 4)
      SHA256_W[i] = view.getUint32(offset, !1);
    for (let i = 16; i < 64; i++) {
      let W15 = SHA256_W[i - 15], W2 = SHA256_W[i - 2], s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3, s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
      SHA256_W[i] = s1 + SHA256_W[i - 7] + s0 + SHA256_W[i - 16] | 0;
    }
    let { A, B, C: C2, D, E, F, G: G2, H } = this;
    for (let i = 0; i < 64; i++) {
      let sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25), T1 = H + sigma1 + Chi(E, F, G2) + SHA256_K[i] + SHA256_W[i] | 0, T2 = (rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22)) + Maj(A, B, C2) | 0;
      H = G2, G2 = F, F = E, E = D + T1 | 0, D = C2, C2 = B, B = A, A = T1 + T2 | 0;
    }
    A = A + this.A | 0, B = B + this.B | 0, C2 = C2 + this.C | 0, D = D + this.D | 0, E = E + this.E | 0, F = F + this.F | 0, G2 = G2 + this.G | 0, H = H + this.H | 0, this.set(A, B, C2, D, E, F, G2, H);
  }
  roundClean() {
    clean(SHA256_W);
  }
  destroy() {
    this.destroyed = !0, this.set(0, 0, 0, 0, 0, 0, 0, 0), clean(this.buffer);
  }
}, _SHA256 = class extends SHA2_32B {
  constructor() {
    super(32, SHA256_IV);
  }
};
var K512 = split([
  "0x428a2f98d728ae22",
  "0x7137449123ef65cd",
  "0xb5c0fbcfec4d3b2f",
  "0xe9b5dba58189dbbc",
  "0x3956c25bf348b538",
  "0x59f111f1b605d019",
  "0x923f82a4af194f9b",
  "0xab1c5ed5da6d8118",
  "0xd807aa98a3030242",
  "0x12835b0145706fbe",
  "0x243185be4ee4b28c",
  "0x550c7dc3d5ffb4e2",
  "0x72be5d74f27b896f",
  "0x80deb1fe3b1696b1",
  "0x9bdc06a725c71235",
  "0xc19bf174cf692694",
  "0xe49b69c19ef14ad2",
  "0xefbe4786384f25e3",
  "0x0fc19dc68b8cd5b5",
  "0x240ca1cc77ac9c65",
  "0x2de92c6f592b0275",
  "0x4a7484aa6ea6e483",
  "0x5cb0a9dcbd41fbd4",
  "0x76f988da831153b5",
  "0x983e5152ee66dfab",
  "0xa831c66d2db43210",
  "0xb00327c898fb213f",
  "0xbf597fc7beef0ee4",
  "0xc6e00bf33da88fc2",
  "0xd5a79147930aa725",
  "0x06ca6351e003826f",
  "0x142929670a0e6e70",
  "0x27b70a8546d22ffc",
  "0x2e1b21385c26c926",
  "0x4d2c6dfc5ac42aed",
  "0x53380d139d95b3df",
  "0x650a73548baf63de",
  "0x766a0abb3c77b2a8",
  "0x81c2c92e47edaee6",
  "0x92722c851482353b",
  "0xa2bfe8a14cf10364",
  "0xa81a664bbc423001",
  "0xc24b8b70d0f89791",
  "0xc76c51a30654be30",
  "0xd192e819d6ef5218",
  "0xd69906245565a910",
  "0xf40e35855771202a",
  "0x106aa07032bbd1b8",
  "0x19a4c116b8d2d0c8",
  "0x1e376c085141ab53",
  "0x2748774cdf8eeb99",
  "0x34b0bcb5e19b48a8",
  "0x391c0cb3c5c95a63",
  "0x4ed8aa4ae3418acb",
  "0x5b9cca4f7763e373",
  "0x682e6ff3d6b2b8a3",
  "0x748f82ee5defb2fc",
  "0x78a5636f43172f60",
  "0x84c87814a1f0ab72",
  "0x8cc702081a6439ec",
  "0x90befffa23631e28",
  "0xa4506cebde82bde9",
  "0xbef9a3f7b2c67915",
  "0xc67178f2e372532b",
  "0xca273eceea26619c",
  "0xd186b8c721c0c207",
  "0xeada7dd6cde0eb1e",
  "0xf57d4f7fee6ed178",
  "0x06f067aa72176fba",
  "0x0a637dc5a2c898a6",
  "0x113f9804bef90dae",
  "0x1b710b35131c471b",
  "0x28db77f523047d84",
  "0x32caab7b40c72493",
  "0x3c9ebe0a15c9bebc",
  "0x431d67c49c100d4c",
  "0x4cc5d4becb3e42b6",
  "0x597f299cfc657e2a",
  "0x5fcb6fab3ad6faec",
  "0x6c44198c4a475817"
].map((n2) => BigInt(n2))), SHA512_Kh = K512[0], SHA512_Kl = K512[1], SHA512_W_H = /* @__PURE__ */ new Uint32Array(80), SHA512_W_L = /* @__PURE__ */ new Uint32Array(80), SHA2_64B = class extends HashMD {
  // We cannot use array here since array allows indexing by variable
  // which means optimizer/compiler cannot use registers.
  // h -- high 32 bits, l -- low 32 bits
  // Numeric initializers matter: starting the fields as `undefined` changes
  // V8's field representation and slows hashing down (measured on sha256).
  Ah = 0;
  Al = 0;
  Bh = 0;
  Bl = 0;
  Ch = 0;
  Cl = 0;
  Dh = 0;
  Dl = 0;
  Eh = 0;
  El = 0;
  Fh = 0;
  Fl = 0;
  Gh = 0;
  Gl = 0;
  Hh = 0;
  Hl = 0;
  constructor(outputLen, IV) {
    super(128, outputLen, 16, !1), this.Ah = IV[0] | 0, this.Al = IV[1] | 0, this.Bh = IV[2] | 0, this.Bl = IV[3] | 0, this.Ch = IV[4] | 0, this.Cl = IV[5] | 0, this.Dh = IV[6] | 0, this.Dl = IV[7] | 0, this.Eh = IV[8] | 0, this.El = IV[9] | 0, this.Fh = IV[10] | 0, this.Fl = IV[11] | 0, this.Gh = IV[12] | 0, this.Gl = IV[13] | 0, this.Hh = IV[14] | 0, this.Hl = IV[15] | 0;
  }
  // prettier-ignore
  get() {
    let { Ah, Al, Bh, Bl, Ch, Cl, Dh, Dl, Eh, El, Fh, Fl, Gh, Gl, Hh, Hl } = this;
    return [Ah, Al, Bh, Bl, Ch, Cl, Dh, Dl, Eh, El, Fh, Fl, Gh, Gl, Hh, Hl];
  }
  // prettier-ignore
  set(Ah, Al, Bh, Bl, Ch, Cl, Dh, Dl, Eh, El, Fh, Fl, Gh, Gl, Hh, Hl) {
    this.Ah = Ah | 0, this.Al = Al | 0, this.Bh = Bh | 0, this.Bl = Bl | 0, this.Ch = Ch | 0, this.Cl = Cl | 0, this.Dh = Dh | 0, this.Dl = Dl | 0, this.Eh = Eh | 0, this.El = El | 0, this.Fh = Fh | 0, this.Fl = Fl | 0, this.Gh = Gh | 0, this.Gl = Gl | 0, this.Hh = Hh | 0, this.Hl = Hl | 0;
  }
  _cloneInto(to) {
    return (to ||= new this.constructor()).set(...this.get()), this._cloneIntoMeta(to);
  }
  process(view, offset) {
    for (let i = 0; i < 16; i++, offset += 4)
      SHA512_W_H[i] = view.getUint32(offset), SHA512_W_L[i] = view.getUint32(offset += 4);
    for (let i = 16; i < 80; i++) {
      let W15h = SHA512_W_H[i - 15] | 0, W15l = SHA512_W_L[i - 15] | 0, s0h = rotrSH(W15h, W15l, 1) ^ rotrSH(W15h, W15l, 8) ^ shrSH(W15h, W15l, 7), s0l = rotrSL(W15h, W15l, 1) ^ rotrSL(W15h, W15l, 8) ^ shrSL(W15h, W15l, 7), W2h = SHA512_W_H[i - 2] | 0, W2l = SHA512_W_L[i - 2] | 0, s1h = rotrSH(W2h, W2l, 19) ^ rotrBH(W2h, W2l, 61) ^ shrSH(W2h, W2l, 6), s1l = rotrSL(W2h, W2l, 19) ^ rotrBL(W2h, W2l, 61) ^ shrSL(W2h, W2l, 6), SUMl = add4L(s0l, s1l, SHA512_W_L[i - 7], SHA512_W_L[i - 16]), SUMh = add4H(SUMl, s0h, s1h, SHA512_W_H[i - 7], SHA512_W_H[i - 16]);
      SHA512_W_H[i] = SUMh | 0, SHA512_W_L[i] = SUMl | 0;
    }
    let { Ah, Al, Bh, Bl, Ch, Cl, Dh, Dl, Eh, El, Fh, Fl, Gh, Gl, Hh, Hl } = this;
    for (let i = 0; i < 80; i++) {
      let sigma1h = rotrSH(Eh, El, 14) ^ rotrSH(Eh, El, 18) ^ rotrBH(Eh, El, 41), sigma1l = rotrSL(Eh, El, 14) ^ rotrSL(Eh, El, 18) ^ rotrBL(Eh, El, 41), CHIh = Eh & Fh ^ ~Eh & Gh, CHIl = El & Fl ^ ~El & Gl, T1ll = add5L(Hl, sigma1l, CHIl, SHA512_Kl[i], SHA512_W_L[i]), T1h = add5H(T1ll, Hh, sigma1h, CHIh, SHA512_Kh[i], SHA512_W_H[i]), T1l = T1ll | 0, sigma0h = rotrSH(Ah, Al, 28) ^ rotrBH(Ah, Al, 34) ^ rotrBH(Ah, Al, 39), sigma0l = rotrSL(Ah, Al, 28) ^ rotrBL(Ah, Al, 34) ^ rotrBL(Ah, Al, 39), MAJh = Ah & Bh ^ Ah & Ch ^ Bh & Ch, MAJl = Al & Bl ^ Al & Cl ^ Bl & Cl;
      Hh = Gh | 0, Hl = Gl | 0, Gh = Fh | 0, Gl = Fl | 0, Fh = Eh | 0, Fl = El | 0, { h: Eh, l: El } = add(Dh | 0, Dl | 0, T1h | 0, T1l | 0), Dh = Ch | 0, Dl = Cl | 0, Ch = Bh | 0, Cl = Bl | 0, Bh = Ah | 0, Bl = Al | 0;
      let All = add3L(T1l, sigma0l, MAJl);
      Ah = add3H(All, T1h, sigma0h, MAJh), Al = All | 0;
    }
    ({ h: Ah, l: Al } = add(this.Ah | 0, this.Al | 0, Ah | 0, Al | 0)), { h: Bh, l: Bl } = add(this.Bh | 0, this.Bl | 0, Bh | 0, Bl | 0), { h: Ch, l: Cl } = add(this.Ch | 0, this.Cl | 0, Ch | 0, Cl | 0), { h: Dh, l: Dl } = add(this.Dh | 0, this.Dl | 0, Dh | 0, Dl | 0), { h: Eh, l: El } = add(this.Eh | 0, this.El | 0, Eh | 0, El | 0), { h: Fh, l: Fl } = add(this.Fh | 0, this.Fl | 0, Fh | 0, Fl | 0), { h: Gh, l: Gl } = add(this.Gh | 0, this.Gl | 0, Gh | 0, Gl | 0), { h: Hh, l: Hl } = add(this.Hh | 0, this.Hl | 0, Hh | 0, Hl | 0), this.set(Ah, Al, Bh, Bl, Ch, Cl, Dh, Dl, Eh, El, Fh, Fl, Gh, Gl, Hh, Hl);
  }
  roundClean() {
    clean(SHA512_W_H, SHA512_W_L);
  }
  destroy() {
    this.destroyed = !0, clean(this.buffer), this.set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  }
}, _SHA512 = class extends SHA2_64B {
  constructor() {
    super(64, SHA512_IV);
  }
};
var sha256 = /* @__PURE__ */ createHasher(
  () => new _SHA256(),
  /* @__PURE__ */ oidNist(1)
);
var sha512 = /* @__PURE__ */ createHasher(
  () => new _SHA512(),
  /* @__PURE__ */ oidNist(3)
);

// src/security/identity.ts
function concat(...arrs) {
  let total = arrs.reduce((n2, a) => n2 + a.length, 0), out = new Uint8Array(total), off = 0;
  for (let a of arrs)
    out.set(a, off), off += a.length;
  return out;
}
function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function deriveDeviceId(publicKey) {
  return "d-" + toHex(sha256(publicKey));
}
hashes.sha512 = sha512;
function generateIdentity() {
  let privateKey = randomBytes2(32), publicKey = getPublicKey(privateKey);
  return { deviceId: deriveDeviceId(publicKey), publicKey, privateKey };
}
function identityFromPrivateKey(privateKey) {
  let publicKey = getPublicKey(privateKey);
  return { deviceId: deriveDeviceId(publicKey), publicKey, privateKey };
}

// src/network/noise_transport.ts
import { createRequire } from "node:module";

// node_modules/@noble/curves/utils.js
function aarray(item, title, inner = () => {
}) {
  if (!Array.isArray(item))
    throw new TypeError(`"${title}" expected array, got type=${typeof item}`);
  for (let i = 0; i < item.length; i++)
    inner(item[i], `${title}[${i}]`);
  return item;
}
var abytes3 = (value, length, title) => abytes2(value, length, title), anumber2 = anumber;
function aobject2(value, title = "object") {
  if (value === null || typeof value != "object" || Array.isArray(value))
    throw new TypeError(title === "object" ? "expected valid options object" : `"${title}" expected object, got type=${typeof value}`);
  return value;
}
function afunction(value, title) {
  if (typeof value != "function")
    throw new TypeError(`"${title}" is invalid: expected function, got ${typeof value}`);
  return value;
}
var bytesToHex3 = bytesToHex2, concatBytes3 = (...arrays) => concatBytes2(...arrays), hexToBytes3 = (hex) => hexToBytes2(hex), isBytes3 = isBytes2, randomBytes3 = (bytesLength) => randomBytes(bytesLength), _0n = /* @__PURE__ */ BigInt(0), _1n = /* @__PURE__ */ BigInt(1), atitle2 = (title) => title ? `"${title}" ` : "";
function abool(value, title = "") {
  if (typeof value != "boolean")
    throw new TypeError(atitle2(title) + "expected boolean, got type=" + typeof value);
  return value;
}
function abignumber(n2) {
  if (typeof n2 == "bigint") {
    if (!isPosBig(n2))
      throw new RangeError("positive bigint expected, got " + n2);
  } else
    anumber2(n2);
  return n2;
}
function asafenumber(value, title = "") {
  if (typeof value != "number") {
    let prefix = title && `"${title}" `;
    throw new TypeError(prefix + "expected number, got type=" + typeof value);
  }
  if (!Number.isSafeInteger(value)) {
    let prefix = title && `"${title}" `;
    throw new RangeError(prefix + "expected safe integer, got " + value);
  }
}
function hexToNumber(hex) {
  if (typeof hex != "string")
    throw new TypeError("hex string expected, got " + typeof hex);
  return hex === "" ? _0n : BigInt("0x" + hex);
}
function bytesToNumberBE(bytes) {
  return hexToNumber(bytesToHex2(bytes));
}
function bytesToNumberLE2(bytes) {
  return hexToNumber(bytesToHex2(copyBytes(abytes2(bytes)).reverse()));
}
function numberToBytesBE(n2, len) {
  if (anumber(len), len === 0)
    throw new Error("zero output length is invalid");
  n2 = abignumber(n2);
  let expectedLen = len * 2, hex = n2.toString(16);
  if (hex.length > expectedLen)
    throw new RangeError("number is too large");
  return hexToBytes2(hex.padStart(expectedLen, "0"));
}
function numberToBytesLE(n2, len) {
  return numberToBytesBE(n2, len).reverse();
}
function copyBytes(bytes) {
  return Uint8Array.from(abytes3(bytes));
}
function isPosBig(n2) {
  return typeof n2 == "bigint" && _0n <= n2;
}
function inRange(n2, min, max) {
  return isPosBig(n2) && isPosBig(min) && isPosBig(max) && min <= n2 && n2 < max;
}
function aInRange(title, n2, min, max) {
  if (!inRange(n2, min, max))
    throw new RangeError("expected valid " + title + ": " + min + " <= n < " + max + ", got " + n2);
}
function bitLen(n2) {
  if (n2 < _0n)
    throw new Error("expected non-negative bigint, got " + n2);
  return n2 === _0n ? 0 : n2.toString(2).length;
}
var bitMask = (n2) => (asafenumber(n2, "n"), (_1n << BigInt(n2)) - _1n);
function validateObject(object, fields = {}, optFields = {}, title = "object") {
  aobject2(object, title), aobject2(fields, "fields"), aobject2(optFields, "optFields");
  function checkField(fieldName, expectedType, isOpt) {
    let label = title === "object" ? `param "${String(fieldName)}"` : `"${title}.${String(fieldName)}"`, val = object[fieldName];
    if (!Object.hasOwn(object, fieldName) && (isOpt ? val !== void 0 : expectedType !== "function"))
      throw new TypeError(`${label} is invalid: expected own property`);
    if (isOpt && val === void 0)
      return;
    let current = typeof val;
    if (current !== expectedType || val === null)
      throw new TypeError(`${label} is invalid: expected ${expectedType}, got ${current}`);
  }
  let iter = (f, isOpt) => Object.entries(f).forEach(([k, v]) => checkField(k, v, isOpt));
  iter(fields, !1), iter(optFields, !0);
}

// node_modules/@noble/curves/abstract/modular.js
var _0n2 = /* @__PURE__ */ BigInt(0), _1n2 = /* @__PURE__ */ BigInt(1), _2n = /* @__PURE__ */ BigInt(2), _3n = /* @__PURE__ */ BigInt(3), _4n = /* @__PURE__ */ BigInt(4), _5n = /* @__PURE__ */ BigInt(5), _7n = /* @__PURE__ */ BigInt(7), _8n = /* @__PURE__ */ BigInt(8), _9n = /* @__PURE__ */ BigInt(9), _15n = /* @__PURE__ */ BigInt(15), _16n = /* @__PURE__ */ BigInt(16), POW_WINDOWED_MIN = /* @__PURE__ */ BigInt("0x10000000000000000");
function mod(a, b) {
  if (b <= _0n2)
    throw new Error("mod: expected positive modulus, got " + b);
  let result = a % b;
  return result >= _0n2 ? result : b + result;
}
function pow(num, power, modulo) {
  if (modulo <= _1n2)
    throw new Error("pow: expected modulus > 1, got " + modulo);
  if (typeof power != "bigint")
    throw new TypeError("invalid exponent: expected bigint, got " + typeof power);
  if (power < _0n2)
    throw new Error("invalid exponent, negatives unsupported");
  if (power === _0n2)
    return _1n2;
  if (power === _1n2)
    return num;
  let d = num % modulo;
  if (d < _0n2 && (d += modulo), power < POW_WINDOWED_MIN) {
    let p3 = _1n2;
    for (; power > _0n2; )
      power & _1n2 && (p3 = p3 * d % modulo), d = d * d % modulo, power >>= _1n2;
    return p3;
  }
  let digits = [];
  for (; power > _0n2; )
    digits.push(Number(power & _15n)), power >>= _4n;
  let table = new Array(16);
  table[0] = _1n2, table[1] = d;
  for (let i = 2; i < 16; i++)
    table[i] = table[i - 1] * d % modulo;
  let p = table[digits[digits.length - 1]];
  for (let w = digits.length - 2; w >= 0; w--) {
    p = p * p % modulo, p = p * p % modulo, p = p * p % modulo, p = p * p % modulo;
    let digit = digits[w];
    digit !== 0 && (p = p * table[digit] % modulo);
  }
  return p;
}
function pow22(x, power, modulo) {
  if (modulo <= _1n2)
    throw new Error("pow2: expected modulus > 1, got " + modulo);
  if (power < _0n2)
    throw new Error("pow2: expected non-negative exponent, got " + power);
  let res = x;
  for (; power-- > _0n2; )
    res *= res, res %= modulo;
  return res;
}
function invert2(number, modulo) {
  if (number === _0n2)
    throw new Error("invert: expected non-zero number");
  if (modulo <= _1n2)
    throw new Error("invert: expected modulus > 1, got " + modulo);
  let a = mod(number, modulo), b = modulo, x = _0n2, u = _1n2;
  for (; a !== _0n2; ) {
    let q = b / a, r = b - a * q, m = x - u * q;
    b = a, a = r, x = u, u = m;
  }
  if (b !== _1n2)
    throw new Error("invert: does not exist");
  return mod(x, modulo);
}
function assertIsSquare(Fp2, root, n2) {
  let F = Fp2;
  if (!F.eql(F.sqr(root), n2))
    throw new Error("Cannot find square root");
}
function aoddModulus(order, fnName) {
  if ((order & _1n2) === _0n2)
    throw new Error(fnName + ": expected odd modulus, got " + order);
}
function sqrt3mod4(Fp2, n2) {
  let F = Fp2, p1div4 = (F.ORDER + _1n2) / _4n, root = F.pow(n2, p1div4);
  return assertIsSquare(F, root, n2), root;
}
function sqrt5mod8(Fp2, n2) {
  let F = Fp2, p5div8 = (F.ORDER - _5n) / _8n, n22 = F.mul(n2, _2n), v = F.pow(n22, p5div8), nv = F.mul(n2, v), i = F.mul(F.mul(nv, _2n), v), root = F.mul(nv, F.sub(i, F.ONE));
  return assertIsSquare(F, root, n2), root;
}
function sqrt9mod16(P2) {
  let Fp_ = Field(P2), tn = tonelliShanks(P2), c1 = tn(Fp_, Fp_.neg(Fp_.ONE)), c2 = tn(Fp_, c1), c3 = tn(Fp_, Fp_.neg(c1)), c4 = (P2 + _7n) / _16n;
  return ((Fp2, n2) => {
    let F = Fp2, tv1 = F.pow(n2, c4), tv2 = F.mul(tv1, c1), tv3 = F.mul(tv1, c2), tv4 = F.mul(tv1, c3), e1 = F.eql(F.sqr(tv2), n2), e2 = F.eql(F.sqr(tv3), n2);
    tv1 = F.cmov(tv1, tv2, e1), tv2 = F.cmov(tv4, tv3, e2);
    let e3 = F.eql(F.sqr(tv2), n2), root = F.cmov(tv1, tv2, e3);
    return assertIsSquare(F, root, n2), root;
  });
}
function tonelliShanks(P2) {
  if (P2 < _3n)
    throw new Error("sqrt is not defined for small field");
  aoddModulus(P2, "tonelliShanks");
  let Q = P2 - _1n2, S = 0;
  for (; Q % _2n === _0n2; )
    Q /= _2n, S++;
  let Z = _2n, _Fp = Field(P2);
  for (; FpLegendre(_Fp, Z) === 1; )
    if (Z++ > 1e3)
      throw new Error("Cannot find square root: probably non-prime P");
  if (S === 1)
    return sqrt3mod4;
  let cc = _Fp.pow(Z, Q), Q1div2 = (Q + _1n2) / _2n;
  return function(Fp2, n2) {
    let F = Fp2;
    if (F.is0(n2))
      return n2;
    if (FpLegendre(F, n2) !== 1)
      throw new Error("Cannot find square root");
    let M2 = S, c = F.mul(F.ONE, cc), t = F.pow(n2, Q), R = F.pow(n2, Q1div2);
    for (; !F.eql(t, F.ONE); ) {
      if (F.is0(t))
        throw new Error("Cannot find square root: probably non-prime P");
      let i = 1, t_tmp = F.sqr(t);
      for (; !F.eql(t_tmp, F.ONE); )
        if (i++, t_tmp = F.sqr(t_tmp), i === M2)
          throw new Error("Cannot find square root");
      let exponent = _1n2 << BigInt(M2 - i - 1), b = F.pow(c, exponent);
      M2 = i, c = F.sqr(b), t = F.mul(t, c), R = F.mul(R, b);
    }
    return R;
  };
}
function FpSqrt(P2) {
  return aoddModulus(P2, "Fp.sqrt"), P2 % _4n === _3n ? sqrt3mod4 : P2 % _8n === _5n ? sqrt5mod8 : P2 % _16n === _9n ? sqrt9mod16(P2) : tonelliShanks(P2);
}
var isNegativeLE = (num, modulo) => (mod(num, modulo) & _1n2) === _1n2, FIELD_FIELDS = [
  "create",
  "isValid",
  "is0",
  "neg",
  "inv",
  "sqrt",
  "sqr",
  "eql",
  "add",
  "sub",
  "mul",
  "pow",
  "div",
  "addN",
  "subN",
  "mulN",
  "sqrN"
];
function validateField(field) {
  if (aobject2(field, "field"), typeof field.ORDER != "bigint")
    throw new TypeError('param "ORDER" is invalid: expected bigint, got ' + typeof field.ORDER);
  asafenumber(field.BYTES, "BYTES"), asafenumber(field.BITS, "BITS");
  for (let name of FIELD_FIELDS)
    afunction(field[name], "field." + name);
  if (field.BYTES < 1 || field.BITS < 1)
    throw new Error("invalid field: expected BYTES/BITS > 0");
  if (field.ORDER <= _1n2)
    throw new Error("invalid field: expected ORDER > 1, got " + field.ORDER);
  return field;
}
function FpInvertBatch(Fp2, nums, passZero = !1) {
  validateField(Fp2), aarray(nums, "nums"), abool(passZero, "passZero");
  let F = Fp2, inverted = new Array(nums.length).fill(passZero ? F.ZERO : void 0), multipliedAcc = nums.reduce((acc, num, i) => F.is0(num) ? acc : (inverted[i] = acc, F.mul(acc, num)), F.ONE), invertedAcc = F.inv(multipliedAcc);
  return nums.reduceRight((acc, num, i) => F.is0(num) ? acc : (inverted[i] = F.mul(acc, inverted[i]), F.mul(acc, num)), invertedAcc), inverted;
}
function FpLegendre(Fp2, n2) {
  validateField(Fp2);
  let F = Fp2;
  aoddModulus(F.ORDER, "FpLegendre");
  let p1mod2 = (F.ORDER - _1n2) / _2n, powered = F.pow(n2, p1mod2), yes = F.eql(powered, F.ONE), zero = F.eql(powered, F.ZERO), no = F.eql(powered, F.neg(F.ONE));
  if (!yes && !zero && !no)
    throw new Error("invalid Legendre symbol result");
  return yes ? 1 : zero ? 0 : -1;
}
function nLength(n2, nBitLength) {
  if (nBitLength !== void 0 && anumber2(nBitLength), n2 <= _0n2)
    throw new Error("invalid n length: expected positive n, got " + n2);
  if (nBitLength !== void 0 && nBitLength < 1)
    throw new Error("invalid n length: expected positive bit length, got " + nBitLength);
  let bits = bitLen(n2);
  if (nBitLength !== void 0 && nBitLength < bits)
    throw new Error(`invalid n length: expected nBitLength (${nBitLength}) >= bitLen(n) (${bits})`);
  let _nBitLength = nBitLength !== void 0 ? nBitLength : bits, nByteLength = Math.ceil(_nBitLength / 8);
  return { nBitLength: _nBitLength, nByteLength };
}
var FIELD_SQRT = /* @__PURE__ */ new WeakMap(), _Field = class {
  ORDER;
  BITS;
  BYTES;
  isLE;
  ZERO = _0n2;
  ONE = _1n2;
  _lengths;
  _mod;
  constructor(ORDER, opts = {}) {
    if (ORDER <= _1n2)
      throw new Error("invalid field: expected ORDER > 1, got " + ORDER);
    let _nbitLength;
    this.isLE = !1, opts != null && typeof opts == "object" && (typeof opts.BITS == "number" && (_nbitLength = opts.BITS), typeof opts.sqrt == "function" && Object.defineProperty(this, "sqrt", { value: opts.sqrt, enumerable: !0 }), typeof opts.isLE == "boolean" && (this.isLE = opts.isLE), opts.allowedLengths && (this._lengths = Object.freeze(opts.allowedLengths.slice())), typeof opts.modFromBytes == "boolean" && (this._mod = opts.modFromBytes));
    let { nBitLength, nByteLength } = nLength(ORDER, _nbitLength);
    if (nByteLength > 2048)
      throw new Error("invalid field: expected ORDER of <= 2048 bytes");
    this.ORDER = ORDER, this.BITS = nBitLength, this.BYTES = nByteLength, Object.freeze(this);
  }
  create(num) {
    return mod(num, this.ORDER);
  }
  isValid(num) {
    if (typeof num != "bigint")
      throw new TypeError("invalid field element: expected bigint, got " + typeof num);
    return _0n2 <= num && num < this.ORDER;
  }
  is0(num) {
    return num === _0n2;
  }
  // is valid and invertible
  isValidNot0(num) {
    return !this.is0(num) && this.isValid(num);
  }
  isOdd(num) {
    return (num & _1n2) === _1n2;
  }
  neg(num) {
    return mod(-num, this.ORDER);
  }
  eql(lhs, rhs) {
    return lhs === rhs;
  }
  sqr(num) {
    return mod(num * num, this.ORDER);
  }
  add(lhs, rhs) {
    return mod(lhs + rhs, this.ORDER);
  }
  sub(lhs, rhs) {
    return mod(lhs - rhs, this.ORDER);
  }
  mul(lhs, rhs) {
    return mod(lhs * rhs, this.ORDER);
  }
  pow(num, power) {
    return pow(num, power, this.ORDER);
  }
  div(lhs, rhs) {
    return mod(lhs * invert2(rhs, this.ORDER), this.ORDER);
  }
  // Same as above, but doesn't normalize
  sqrN(num) {
    return num * num;
  }
  addN(lhs, rhs) {
    return lhs + rhs;
  }
  subN(lhs, rhs) {
    return lhs - rhs;
  }
  mulN(lhs, rhs) {
    return lhs * rhs;
  }
  inv(num) {
    return invert2(num, this.ORDER);
  }
  sqrt(num) {
    let sqrt = FIELD_SQRT.get(this);
    return sqrt || FIELD_SQRT.set(this, sqrt = FpSqrt(this.ORDER)), sqrt(this, num);
  }
  toBytes(num) {
    return this.isLE ? numberToBytesLE(num, this.BYTES) : numberToBytesBE(num, this.BYTES);
  }
  fromBytes(bytes, skipValidation = !1) {
    abytes3(bytes);
    let { _lengths: allowedLengths, BYTES, isLE, ORDER, _mod: modFromBytes } = this;
    if (allowedLengths) {
      if (bytes.length < 1 || !allowedLengths.includes(bytes.length) || bytes.length > BYTES)
        throw new Error("Field.fromBytes: expected " + allowedLengths + " bytes, got " + bytes.length);
      let padded = new Uint8Array(BYTES);
      padded.set(bytes, isLE ? 0 : padded.length - bytes.length), bytes = padded;
    }
    if (bytes.length !== BYTES)
      throw new Error("Field.fromBytes: expected " + BYTES + " bytes, got " + bytes.length);
    let scalar = isLE ? bytesToNumberLE2(bytes) : bytesToNumberBE(bytes);
    if (modFromBytes && (scalar = mod(scalar, ORDER)), !skipValidation && !this.isValid(scalar))
      throw new Error("invalid field element: outside of range 0..ORDER");
    return scalar;
  }
  // TODO: we don't need it here, move out to separate fn
  invertBatch(lst) {
    return FpInvertBatch(this, lst, !0);
  }
  // We can't move this out because Fp6, Fp12 implement it
  // and it's unclear what to return in there.
  cmov(a, b, condition) {
    return abool(condition, "condition"), condition ? b : a;
  }
};
function Field(ORDER, opts = {}) {
  return Object.freeze(_Field.prototype), new _Field(ORDER, opts);
}

// node_modules/@noble/curves/abstract/curve.js
var _0n3 = /* @__PURE__ */ BigInt(0), _1n3 = /* @__PURE__ */ BigInt(1), _4n2 = /* @__PURE__ */ BigInt(4), BLIND_BYTES = 16, BLIND_BITS = 128, FW_WINDOW = 5, TABLE_BYTES_MAX = 2 ** 31;
function validatePointCons(Point2) {
  let pc = Point2;
  if (typeof pc != "function")
    throw new TypeError('"Point" expected constructor, got type=' + typeof Point2);
  afunction(pc.fromAffine, "Point.fromAffine"), afunction(pc.fromBytes, "Point.fromBytes"), afunction(pc.fromHex, "Point.fromHex"), aobject2(pc.BASE, "Point.BASE"), aobject2(pc.ZERO, "Point.ZERO"), validateField(pc.Fp), validateField(pc.Fn);
}
function normalizeZ(c, points) {
  validatePointCons(c), validateMSMPoints(points, c);
  let invertedZs = FpInvertBatch(c.Fp, points.map((p) => p.Z));
  return points.map((p, i) => c.fromAffine(p.toAffine(invertedZs[i])));
}
function validateW(W2, bits, min = 1) {
  if (!Number.isSafeInteger(W2) || W2 < min || W2 > bits)
    throw new Error("invalid window size, expected [" + min + ".." + bits + "], got W=" + W2);
}
function validateTableBytes(numPoints, fpBytes) {
  let bytes = numPoints * (4 * fpBytes + 128);
  if (bytes > TABLE_BYTES_MAX)
    throw new Error("invalid window size: table would need ~" + Math.ceil(bytes / 2 ** 20) + " MiB, max " + TABLE_BYTES_MAX / 2 ** 20 + " MiB");
}
function probeRandomBytes(randomBytes6, length) {
  if (randomBytes6 !== void 0) {
    afunction(randomBytes6, "randomBytes");
    try {
      let probe = randomBytes6(length);
      if (!isBytes3(probe) || probe.length !== length)
        return;
    } catch {
      return;
    }
    return randomBytes6;
  }
}
function validateMSMPoints(points, c) {
  aarray(points, "points"), points.forEach((p, i) => {
    if (!(p instanceof c))
      throw new Error("invalid point at index " + i);
  });
}
function validateMSMScalars(scalars, field, maxScalar) {
  if (!Array.isArray(scalars))
    throw new Error("array of scalars expected");
  scalars.forEach((s, i) => {
    if (!(maxScalar === void 0 ? field.isValid(s) : isPosBig(s) && s < maxScalar))
      throw new Error("invalid scalar at index " + i);
  });
}
var pointWindowSizes = /* @__PURE__ */ new WeakMap();
function getWindowSize(P2) {
  return pointWindowSizes.get(P2) || 1;
}
function oddMultiples(p, size) {
  let dbl = p.double(), t = [p];
  for (let j = 1; j < size; j++)
    t.push(t[j - 1].add(dbl));
  return t;
}
function wnafDigits(n2, W2) {
  let size = 2 ** W2, half = size / 2, mask = BigInt(size - 1), d = [];
  for (; n2 > _0n3; ) {
    let w = 0;
    n2 & _1n3 && (w = Number(n2 & mask), w >= half && (w -= size), n2 -= BigInt(w)), d.push(w), n2 >>= _1n3;
  }
  return d;
}
function signedWindowDigits(n2, W2, windows) {
  let size = 2 ** W2, half = size / 2, mask = BigInt(size - 1), shiftBy = BigInt(W2), d = [];
  for (let w = 0; w < windows; w++) {
    let v = Number(n2 & mask);
    n2 >>= shiftBy, v > half && (v -= size, n2 += _1n3), d.push(v);
  }
  if (n2 !== _0n3)
    throw new Error("invalid wnaf");
  return d;
}
function wnafWalk(zero, tables, digits) {
  let max = 0;
  for (let d of digits)
    max = Math.max(max, d.length);
  let acc = zero;
  for (let bit = max - 1; bit >= 0; bit--) {
    bit !== max - 1 && (acc = acc.double());
    for (let i = 0; i < digits.length; i++) {
      let w = digits[i][bit];
      if (w) {
        let item = tables[i][Math.abs(w) - 1 >> 1];
        acc = acc.add(w < 0 ? item.negate() : item);
      }
    }
  }
  return acc;
}
var ScalarMultiplier = class {
  Point;
  BASE;
  ZERO;
  randomBytes;
  wnafPrecomputes = /* @__PURE__ */ new WeakMap();
  baseCanBeBlinded;
  bits;
  // Parametrized with a given Point class (not individual point)
  constructor(Point2, randomBytes6) {
    validatePointCons(Point2), this.randomBytes = probeRandomBytes(randomBytes6, BLIND_BYTES), this.Point = Point2, this.BASE = Point2.BASE, this.ZERO = Point2.ZERO, this.bits = Point2.Fn.BITS;
  }
  /**
   * Creates a signed fixed-window wNAF precomputation table: for every window w, the
   * multiples `[1..2^(W−1)]⋅2^(w⋅W)⋅P`, flattened. All doublings are baked into the table,
   * so cached multiplication is additions-only. `windows = ceil(bits/W) + 1`: the extra
   * window absorbs the final carry of signed-digit recoding.
   * For a 256-bit curve and W=6, the table is 44⋅32 = 1408 points.
   * @param point - Point instance
   * @param W - window size
   * @param bits - scalar bitlength the table must cover
   */
  buildWnafTable(point, W2, bits) {
    let windows = Math.ceil(bits / W2) + 1, half = 2 ** (W2 - 1), comp = [], base = point;
    for (let w = 0; w < windows; w++) {
      let acc = base;
      for (let i = 0; i < half; i++)
        comp.push(acc), acc = acc.add(base);
      base = comp[comp.length - 1].double();
    }
    return { W: W2, bits, windows, comp };
  }
  /**
   * Implements ec multiplication using precomputed signed fixed-window wNAF tables.
   * Constant-time: fixed window count with one table addition per window — zero digits feed
   * the fake accumulator — and no doublings; the lookup scans the whole window slice.
   * Scalar bounds are validated by the public entry points ({@link ScalarMultiplier.mulCT},
   * {@link ScalarMultiplier.mulCTBlinded}, {@link ScalarMultiplier.mulUnsafe});
   * signedWindowDigits throws if `n` exceeds the table.
   * @returns real and fake (for const-time) points
   */
  wnafCachedCT(precomputes, n2) {
    let { W: W2, windows, comp } = precomputes, half = 2 ** (W2 - 1), digits = signedWindowDigits(n2, W2, windows), p = this.ZERO, f = this.BASE;
    for (let w = 0; w < windows; w++) {
      let digit = digits[w], start = w * half, idx = Math.abs(digit) - 1, sel = comp[start];
      for (let i = 1; i < half; i++)
        sel = i === idx ? comp[start + i] : sel;
      let neg = sel.negate();
      digit === 0 ? f = f.add(comp[start]) : p = p.add(digit < 0 ? neg : sel);
    }
    return { p, f };
  }
  // Cache key is point identity plus (W, bits); at most two entries exist per point (public-width
  // `Fn.BITS` and blinded `Fn.BITS + BLIND_BITS`). Callers must not reuse the same point with
  // incompatible `transform(...)` layouts and expect a separate cache entry.
  getWnafPrecomputes(W2, point, bits, transform) {
    let entries = this.wnafPrecomputes.get(point), comp = entries?.find((entry) => entry.W === W2 && entry.bits === bits);
    return comp || (comp = this.buildWnafTable(point, W2, bits), typeof transform == "function" && (comp = { ...comp, comp: transform(comp.comp) }), entries || (entries = [], this.wnafPrecomputes.set(point, entries)), entries.push(comp)), comp;
  }
  assertPoint(point) {
    if (!(point instanceof this.Point))
      throw new TypeError('"point" expected Point instance, got type=' + typeof point);
  }
  // Shared prologue of the constant-time entry points. Rejects scalar 0: in key/signature-style
  // callers a zero scalar means broken upstream plumbing, and concrete Points already reject it.
  // Uses inRange instead of Fn.isValidNot0: validateField() only certifies the arithmetic subset.
  validateMulInput(point, scalar) {
    if (this.assertPoint(point), !inRange(scalar, _1n3, this.Point.Fn.ORDER))
      throw new Error("invalid scalar");
  }
  // Constant-time dispatch shared by mulCT / mulCTBlinded. Un-precomputed points (W===1, e.g.
  // ECDH peer keys) skip building a throwaway cached table in favor of a small fixed-window
  // multiply. `n` must be < 2^bits.
  runCT(point, n2, bits, transform) {
    let W2 = getWindowSize(point);
    return W2 === 1 ? this.fixedWindowCT(point, n2, bits) : this.wnafCachedCT(this.getWnafPrecomputes(W2, point, bits, transform), n2);
  }
  mulCT(point, scalar, transform) {
    return this.validateMulInput(point, scalar), this.runCT(point, scalar, this.bits, transform);
  }
  mulCTBlinded(point, scalar, transform) {
    if (this.validateMulInput(point, scalar), this.randomBytes === void 0)
      throw new Error("randomBytes is required for scalar blinding");
    let bits = this.Point.Fn.BITS + BLIND_BITS, blind = this.randomBytes(BLIND_BYTES);
    if (!isBytes3(blind) || blind.length !== BLIND_BYTES)
      throw new Error("randomBytes returned invalid byte array");
    blind[0] = blind[0] & 63 | 128;
    let n2 = scalar + bytesToNumberBE(blind) * this.Point.Fn.ORDER;
    return this.runCT(point, n2, bits, transform);
  }
  /**
   * Constant-time multiplication `n*point` for an un-precomputed point, via a small fixed window.
   * A cached wNAF table only pays off when reused; a flat 2^FW_WINDOW table (`size-1` adds) is
   * far cheaper to build for a single use. The point-operation sequence is independent of `n`:
   * build the table, then per window exactly FW_WINDOW doublings, a data-oblivious scan over
   * every table entry, and one addition (adds the identity when the window digit is 0 — never
   * skipped).
   *
   * `n` must be `< 2^bits`. Assumes complete addition (adding the identity costs the same as any
   * add), which holds for the Weierstrass/Edwards point types used here. The table is left in
   * projective form (no normalizeZ): normalizing this small a table costs more than the
   * mixed-add savings it would buy for a single multiply.
   * @returns real point `p`; `f` duplicates it only to match {@link wnafCachedCT}'s return shape
   * (this path needs no fake accumulator — its op-count is already scalar-independent).
   */
  fixedWindowCT(point, n2, bits) {
    let W2 = FW_WINDOW, size = 1 << W2, mask = bitMask(W2), table = new Array(size);
    table[0] = this.ZERO;
    for (let i = 1; i < size; i++)
      table[i] = table[i - 1].add(point);
    let windows = Math.ceil(bits / W2), acc = this.ZERO;
    for (let window = windows - 1; window >= 0; window--) {
      if (window !== windows - 1)
        for (let d = 0; d < W2; d++)
          acc = acc.double();
      let digit = Number(n2 >> BigInt(window * W2) & mask), sel = table[0];
      for (let i = 1; i < size; i++)
        sel = i === digit ? table[i] : sel;
      acc = acc.add(sel);
    }
    return { p: acc, f: acc };
  }
  shouldBlind(point, cofactor) {
    return this.randomBytes === void 0 ? !1 : cofactor === _1n3 ? !0 : point !== this.BASE ? !1 : (this.baseCanBeBlinded === void 0 && (this.baseCanBeBlinded = this.mulUnsafe(this.BASE, this.Point.Fn.ORDER).is0()), this.baseCanBeBlinded);
  }
  mulSecret(point, scalar, cofactor, transform) {
    return this.shouldBlind(point, cofactor) ? this.mulCTBlinded(point, scalar, transform) : this.mulCT(point, scalar, transform);
  }
  mulUnsafe(point, scalar, transform) {
    if (this.assertPoint(point), !isPosBig(scalar))
      throw new Error("invalid scalar");
    let W2 = getWindowSize(point);
    if (W2 === 1 || scalar >= this.Point.Fn.ORDER)
      return mulAddUnsafe(this.Point, [point], [scalar], !0);
    let precomputes = this.getWnafPrecomputes(W2, point, this.bits, transform);
    return this.wnafCachedCT(precomputes, scalar).p;
  }
  // Remembers the window size used for precomputed wNAF multiplication of the given point
  // and drops any previously built tables. Usually only the base point is precomputed.
  // W=1 resets the point to the un-precomputed (table-less) paths.
  // W is additionally capped so tables stay under ~2 GiB ({@link TABLE_BYTES_MAX}).
  setWindowSize(point, W2) {
    this.assertPoint(point), validateW(W2, this.bits);
    let windows = Math.ceil((this.bits + BLIND_BITS) / W2) + 1;
    validateTableBytes(windows * 2 ** (W2 - 1), this.Point.Fp.BYTES), pointWindowSizes.set(point, W2), this.wnafPrecomputes.delete(point);
  }
  // True when a window size is set: tables themselves are built lazily on first multiply.
  hasWindowSize(point) {
    return getWindowSize(point) !== 1;
  }
};
function mulAddUnsafe(c, points, scalars, allowOversized = !1) {
  if (validatePointCons(c), validateMSMPoints(points, c), abool(allowOversized, "allowOversized"), validateMSMScalars(scalars, c.Fn, allowOversized ? c.Fn.ORDER ** _4n2 : void 0), points.length !== scalars.length)
    throw new Error("arrays of points and scalars must have equal length");
  let tables = points.map((p) => oddMultiples(p, 4)), digits = scalars.map((n2) => wnafDigits(n2, 4));
  return wnafWalk(c.ZERO, tables, digits);
}
function createField(order, field, isLE) {
  if (field) {
    if (field.ORDER !== order)
      throw new Error("Field.ORDER must match order: Fp == p, Fn == n");
    return validateField(field), field;
  } else
    return Field(order, { isLE });
}
function createCurveFields(type, CURVE, curveOpts = {}, FpFnLE) {
  if (type !== "weierstrass" && type !== "edwards")
    throw new Error('expected curve type "weierstrass" or "edwards"');
  if (FpFnLE === void 0 && (FpFnLE = type === "edwards"), !CURVE || typeof CURVE != "object")
    throw new Error(`expected valid ${type} CURVE object`);
  validateObject(curveOpts);
  for (let p of ["p", "n", "h"]) {
    let val = CURVE[p];
    if (!(isPosBig(val) && val !== _0n3))
      throw new Error(`CURVE.${p} must be positive bigint`);
  }
  let Fp2 = createField(CURVE.p, curveOpts.Fp, FpFnLE), Fn = createField(CURVE.n, curveOpts.Fn, FpFnLE), params = ["Gx", "Gy", "a", type === "weierstrass" ? "b" : "d"];
  for (let p of params)
    if (!Fp2.isValid(CURVE[p]))
      throw new Error(`CURVE.${p} must be valid field element of CURVE.Fp`);
  return CURVE = Object.freeze(Object.assign({}, CURVE)), { CURVE, Fp: Fp2, Fn };
}
function createKeygen(randomSecretKey, getPublicKey2) {
  return function(seed) {
    let secretKey = randomSecretKey(seed);
    return { secretKey, publicKey: getPublicKey2(secretKey) };
  };
}

// node_modules/@noble/curves/abstract/edwards.js
var _0n4 = /* @__PURE__ */ BigInt(0), _1n4 = /* @__PURE__ */ BigInt(1), _2n2 = /* @__PURE__ */ BigInt(2), _4n3 = /* @__PURE__ */ BigInt(4), _8n2 = /* @__PURE__ */ BigInt(8);
function isEdValidXY(Fp2, CURVE, x, y) {
  let x2 = Fp2.sqr(x), y2 = Fp2.sqr(y), left = Fp2.add(Fp2.mul(CURVE.a, x2), y2), right = Fp2.add(Fp2.ONE, Fp2.mul(CURVE.d, Fp2.mul(x2, y2)));
  return Fp2.eql(left, right);
}
function edwards(params, extraOpts = {}) {
  validateObject(extraOpts, {}, {}, "extraOpts");
  let opts = extraOpts, validated = createCurveFields("edwards", params, opts, opts.FpFnLE), { Fp: Fp2, Fn } = validated, CURVE = validated.CURVE, { h: cofactor } = CURVE;
  if (FpLegendre(Fp2, CURVE.a) !== 1)
    throw new Error("edwards: CURVE.a must be a square in Fp for complete addition formulas");
  if (FpLegendre(Fp2, CURVE.d) !== -1)
    throw new Error("edwards: CURVE.d must be a non-square in Fp for complete addition formulas");
  validateObject(opts, {}, { uvRatio: "function", randomBytes: "function" });
  let randomBytes6 = opts.randomBytes === void 0 ? randomBytes3 : opts.randomBytes, MASK = _2n2 << BigInt(Fp2.BYTES * 8) - _1n4;
  function isOdd(n2) {
    if (!Fp2.isOdd)
      throw new Error("Field does not have .isOdd()");
    return Fp2.isOdd(n2);
  }
  let uvRatio3 = opts.uvRatio === void 0 ? (u, v) => {
    try {
      return { isValid: !0, value: Fp2.sqrt(Fp2.div(u, v)) };
    } catch {
      return { isValid: !1, value: _0n4 };
    }
  } : opts.uvRatio;
  if (!isEdValidXY(Fp2, CURVE, CURVE.Gx, CURVE.Gy))
    throw new Error("bad curve params: generator point");
  let mulA = Fp2.eql(CURVE.a, Fp2.neg(Fp2.ONE)) ? (x) => Fp2.neg(x) : Fp2.eql(CURVE.a, Fp2.ONE) ? (x) => x : (x) => Fp2.mul(CURVE.a, x);
  function acoord(title, n2, banZero = !1) {
    let min = banZero ? _1n4 : _0n4;
    return aInRange("coordinate " + title, n2, min, MASK), n2;
  }
  function aedpoint(other) {
    if (!(other instanceof Point2))
      throw new Error("EdwardsPoint expected");
  }
  class Point2 {
    static BASE = new Point2(CURVE.Gx, CURVE.Gy, Fp2.ONE, Fp2.mul(CURVE.Gx, CURVE.Gy));
    static ZERO = new Point2(Fp2.ZERO, Fp2.ONE, Fp2.ONE, Fp2.ZERO);
    static Fp = Fp2;
    static Fn = Fn;
    X;
    Y;
    Z;
    T;
    constructor(X, Y, Z, T) {
      this.X = acoord("x", X), this.Y = acoord("y", Y), this.Z = acoord("z", Z, !0), this.T = acoord("t", T), Object.freeze(this);
    }
    static CURVE() {
      return CURVE;
    }
    /**
     * Create one extended Edwards point from affine coordinates.
     * Does NOT validate that the point is on-curve or torsion-free.
     * Use `.assertValidity()` on adversarial inputs.
     */
    static fromAffine(p) {
      if (p instanceof Point2)
        throw new Error("extended point not allowed");
      let { x, y } = p || {};
      return acoord("x", x), acoord("y", y), new Point2(x, y, Fp2.ONE, Fp2.mul(x, y));
    }
    // Uses algo from RFC8032 5.1.3.
    static fromBytes(bytes, zip215 = !1) {
      let len = Fp2.BYTES, { a, d } = CURVE;
      bytes = copyBytes(abytes3(bytes, len, "point")), abool(zip215, "zip215");
      let normed = copyBytes(bytes), lastByte = bytes[len - 1];
      normed[len - 1] = lastByte & -129;
      let y = bytesToNumberLE2(normed), max = zip215 ? MASK : Fp2.ORDER;
      aInRange("point.y", y, _0n4, max);
      let y2 = Fp2.sqr(y), u = Fp2.sub(y2, Fp2.ONE), v = Fp2.sub(Fp2.mulN(d, y2), a), { isValid, value: x } = uvRatio3(u, v);
      if (!isValid)
        throw new Error("bad point: invalid y coordinate");
      let isXOdd = isOdd(x), isLastByteOdd = (lastByte & 128) !== 0;
      if (!zip215 && Fp2.is0(x) && isLastByteOdd)
        throw new Error("bad point: x=0 and x_0=1");
      return isLastByteOdd !== isXOdd && (x = Fp2.neg(x)), Point2.fromAffine({ x, y });
    }
    static fromHex(hex, zip215 = !1) {
      return Point2.fromBytes(hexToBytes3(hex), zip215);
    }
    get x() {
      return this.toAffine().x;
    }
    get y() {
      return this.toAffine().y;
    }
    precompute(windowSize = 6, isLazy = !0) {
      return wnaf.setWindowSize(this, windowSize), isLazy || this.multiply(_2n2), this;
    }
    // Useful in fromAffine() - not for fromBytes(), which always created valid points.
    assertValidity() {
      let p = this, { a, d } = CURVE;
      if (p.is0())
        throw new Error("bad point: ZERO");
      let { X, Y, Z, T } = p, X2 = Fp2.sqr(X), Y2 = Fp2.sqr(Y), Z2 = Fp2.sqr(Z), Z4 = Fp2.sqr(Z2), aX2 = Fp2.mul(X2, a), left = Fp2.mul(Fp2.add(aX2, Y2), Z2), right = Fp2.add(Z4, Fp2.mul(d, Fp2.mul(X2, Y2)));
      if (!Fp2.eql(left, right))
        throw new Error("bad point: equation left != right (1)");
      let XY = Fp2.mul(X, Y), ZT = Fp2.mul(Z, T);
      if (!Fp2.eql(XY, ZT))
        throw new Error("bad point: equation left != right (2)");
    }
    // Compare one point to another.
    equals(other) {
      aedpoint(other);
      let { X: X1, Y: Y1, Z: Z1 } = this, { X: X2, Y: Y2, Z: Z2 } = other, X1Z2 = Fp2.mul(X1, Z2), X2Z1 = Fp2.mul(X2, Z1), Y1Z2 = Fp2.mul(Y1, Z2), Y2Z1 = Fp2.mul(Y2, Z1);
      return Fp2.eql(X1Z2, X2Z1) && Fp2.eql(Y1Z2, Y2Z1);
    }
    is0() {
      return this.equals(Point2.ZERO);
    }
    negate() {
      return new Point2(Fp2.neg(this.X), this.Y, this.Z, Fp2.neg(this.T));
    }
    // Fast algo for doubling Extended Point.
    // https://hyperelliptic.org/EFD/g1p/auto-twisted-extended.html#doubling-dbl-2008-hwcd
    // Cost: 4M + 4S + 1*a + 6add + 1*2.
    double() {
      let { X: X1, Y: Y1, Z: Z1 } = this, A = Fp2.sqr(X1), B = Fp2.sqr(Y1), C2 = Fp2.mul(Fp2.sqr(Z1), _2n2), D = mulA(A), x1y1 = Fp2.addN(X1, Y1), E = Fp2.sub(Fp2.subN(Fp2.sqr(x1y1), A), B), G2 = Fp2.addN(D, B), F = Fp2.subN(G2, C2), H = Fp2.subN(D, B), X3 = Fp2.mul(E, F), Y3 = Fp2.mul(G2, H), T3 = Fp2.mul(E, H), Z3 = Fp2.mul(F, G2);
      return new Point2(X3, Y3, Z3, T3);
    }
    // Fast algo for adding 2 Extended Points.
    // https://hyperelliptic.org/EFD/g1p/auto-twisted-extended.html#addition-add-2008-hwcd
    // Cost: 9M + 1*a + 1*d + 7add.
    add(other) {
      aedpoint(other);
      let { d } = CURVE, { X: X1, Y: Y1, Z: Z1, T: T1 } = this, { X: X2, Y: Y2, Z: Z2, T: T2 } = other, A = Fp2.mul(X1, X2), B = Fp2.mul(Y1, Y2), C2 = Fp2.mul(Fp2.mulN(T1, d), T2), D = Fp2.mul(Z1, Z2), E = Fp2.sub(Fp2.subN(Fp2.mulN(Fp2.addN(X1, Y1), Fp2.addN(X2, Y2)), A), B), F = Fp2.subN(D, C2), G2 = Fp2.addN(D, C2), H = Fp2.sub(B, mulA(A)), X3 = Fp2.mul(E, F), Y3 = Fp2.mul(G2, H), T3 = Fp2.mul(E, H), Z3 = Fp2.mul(F, G2);
      return new Point2(X3, Y3, Z3, T3);
    }
    subtract(other) {
      return aedpoint(other), this.add(other.negate());
    }
    // Constant-time multiplication.
    multiply(scalar) {
      if (!Fn.isValidNot0(scalar))
        throw new RangeError("invalid scalar: expected 1 <= sc < curve.n");
      let { p, f } = wnaf.mulSecret(this, scalar, cofactor, normalize);
      return normalize([p, f])[0];
    }
    // Non-constant-time multiplication. Uses double-and-add algorithm.
    // It's faster, but should only be used when you don't care about
    // an exposed private key e.g. sig verification.
    // Keeps the same subgroup-scalar contract: 0 is allowed for public-scalar callers, but
    // n and larger values are rejected instead of being reduced mod n to the identity point.
    multiplyUnsafe(scalar) {
      if (!Fn.isValid(scalar))
        throw new RangeError("invalid scalar: expected 0 <= sc < curve.n");
      return scalar === _0n4 ? Point2.ZERO : this.is0() || scalar === _1n4 ? this : wnaf.mulUnsafe(this, scalar, normalize);
    }
    // Checks if point is of small order.
    // If you add something to small order point, you will have "dirty"
    // point with torsion component.
    // Clears cofactor and checks if the result is 0.
    isSmallOrder() {
      return this.clearCofactor().is0();
    }
    // Multiplies point by curve order and checks if the result is 0.
    // Returns `false` is the point is dirty.
    isTorsionFree() {
      return wnaf.mulUnsafe(this, CURVE.n).is0();
    }
    // Converts Extended point to default (x, y) coordinates.
    // Can accept precomputed Z^-1 - for example, from invertBatch.
    toAffine(invertedZ) {
      let p = this, iz = invertedZ;
      if (iz != null && typeof iz != "bigint")
        throw new TypeError('"invertedZ" expected bigint, got type=' + typeof iz);
      let { X, Y, Z } = p, is0 = p.is0();
      iz == null && (iz = is0 ? Fp2.create(_8n2) : Fp2.inv(Z));
      let x = Fp2.mul(X, iz), y = Fp2.mul(Y, iz), zz = Fp2.mul(Z, iz);
      if (is0)
        return { x: Fp2.ZERO, y: Fp2.ONE };
      if (!Fp2.eql(zz, Fp2.ONE))
        throw new Error("invZ was invalid");
      return { x, y };
    }
    clearCofactor() {
      return cofactor === _1n4 ? this : cofactor === _2n2 ? this.double() : cofactor === _4n3 ? this.double().double() : cofactor === _8n2 ? this.double().double().double() : this.multiplyUnsafe(cofactor);
    }
    toBytes() {
      let { x, y } = this.toAffine(), bytes = Fp2.toBytes(y);
      return bytes[bytes.length - 1] |= isOdd(x) ? 128 : 0, bytes;
    }
    toHex() {
      return bytesToHex3(this.toBytes());
    }
    toString() {
      return `<Point ${this.is0() ? "ZERO" : this.toHex()}>`;
    }
  }
  let normalize = (points) => normalizeZ(Point2, points), wnaf = new ScalarMultiplier(Point2, randomBytes6);
  return wnaf.bits >= 6 && Point2.BASE.precompute(6), Object.freeze(Point2.prototype), Object.freeze(Point2), Point2;
}
function eddsa(Point2, cHash, eddsaOpts = {}) {
  if (validatePointCons(Point2), typeof cHash != "function")
    throw new Error('"hash" function param is required');
  let hash = cHash, opts = eddsaOpts;
  validateObject(opts, {}, {
    adjustScalarBytes: "function",
    randomBytes: "function",
    domain: "function",
    prehash: "function",
    zip215: "boolean",
    mapToCurve: "function",
    toMontgomery: "function",
    toMontgomerySecret: "function"
  });
  let { prehash } = opts, { BASE, Fp: Fp2, Fn } = Point2, outputLen = hash.outputLen, expectedLen = 2 * Fp2.BYTES;
  if (outputLen !== void 0 && (asafenumber(outputLen, "hash.outputLen"), outputLen !== expectedLen))
    throw new Error(`hash.outputLen must be ${expectedLen}, got ${outputLen}`);
  let randomBytes6 = opts.randomBytes === void 0 ? randomBytes3 : opts.randomBytes, toMontgomery2 = opts.toMontgomery, toMontgomerySecret2 = opts.toMontgomerySecret, adjustScalarBytes2 = opts.adjustScalarBytes === void 0 ? (bytes) => bytes : opts.adjustScalarBytes, domain = opts.domain === void 0 ? (data, ctx, phflag) => {
    if (abool(phflag, "phflag"), ctx.length || phflag)
      throw new Error("Contexts/pre-hash are not supported");
    return data;
  } : opts.domain;
  function modN_LE(hash2) {
    return Fn.create(bytesToNumberLE2(hash2));
  }
  function getPrivateScalar(key2) {
    let len = lengths.secretKey;
    abytes3(key2, lengths.secretKey, "secretKey");
    let hashed = abytes3(hash(key2), 2 * len, "hashedSecretKey"), head = adjustScalarBytes2(hashed.slice(0, len)), prefix = hashed.slice(len, 2 * len), scalar = modN_LE(head);
    return { head, prefix, scalar };
  }
  function getExtendedPublicKey2(secretKey) {
    let { head, prefix, scalar } = getPrivateScalar(secretKey), point = BASE.multiply(scalar), pointBytes = point.toBytes();
    return { head, prefix, scalar, point, pointBytes };
  }
  function getPublicKey2(secretKey) {
    return getExtendedPublicKey2(secretKey).pointBytes;
  }
  function hashDomainToScalar(context = Uint8Array.of(), ...msgs) {
    let msg = concatBytes3(...msgs);
    return modN_LE(hash(domain(msg, abytes3(context, void 0, "context"), !!prehash)));
  }
  function sign(msg, secretKey, options = {}) {
    validateObject(options, {}, {}, "options"), msg = abytes3(msg, void 0, "message"), prehash && (msg = prehash(msg));
    let { prefix, scalar, pointBytes } = getExtendedPublicKey2(secretKey), r = hashDomainToScalar(options.context, prefix, msg), R = BASE.multiply(r).toBytes(), k = hashDomainToScalar(options.context, R, pointBytes, msg), s = Fn.create(r + k * scalar);
    if (!Fn.isValid(s))
      throw new Error("sign failed: invalid s");
    let rs = concatBytes3(R, Fn.toBytes(s));
    return abytes3(rs, lengths.signature, "result");
  }
  let verifyOpts = {
    zip215: opts.zip215
  };
  function verify(sig, msg, publicKey, options = verifyOpts) {
    validateObject(options);
    let { context } = options, zip215 = options.zip215 === void 0 ? !!verifyOpts.zip215 : options.zip215, len = lengths.signature;
    sig = abytes3(sig, len, "signature"), msg = abytes3(msg, void 0, "message"), publicKey = abytes3(publicKey, lengths.publicKey, "publicKey"), zip215 !== void 0 && abool(zip215, "zip215"), prehash && (msg = prehash(msg));
    let mid = len / 2, r = sig.subarray(0, mid), s = bytesToNumberLE2(sig.subarray(mid, len)), A, R, SB;
    try {
      A = Point2.fromBytes(publicKey, zip215), R = Point2.fromBytes(r, zip215), SB = BASE.multiplyUnsafe(s);
    } catch {
      return !1;
    }
    if (!zip215 && A.isSmallOrder())
      return !1;
    let k = hashDomainToScalar(context, r, publicKey, msg);
    return R.add(A.multiplyUnsafe(k)).subtract(SB).clearCofactor().is0();
  }
  let _size = Fp2.BYTES, lengths = {
    secretKey: _size,
    publicKey: _size,
    signature: 2 * _size,
    seed: _size
  };
  function randomSecretKey(seed) {
    return seed = seed === void 0 ? randomBytes6(lengths.seed) : seed, abytes3(seed, lengths.seed, "seed");
  }
  function isValidSecretKey(key2) {
    return isBytes3(key2) && key2.length === lengths.secretKey;
  }
  function isValidPublicKey(key2, zip215) {
    try {
      return !!Point2.fromBytes(key2, zip215 === void 0 ? verifyOpts.zip215 : zip215);
    } catch {
      return !1;
    }
  }
  let utils = {
    getExtendedPublicKey: getExtendedPublicKey2,
    randomSecretKey,
    isValidSecretKey,
    isValidPublicKey,
    /** Converts an Edwards public key to a companion Montgomery public key. */
    toMontgomery(publicKey) {
      if (toMontgomery2 === void 0)
        throw new Error("Montgomery conversion is not supported for this curve");
      return toMontgomery2(Point2.fromBytes(publicKey));
    },
    toMontgomerySecret(secretKey) {
      if (toMontgomerySecret2 === void 0)
        throw new Error("Montgomery conversion is not supported for this curve");
      return toMontgomerySecret2(secretKey);
    }
  };
  return Object.freeze(lengths), Object.freeze(utils), Object.freeze({
    keygen: createKeygen(randomSecretKey, getPublicKey2),
    getPublicKey: getPublicKey2,
    sign,
    verify,
    utils,
    Point: Point2,
    lengths
  });
}

// node_modules/@noble/curves/abstract/montgomery.js
var _0n5 = /* @__PURE__ */ BigInt(0), _1n5 = /* @__PURE__ */ BigInt(1), _2n3 = /* @__PURE__ */ BigInt(2);
function cmask(P2, swap) {
  return P2 + swap - (swap >> _1n5 << _1n5);
}
function cswap(P2) {
  let offset = BigInt(6) * P2;
  return (mask, x_2, x_3) => {
    let sum = x_2 + x_3, a = ((offset + x_3 - x_2) * mask + x_2) % P2;
    return { x_2: a, x_3: sum - a };
  };
}
function validateOpts(curve) {
  return validateObject(curve, {
    P: "bigint",
    type: "string",
    adjustScalarBytes: "function",
    powPminus2: "function"
  }, {
    randomBytes: "function",
    scalarMultBase: "function"
  }), Object.freeze({ ...curve });
}
function montgomery(curveDef) {
  let CURVE = validateOpts(curveDef), { P: P2, type, adjustScalarBytes: adjustScalarBytes2, powPminus2, randomBytes: rand } = CURVE, mulBaseHook = CURVE.scalarMultBase, is25519 = type === "x25519";
  if (!is25519 && type !== "x448")
    throw new Error("invalid type");
  let randomBytes_ = rand === void 0 ? randomBytes3 : rand, montgomeryBits = is25519 ? 255 : 448, swap = cswap(P2), fieldLen = is25519 ? 32 : 56, Gu = BigInt(is25519 ? 9 : 5), a24 = BigInt(is25519 ? 121665 : 39081), minScalar = is25519 ? _2n3 ** BigInt(254) : _2n3 ** BigInt(447), maxAdded = is25519 ? BigInt(8) * (_2n3 ** BigInt(251) - _1n5) : BigInt(4) * (_2n3 ** BigInt(445) - _1n5), maxScalar = minScalar + maxAdded + _1n5, modP2 = (n2) => mod(n2, P2), GuBytes = encodeU(Gu);
  function encodeU(u) {
    return numberToBytesLE(modP2(u), fieldLen);
  }
  function decodeU(u) {
    let _u = copyBytes(abytes3(u, fieldLen, "uCoordinate"));
    return is25519 && (_u[31] &= 127), modP2(bytesToNumberLE2(_u));
  }
  function decodeScalar(scalar) {
    return bytesToNumberLE2(adjustScalarBytes2(copyBytes(abytes3(scalar, fieldLen, "scalar"))));
  }
  let lowOrderU = new Set(is25519 ? [
    _0n5,
    _1n5,
    P2 - _1n5,
    BigInt("325606250916557431795983626356110631294008115727848805560023387167927233504"),
    BigInt("39382357235489614581723060781553021112529911719440698176882885853963445705823")
  ] : [_0n5, _1n5, P2 - _1n5]);
  function scalarMult(scalar, u) {
    let pointU = decodeU(u);
    if (lowOrderU.has(pointU))
      throw new Error("invalid private or public key received");
    let pu = montgomeryLadder(pointU, decodeScalar(scalar));
    if (pu === _0n5)
      throw new Error("invalid private or public key received");
    return encodeU(pu);
  }
  function scalarMultBase(scalar) {
    if (mulBaseHook === void 0)
      return scalarMult(scalar, GuBytes);
    let k = decodeScalar(scalar);
    aInRange("scalar", k, minScalar, maxScalar);
    let pu = modP2(mulBaseHook(k));
    if (pu === _0n5)
      throw new Error("invalid private or public key received");
    return encodeU(pu);
  }
  let getPublicKey2 = scalarMultBase, getSharedSecret = scalarMult;
  function montgomeryLadder(u, scalar) {
    aInRange("u", u, _0n5, P2), aInRange("scalar", scalar, minScalar, maxScalar);
    let k = scalar, x_1 = u, x_2 = _1n5, z_2 = _0n5, x_3 = u, z_3 = _1n5, kx = k ^ k >> _1n5;
    for (let t = BigInt(montgomeryBits - 1); t >= _0n5; t--) {
      let mask2 = cmask(P2, kx >> t);
      ({ x_2, x_3 } = swap(mask2, x_2, x_3)), { x_2: z_2, x_3: z_3 } = swap(mask2, z_2, z_3);
      let A = x_2 + z_2, AA = modP2(A * A), B = x_2 - z_2, BB = modP2(B * B), E = AA - BB, C2 = x_3 + z_3, D = x_3 - z_3, DA = modP2(D * A), CB = modP2(C2 * B), dacb = DA + CB, da_cb = DA - CB;
      x_3 = modP2(dacb * dacb), z_3 = modP2(x_1 * modP2(da_cb * da_cb)), x_2 = modP2(AA * BB), z_2 = modP2(E * (AA + modP2(a24 * E)));
    }
    let mask = cmask(P2, k);
    ({ x_2, x_3 } = swap(mask, x_2, x_3)), { x_2: z_2, x_3: z_3 } = swap(mask, z_2, z_3);
    let z2 = powPminus2(z_2);
    return modP2(x_2 * z2);
  }
  let lengths = {
    secretKey: fieldLen,
    publicKey: fieldLen,
    seed: fieldLen
  }, randomSecretKey = (seed) => (seed = seed === void 0 ? randomBytes_(fieldLen) : seed, abytes3(seed, lengths.seed, "seed"), seed), utils = { randomSecretKey };
  return Object.freeze(lengths), Object.freeze(utils), Object.freeze({
    keygen: createKeygen(randomSecretKey, getPublicKey2),
    getSharedSecret,
    getPublicKey: getPublicKey2,
    scalarMult,
    scalarMultBase,
    utils,
    GuBytes: GuBytes.slice(),
    lengths
  });
}

// node_modules/@noble/curves/ed25519.js
var _0n6 = /* @__PURE__ */ BigInt(0), _1n6 = /* @__PURE__ */ BigInt(1), _2n4 = /* @__PURE__ */ BigInt(2), _3n2 = /* @__PURE__ */ BigInt(3), _5n2 = /* @__PURE__ */ BigInt(5), _8n3 = /* @__PURE__ */ BigInt(8), ed25519_CURVE_p = /* @__PURE__ */ BigInt("0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed"), ed25519_CURVE2 = {
  p: ed25519_CURVE_p,
  n: BigInt("0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed"),
  h: _8n3,
  a: BigInt("0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffec"),
  d: BigInt("0x52036cee2b6ffe738cc740797779e89800700a4d4141d8ab75eb4dca135978a3"),
  Gx: BigInt("0x216936d3cd6e53fec0a4e231fdd6dc5c692cc7609525a7b2c9562d608f25d51a"),
  Gy: BigInt("0x6666666666666666666666666666666666666666666666666666666666666658")
};
function ed25519_pow_2_252_3(x) {
  let _10n = BigInt(10), _20n = BigInt(20), _40n = BigInt(40), _80n = BigInt(80), P2 = ed25519_CURVE_p, b2 = x * x % P2 * x % P2, b4 = pow22(b2, _2n4, P2) * b2 % P2, b5 = pow22(b4, _1n6, P2) * x % P2, b10 = pow22(b5, _5n2, P2) * b5 % P2, b20 = pow22(b10, _10n, P2) * b10 % P2, b40 = pow22(b20, _20n, P2) * b20 % P2, b80 = pow22(b40, _40n, P2) * b40 % P2, b160 = pow22(b80, _80n, P2) * b80 % P2, b240 = pow22(b160, _80n, P2) * b80 % P2, b250 = pow22(b240, _10n, P2) * b10 % P2;
  return { pow_p_5_8: pow22(b250, _2n4, P2) * x % P2, b2 };
}
function adjustScalarBytes(bytes) {
  return bytes[0] &= 248, bytes[31] &= 127, bytes[31] |= 64, bytes;
}
var ED25519_SQRT_M1 = /* @__PURE__ */ BigInt("19681161376707505956807079304988542015446066515923890162744021073123829784752");
function uvRatio2(u, v) {
  let P2 = ed25519_CURVE_p, v3 = mod(v * v * v, P2), v7 = mod(v3 * v3 * v, P2), pow3 = ed25519_pow_2_252_3(u * v7).pow_p_5_8, x = mod(u * v3 * pow3, P2), vx2 = mod(v * x * x, P2), root1 = x, root2 = mod(x * ED25519_SQRT_M1, P2), useRoot1 = vx2 === u, useRoot2 = vx2 === mod(-u, P2), noRoot = vx2 === mod(-u * ED25519_SQRT_M1, P2);
  return useRoot1 && (x = root1), (useRoot2 || noRoot) && (x = root2), isNegativeLE(x, P2) && (x = mod(-x, P2)), { isValid: useRoot1 || useRoot2, value: x };
}
var ed25519_Point = /* @__PURE__ */ edwards(ed25519_CURVE2, { uvRatio: uvRatio2 }), Fp = ed25519_Point.Fp;
function toMontgomery(point) {
  let { y } = point;
  return Fp.toBytes(Fp.div(_1n6 + y, _1n6 - y));
}
function toMontgomerySecret(secretKey) {
  let size = ed25519_Point.Fp.BYTES;
  return abytes2(secretKey, size), adjustScalarBytes(sha512(secretKey.subarray(0, size))).subarray(0, size);
}
function ed(opts) {
  return eddsa(ed25519_Point, sha512, Object.assign({ adjustScalarBytes, toMontgomery, toMontgomerySecret, zip215: !0 }, opts));
}
var ed25519 = /* @__PURE__ */ ed({});
var x25519 = /* @__PURE__ */ (() => {
  let P2 = ed25519_CURVE_p, powPminus2 = (x) => {
    let { pow_p_5_8, b2 } = ed25519_pow_2_252_3(x);
    return mod(pow22(pow_p_5_8, _3n2, P2) * b2, P2);
  };
  return montgomery({
    P: P2,
    type: "x25519",
    powPminus2,
    adjustScalarBytes,
    // ~3x faster fixed-base: [k]B on the birationally-equivalent Edwards curve using cached
    // base tables, mapped back via u = (1+y)/(1-y) = (Z+Y)/(Z-Y) with one Fermat inversion.
    // Same construction as libsodium's crypto_scalarmult_curve25519_base.
    scalarMultBase: (k) => {
      let kn = mod(k, ed25519_Point.Fn.ORDER);
      if (kn === _0n6)
        return _0n6;
      let p = ed25519_Point.BASE.multiply(kn);
      return mod((p.Z + p.Y) * powPminus2(mod(p.Z - p.Y, P2)), P2);
    }
  });
})();

// src/network/fragmentation.ts
var FragmentError = class extends Error {
  constructor(message) {
    super(message), this.name = "FragmentError";
  }
};
function buildFragment(h2, data) {
  let out = new Uint8Array(16 + data.length), view = new DataView(out.buffer);
  return out[0] = 1, out[1] = h2.flags, view.setUint16(2, h2.reserved), view.setUint32(4, h2.messageId), view.setUint32(8, h2.index), view.setUint32(12, h2.totalLength), out.set(data, 16), out;
}
var Fragmenter = class {
  lastMessageId = 0;
  /**
   * One payload (the message itself) when it fits one Noise message;
   * otherwise ceil(L / 65,503) fragments. Throws FragmentError, before
   * anything is produced, for a message over MAX_MESSAGE_BYTES (C.3).
   */
  split(plaintext) {
    let total = plaintext.length;
    if (total > 8388608)
      throw new FragmentError(
        `message too large to send (${total} bytes, limit 8388608)`
      );
    if (total <= 65519) return [plaintext];
    let messageId = ++this.lastMessageId, out = [];
    for (let off = 0, index = 0; off < total; off += 65503, index++) {
      let end = Math.min(off + 65503, total);
      out.push(
        buildFragment(
          { flags: end === total ? 1 : 0, reserved: 0, messageId, index, totalLength: total },
          plaintext.subarray(off, end)
        )
      );
    }
    return out;
  }
}, Reassembler = class {
  lastMessageId = 0;
  partial = null;
  /** True while a fragmented message is incomplete. */
  get incomplete() {
    return this.partial !== null;
  }
  /**
   * Feed one decrypted payload. Returns the complete message bytes, or null
   * when more fragments are needed. Throws FragmentError on any violation;
   * the partial buffer is dropped and nothing is delivered.
   */
  accept(payload) {
    try {
      return this.acceptInner(payload);
    } catch (err2) {
      throw this.partial = null, err2;
    }
  }
  acceptInner(payload) {
    let kind = payload.length > 0 ? payload[0] : -1;
    if (kind === 123) {
      if (this.partial !== null)
        throw new FragmentError("whole message inside an incomplete fragmented message");
      return payload;
    }
    if (kind !== 1)
      throw new FragmentError("decrypted frame has an unknown kind");
    if (payload.length < 16)
      throw new FragmentError("fragment shorter than its header");
    let view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength), flags = payload[1], reserved = view.getUint16(2), messageId = view.getUint32(4), index = view.getUint32(8), totalLength = view.getUint32(12), data = payload.subarray(16), last = (flags & 1) !== 0;
    if ((flags & -2) !== 0 || reserved !== 0)
      throw new FragmentError("fragment has reserved bits set");
    let p = this.partial;
    if (p === null) {
      if (index !== 0) throw new FragmentError(`fragment index ${index} where 0 was expected`);
      if (messageId !== this.lastMessageId + 1)
        throw new FragmentError(`fragment message id ${messageId} where ${this.lastMessageId + 1} was expected`);
      if (totalLength > 8388608)
        throw new FragmentError(`fragmented message too large (${totalLength} bytes, limit 8388608)`);
      if (totalLength <= 65519)
        throw new FragmentError(`fragmented message of ${totalLength} bytes must be sent whole`);
      p = { messageId, totalLength, nextIndex: 0, buf: new Uint8Array(totalLength), filled: 0 };
    } else {
      if (messageId !== p.messageId)
        throw new FragmentError(`fragment of message ${messageId} inside message ${p.messageId}`);
      if (index !== p.nextIndex)
        throw new FragmentError(`fragment index ${index} where ${p.nextIndex} was expected`);
      if (totalLength !== p.totalLength)
        throw new FragmentError("fragment total length changed inside a message");
    }
    if (p.filled + data.length > p.totalLength)
      throw new FragmentError("fragment data runs past the message length");
    let remaining = p.totalLength - p.filled;
    if (last) {
      if (data.length !== remaining || data.length === 0)
        throw new FragmentError("last fragment does not complete the message");
    } else {
      if (data.length !== 65503)
        throw new FragmentError(`non-last fragment carries ${data.length} bytes, not 65503`);
      if (data.length === remaining)
        throw new FragmentError("message complete without its last fragment");
    }
    if (p.buf.set(data, p.filled), p.filled += data.length, p.nextIndex++, !last)
      return this.partial = p, null;
    if (this.partial = null, this.lastMessageId = p.messageId, p.buf[0] !== 123)
      throw new FragmentError('reassembled message does not start with "{"');
    return p.buf;
  }
};

// src/network/noise_transport.ts
var NOISE_PROTOCOL_NAME = "Noise_XX_25519_ChaChaPoly_SHA256", SessionError = class extends Error {
  constructor(message, options) {
    super(message), this.name = "SessionError", options && options.cause !== void 0 && (this.cause = options.cause);
  }
}, IncompatibleVersionError = class extends SessionError {
  constructor(options) {
    super(
      "The other device runs an incompatible version of Tide. Update Tide on both devices to the same version.",
      options
    ), this.name = "IncompatibleVersionError";
  }
}, HandshakeFailedError = class extends SessionError {
  constructor(kind, options) {
    super(
      kind === "closed" ? "Could not connect to the other device (the connection was closed during setup)." : "Could not connect to the other device (it did not answer as expected).",
      options
    ), this.name = "HandshakeFailedError";
  }
}, libraryPromise = null;
function loadNoiseLibrary() {
  return libraryPromise === null && (libraryPromise = new Promise((resolve, reject) => {
    try {
      createRequire(import.meta.url)("noise-c.wasm")((lib) => resolve(lib));
    } catch (err2) {
      reject(new SessionError("failed to load noise-c.wasm", { cause: err2 }));
    }
  })), libraryPromise;
}
var EMPTY_AD = new Uint8Array(0), NOISE_PROLOGUE = new TextEncoder().encode("tide-sync/4"), TEXT_ENCODER = new TextEncoder(), TEXT_DECODER = new TextDecoder(), TAG_FAMILY_PREFIX = new TextEncoder().encode("tide-sync/"), VERSION_REFUSAL_MAGIC = new TextEncoder().encode("TIDE-REFUSED-VERSION "), VERSION_REFUSAL_FRAME = new Uint8Array([
  ...VERSION_REFUSAL_MAGIC,
  ...NOISE_PROLOGUE
]), XX_MESSAGE2_BYTES = 96, XX_MESSAGE1_EMPTY_BYTES = 32;
function startsWithBytes(a, prefix) {
  return a.length >= prefix.length && equalBytes(a.subarray(0, prefix.length), prefix);
}
function equalBytes(a, b) {
  if (a.length !== b.length) return !1;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return !1;
  return !0;
}
function ed25519ToX25519PrivateKey(edPrivateKey) {
  if (edPrivateKey.length !== 32)
    throw new SessionError(
      `ed25519 private key must be 32 bytes (got ${edPrivateKey.length})`
    );
  let scalar = sha512(edPrivateKey).slice(0, 32);
  return scalar[0] &= 248, scalar[31] &= 127, scalar[31] |= 64, scalar;
}
function ed25519ToX25519PublicKey(edPublicKey) {
  if (edPublicKey.length !== 32)
    throw new SessionError(
      `ed25519 public key must be 32 bytes (got ${edPublicKey.length})`
    );
  return ed25519.utils.toMontgomery(edPublicKey);
}
function noiseStaticsFromIdentity(identitySeed) {
  let privateKey = ed25519ToX25519PrivateKey(identitySeed);
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}
var MAX_QUEUED_FRAMES = 2, MAX_QUEUED_BYTES = 8 * 1024 * 1024, FrameQueue = class {
  queue = [];
  /**
   * TD-019 F4, deliberately ONE slot ("newest receive wins"). The sync engine
   * builds a fresh nextMessage() cache per protocol phase and its poll
   * helpers race receive() against short timers, so a phase can end with an
   * ABANDONED pending receive. The next phase's receive() replaces that
   * waiter here, so the next frame goes to the live caller. A FIFO of
   * waiters would hand that frame to the abandoned promise instead: it would
   * be decrypted (advancing the nonce) and silently dropped. Do not turn
   * this into a queue unless the engine first guarantees a single receive
   * per session (pinned by tests/td007_td019_hygiene.test.ts).
   */
  waiter = null;
  closed = !1;
  queuedBytes = 0;
  roomWaiter = null;
  /** Frames and bytes waiting for the reader (TD-068: bounded by the feed loop, never by push). */
  size() {
    return { frames: this.queue.length, bytes: this.queuedBytes };
  }
  /**
   * Resolves when fewer than MAX_QUEUED_FRAMES frames and fewer than MAX_QUEUED_BYTES bytes wait unread (or the queue
   * is closed). The carrier feed awaits it before reading the next frame, so the socket stays paused while the session
   * is not reading. `push` stays unconditional (kill sentinel, loopback pipes).
   */
  whenRoom() {
    return this.closed || this.queue.length < MAX_QUEUED_FRAMES && this.queuedBytes < MAX_QUEUED_BYTES ? Promise.resolve() : new Promise((resolve) => {
      this.roomWaiter = resolve;
    });
  }
  roomChanged() {
    if (this.roomWaiter !== null && (this.closed || this.queue.length < MAX_QUEUED_FRAMES && this.queuedBytes < MAX_QUEUED_BYTES)) {
      let w = this.roomWaiter;
      this.roomWaiter = null, w();
    }
  }
  push(frame) {
    if (!this.closed) {
      if (this.waiter !== null) {
        let w = this.waiter;
        this.waiter = null, w(frame);
        return;
      }
      this.queue.push(frame), this.queuedBytes += frame.length;
    }
  }
  receive() {
    let next = this.queue.shift();
    return next !== void 0 ? (this.queuedBytes -= next.length, this.roomChanged(), Promise.resolve(next)) : this.closed ? Promise.resolve(null) : new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
  close() {
    if (this.closed = !0, this.roomChanged(), this.waiter !== null) {
      let w = this.waiter;
      this.waiter = null, w(null);
    }
  }
};
async function runXxHandshake(lib, roleConstant, inbound, outbound, staticKeys, tap, tapFrom) {
  let hs = new lib.HandshakeState(NOISE_PROTOCOL_NAME, roleConstant), send = (frame) => {
    tap?.(tapFrom, frame), outbound.push(frame);
  }, recv = async () => {
    let frame = await inbound.receive();
    if (frame === null)
      throw new SessionError("peer closed during handshake");
    return frame;
  };
  try {
    if (hs.Initialize(NOISE_PROLOGUE, staticKeys.privateKey, null, null), roleConstant === lib.constants.NOISE_ROLE_INITIATOR) {
      send(hs.WriteMessage(NOISE_PROLOGUE));
      let m2;
      try {
        m2 = await recv();
      } catch (e) {
        throw new HandshakeFailedError("closed", { cause: e });
      }
      if (startsWithBytes(m2, VERSION_REFUSAL_MAGIC)) throw new IncompatibleVersionError();
      if (equalBytes(m2, SESSION_KILL_FRAME)) throw new HandshakeFailedError("closed");
      try {
        hs.ReadMessage(m2);
      } catch (e) {
        throw e instanceof Error && e.message === "NOISE_ERROR_MAC_FAILURE" && m2.length === XX_MESSAGE2_BYTES ? new IncompatibleVersionError({ cause: e }) : new HandshakeFailedError("unexpected", { cause: e });
      }
      send(hs.WriteMessage(null));
    } else {
      let first = await recv(), tag;
      try {
        tag = hs.ReadMessage(first, !0);
      } catch (e) {
        throw new HandshakeFailedError("unexpected", { cause: e });
      }
      let noTag = first.length === XX_MESSAGE1_EMPTY_BYTES && (tag === null || tag.length === 0), otherTag = tag !== null && startsWithBytes(tag, TAG_FAMILY_PREFIX) && !equalBytes(tag, NOISE_PROLOGUE);
      if (noTag || otherTag) throw new IncompatibleVersionError();
      if (tag === null || !equalBytes(tag, NOISE_PROLOGUE))
        throw new HandshakeFailedError("unexpected");
      send(hs.WriteMessage(null)), hs.ReadMessage(await recv(), !0);
    }
    if (hs.GetAction() !== lib.constants.NOISE_ACTION_SPLIT)
      throw new SessionError(
        `handshake did not complete (action=${hs.GetAction()})`
      );
    let handshakeHash = new Uint8Array(hs.GetHandshakeHash()), remoteStaticKey = new Uint8Array(hs.GetRemotePublicKey()), [sendCipher, receiveCipher] = hs.Split();
    return { sendCipher, receiveCipher, handshakeHash, remoteStaticKey };
  } catch (err2) {
    try {
      hs.GetAction() !== lib.constants.NOISE_ACTION_SPLIT && hs.free();
    } catch {
    }
    throw err2;
  }
}
var NoiseSessionTransport = class {
  constructor(sendCipher, receiveCipher, transcriptHash, peerStaticKey, inbound, outbound, label, tap, carrier) {
    this.sendCipher = sendCipher;
    this.receiveCipher = receiveCipher;
    this.transcriptHash = transcriptHash;
    this.peerStaticKey = peerStaticKey;
    this.inbound = inbound;
    this.outbound = outbound;
    this.label = label;
    this.tap = tap;
    this.carrier = carrier;
  }
  sendCipher;
  receiveCipher;
  transcriptHash;
  peerStaticKey;
  inbound;
  outbound;
  label;
  tap;
  carrier;
  dead = !1;
  /** DC-08 Appendix C.2: per-direction fragment state of this session. */
  fragmenter = new Fragmenter();
  reassembler = new Reassembler();
  framesReceived = 0;
  async send(msg) {
    this.assertAlive("send");
    let carrierFailure = this.carrier?.carrierFailure();
    if (carrierFailure !== void 0)
      throw this.markDead(carrierFailure), new SessionError(`${this.label}: send failed, connection broken`, { cause: carrierFailure });
    let plaintext = TEXT_ENCODER.encode(JSON.stringify(msg)), payloads;
    try {
      payloads = this.fragmenter.split(plaintext);
    } catch (err2) {
      throw this.markDead(err2), new SessionError(
        `${this.label}: ${err2 instanceof Error ? err2.message : String(err2)}`,
        { cause: err2 }
      );
    }
    let frames = [];
    try {
      for (let p of payloads) frames.push(this.sendCipher.EncryptWithAd(EMPTY_AD, p));
    } catch (err2) {
      throw this.markDead(err2), new SessionError(`${this.label}: encrypt failed`, { cause: err2 });
    }
    for (let frame of frames)
      this.tap?.("session", frame), this.outbound.push(frame);
  }
  async receive() {
    this.assertAlive("receive");
    let plaintextBytes;
    for (; ; ) {
      let frame = await this.inbound.receive();
      if (frame === null) {
        if (this.reassembler.incomplete)
          throw this.markDead(new Error("closed mid-message")), new SessionError(`${this.label}: peer closed in the middle of a message`);
        return null;
      }
      this.framesReceived++;
      let payload;
      try {
        payload = this.receiveCipher.DecryptWithAd(EMPTY_AD, frame);
      } catch (err2) {
        throw this.markDead(err2), new SessionError(`${this.label}: decryption failed`, {
          cause: err2
        });
      }
      let complete;
      try {
        complete = this.reassembler.accept(payload);
      } catch (err2) {
        throw this.markDead(err2), new SessionError(
          `${this.label}: ${err2 instanceof Error ? err2.message : String(err2)}`,
          { cause: err2 }
        );
      }
      if (complete !== null) {
        plaintextBytes = complete;
        break;
      }
    }
    let msg;
    try {
      msg = JSON.parse(TEXT_DECODER.decode(plaintextBytes));
    } catch (err2) {
      throw this.markDead(err2), new SessionError(`${this.label}: decrypted frame is not JSON`, {
        cause: err2
      });
    }
    if (typeof msg != "object" || msg === null || typeof msg.type != "string")
      throw this.markDead(new Error("bad message shape")), new SessionError(`${this.label}: decrypted frame is not a SyncMessage`);
    return msg;
  }
  /**
   * DC-08 Appendix C.3 idle bound: Noise frames (whole or fragment) taken
   * from the carrier so far. The engine's idle wait treats a change as
   * peer activity.
   */
  receivedFrames() {
    return this.framesReceived;
  }
  handshakeHash() {
    return new Uint8Array(this.transcriptHash);
  }
  remoteStaticKey() {
    return new Uint8Array(this.peerStaticKey);
  }
  isDead() {
    return this.dead;
  }
  injectInboundFrame(frame) {
    this.inbound.push(frame);
  }
  assertAlive(op) {
    if (this.dead)
      throw new SessionError(
        `${this.label}: ${op} on dead session (DC-05 \xA76.3 fail-closed)`
      );
  }
  markDead(_cause) {
    this.dead = !0;
    try {
      this.sendCipher.free(), this.receiveCipher.free();
    } catch {
    }
  }
};
async function handshakeOverTransport(role, inner, identitySeed) {
  let lib = await loadNoiseLibrary(), statics = noiseStaticsFromIdentity(identitySeed), isInitiator = role === "initiator", roleConstant = isInitiator ? lib.constants.NOISE_ROLE_INITIATOR : lib.constants.NOISE_ROLE_RESPONDER, inbound = new FrameQueue(), outQ = [], waiting = null, inFlight = !1, framesSent = 0, pumpEnd = null, drainWaiters = [], settleDrain = () => {
    if (pumpEnd === null && (inFlight || outQ.length > 0)) return;
    let ws = drainWaiters;
    drainWaiters = [];
    for (let w of ws)
      pumpEnd?.kind === "failed" ? w.reject(pumpEnd.error) : w.resolve(pumpEnd === null ? { kind: "drained" } : pumpEnd);
  }, pushOut = (frame) => {
    if (pumpEnd !== null) {
      pumpEnd.kind === "peer-closed" && pumpEnd.unsent++;
      return;
    }
    if (waiting) {
      let w = waiting;
      waiting = null, w(frame);
    } else
      outQ.push(frame);
  };
  (async () => {
    for (; ; ) {
      let frame = outQ.length > 0 ? outQ.shift() : await new Promise((resolve) => {
        waiting = resolve;
      });
      inFlight = !0;
      try {
        await inner.send(frame);
      } catch (err2) {
        throw outQ.unshift(frame), err2;
      } finally {
        inFlight = !1;
      }
      framesSent++, settleDrain();
    }
  })().catch((err2) => {
    let unsent = outQ.length;
    outQ.length = 0, err2 instanceof CarrierClosedError ? pumpEnd = { kind: "peer-closed", unsent } : (pumpEnd = { kind: "failed", error: err2 }, console.warn(
      "[tide] sync outbound pump failed (carrier error, session fails closed):",
      err2 instanceof Error ? err2.message : String(err2)
    ), inbound.push(SESSION_KILL_FRAME)), settleDrain();
  }), (async () => {
    try {
      for (; ; ) {
        let frame;
        try {
          await inbound.whenRoom(), frame = await inner.receive();
        } catch (err2) {
          if (err2 instanceof FramingError) {
            inbound.push(SESSION_KILL_FRAME);
            break;
          }
          throw err2;
        }
        if (frame === null) break;
        inbound.push(frame);
      }
    } finally {
      inbound.close();
    }
  })().catch(() => {
  });
  let fakeQueue = { push: pushOut }, result = await runXxHandshake(
    lib,
    roleConstant,
    inbound,
    fakeQueue,
    statics,
    void 0,
    isInitiator ? "initiator" : "responder"
  );
  return {
    sendCipher: result.sendCipher,
    receiveCipher: result.receiveCipher,
    handshakeHash: () => new Uint8Array(result.handshakeHash),
    remoteStaticKey: () => new Uint8Array(result.remoteStaticKey),
    isDead: () => !1,
    // cipher states throw once freed/exhausted
    outbound: fakeQueue,
    inbound,
    drain: () => new Promise((resolve, reject) => {
      drainWaiters.push({ resolve, reject }), settleDrain();
    }),
    framesSent: () => framesSent,
    carrierFailure: () => pumpEnd?.kind === "failed" ? pumpEnd.error : void 0
  };
}
var FramingError = class extends Error {
  constructor(message) {
    super(message), this.name = "FramingError";
  }
}, CarrierClosedError = class extends Error {
  constructor(message) {
    super(message), this.name = "CarrierClosedError";
  }
}, SESSION_KILL_FRAME = new TextEncoder().encode(
  "__TIDE_CARRIER_FAILED__"
);

// src/persistence/identity_switch.ts
import {
  accessSync,
  constants,
  existsSync as existsSync2,
  mkdirSync,
  readFileSync as readFileSync2,
  renameSync as renameSync2,
  statSync,
  statfsSync,
  unlinkSync as unlinkSync2
} from "node:fs";
import { basename, dirname, join as join2 } from "node:path";

// src/persistence/restore_state.ts
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
var MARKER_FILE = "restore_warning.json", SENT_MARK_FILE = "sent_mark", EDITING_OFF_TEXT = "Editing is off until you Start fresh.", SYNC_PAUSED_TEXT = "Syncing is paused on this device until you Start fresh.";
function writeFileAtomic(path, data, mode = 384) {
  let tmp = `${path}.tmp`;
  try {
    unlinkSync(tmp);
  } catch {
  }
  let fd = openSync(tmp, "w", mode);
  try {
    writeFileSync(fd, data), fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}
function fsyncDir(dir) {
  if (process.platform !== "win32")
    try {
      let fd = openSync(dir, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
    }
}
function parseSentMark(text) {
  let t = text.trim();
  return /^\d{1,15}$/.test(t) ? Number(t) : 0;
}
var RestoreState = class {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.marker = this.readMarkerFile();
  }
  dataDir;
  marker;
  /** Set when the identity record does not match the key and trusted peers exist (design 2.7 a). */
  mismatch = null;
  /** True for this run when the identity record was re-bound because the key file had gone (zero trusted peers). */
  identityRebound = !1;
  /** True once Start fresh has been journalled: nothing may start again in this process. */
  switching = !1;
  /** An own change was made inside a larger transaction: the high-water file is settled after it ended. */
  highWaterDirty = !1;
  /** The highest own change number known outside the database (the allocator never goes below it). */
  highWater = 0;
  get markerPath() {
    return join(this.dataDir, MARKER_FILE);
  }
  get sentMarkPath() {
    return join(this.dataDir, SENT_MARK_FILE);
  }
  readMarkerFile() {
    if (!existsSync(this.markerPath)) return null;
    try {
      let m = JSON.parse(readFileSync(this.markerPath, "utf8"));
      return {
        peerId: typeof m.peerId == "string" ? m.peerId : null,
        peerClaim: typeof m.peerClaim == "number" ? m.peerClaim : 0,
        ownMax: typeof m.ownMax == "number" ? m.ownMax : 0,
        source: m.source === "session" ? "session" : "startup",
        at: typeof m.at == "number" ? m.at : 0
      };
    } catch {
      return { peerId: null, peerClaim: 0, ownMax: 0, source: "startup", at: 0 };
    }
  }
  warning() {
    return this.marker;
  }
  /** Sync paused, editing off: a restore warning, an identity mismatch, or a switch in progress. */
  paused() {
    return this.marker !== null || this.mismatch !== null || this.switching;
  }
  /** Record a warning. The first one wins: a second witness leaves ONE warning (test 23). */
  raise(m) {
    return this.marker !== null ? !1 : (writeFileAtomic(this.markerPath, JSON.stringify(m)), fsyncDir(this.dataDir), this.marker = m, !0);
  }
  readSentMark() {
    try {
      return parseSentMark(readFileSync(this.sentMarkPath, "utf8"));
    } catch {
      return 0;
    }
  }
  sentMarkExists() {
    return existsSync(this.sentMarkPath);
  }
  /** Write the high-water number (temp + rename; the fsync happens at start and shutdown, see flushSentMark). */
  writeSentMark(n2) {
    let tmp = `${this.sentMarkPath}.tmp`;
    writeFileSync(tmp, String(n2), { mode: 384 }), renameSync(tmp, this.sentMarkPath);
  }
  /**
   * Settle the high-water file after a request ended: when an own change was made inside a larger transaction
   * (conflict resolve, undo ...), read the COMMITTED highest own number back from the database (a rolled-back
   * number never counts) and advance the file. Nothing to do when no such change happened.
   */
  settleHighWater(db, selfId) {
    if (!this.highWaterDirty || db.inTransaction) return;
    this.highWaterDirty = !1;
    let own = db.prepare("SELECT COALESCE(MAX(local_seq), 0) AS m FROM changes WHERE device_id = ?").get(selfId).m;
    if (own > this.highWater) {
      this.highWater = own;
      try {
        this.writeSentMark(own);
      } catch {
      }
    }
  }
  /** fsync the high-water file (start and shutdown). */
  flushSentMark() {
    try {
      let fd = openSync(this.sentMarkPath, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
    }
  }
  /** Remove the marker (Start fresh only, called by the identity-switch roll-forward through the file system). */
  static removeMarkerFile(dataDir) {
    try {
      unlinkSync(join(dataDir, MARKER_FILE));
    } catch {
    }
  }
}, StartupFilesError = class extends Error {
  constructor(file) {
    super(`could not write ${file}; close other programs that use Tide's folder`);
    this.file = file;
    this.name = "StartupFilesError";
  }
  file;
}, startupWaitLeftMs = 2e4;
function startupWait(ms) {
  return ms > startupWaitLeftMs ? !1 : (startupWaitLeftMs -= ms, ms > 0 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), !0);
}
function retryStartupWrite(file, fn, tries = 10, waitMs = 500) {
  for (let i = 0; ; i++)
    try {
      return fn();
    } catch (e) {
      let code = e.code;
      if ((code === "EBUSY" || code === "EPERM") && i + 1 < tries && startupWait(waitMs)) continue;
      throw new StartupFilesError(file);
    }
}

// src/persistence/identity_switch.ts
var INTENT_FILE = "fresh_start.intent", KEY_FILE_NAME = "device_identity.key", EXIT_FRESH_START = 75, EXIT_SWITCH_FAILED = 76, EXIT_JOURNAL_DAMAGED = 77, EXIT_FILES_LOCKED = 78, EXIT_KEY_UNREADABLE = 79, JOURNAL_MISMATCH_TEXT = "identity switch journal does not match this installation", NO_PEER_TEXT = "Pair another device first. Start fresh gets your calendar back from your other devices.", SwitchError = class extends Error {
  /** "journal": damaged/foreign journal (nothing moved). "files": a file could not be moved or written. */
  constructor(message, kind = "refused") {
    super(message);
    this.kind = kind;
    this.name = "SwitchError";
  }
  kind;
}, KeyUnreadableError = class extends Error {
  constructor(message) {
    super(message), this.name = "KeyUnreadableError";
  }
};
function exitCodeFor(e) {
  return e instanceof KeyUnreadableError ? EXIT_KEY_UNREADABLE : e instanceof SwitchError && e.kind === "journal" ? EXIT_JOURNAL_DAMAGED : EXIT_SWITCH_FAILED;
}
function installationFiles({ dbPath, dataDir }) {
  return [
    dbPath,
    `${dbPath}-wal`,
    `${dbPath}-shm`,
    `${dbPath}.device_id`,
    // legacy marker (event_core.ts)
    join2(dataDir, KEY_FILE_NAME),
    join2(dataDir, SENT_MARK_FILE)
  ];
}
function stamp(d) {
  let p = (n2) => String(n2).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function upFrontChecks(paths) {
  let intent = join2(paths.dataDir, INTENT_FILE);
  if (existsSync2(intent)) throw new SwitchError("A fresh start is already under way.");
  let cannotMove = "Tide cannot move its files on this disk. Nothing was changed.";
  try {
    let dataDev = statSync(paths.dataDir).dev;
    if (statSync(dirname(paths.dbPath)).dev !== dataDev) throw new SwitchError(cannotMove);
    accessSync(paths.dataDir, constants.W_OK), accessSync(dirname(paths.dbPath), constants.W_OK);
    let free = statfsSync(paths.dataDir);
    if (free.bavail * free.bsize < 1024 * 1024) throw new SwitchError(cannotMove);
  } catch (e) {
    throw e instanceof SwitchError ? e : new SwitchError(cannotMove);
  }
}
function writeIntent(paths, oldId, now = /* @__PURE__ */ new Date()) {
  let next = generateIdentity(), intent = {
    v: 1,
    old_id: oldId,
    new_id: next.deviceId,
    new_seed: Buffer.from(next.privateKey).toString("hex"),
    previous: `previous-${stamp(now)}`,
    files: installationFiles(paths)
  };
  if (existsSync2(join2(paths.dataDir, intent.previous)))
    throw new SwitchError("Tide already started fresh a moment ago. Nothing was changed; wait a few seconds and press Start fresh again.");
  try {
    writeFileAtomic(join2(paths.dataDir, INTENT_FILE), JSON.stringify(intent)), fsyncDir(paths.dataDir);
  } catch {
    try {
      unlinkSync2(join2(paths.dataDir, `${INTENT_FILE}.tmp`));
    } catch {
    }
    throw new SwitchError("Tide could not write its notes for starting fresh. Nothing was changed.");
  }
  return { newId: next.deviceId };
}
function renameBounded(src, dst, tries = 10, waitMs = 500) {
  for (let i = 0; ; i++)
    try {
      renameSync2(src, dst);
      return;
    } catch (e) {
      let code = e.code;
      if ((code === "EBUSY" || code === "EPERM") && i + 1 < tries && startupWait(waitMs)) continue;
      throw new SwitchError(`could not move ${basename(src)}; close other programs that use Tide's folder`, "files");
    }
}
function readIntent(dataDir) {
  let raw;
  try {
    raw = JSON.parse(readFileSync2(join2(dataDir, INTENT_FILE), "utf8"));
  } catch {
    throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  }
  let i = raw;
  if (!(typeof raw == "object" && raw !== null && i.v === 1 && typeof i.old_id == "string" && typeof i.new_id == "string" && typeof i.new_seed == "string" && /^[0-9a-f]{64}$/.test(i.new_seed) && typeof i.previous == "string" && /^previous-[0-9-]+$/.test(i.previous) && Array.isArray(i.files) && i.files.every((f) => typeof f == "string"))) throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  return i;
}
function rollForward(paths) {
  let { dataDir } = paths;
  try {
    unlinkSync2(join2(dataDir, `${INTENT_FILE}.tmp`));
  } catch {
  }
  if (!existsSync2(join2(dataDir, INTENT_FILE))) return !1;
  let intent = readIntent(dataDir), mine = installationFiles(paths);
  if (intent.files.length !== mine.length || intent.files.some((f, i) => f !== mine[i]))
    throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  let seed = Buffer.from(intent.new_seed, "hex");
  if (identityFromPrivateKey(new Uint8Array(seed)).deviceId !== intent.new_id) throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  let keyPath = join2(dataDir, KEY_FILE_NAME);
  if (existsSync2(keyPath)) {
    let keyId;
    try {
      keyId = identityFromPrivateKey(new Uint8Array(readFileSync2(keyPath))).deviceId;
    } catch {
      throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
    }
    if (keyId !== intent.old_id && keyId !== intent.new_id) throw new SwitchError(JOURNAL_MISMATCH_TEXT, "journal");
  }
  let prev = join2(dataDir, intent.previous);
  mkdirSync(prev, { recursive: !0 });
  let keyBefore = existsSync2(keyPath);
  for (let f of intent.files)
    existsSync2(f) && (f === keyPath && keyBefore && identityFromPrivateKey(new Uint8Array(readFileSync2(f))).deviceId === intent.new_id || renameBounded(f, join2(prev, basename(f))));
  fsyncDir(dataDir), fsyncDir(prev), existsSync2(keyPath) || (writeFileAtomic(keyPath, seed, 384), fsyncDir(dataDir));
  try {
    unlinkSync2(join2(dataDir, MARKER_FILE));
  } catch {
  }
  return unlinkSync2(join2(dataDir, INTENT_FILE)), fsyncDir(dataDir), !0;
}

// src/network/sync_runtime.ts
var KEY_FILE = "device_identity.key", SYNC_DEFAULT_PORT = 47471, MAX_FRAME = 65535, MAX_UNAUTHENTICATED = 16, MAX_FINISHED_WAITING = 32, MAX_LISTENER_CONNECTIONS = MAX_UNAUTHENTICATED + 16 + MAX_FINISHED_WAITING, PRE_AUTH_MAX_FRAME = 4 * 1024, HANDSHAKE_FRAMES_INITIATOR = 1, HANDSHAKE_FRAMES_RESPONDER = 2, KEY_PERMANENT_READ_ERRORS = /* @__PURE__ */ new Set(["EACCES", "EISDIR", "ELOOP", "ENOTDIR"]);
function loadOrCreateIdentity(dataDir) {
  let path = join3(dataDir, KEY_FILE), bytes = null;
  try {
    bytes = readFileSync3(path);
  } catch (e) {
    let code = e.code;
    if (code !== "ENOENT")
      throw code !== void 0 && KEY_PERMANENT_READ_ERRORS.has(code) ? new KeyUnreadableError(`The key file ${path} cannot be read (${code}). Nothing was changed.`) : e;
  }
  if (bytes !== null) {
    if (bytes.length !== 32)
      throw new KeyUnreadableError(`The key file ${path} is damaged (${bytes.length} bytes instead of 32). Nothing was changed.`);
    return identityFromPrivateKey(new Uint8Array(bytes));
  }
  let id = generateIdentity();
  return writeFileAtomic(path, id.privateKey, 384), fsyncDir(dataDir), id;
}
var network = initialNetwork(), dialSockets = 0;
function initialNetwork() {
  return { wifi: process.env.TIDE_NETWORK_INITIAL !== "none", ipv4: null };
}
function setNetworkState(wifi, ipv4) {
  let before = network.wifi;
  return network = { wifi, ipv4 }, before;
}
function networkAllowsDial() {
  return network.wifi;
}
function dialSocketCount() {
  return dialSockets;
}
var NO_NETWORK_TEXT = "No Wi-Fi connection, so Tide did not try to reach the other device.";
function socketFraming(sock, preAuthFrames) {
  let buffer = Buffer.alloc(0), notify = null, closed = !1, paused = !1, failed = !1, wake = () => {
    if (notify) {
      let n2 = notify;
      notify = null, n2();
    }
  }, fail2 = (err2) => {
    closed = !0, err2 && (failed = !0), wake();
  }, framesIn = 0, intakeStopped = !1, limitNow = () => framesIn < preAuthFrames ? PRE_AUTH_MAX_FRAME : MAX_FRAME, headerOk = () => {
    if (buffer.length < 4 || buffer.readUInt32BE(0) <= limitNow()) return !0;
    failed = !0;
    try {
      sock.resetAndDestroy();
    } catch {
      sock.destroy();
    }
    return !1;
  }, hasFrame = () => buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0);
  sock.on("data", (chunk) => {
    intakeStopped || (buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]), headerOk() && (hasFrame() && !paused && (paused = !0, sock.pause()), wake()));
  }), sock.on("close", () => fail2()), sock.on("error", () => fail2(!0)), sock.on("end", () => fail2());
  let closedError = () => failed ? new FramingError("sync carrier failed (RST/socket error/oversize frame)") : new CarrierClosedError("sync connection already closed"), cut = () => {
    if (!hasFrame()) return null;
    let len = buffer.readUInt32BE(0), frame = new Uint8Array(buffer.subarray(4, 4 + len));
    return buffer = buffer.subarray(4 + len), framesIn++, headerOk() && paused && !hasFrame() && !intakeStopped && (paused = !1, sock.resume()), frame;
  };
  return {
    stopIntake() {
      intakeStopped = !0, buffer = Buffer.alloc(0), (paused || sock.isPaused()) && (paused = !1, sock.resume());
    },
    /**
     * Resolves when the frame has been handed to the kernel (the write
     * callback). DC-08 Appendix C.6: rejects with CarrierClosedError when
     * the connection was closed cleanly before the write, FramingError when
     * the carrier failed. Header and frame go out in ONE write, so a peer
     * FIN can never land between them.
     */
    async send(frame) {
      if (failed || closed || sock.destroyed || sock.writableEnded) throw closedError();
      let head = Buffer.alloc(4);
      head.writeUInt32BE(frame.length, 0);
      try {
        await new Promise((resolve, reject) => {
          sock.write(Buffer.concat([head, frame]), (e) => e ? reject(e) : resolve());
        });
      } catch {
        throw await new Promise((r) => setImmediate(r)), closedError();
      }
    },
    async receive() {
      for (; ; ) {
        let f = cut();
        if (f !== null) return f;
        if (closed && failed) throw new FramingError("sync carrier failed (RST/socket error/oversize frame)");
        if (closed) return null;
        await new Promise((resolve) => {
          notify = resolve;
        });
      }
    }
  };
}
var SyncDrainStalledError = class extends Error {
  constructor(idleMs) {
    super(`sync connection stalled while sending the last messages (no progress for ${idleMs}ms)`), this.name = "SyncDrainStalledError";
  }
};
async function drainQueued(raw, idleMs) {
  let drained = raw.drain(), seen = raw.framesSent();
  for (; ; ) {
    let timer, tick = new Promise((r) => {
      timer = setTimeout(() => r("tick"), idleMs);
    });
    try {
      if (await Promise.race([drained, tick]) !== "tick") return;
    } finally {
      clearTimeout(timer);
    }
    let now = raw.framesSent();
    if (now === seen)
      throw drained.catch(() => {
      }), new SyncDrainStalledError(idleMs);
    seen = now;
  }
}
function resetSocket(sock) {
  try {
    sock.resetAndDestroy();
  } catch {
    sock.destroy();
  }
}
function refusalSender(sock) {
  return new Promise((resolve, reject) => {
    let head = Buffer.alloc(4);
    head.writeUInt32BE(VERSION_REFUSAL_FRAME.length, 0), sock.write(Buffer.concat([head, Buffer.from(VERSION_REFUSAL_FRAME)]), (e) => {
      e ? reject(e) : (sock.end(), resolve());
    });
  });
}
function closers(sock, raw, stopIntake, onFinished) {
  let finishing, finish = () => (finishing === void 0 && (stopIntake(), finishing = drainQueued(raw, SYNC_IDLE_TIMEOUT_MS).then(() => {
    sock.end(), onFinished?.();
  })), finishing);
  return {
    finish,
    done: () => {
      finish().catch((err2) => {
        console.warn(
          "[tide] sync connection could not deliver its last messages; resetting:",
          err2 instanceof Error ? err2.message : String(err2)
        ), resetSocket(sock);
      });
    },
    refuse: () => {
      stopIntake(), sock.once("finish", () => sock.destroy()), finish().catch(() => resetSocket(sock));
    },
    destroy: () => sock.destroy(),
    reset: () => resetSocket(sock)
  };
}
function evictOldest(set, max, reset) {
  for (; set.size > max; ) {
    let oldest = set.values().next().value;
    set.delete(oldest), reset ? oldest.resetAndDestroy() : oldest.destroy();
  }
}
var dialedFinished = /* @__PURE__ */ new Set();
function serveSync(identitySeed, port, onSession) {
  let unauthenticated = /* @__PURE__ */ new Set(), finishedWaiting = /* @__PURE__ */ new Set(), server = createServer((sock) => {
    unauthenticated.add(sock), evictOldest(unauthenticated, MAX_UNAUTHENTICATED, !0), sock.once("close", () => {
      unauthenticated.delete(sock), finishedWaiting.delete(sock);
    });
    let deadline = setTimeout(() => sock.destroy(), SYNC_IDLE_TIMEOUT_MS);
    sock.once("close", () => clearTimeout(deadline)), (async () => {
      try {
        let inner = socketFraming(sock, HANDSHAKE_FRAMES_RESPONDER), raw = await handshakeOverTransport(
          "responder",
          inner,
          identitySeed
        );
        clearTimeout(deadline), unauthenticated.delete(sock), onSession({
          raw,
          transport: new NoiseSessionTransport(
            raw.sendCipher,
            raw.receiveCipher,
            raw.handshakeHash(),
            raw.remoteStaticKey(),
            raw.inbound,
            raw.outbound,
            "responder",
            void 0,
            raw
          ),
          json: makeJsonChannel(raw),
          ...closers(sock, raw, inner.stopIntake, () => {
            sock.destroyed || (finishedWaiting.add(sock), evictOldest(finishedWaiting, MAX_FINISHED_WAITING, !1));
          })
        });
      } catch (err2) {
        if (err2 instanceof IncompatibleVersionError && !sock.destroyed) {
          console.error(
            "[tide] refused a connection: the other device runs an incompatible version of Tide"
          );
          let stop = () => {
            sock.destroy();
          };
          sock.once("finish", stop), refusalSender(sock).catch(stop);
          return;
        }
        sock.destroy();
      }
    })();
  });
  return server.maxConnections = MAX_LISTENER_CONNECTIONS, new Promise((resolve, reject) => {
    server.once("error", reject), server.listen(port, () => {
      let addr = server.address(), actualPort = typeof addr == "object" && addr !== null ? addr.port : port;
      resolve({ actualPort, close: () => server.close() });
    });
  });
}
async function connectSync(identitySeed, host, port, signal) {
  if (signal?.throwIfAborted(), !network.wifi) throw new Error(NO_NETWORK_TEXT);
  dialSockets++;
  let sock = await new Promise((resolve, reject) => {
    let s = connect({ host, port }, () => resolve(s));
    s.once("error", reject), signal?.addEventListener("abort", () => s.destroy(new Error("connection attempt given up")), { once: !0 });
  }), inner = socketFraming(sock, HANDSHAKE_FRAMES_INITIATOR), raw;
  try {
    raw = await handshakeOverTransport("initiator", inner, identitySeed);
  } catch (err2) {
    throw err2 instanceof IncompatibleVersionError && console.error(
      `[tide] could not sync with ${host}:${port}: the other device runs an incompatible version of Tide`
    ), sock.destroy(), err2;
  }
  return {
    raw,
    transport: new NoiseSessionTransport(
      raw.sendCipher,
      raw.receiveCipher,
      raw.handshakeHash(),
      raw.remoteStaticKey(),
      raw.inbound,
      raw.outbound,
      "initiator",
      void 0,
      raw
    ),
    json: makeJsonChannel(raw),
    ...closers(sock, raw, inner.stopIntake, () => {
      sock.destroyed || (dialedFinished.add(sock), sock.once("close", () => dialedFinished.delete(sock)), evictOldest(dialedFinished, MAX_FINISHED_WAITING, !1));
    })
  };
}
function jdbg(m) {
  globalThis.__TIDE_JDBG && console.error("[json]", m);
}
function describeFrame(obj, serializedLength) {
  return `${typeof obj == "object" && obj !== null && !Array.isArray(obj) ? `keys=[${Object.keys(obj).join(",")}]` : `type=${obj === null ? "null" : Array.isArray(obj) ? "array" : typeof obj}`} len=${serializedLength}`;
}
function makeJsonChannel(raw) {
  let enc = new TextEncoder(), dec = new TextDecoder(), dead = !1, kill = () => {
    dead = !0;
    try {
      raw.sendCipher.free(), raw.receiveCipher.free();
    } catch {
    }
  };
  return {
    async send(obj) {
      let text = JSON.stringify(obj);
      if (jdbg("send " + describeFrame(obj, text.length)), dead) throw new Error("json channel dead");
      let frame = raw.sendCipher.EncryptWithAd(
        new Uint8Array(0),
        enc.encode(text)
      );
      raw.outbound.push(frame);
    },
    async receive() {
      if (dead)
        throw jdbg("receive on dead"), new Error("json channel dead");
      let frame = await raw.inbound.receive();
      if (frame === null)
        return jdbg("receive -> null (closed)"), null;
      let plain;
      try {
        plain = raw.receiveCipher.DecryptWithAd(new Uint8Array(0), frame);
      } catch (err2) {
        throw kill(), new Error(`json channel decrypt failed (fail-closed): ${String(err2)}`);
      }
      let text = dec.decode(plain), obj = JSON.parse(text);
      return jdbg("receive ok " + describeFrame(obj, text.length)), obj;
    },
    async receiveBounded(maxCipherBytes) {
      if (dead) return { ok: !1 };
      let frame = await raw.inbound.receive();
      if (frame === null)
        return jdbg("receive -> null (closed)"), { ok: !1 };
      if (frame.length > maxCipherBytes)
        return jdbg(`receive oversize len=${frame.length}`), kill(), { ok: !1 };
      let text;
      try {
        text = dec.decode(raw.receiveCipher.DecryptWithAd(new Uint8Array(0), frame));
      } catch {
        return jdbg("receive decrypt failed"), kill(), { ok: !1 };
      }
      try {
        let obj = JSON.parse(text);
        return jdbg("receive ok " + describeFrame(obj, text.length)), { ok: !0, value: obj };
      } catch {
        return jdbg(`receive not json len=${text.length}`), { ok: !1 };
      }
    }
  };
}
function makePairingPayload(identity, port) {
  return {
    v: 2,
    device_id: identity.deviceId,
    public_key: Buffer.from(identity.publicKey).toString("base64"),
    connect: { ip: network.ipv4 ?? localIpHint(), port }
    // DC-28 P5: no "name" — the code travels through screens/clipboards.
  };
}
function localIpHint() {
  for (let list of Object.values(networkInterfaces()))
    for (let net of list ?? [])
      if (net.family === "IPv4" && !net.internal) return net.address;
  return "127.0.0.1";
}

// src/network/endpoint_bridge.ts
import { isIP } from "node:net";

// src/network/discovery.ts
import { createHash as createHash3, randomBytes as randomBytes4 } from "node:crypto";
var PROTOCOL_VERSION = "1", MAX_TXT_VALUE_BYTES = 64, TXT_KEY_PV = "pv", TXT_KEY_DN = "dn";
function instancePrefix(deviceId) {
  return createHash3("sha256").update(deviceId, "utf8").digest("hex").slice(0, 8);
}
function buildInstanceName(deviceId) {
  return `${instancePrefix(deviceId)}-${randomBytes4(2).toString("hex")}`;
}
function txtValueByteLength(value) {
  return Buffer.byteLength(value, "utf8");
}
function findForbiddenTxtContent(value) {
  return value.length === 0 ? "empty value" : txtValueByteLength(value) > MAX_TXT_VALUE_BYTES ? `value exceeds ${MAX_TXT_VALUE_BYTES} bytes` : /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) ? "looks like an IP address" : /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+\.?$/.test(value) ? "looks like a hostname" : value.includes("@") ? "contains '@' (email/username material)" : /\d{4}-\d{2}-\d{2}/.test(value) ? "contains a calendar-style date/timestamp" : /^(?:events?|calendars?|collection)\b/i.test(value) ? "calendar metadata keyword" : /^\d+\s+(?:events?|calendars?|entries)/i.test(value) ? "event/collection count" : /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? "looks like a URL" : null;
}
function buildTxtRecord(opts) {
  let txt = { [TXT_KEY_PV]: PROTOCOL_VERSION }, displayName = opts.displayName;
  if (displayName !== void 0 && opts.displayNameOptIn === !0) {
    let reason = findForbiddenTxtContent(displayName);
    if (reason !== null)
      throw new Error(`display name rejected as TXT value: ${reason}`);
    txt[TXT_KEY_DN] = displayName;
  }
  return txt;
}

// src/network/endpoint_bridge.ts
var MAX_CANDIDATES = 4;
function canonicalHost(host) {
  let bare = host.split("%")[0], fam = isIP(bare);
  return fam === 4 ? bare : fam === 6 ? new URL(`http://[${bare}]`).hostname.slice(1, -1) : null;
}
function isLinkLocalOrInvalid(host) {
  let canon = canonicalHost(host);
  if (canon === null) return !0;
  if (!canon.includes(":")) return canon === "0.0.0.0" || canon.startsWith("169.254.");
  if (canon === "::") return !0;
  if (canon.startsWith("::ffff:")) {
    let [hi, lo] = canon.slice(7).split(":");
    if (hi === "a9fe" || hi === "0" && (lo === void 0 || lo === "0")) return !0;
  }
  return (parseInt(canon.split(":")[0] || "0", 16) & 65472) === 65152;
}
function normalizeHosts(hosts) {
  let seen = /* @__PURE__ */ new Set(), v4 = [], v6 = [];
  for (let h2 of hosts) {
    if (typeof h2 != "string" || isLinkLocalOrInvalid(h2)) continue;
    let canon = canonicalHost(h2);
    seen.has(canon) || (seen.add(canon), (canon.includes(":") ? v6 : v4).push(canon));
  }
  return [...v4, ...v6].slice(0, MAX_CANDIDATES);
}
var EndpointCache = class {
  constructor(now = Date.now) {
    this.now = now;
  }
  now;
  entries = /* @__PURE__ */ new Map();
  /**
   * Apply one mdns_event after the instance-prefix prefilter has already
   * attributed it to a device_id. "removed" deletes the entry (the last-known
   * DB row is untouched — §4.2).
   */
  applyEvent(event, deviceId) {
    if (event.kind === "removed") {
      this.entries.delete(event.instance_name);
      return;
    }
    for (let [name, e] of this.entries) e.deviceId === deviceId && this.entries.delete(name);
    this.entries.set(event.instance_name, {
      deviceId,
      hosts: normalizeHosts(Array.isArray(event.hosts) ? event.hosts : []),
      port: event.port,
      expiresAt: this.now() + Math.max(0, event.ttl_ms)
    });
  }
  /**
   * Seed the cache from an mdns_snapshot response (sidecar restart path,
   * §6.3 — idempotent: keyed by instance_name, re-seeding cannot duplicate).
   * Only entries whose instance prefix belongs to a paired peer are applied.
   */
  applySnapshot(entries, expectedPrefixes) {
    let applied = 0;
    for (let e of entries) {
      let deviceId = expectedPrefixes.get(prefixOf(e.instance_name));
      deviceId !== void 0 && (this.applyEvent({ ...e, kind: "added" }, deviceId), applied++);
    }
    return applied;
  }
  /** Live (TTL-valid) entry for a device, if any. Stale entries never resolve. */
  getForDevice(deviceId) {
    let ts = this.now();
    for (let entry of this.entries.values())
      if (entry.deviceId === deviceId && !(entry.expiresAt <= ts))
        return { hosts: entry.hosts, port: entry.port };
  }
  size() {
    return this.entries.size;
  }
};
function prefixOf(instanceName) {
  let dash = instanceName.indexOf("-");
  return dash > 0 ? instanceName.slice(0, dash) : instanceName.slice(0, 8);
}
function matchInstanceToPeer(instanceName, pairedDeviceIds) {
  let prefix = prefixOf(instanceName);
  for (let deviceId of pairedDeviceIds)
    if (instancePrefix(deviceId) === prefix) return deviceId;
}
function resolveCandidates(cache, source, deviceId) {
  let out = [], add2 = (c) => {
    if (isLinkLocalOrInvalid(c.host)) return;
    let host = canonicalHost(c.host);
    out.some((o) => o.host === host && o.port === c.port) || out.push({ host, port: c.port });
  }, last = source.lastKnown(deviceId);
  last !== null && add2({ host: last.host, port: last.port });
  let live = cache.getForDevice(deviceId);
  if (live !== void 0) for (let h2 of live.hosts) add2({ host: h2, port: live.port });
  return out;
}

// src/interop/ics_shared.ts
function isIANAZoneGuard(tz) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }), !0;
  } catch {
    return !1;
  }
}

// src/interop/ics_export.ts
function escapeText(s) {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n").replace(/\r/g, "\\n");
}
function foldLine(line) {
  let enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  let parts = [], chunk = "", width = 0;
  for (let ch of line) {
    let w = enc.encode(ch).length;
    width + w > (parts.length === 0 ? 75 : 74) && (parts.push(chunk), chunk = "", width = 0), chunk += ch, width += w;
  }
  return chunk && parts.push(chunk), parts.join(`\r
 `);
}
var p2 = (n2) => String(n2).padStart(2, "0");
function reminderTrigger(allDay, minutesBefore, atTime) {
  if (!allDay) return minutesBefore === 0 ? "PT0S" : `-PT${minutesBefore}M`;
  let [h2, m] = (atTime ?? "20:00").split(":").map(Number), before = 1440 - (h2 * 60 + m);
  if (before >= 1440) return "-P1D";
  let hh = Math.floor(before / 60), mm = before % 60;
  return `-PT${hh > 0 ? `${hh}H` : ""}${mm > 0 ? `${mm}M` : ""}`;
}
function reminderParts(r, allDay, title) {
  return r === void 0 ? { off: [], alarm: [] } : r.enabled ? {
    off: [],
    alarm: ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(title)}`, `TRIGGER:${reminderTrigger(allDay, r.minutes_before, r.at_time)}`, "END:VALARM"]
  } : { off: [`X-TIDE-REMINDER-OFF:${allDay ? r.at_time ?? "20:00" : r.minutes_before}`], alarm: [] };
}
function utcStamp(ms) {
  let d = new Date(ms);
  return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
}
function wallStamp(dateStr, wall) {
  return `${dateStr.replace(/-/g, "")}T${wall.replace(/:/g, "")}`;
}
function localDateOf(utcMs, tz) {
  try {
    let parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date(utcMs)), get2 = (t) => parts.find((x) => x.type === t)?.value ?? "";
    return `${get2("year")}-${get2("month")}-${get2("day")}`;
  } catch {
    return new Date(utcMs).toISOString().slice(0, 10);
  }
}
function zonedEpochMs(dateStr, wall, tz) {
  let [h2, m, s] = wall.split(":").map(Number), naive = Date.parse(`${dateStr}T${p2(h2)}:${p2(m)}:${p2(s ?? 0)}Z`);
  return Number.isFinite(naive) ? offsetCorrected(naive, tz) : NaN;
}
function offsetCorrected(guess, tz) {
  let off1 = tzOffsetMs(guess, tz), corrected = guess - off1, off2 = tzOffsetMs(corrected, tz);
  return off1 === off2 ? corrected : guess - off2;
}
function tzOffsetMs(utcMs, tz) {
  try {
    let t = Math.floor(utcMs / 1e3) * 1e3, parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour12: !1,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }).formatToParts(new Date(t)), get2 = (t2) => Number(parts.find((x) => x.type === t2)?.value), hour = get2("hour"), dayShift = 0;
    return hour === 24 && (hour = 0, dayShift = 1), Date.UTC(
      get2("year"),
      get2("month") - 1,
      get2("day") + dayShift,
      hour,
      get2("minute"),
      get2("second")
    ) - t;
  } catch {
    return NaN;
  }
}
function isIANAZone(tz) {
  return isIANAZoneGuard(tz ?? "");
}
function exclusiveEndDate(inclusiveYYYYMMDD) {
  let [y, m, d] = inclusiveYYYYMMDD.split("-").map(Number), dt = new Date(Date.UTC(y, m - 1, d));
  return dt.setUTCDate(dt.getUTCDate() + 1), `${dt.getUTCFullYear()}-${p2(dt.getUTCMonth() + 1)}-${p2(dt.getUTCDate())}`;
}
function dateEndOf(occurrenceDate, base) {
  let ms = (d) => Date.parse(`${d}T00:00:00Z`), spanDays = Math.round((ms(base.end_date) - ms(base.start_date ?? base.end_date)) / 864e5);
  return exclusiveEndDate(new Date(ms(occurrenceDate) + spanDays * 864e5).toISOString().slice(0, 10));
}
function vtimezone(tz, aroundMs) {
  let lines = ["BEGIN:VTIMEZONE", `TZID:${tz}`], o0 = tzOffsetMs(aroundMs, tz), year = 365.25 * 864e5;
  function nextTransition(from) {
    let off0 = tzOffsetMs(from, tz);
    if (!Number.isFinite(off0)) return null;
    let step = 15 * 864e5, horizon = from + year, lo = null;
    for (let t = from + step; t <= horizon; t += step) {
      let o = tzOffsetMs(t, tz);
      if (Number.isFinite(o) && o !== off0) {
        lo = t - step;
        break;
      }
    }
    if (lo === null) return null;
    let hi = lo + step;
    for (; hi - lo > 1e3; ) {
      let mid = Math.floor((lo + hi) / 2);
      tzOffsetMs(mid, tz) === off0 ? lo = mid : hi = mid;
    }
    return { at: hi, from_off: off0, to_off: tzOffsetMs(hi, tz) };
  }
  function block(t) {
    let isDst = t.to_off > t.from_off;
    return [
      "BEGIN:" + (isDst ? "DAYLIGHT" : "STANDARD"),
      `DTSTART:${localWallStamp(t.at, tz)}`,
      `TZOFFSETFROM:${fmtOffset(t.from_off)}`,
      `TZOFFSETTO:${fmtOffset(t.to_off)}`,
      `TZNAME:${tz}`,
      "END:" + (isDst ? "DAYLIGHT" : "STANDARD")
    ];
  }
  let t1 = nextTransition(aroundMs);
  if (t1) {
    lines.push(...block(t1));
    let t2 = nextTransition(t1.at + 30 * 864e5);
    t2 && lines.push(...block(t2));
  } else Number.isFinite(o0) && lines.push(
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    `TZOFFSETFROM:${fmtOffset(o0)}`,
    `TZOFFSETTO:${fmtOffset(o0)}`,
    `TZNAME:${tz}`,
    "END:STANDARD"
  );
  return lines.push("END:VTIMEZONE"), lines;
}
function localWallStamp(utcMs, tz) {
  let parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: !1,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(new Date(utcMs)), get2 = (t) => parts.find((x) => x.type === t)?.value ?? "00";
  return `${get2("year")}${get2("month")}${get2("day")}T${get2("hour") === "24" ? "00" : get2("hour")}${get2("minute")}${get2("second")}`;
}
function fmtOffset(ms) {
  let sign = ms < 0 ? "-" : "+", a = Math.abs(ms), totalMin = Math.round(a / 6e4), h2 = Math.floor(totalMin / 60), m = totalMin % 60;
  return `${sign}${p2(h2)}${p2(m)}`;
}
function ruleDatesAmong(e, rule, keys) {
  if (keys.length === 0) return /* @__PURE__ */ new Set();
  let dayOf = (k) => `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`, sorted = [...keys].sort(), date = e.all_day ? e.start_date : isIANAZone(e.tz_id) && e.utc_start_ms != null ? localDateOf(e.utc_start_ms, e.tz_id) : null;
  if (!date) return null;
  let start = `${date}T${e.all_day ? "00:00:00" : (e.start_wall ?? "00:00:00").slice(0, 8)}`;
  try {
    return new Set(expandOccurrences({ series_id: "", base_start_wall: start, tz_id: e.tz_id ?? "", recurrence_rule: rule }, dayOf(sorted[0]), dayOf(sorted[sorted.length - 1])));
  } catch {
    return null;
  }
}
function exportToIcs(input) {
  let calendars = new Map(input.calendars.map((c) => [c.calendar_id, c.title])), seriesByBase = new Map(input.series.map((s) => [s.base_event_id, s])), remByEvent = new Map((input.reminders ?? []).map((r) => [r.event_id, r])), overridesBySeries = /* @__PURE__ */ new Map();
  for (let o of input.overrides) {
    let list = overridesBySeries.get(o.series_id);
    list || overridesBySeries.set(o.series_id, list = []), list.push(o);
  }
  let lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Tide//Calendar Export//EN",
    "CALSCALE:GREGORIAN"
  ], zones = /* @__PURE__ */ new Set();
  for (let e of input.events) isIANAZone(e.tz_id) && zones.add(e.tz_id);
  for (let o of input.overrides) isIANAZone(o.tz_id) && zones.add(o.tz_id);
  for (let tz of zones) lines.push(...vtimezone(tz, input.nowMs));
  let dtstamp = utcStamp(input.nowMs);
  for (let e of input.events) {
    let series = seriesByBase.get(e.event_id), calTitle = calendars.get(e.calendar_id);
    if (lines.push(...vevent(e, calTitle, dtstamp, series?.recurrence_rule, remByEvent.get(e.event_id))), !series) continue;
    let ovs = overridesBySeries.get(series.series_id) ?? [], ruleDates = ruleDatesAmong(e, series.recurrence_rule, ovs.filter((o) => o.cancelled).map((o) => o.recurrence_id));
    for (let o of ovs)
      o.cancelled && ruleDates !== null && !ruleDates.has(o.recurrence_id) || lines.push(...overrideVevent(e, series, o, calTitle, dtstamp, remByEvent.get(e.event_id)));
  }
  return lines.push("END:VCALENDAR"), lines.map(foldLine).join(`\r
`) + `\r
`;
}
function conformRRule(rule, e) {
  if (e.all_day) return rule;
  let m = rule.match(/(^|;)UNTIL=(\d{8})(;|$)/i);
  if (!m) return rule;
  let tz = isIANAZone(e.tz_id) ? e.tz_id : "UTC", startLocal = localWallStamp(e.utc_start_ms ?? 0, tz), hh = Number(startLocal.slice(9, 11)), mi = Number(startLocal.slice(11, 13)), ss = Number(startLocal.slice(13, 15)), untilDate = m[2], [y, mo, d] = [Number(untilDate.slice(0, 4)), Number(untilDate.slice(4, 6)), Number(untilDate.slice(6, 8))], utcMs = wallToUtcMs(Date.UTC(y, mo - 1, d), hh, mi, ss, tz);
  return rule.replace(
    m[0],
    `${m[1]}UNTIL=${utcStamp(utcMs)}${m[3]}`
  );
}
function wallToUtcMs(localMidnightUtcMs, hh, mi, ss, tz) {
  let targetWall = localMidnightUtcMs + (hh * 36e5 + mi * 6e4 + ss * 1e3), u = localMidnightUtcMs - tzOffsetMs(localMidnightUtcMs, tz) + (targetWall - localMidnightUtcMs);
  for (let i = 0; i < 8; i++) {
    let next = targetWall - tzOffsetMs(u, tz);
    if (next === u) break;
    u = next;
  }
  return u;
}
function vevent(e, calTitle, dtstamp, recurrenceRule, reminder) {
  let lines = ["BEGIN:VEVENT"];
  lines.push(`UID:${escapeText(e.event_id)}`), lines.push(`DTSTAMP:${dtstamp}`), lines.push("SEQUENCE:0"), recurrenceRule !== void 0 && lines.push(`RRULE:${conformRRule(recurrenceRule, e)}`);
  let anomalies = [];
  if (e.all_day)
    !e.start_date || !e.end_date ? (anomalies.push("all_day event missing start_date/end_date"), lines.push("DTSTART;VALUE=DATE:19700101", "DTEND;VALUE=DATE:19700102")) : (lines.push(`DTSTART;VALUE=DATE:${e.start_date.replace(/-/g, "")}`), lines.push(`DTEND;VALUE=DATE:${exclusiveEndDate(e.end_date).replace(/-/g, "")}`));
  else if (isIANAZone(e.tz_id) && e.start_wall && e.end_wall && e.utc_start_ms != null) {
    let endDate = e.utc_end_ms != null ? localDateOf(e.utc_end_ms, e.tz_id) : localDateOf(e.utc_start_ms, e.tz_id), startLocal = wallStamp(localDateOf(e.utc_start_ms ?? 0, e.tz_id), e.start_wall), endLocal = wallStamp(endDate, e.end_wall);
    lines.push(`DTSTART;TZID=${e.tz_id}:${startLocal}`), lines.push(`DTEND;TZID=${e.tz_id}:${endLocal}`);
  } else e.utc_start_ms != null && e.utc_end_ms != null ? (lines.push(`DTSTART:${utcStamp(e.utc_start_ms)}`), lines.push(`DTEND:${utcStamp(e.utc_end_ms)}`)) : (anomalies.push("timed event missing utc_start_ms/utc_end_ms"), lines.push("DTSTART:19700101T000000Z", "DTEND:19700101T000000Z"));
  lines.push(`SUMMARY:${escapeText(e.title)}`), e.description !== "" && lines.push(`DESCRIPTION:${escapeText(e.description)}`), calTitle !== void 0 && lines.push(`X-TIDE-CALENDAR:${escapeText(calTitle)}`);
  for (let i = 0; i < anomalies.length; i++)
    lines.push(`X-TIDE-ERROR${anomalies.length > 1 ? `-${i + 1}` : ""}:${escapeText(anomalies[i])}`);
  let rem = reminderParts(reminder, e.all_day, e.title);
  return lines.push(...rem.off, ...rem.alarm), lines.push("END:VEVENT"), lines;
}
function overrideVevent(base, series, o, calTitle, dtstamp, reminder) {
  let lines = ["BEGIN:VEVENT"];
  lines.push(`UID:${escapeText(base.event_id)}`), lines.push(`DTSTAMP:${dtstamp}`), lines.push("SEQUENCE:0");
  let anomalies = [], effTz = isIANAZone(o.tz_id) ? o.tz_id : isIANAZone(base.tz_id) ? base.tz_id : null, ridDate = o.recurrence_id.slice(0, 8), occurrenceDate = `${ridDate.slice(0, 4)}-${ridDate.slice(4, 6)}-${ridDate.slice(6, 8)}`;
  if (lines.push(
    base.all_day ? `RECURRENCE-ID;VALUE=DATE:${ridDate}` : isIANAZone(base.tz_id) ? `RECURRENCE-ID;TZID=${base.tz_id}:${o.recurrence_id}` : `RECURRENCE-ID:${o.recurrence_id}Z`
  ), o.cancelled) {
    if (lines.push("STATUS:CANCELLED"), base.all_day && base.end_date)
      lines.push(`DTSTART;VALUE=DATE:${occurrenceDate.replace(/-/g, "")}`), lines.push(`DTEND;VALUE=DATE:${dateEndOf(occurrenceDate, base).replace(/-/g, "")}`);
    else if (base.utc_start_ms != null && base.utc_end_ms != null) {
      let baseUtcDate = new Date(base.utc_start_ms).toISOString().slice(0, 10), [by, bm, bd] = baseUtcDate.split("-").map(Number), [oy, om, od] = occurrenceDate.split("-").map(Number), dayDeltaMs = Date.UTC(oy, om - 1, od) - Date.UTC(by, bm - 1, bd);
      lines.push(`DTSTART:${utcStamp(base.utc_start_ms + dayDeltaMs)}`), lines.push(`DTEND:${utcStamp(base.utc_end_ms + dayDeltaMs)}`);
    } else
      anomalies.push("cancelled override: base event has no usable time basis");
    lines.push(`SUMMARY:${escapeText(o.title ?? base.title)}`);
  } else {
    let title = o.title ?? base.title, startWall = o.start_wall ?? base.start_wall, endWall = o.end_wall ?? base.end_wall, tz = effTz;
    if (base.all_day) {
      if (base.start_date && base.end_date) {
        let day = o.start_wall && o.start_wall.includes("T") ? o.start_wall.slice(0, 10) : occurrenceDate, endEx = dateEndOf(day, base);
        if (o.end_wall && o.end_wall.includes("T")) {
          let ed2 = o.end_wall.slice(0, 10);
          endEx = o.end_wall.slice(11, 16) === "00:00" && ed2 > day ? ed2 : exclusiveEndDate(ed2);
        }
        lines.push(`DTSTART;VALUE=DATE:${day.replace(/-/g, "")}`), lines.push(`DTEND;VALUE=DATE:${endEx.replace(/-/g, "")}`);
      } else
        anomalies.push("modified all-day override: base missing date columns");
      lines.push(`SUMMARY:${escapeText(title)}`);
    } else if (tz && startWall && endWall) {
      let splitWall = (w, day) => {
        let i = w.indexOf("T"), time = i < 0 ? w : w.slice(i + 1);
        return { day: i < 0 ? day : w.slice(0, i), time: time.length === 5 ? `${time}:00` : time };
      }, sp = splitWall(startWall, occurrenceDate), ep = splitWall(endWall, sp.day);
      !endWall.includes("T") && ep.time < sp.time && (ep = { ...ep, day: new Date(Date.parse(`${sp.day}T00:00:00Z`) + 864e5).toISOString().slice(0, 10) });
      let s = zonedEpochMs(sp.day, sp.time, tz);
      if (o.end_wall == null && Number.isFinite(s) && base.utc_start_ms != null && base.utc_end_ms != null) {
        let w = localWallStamp(s + (base.utc_end_ms - base.utc_start_ms), tz);
        ep = { day: `${w.slice(0, 4)}-${w.slice(4, 6)}-${w.slice(6, 8)}`, time: `${w.slice(9, 11)}:${w.slice(11, 13)}:${w.slice(13, 15)}` };
      }
      let en = zonedEpochMs(ep.day, ep.time, tz);
      Number.isFinite(s) && Number.isFinite(en) ? (lines.push(`DTSTART;TZID=${tz}:${wallStamp(sp.day, sp.time)}`), lines.push(`DTEND;TZID=${tz}:${wallStamp(ep.day, ep.time)}`)) : anomalies.push("modified override: wall times not resolvable"), lines.push(`SUMMARY:${escapeText(title)}`);
    } else if (base.utc_start_ms != null && base.utc_end_ms != null) {
      let baseUtcDate = new Date(base.utc_start_ms).toISOString().slice(0, 10), [by, bm, bd] = baseUtcDate.split("-").map(Number), [oy, om, od] = occurrenceDate.split("-").map(Number), dayDeltaMs = Date.UTC(oy, om - 1, od) - Date.UTC(by, bm - 1, bd);
      lines.push(`DTSTART:${utcStamp(base.utc_start_ms + dayDeltaMs)}`), lines.push(`DTEND:${utcStamp(base.utc_end_ms + dayDeltaMs)}`), lines.push(`SUMMARY:${escapeText(title)}`);
    } else
      anomalies.push("modified override: no resolvable time basis"), lines.push(`SUMMARY:${escapeText(title)}`);
  }
  calTitle !== void 0 && lines.push(`X-TIDE-CALENDAR:${escapeText(calTitle)}`);
  for (let i = 0; i < anomalies.length; i++)
    lines.push(`X-TIDE-ERROR${anomalies.length > 1 ? `-${i + 1}` : ""}:${escapeText(anomalies[i])}`);
  return o.cancelled || lines.push(...reminderParts(reminder, base.all_day, o.title ?? base.title).alarm), lines.push("END:VEVENT"), lines;
}
function buildExportInput(core, nowMs) {
  let events = core.db.prepare(
    `SELECT event_id, calendar_id, title, description, all_day, start_date,
              end_date, start_wall, end_wall, tz_id, utc_start_ms, utc_end_ms
       FROM events ORDER BY utc_start_ms`
  ).all().map((r) => ({ ...r, all_day: r.all_day !== 0 })), calendars = core.db.prepare(
    "SELECT calendar_id, title FROM calendars ORDER BY calendar_id"
  ).all(), series = core.db.prepare(
    "SELECT series_id, base_event_id, recurrence_rule FROM series"
  ).all(), overrides = core.db.prepare(
    `SELECT series_id, recurrence_id, cancelled, title, start_wall, end_wall, tz_id
       FROM occurrence_overrides ORDER BY series_id, recurrence_id`
  ).all().map((o) => ({ ...o, cancelled: o.cancelled !== 0 })), reminders = core.db.prepare(
    `SELECT entity_id AS event_id, minutes_before, enabled, at_time FROM reminders r
       WHERE member_id = (SELECT MIN(member_id) FROM reminders WHERE entity_id = r.entity_id)
         AND entity_id IN (SELECT event_id FROM events)`
  ).all().map((r) => ({ ...r, enabled: r.enabled !== 0 }));
  return { calendars, events, series, overrides, reminders, nowMs };
}

// src/interop/ics_import.ts
import { createHash as createHash4 } from "node:crypto";

// src/interop/windows_zones.ts
var WINDOWS_ZONES = {
  "Dateline Standard Time": "Etc/GMT+12",
  "UTC-11": "Etc/GMT+11",
  "Aleutian Standard Time": "America/Adak",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Marquesas Standard Time": "Pacific/Marquesas",
  "Alaskan Standard Time": "America/Anchorage",
  "UTC-09": "Etc/GMT+9",
  "Pacific Standard Time (Mexico)": "America/Tijuana",
  "UTC-08": "Etc/GMT+8",
  "Pacific Standard Time": "America/Los_Angeles",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time": "America/Denver",
  "Yukon Standard Time": "America/Whitehorse",
  "Central America Standard Time": "America/Guatemala",
  "Central Standard Time": "America/Chicago",
  "Easter Island Standard Time": "Pacific/Easter",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Canada Central Standard Time": "America/Regina",
  "SA Pacific Standard Time": "America/Bogota",
  "Eastern Standard Time (Mexico)": "America/Cancun",
  "Eastern Standard Time": "America/New_York",
  "Haiti Standard Time": "America/Port-au-Prince",
  "Cuba Standard Time": "America/Havana",
  "US Eastern Standard Time": "America/Indianapolis",
  "Turks And Caicos Standard Time": "America/Grand_Turk",
  "Paraguay Standard Time": "America/Asuncion",
  "Atlantic Standard Time": "America/Halifax",
  "Venezuela Standard Time": "America/Caracas",
  "Central Brazilian Standard Time": "America/Cuiaba",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "Newfoundland Standard Time": "America/St_Johns",
  "Tocantins Standard Time": "America/Araguaina",
  "E. South America Standard Time": "America/Sao_Paulo",
  "SA Eastern Standard Time": "America/Cayenne",
  "Argentina Standard Time": "America/Buenos_Aires",
  "Montevideo Standard Time": "America/Montevideo",
  "Magallanes Standard Time": "America/Punta_Arenas",
  "Saint Pierre Standard Time": "America/Miquelon",
  "Bahia Standard Time": "America/Bahia",
  "UTC-02": "Etc/GMT+2",
  "Azores Standard Time": "Atlantic/Azores",
  "Cape Verde Standard Time": "Atlantic/Cape_Verde",
  UTC: "Etc/UTC",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "Sao Tome Standard Time": "Africa/Sao_Tome",
  "Morocco Standard Time": "Africa/Casablanca",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Central European Standard Time": "Europe/Warsaw",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "GTB Standard Time": "Europe/Bucharest",
  "Middle East Standard Time": "Asia/Beirut",
  "Egypt Standard Time": "Africa/Cairo",
  "E. Europe Standard Time": "Europe/Chisinau",
  "Syria Standard Time": "Asia/Damascus",
  "West Bank Standard Time": "Asia/Hebron",
  "South Africa Standard Time": "Africa/Johannesburg",
  "FLE Standard Time": "Europe/Kiev",
  "Israel Standard Time": "Asia/Jerusalem",
  "South Sudan Standard Time": "Africa/Juba",
  "Kaliningrad Standard Time": "Europe/Kaliningrad",
  "Sudan Standard Time": "Africa/Khartoum",
  "Libya Standard Time": "Africa/Tripoli",
  "Namibia Standard Time": "Africa/Windhoek",
  "Jordan Standard Time": "Asia/Amman",
  "Arabic Standard Time": "Asia/Baghdad",
  "Turkey Standard Time": "Europe/Istanbul",
  "Arab Standard Time": "Asia/Riyadh",
  "Belarus Standard Time": "Europe/Minsk",
  "Russian Standard Time": "Europe/Moscow",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Iran Standard Time": "Asia/Tehran",
  "Arabian Standard Time": "Asia/Dubai",
  "Astrakhan Standard Time": "Europe/Astrakhan",
  "Azerbaijan Standard Time": "Asia/Baku",
  "Russia Time Zone 3": "Europe/Samara",
  "Mauritius Standard Time": "Indian/Mauritius",
  "Saratov Standard Time": "Europe/Saratov",
  "Georgian Standard Time": "Asia/Tbilisi",
  "Volgograd Standard Time": "Europe/Volgograd",
  "Caucasus Standard Time": "Asia/Yerevan",
  "Afghanistan Standard Time": "Asia/Kabul",
  "West Asia Standard Time": "Asia/Tashkent",
  "Ekaterinburg Standard Time": "Asia/Yekaterinburg",
  "Pakistan Standard Time": "Asia/Karachi",
  "Qyzylorda Standard Time": "Asia/Qyzylorda",
  "India Standard Time": "Asia/Kolkata",
  "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Kathmandu",
  "Central Asia Standard Time": "Asia/Almaty",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "Omsk Standard Time": "Asia/Omsk",
  "Myanmar Standard Time": "Asia/Yangon",
  "SE Asia Standard Time": "Asia/Bangkok",
  "Altai Standard Time": "Asia/Barnaul",
  "W. Mongolia Standard Time": "Asia/Hovd",
  "North Asia Standard Time": "Asia/Krasnoyarsk",
  "N. Central Asia Standard Time": "Asia/Novosibirsk",
  "Tomsk Standard Time": "Asia/Tomsk",
  "China Standard Time": "Asia/Shanghai",
  "North Asia East Standard Time": "Asia/Irkutsk",
  "Singapore Standard Time": "Asia/Singapore",
  "W. Australia Standard Time": "Australia/Perth",
  "Taipei Standard Time": "Asia/Taipei",
  "Ulaanbaatar Standard Time": "Asia/Ulaanbaatar",
  "Aus Central W. Standard Time": "Australia/Eucla",
  "Transbaikal Standard Time": "Asia/Chita",
  "Tokyo Standard Time": "Asia/Tokyo",
  "North Korea Standard Time": "Asia/Pyongyang",
  "Korea Standard Time": "Asia/Seoul",
  "Yakutsk Standard Time": "Asia/Yakutsk",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "AUS Central Standard Time": "Australia/Darwin",
  "E. Australia Standard Time": "Australia/Brisbane",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "West Pacific Standard Time": "Pacific/Port_Moresby",
  "Tasmania Standard Time": "Australia/Hobart",
  "Vladivostok Standard Time": "Asia/Vladivostok",
  "Lord Howe Standard Time": "Australia/Lord_Howe",
  "Bougainville Standard Time": "Pacific/Bougainville",
  "Russia Time Zone 10": "Asia/Srednekolymsk",
  "Magadan Standard Time": "Asia/Magadan",
  "Norfolk Standard Time": "Pacific/Norfolk",
  "Sakhalin Standard Time": "Asia/Sakhalin",
  "Central Pacific Standard Time": "Pacific/Guadalcanal",
  "Russia Time Zone 11": "Asia/Kamchatka",
  "New Zealand Standard Time": "Pacific/Auckland",
  "UTC+12": "Etc/GMT-12",
  "Fiji Standard Time": "Pacific/Fiji",
  "Chatham Islands Standard Time": "Pacific/Chatham",
  "UTC+13": "Etc/GMT-13",
  "Tonga Standard Time": "Pacific/Tongatapu",
  "Samoa Standard Time": "Pacific/Apia",
  "Line Islands Standard Time": "Pacific/Kiritimati"
};

// src/interop/ics_import.ts
var LOSS_KINDS = [
  "reminder",
  "repeat",
  "removed-date",
  "timezone",
  "hour-off",
  "changed-date",
  "place",
  "attendees",
  "attachments",
  "links",
  "categories",
  "damaged",
  "repeat-kept",
  "kept-date",
  "extra-date",
  "first-date",
  "other"
], MAX_LOSS_TITLES = 20;
function groupLosses(losses) {
  let out = [];
  for (let kind of LOSS_KINDS) {
    let seen = /* @__PURE__ */ new Set(), titles = [], n2 = 0;
    for (let l of losses) {
      if (l.kind !== kind) continue;
      let key2 = l.uid === "" ? `#${n2}` : l.uid;
      seen.has(key2) || (seen.add(key2), n2++, l.title !== "" && titles.length < MAX_LOSS_TITLES && !titles.includes(l.title) && titles.push(l.title));
    }
    n2 > 0 && out.push({ kind, count: n2, titles });
  }
  return out;
}
var MAX_FILE_BYTES = 8 * 1024 * 1024, MAX_LINES = 2e5, MAX_EVENTS = 5e4, MAX_ALARMS = 20, MAX_EXDATES = 2e3;
function failHard(reason) {
  throw new Error(`ics import: ${reason}`);
}
function parseIcs(text) {
  let bytes = new TextEncoder().encode(text).length;
  bytes > MAX_FILE_BYTES && failHard(`input too large (${bytes} bytes > ${MAX_FILE_BYTES})`);
  let lines0 = text.split(/\r?\n/);
  lines0.length > MAX_LINES && failHard(`too many lines (${lines0.length} > ${MAX_LINES})`);
  let skipped = [];
  /\bBEGIN:VCALENDAR\b/.test(text) || failHard("input is not a VCALENDAR (no BEGIN:VCALENDAR found) \u2014 nothing imported"), /\bBEGIN:VEVENT\b/.test(text) || failHard("VCALENDAR contains no VEVENT components \u2014 nothing imported");
  let lines = [];
  for (let raw of lines0)
    (raw.startsWith(" ") || raw.startsWith("	")) && lines.length > 0 ? lines[lines.length - 1] += raw.slice(1) : lines.push(raw);
  let events = [], inVtimezone = !1, current = null, alarm = null, inForeignComponent = !1, foreignName = "", damaged = !1;
  for (let line of lines) {
    if (line === "BEGIN:VTIMEZONE") {
      inVtimezone = !0;
      continue;
    }
    if (line === "END:VTIMEZONE") {
      inVtimezone = !1;
      continue;
    }
    if (inVtimezone && line === "BEGIN:VEVENT" && (inVtimezone = !1, damaged = !0), inVtimezone) continue;
    if (line.startsWith("BEGIN:")) {
      let comp = line.slice(6).trim().toUpperCase();
      comp === "VALARM" && current !== null && !inForeignComponent ? alarm = [] : comp === "VEVENT" && current === null && !inForeignComponent ? (events.length >= MAX_EVENTS && failHard(`too many VEVENTs (> ${MAX_EVENTS})`), current = { props: [], alarms: [], alarmsDropped: 0 }) : comp === "VEVENT" && (current !== null || inForeignComponent) ? (skipped.push({ kind: "VEVENT", detail: "nested or misplaced VEVENT ignored" }), current !== null && (damaged = !0)) : comp !== "VCALENDAR" && (inForeignComponent = !0, foreignName = comp);
      continue;
    }
    if (line.startsWith("END:")) {
      let comp = line.slice(4).trim().toUpperCase();
      if (comp === "VALARM" && alarm !== null && current !== null)
        current.alarms.length < MAX_ALARMS ? current.alarms.push(alarm) : current.alarmsDropped++, alarm = null;
      else if (comp === "VEVENT" && current !== null) {
        let ev = buildParsedEvent(current.props, current.alarms, current.alarmsDropped, skipped);
        ev && events.push(ev), current = null, alarm = null;
      } else inForeignComponent && comp === foreignName && (inForeignComponent = !1);
      continue;
    }
    let colon = propertyColon(line);
    if (colon < 0) {
      line.trim().length > 0 && skipped.push({ kind: "line", detail: `unparseable line ignored: ${line.slice(0, 60)}`, lossKind: "other" });
      continue;
    }
    let left = line.slice(0, colon), value = line.slice(colon + 1), semi = left.indexOf(";"), name = (semi >= 0 ? left.slice(0, semi) : left).trim().toUpperCase(), params = semi >= 0 ? left.slice(semi + 1) : "";
    if (inForeignComponent) {
      current === null && skipped.push({ kind: foreignName || "component", detail: `${name} inside unsupported component ignored` });
      continue;
    }
    if (current === null) {
      name !== "VERSION" && name !== "PRODID" && name !== "CALSCALE" && skipped.push({ kind: "property", detail: `${name} outside a component ignored` });
      continue;
    }
    (alarm ?? current.props).push({ name, params, value });
  }
  (current !== null || inVtimezone) && (damaged = !0), damaged && skipped.push({ kind: "file", detail: "the file is damaged: an appointment or time zone block is not closed", lossKind: "damaged" });
  let seen = /* @__PURE__ */ new Set(), deduped = [];
  for (let e of events) {
    if (e.recurrenceId === null) {
      if (seen.has(e.uid)) {
        deduped.push({ ...e, duplicate: !0 });
        continue;
      }
      seen.add(e.uid);
    }
    deduped.push(e);
  }
  return { events: deduped, skipped };
}
function propertyColon(line) {
  let inQuote = !1;
  for (let i = 0; i < line.length; i++) {
    let c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) return i;
  }
  return -1;
}
var HOUSEKEEPING = /* @__PURE__ */ new Set(["CREATED", "LAST-MODIFIED", "TRANSP", "CLASS", "PRIORITY"]), IGNORED_LOSS = {
  ATTENDEE: "attendees",
  ORGANIZER: "attendees",
  ATTACH: "attachments",
  URL: "links",
  RDATE: "extra-date",
  CATEGORIES: "categories"
}, lossKindOf = (name) => HOUSEKEEPING.has(name) || name.startsWith("X-") ? void 0 : IGNORED_LOSS[name] ?? "other";
function parseDuration(v) {
  let m = /^([+-])?P(?:(\d{1,6})W)?(?:(\d{1,6})D)?(?:T(?:(\d{1,6})H)?(?:(\d{1,6})M)?(?:(\d{1,6})S)?)?$/i.exec(v.trim());
  if (!m || v.trim().replace(/^[+-]?P/i, "").replace(/^T/i, "") === "") return null;
  let n2 = (x) => x ? Number(x) : 0, sec = n2(m[2]) * 604800 + n2(m[3]) * 86400 + n2(m[4]) * 3600 + n2(m[5]) * 60 + n2(m[6]);
  return m[1] === "-" ? -sec : sec;
}
function zoneFromTzid(name) {
  if (isIANAZoneGuard(name)) return name;
  let w = Object.hasOwn(WINDOWS_ZONES, name) ? WINDOWS_ZONES[name] : void 0;
  if (typeof w == "string" && isIANAZoneGuard(w)) return w;
  if (name.startsWith("/")) {
    let parts = name.split("/");
    for (let i = 1; i < parts.length - 1; i++) {
      let tail = parts.slice(i).join("/");
      if (isIANAZoneGuard(tail)) return tail;
    }
  }
  return null;
}
function tzidParam(params) {
  let m = /TZID=("[^"]+"|[^;:]+)/i.exec(params);
  return m ? m[1].replace(/"/g, "").trim() : null;
}
function buildParsedEvent(props, alarmProps, alarmsDropped, skipped) {
  let uid = "", summary = "", description = "", location = "", dtstart = null, dtend = null, durationSec = null, rrule = null, recurrenceId = null, recurrenceMoment = null, cancelled = !1, reminderOff = null, exdates = [], exdatesDropped = 0, notes = [], noted = /* @__PURE__ */ new Set(), note = (kind, detail, lossKind) => {
    noted.has(detail) || (noted.add(detail), notes.push({ kind, detail, lossKind }));
  }, flush = () => {
    for (let n2 of notes) skipped.push({ ...n2, uid, title: summary });
  }, zoneOf = (params) => {
    let t = tzidParam(params);
    if (t === null) return timezoneId();
    let z = zoneFromTzid(t);
    return z !== null ? z : (note("timezone", `TZID "${t}" unknown \u2014 falling back to UTC`, "timezone"), "UTC");
  }, moment = (value, params) => {
    let v = value.trim();
    if (/VALUE=DATE(?!-)/i.test(params) || /^\d{8}$/.test(v)) {
      let date = dateFromIcs(v);
      return date ? { date, utcMs: null } : null;
    }
    if (!/Z$/i.test(v) && tzidParam(params) === null)
      return parseDateTime(v, "UTC") === null ? null : { date: dateFromIcs(v), utcMs: null, floating: v };
    let ms = parseDateTime(v, zoneOf(params));
    return ms === null ? null : { date: dateFromIcs(v), utcMs: ms };
  };
  for (let p of props)
    switch (p.name) {
      case "UID":
        uid = p.value.trim();
        break;
      case "SUMMARY":
        summary = unescapeText(p.value);
        break;
      case "DESCRIPTION":
        description = unescapeText(p.value);
        break;
      case "LOCATION":
        location = unescapeText(p.value).trim().replace(/\s*\r?\n\s*/g, ", ");
        break;
      // A.8: always one line
      case "DTSTART":
        dtstart = { value: p.value, params: p.params };
        break;
      case "DTEND":
        dtend = { value: p.value, params: p.params };
        break;
      case "DURATION":
        durationSec = parseDuration(p.value);
        break;
      case "RRULE":
        rrule = p.value.trim();
        break;
      case "RECURRENCE-ID":
        recurrenceId = p.value.trim(), /RANGE=THISANDFUTURE/i.test(p.params) && note("property", "RECURRENCE-ID RANGE=THISANDFUTURE not supported \u2014 treated as one date", "other"), recurrenceMoment = moment(p.value, p.params);
        break;
      case "EXDATE": {
        let room = MAX_EXDATES - exdates.length, parts = p.value.split(",", room + 1);
        for (let part of parts.slice(0, room)) {
          let m = part.trim() === "" ? null : moment(part, p.params);
          m ? exdates.push(m) : note("property", "EXDATE value unreadable \u2014 ignored", "removed-date");
        }
        parts.length > room && exdatesDropped++;
        break;
      }
      case "X-TIDE-REMINDER-OFF":
        reminderOff = p.value.trim();
        break;
      case "STATUS":
        p.value.trim().toUpperCase() === "CANCELLED" ? cancelled = !0 : note("property", "STATUS not supported \u2014 ignored");
        break;
      case "SEQUENCE":
      case "DTSTAMP":
        break;
      // accepted, unused (§3.1)
      default:
        note("property", `${p.name} not supported \u2014 ignored`, lossKindOf(p.name));
    }
  exdatesDropped > 0 && note("property", `more than ${MAX_EXDATES} EXDATE values \u2014 the rest ignored`, "removed-date"), alarmsDropped > 0 && note("VALARM", `more than ${MAX_ALARMS} alarms \u2014 the rest ignored`, "reminder");
  let alarms = alarmProps.map((ps) => {
    let a = { action: "", related: "START", offsetSec: null, absoluteMs: null }, trigger = null;
    for (let p of ps)
      p.name === "ACTION" && a.action === "" ? a.action = p.value.trim().toUpperCase() : p.name === "TRIGGER" && trigger === null && (trigger = p);
    if (trigger !== null)
      if (/RELATED=END/i.test(trigger.params) && (a.related = "END"), /VALUE=DATE-TIME/i.test(trigger.params)) {
        let v = trigger.value.trim();
        a.absoluteMs = v.endsWith("Z") ? parseDateTime(v, "UTC") : null;
      } else
        a.offsetSec = parseDuration(trigger.value);
    return a;
  });
  if (!uid)
    return note("VEVENT", "VEVENT without UID ignored", "other"), flush(), null;
  if (!dtstart)
    return note("VEVENT", "VEVENT without DTSTART ignored", "other"), flush(), null;
  let allDay = dtstart.params.match(/VALUE=DATE(?!-)/i) !== null || /^\d{8}$/.test(dtstart.value.trim()), startDate = null, endDate = null, utcStartMs = null, utcEndMs = null, tzId = null, startWall = null, endWall = null, startZone;
  if (allDay) {
    if (startDate = dateFromIcs(dtstart.value), !startDate)
      return note("VEVENT", "VEVENT has a malformed all-day start \u2014 ignored", "other"), flush(), null;
    dtend ? endDate = inclusiveEndFromExclusive(dateFromIcs(dtend.value)) : durationSec !== null && durationSec >= 86400 ? endDate = inclusiveEndFromExclusive(addDays(startDate, Math.floor(durationSec / 86400))) : endDate = startDate, (!endDate || endDate < startDate) && (endDate = startDate);
  } else {
    startZone = zoneOf(dtstart.params);
    let tzParam = tzidParam(dtstart.params);
    tzId = tzParam !== null ? zoneFromTzid(tzParam) : null;
    let s = parseDateTime(dtstart.value, startZone);
    if (s === null)
      return note("VEVENT", "VEVENT has a malformed start \u2014 ignored", "other"), flush(), null;
    let e = dtend ? parseDateTime(dtend.value, tzidParam(dtend.params) !== null ? zoneOf(dtend.params) : startZone) : null;
    startZone = /Z$/i.test(dtstart.value.trim()) ? "UTC" : startZone, utcStartMs = s, utcEndMs = e ?? (dtend === null && durationSec !== null && durationSec >= 0 ? s + durationSec * 1e3 : s), tzId && (startWall = wallFromUtc(utcStartMs, tzId), endWall = wallFromUtc(utcEndMs, tzId));
  }
  return flush(), {
    uid,
    summary,
    description,
    allDay,
    startDate,
    endDate,
    utcStartMs,
    utcEndMs,
    tzId,
    startWall,
    endWall,
    startZone,
    rrule,
    recurrenceId,
    cancelled,
    location,
    exdates,
    recurrenceMoment,
    alarms,
    reminderOff
  };
}
function dateFromIcs(v) {
  let m = /^(\d{4})(\d{2})(\d{2})/.exec(v.trim().replace(/-/g, ""));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function addDays(dateStr, n2) {
  let [y, m, d] = dateStr.split("-").map(Number), dt = new Date(Date.UTC(y, m - 1, d + n2)), p = (x) => String(x).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}
function daysBetween(a, b) {
  return (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5;
}
function addMinutes(wall, min) {
  return new Date(Date.parse(`${wall}:00Z`) + min * 6e4).toISOString().slice(0, 16);
}
function inclusiveEndFromExclusive(excl) {
  return excl ? addDays(excl, -1) : "";
}
function parseDateTime(v, zone) {
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(v.trim());
  if (!m) return null;
  let [, Y, Mo, D, H, Mi, S, Z] = m, utcMs = Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, S ? +S : 0);
  return Number.isFinite(utcMs) ? Z ? utcMs : zonedEpoch(utcMs, zone) : null;
}
function zonedEpoch(naiveUtcMs, tz) {
  let off1 = tzOffsetMs2(naiveUtcMs, tz), corrected = naiveUtcMs - off1, off2 = tzOffsetMs2(corrected, tz);
  return off1 === off2 ? corrected : naiveUtcMs - off2;
}
var offsetFormats = /* @__PURE__ */ new Map();
function tzOffsetMs2(utcMs, tz) {
  try {
    let t = Math.floor(utcMs / 1e3) * 1e3, f = offsetFormats.get(tz);
    f === void 0 && (f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour12: !1,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }), offsetFormats.set(tz, f));
    let parts = f.formatToParts(new Date(t)), get2 = (type) => Number(parts.find((x) => x.type === type)?.value);
    return Date.UTC(get2("year"), get2("month") - 1, get2("day"), get2("hour") % 24, get2("minute"), get2("second")) - t;
  } catch {
    return NaN;
  }
}
function wallFromUtc(utcMs, tz) {
  let p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: !1,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(new Date(utcMs)), get2 = (t) => p.find((x) => x.type === t)?.value ?? "00";
  return `${get2("hour") === "24" ? "00" : get2("hour")}:${get2("minute")}:${get2("second")}`;
}
function localDateOf2(utcMs, tz) {
  try {
    let parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date(utcMs)), get2 = (t) => parts.find((x) => x.type === t)?.value ?? "";
    return `${get2("year")}-${get2("month")}-${get2("day")}`;
  } catch {
    return new Date(utcMs).toISOString().slice(0, 10);
  }
}
function wallKey(utcMs, zone) {
  return localDateOf2(utcMs, zone).replace(/-/g, "") + "T" + wallFromUtc(utcMs, zone).replace(/:/g, "");
}
function unescapeText(v) {
  let out = "";
  for (let i = 0; i < v.length; i++) {
    let c = v[i];
    if (c === "\\" && i + 1 < v.length) {
      let n2 = v[++i];
      n2 === "n" || n2 === "N" ? out += `
` : out += n2;
    } else
      out += c;
  }
  return out;
}
var TIDE_ID_RE = /^evt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function importEventId(uid) {
  if (TIDE_ID_RE.test(uid)) return uid;
  let b = createHash4("sha256").update(`tide-ics-v1|${uid.trim()}`).digest().subarray(0, 16);
  b[6] = b[6] & 15 | 128, b[8] = b[8] & 63 | 128;
  let h2 = b.toString("hex");
  return `evt-${h2.slice(0, 8)}-${h2.slice(8, 12)}-${h2.slice(12, 16)}-${h2.slice(16, 20)}-${h2.slice(20)}`;
}
function importReminderMemberId(eventId) {
  return "rem-ics-" + createHash4("sha256").update(`tide-ics-rem-v1|${eventId}`).digest("hex").slice(0, 32);
}
var DAY_NAMES2 = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
function sameWeeks(wkst, byday, startDate) {
  let w = DAY_NAMES2.indexOf(wkst);
  if (w < 0) return !1;
  let start = ((/* @__PURE__ */ new Date(`${startDate}T00:00:00Z`)).getUTCDay() + 6) % 7, days = byday === void 0 ? [start] : byday.split(",").map((d) => DAY_NAMES2.indexOf(d.trim().toUpperCase())), pos = (d) => (d - w + 7) % 7;
  return days.every((d) => d >= 0 && pos(d) < pos(start) == d < start);
}
function simplifyRule(rule, startDate) {
  let parts = rule.split(";").map((p) => p.trim()).filter((p) => p !== "").map((raw) => {
    let i = raw.indexOf("=");
    return { raw, k: i < 0 ? "" : raw.slice(0, i).toUpperCase(), v: i < 0 ? "" : raw.slice(i + 1).trim() };
  });
  if (parts.some((p) => p.k === "")) return rule;
  let get2 = (k) => parts.find((p) => p.k === k)?.v, freq = get2("FREQ")?.toUpperCase(), interval = get2("INTERVAL"), day = Number(startDate.slice(8, 10)), month = Number(startDate.slice(5, 7)), drop = /* @__PURE__ */ new Set(), wkst = get2("WKST");
  if (wkst !== void 0 && (wkst.toUpperCase() === "MO" || interval === void 0 || Number(interval) === 1 || freq !== "WEEKLY" || sameWeeks(wkst.toUpperCase(), get2("BYDAY"), startDate)) && drop.add("WKST"), get2("BYDAY") === void 0) {
    let md = get2("BYMONTHDAY"), mo = get2("BYMONTH"), mdOk = md !== void 0 && /^\d+$/.test(md) && Number(md) === day, moOk = mo !== void 0 && /^\d+$/.test(mo) && Number(mo) === month;
    freq === "MONTHLY" && mdOk && drop.add("BYMONTHDAY"), freq === "YEARLY" && moOk && (md === void 0 || mdOk) && (drop.add("BYMONTH"), mdOk && drop.add("BYMONTHDAY"));
  }
  return drop.size === 0 ? rule : parts.filter((p) => !drop.has(p.k)).map((p) => p.raw).join(";");
}
function rulesEqual(a, b, zone) {
  let norm = (r) => r.split(";").map((p) => {
    let i = p.indexOf("="), k = (i < 0 ? p : p.slice(0, i)).trim().toUpperCase(), v = i < 0 ? "" : p.slice(i + 1).trim().toUpperCase(), m = k === "UNTIL" ? /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v) : null;
    return m && (v = localDateOf2(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), zone ?? "UTC").replace(/-/g, "")), `${k}=${v}`;
  }).sort().join(";");
  return norm(a) === norm(b);
}
var MAX_BEFORE_SEC = 366 * 86400;
function pickReminder(e, repeats, spanSec, lose) {
  let secs = [];
  for (let a of e.alarms ?? []) {
    if (a.action === "NONE") continue;
    if (a.action !== "DISPLAY" && a.action !== "AUDIO") {
      lose();
      continue;
    }
    let sec = null;
    if (a.offsetSec !== null ? a.related === "START" ? sec = -a.offsetSec : repeats || (sec = -a.offsetSec - spanSec) : a.absoluteMs !== null && !repeats && !e.allDay && (sec = (e.utcStartMs - a.absoluteMs) / 1e3), sec === null || !(sec >= 0) || sec > MAX_BEFORE_SEC || e.allDay && (sec <= 0 || sec > 86400)) {
      lose();
      continue;
    }
    secs.push(sec);
  }
  if (secs.length > 0) {
    secs.sort((x, y) => x - y);
    for (let i = 1; i < secs.length; i++) lose();
    let sec = secs[0];
    if (e.allDay) {
      let m = Math.floor((86400 - sec) / 60), p = (n2) => String(n2).padStart(2, "0");
      return { enabled: !0, minutesBefore: 0, atTime: `${p(Math.floor(m / 60))}:${p(m % 60)}` };
    }
    return { enabled: !0, minutesBefore: Math.ceil(sec / 60) || 0, atTime: null };
  }
  let off = e.reminderOff;
  if (off == null) return null;
  if (e.allDay) {
    if (isReminderTime(off)) return { enabled: !1, minutesBefore: 0, atTime: off };
  } else if (/^\d{1,7}$/.test(off) && Number(off) <= MAX_BEFORE_SEC / 60)
    return { enabled: !1, minutesBefore: Number(off), atTime: null };
  return lose(), null;
}
function keyOf(m, info) {
  let day = m.date.replace(/-/g, "");
  if (info.allDay) return `${day}T000000`;
  if (info.zone === null) return null;
  let utc = m.floating !== void 0 ? parseDateTime(m.floating, info.fileZone) : m.utcMs;
  if (info.shift) {
    let fileKey = utc !== null ? wallKey(utc, info.fileZone) : info.fileTime ? `${day}T${info.fileTime}` : null;
    return fileKey === null || fileKey.slice(9) !== info.fileTime || !info.startWall ? null : `${addDays(`${fileKey.slice(0, 4)}-${fileKey.slice(4, 6)}-${fileKey.slice(6, 8)}`, info.shift.delta).replace(/-/g, "")}T${info.startWall.slice(11, 19).replace(/:/g, "")}`;
  }
  return utc !== null ? wallKey(utc, info.zone) : info.startWall ? `${day}T${info.startWall.slice(11, 19).replace(/:/g, "")}` : null;
}
function isDate(info, rid, budget) {
  if (!info.rule || !info.startWall) return null;
  let need = rid.slice(0, 8);
  if (info.occ === void 0 || info.occ === null || need > info.occ.hi) {
    if (budget.left <= 0)
      return budget.hit = !0, !1;
    let start = info.startWall.slice(0, 10), days = (d) => Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00Z`) / 864e5, span = Math.max(days(need) - days(start.replace(/-/g, "")), 0), prev = info.occ ? days(info.occ.hi) - days(start.replace(/-/g, "")) : 0, hi = addDays(start, Math.min(Math.max(span, prev * 2), 3e6)).replace(/-/g, ""), stats = { generated: 0 };
    try {
      info.occ = { hi, set: new Set(expandOccurrences(
        { series_id: "", base_start_wall: info.startWall, tz_id: info.zone ?? "", recurrence_rule: info.rule },
        start,
        hi,
        stats
      )) };
    } catch {
      return info.occ = null, null;
    }
    budget.left -= stats.generated + 1;
  }
  return info.occ.set.has(rid);
}
function allDayStartMs(dateStr) {
  return (/* @__PURE__ */ new Date(`${dateStr}T00:00:00`)).getTime();
}
function allDayEndMs2(dateStr) {
  return (/* @__PURE__ */ new Date(`${dateStr}T23:59:59.999`)).getTime();
}
function untilAsLocalDate(rule, startMs, zone) {
  let m = /(^|;)UNTIL=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(;|$)/i.exec(rule);
  if (!m) return rule;
  let ms = Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7]), day = localDateOf2(ms, zone), last = wallFromUtc(ms, zone) < wallFromUtc(startMs, zone) ? addDays(day, -1) : day;
  return rule.replace(m[0], `${m[1]}UNTIL=${last.replace(/-/g, "")}${m[8]}`);
}
var sameOffsets = /* @__PURE__ */ new Map(), MAX_SHIFT_YEARS = 10, translated = /* @__PURE__ */ new Map();
function translateSeries(rule, startMs, fileZone, storedZone, budget = { left: 1 / 0 }) {
  let key2 = `${rule}|${startMs}|${fileZone}|${storedZone}`, hit = translated.get(key2);
  if (hit !== void 0) return hit;
  translated.size > 5e3 && translated.clear();
  let r = translateUncached(rule, startMs, fileZone, storedZone, budget);
  return (budget.left > 0 || r !== null) && translated.set(key2, r), r;
}
function translateUncached(rule, startMs, fileZone, storedZone, budget) {
  if (fileZone === storedZone) return "same";
  let sampleKey = `${fileZone}|${storedZone}|${Math.floor(startMs / 6048e5)}`, same = sameOffsets.get(sampleKey);
  if (same === void 0) {
    same = !0;
    for (let k = 0; k <= 104 && same; k++) {
      let t = startMs + k * 6048e5;
      tzOffsetMs2(t, fileZone) !== tzOffsetMs2(t, storedZone) && (same = !1);
    }
    sameOffsets.set(sampleKey, same);
  }
  if (same) return "same";
  let dF = localDateOf2(startMs, fileZone), wF = wallFromUtc(startMs, fileZone), dS = localDateOf2(startMs, storedZone), wS = wallFromUtc(startMs, storedZone), day = (d) => Date.parse(`${d}T00:00:00Z`) / 864e5, delta = day(dS) - day(dF);
  if (Math.abs(delta) > 1) return null;
  let parts = rule.split(";").map((p) => p.trim()).filter((p) => p !== "").map((raw) => {
    let i = raw.indexOf("=");
    return { k: raw.slice(0, i).toUpperCase(), v: raw.slice(i + 1).trim() };
  }), untilF = null, u = parts.find((p) => p.k === "UNTIL")?.v;
  if (u !== void 0) {
    let m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(u);
    if (!m) return null;
    if (m[4] === void 0) untilF = `${m[1]}-${m[2]}-${m[3]}`;
    else {
      let ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
      untilF = wallFromUtc(ms, fileZone) < wF ? addDays(localDateOf2(ms, fileZone), -1) : localDateOf2(ms, fileZone);
    }
  }
  let build = (shiftDays) => parts.map((p) => p.k === "UNTIL" && untilF !== null ? `UNTIL=${addDays(untilF, shiftDays).replace(/-/g, "")}` : p.k === "BYDAY" ? `BYDAY=${p.v.split(",").map((d) => DAY_NAMES2[(DAY_NAMES2.indexOf(d.trim().toUpperCase()) + shiftDays + 7) % 7]).join(",")}` : `${p.k}=${p.v}`).join(";"), ruleF = build(0), ruleS = build(delta), endF = addDays(dF, 365 * MAX_SHIFT_YEARS), series = (rule_, d, w) => ({ series_id: "", base_start_wall: `${d}T${w}`, tz_id: "", recurrence_rule: rule_ });
  if (budget.left <= 0) return null;
  let stats = { generated: 0 }, occF = expandOccurrences(series(ruleF, dF, wF), dF, endF, stats), occS = expandOccurrences(series(ruleS, dS, wS), dS, addDays(endF, delta), stats);
  budget.left -= stats.generated;
  let datesS = new Set(occS.map((id) => id.slice(0, 8))), compact = (d) => d.replace(/-/g, ""), moved = occF.map((id) => delta === 0 ? id.slice(0, 8) : compact(addDays(`${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`, delta)));
  if (moved.length !== datesS.size || moved.some((d) => !datesS.has(d))) return null;
  let wallS = wS.replace(/:/g, ""), limit = compact(addDays(dF, 730)), hourOff = occF.some((id, i) => id.slice(0, 8) <= limit && parseDateTime(id, fileZone) !== parseDateTime(`${moved[i]}T${wallS}`, storedZone));
  return { rule: ruleS, delta, hourOff };
}
function planImport(parsed, existing) {
  let notices = [], actions = [], losses = [], lose = (kind, uid, title) => losses.push({ kind, uid, title }), plannedSeries = /* @__PURE__ */ new Map(), skippedUids = /* @__PURE__ */ new Set(), fileDates = parsed.events.filter((x) => !x.cancelled && !x.duplicate && (x.utcStartMs !== null || x.allDay)), idOf = (uid) => {
    let t = uid.trim();
    return existing.liveIds.has(t) || existing.tombstonedIds.has(t) || existing.undecidedIds?.has(t) ? t : importEventId(uid);
  }, expandBudget = { left: 8e6, hit: !1 }, plain = /* @__PURE__ */ new Map(), dead = /* @__PURE__ */ new Set(), grouped = /* @__PURE__ */ new Map();
  parsed.skipped.forEach((s, i) => {
    grouped.set(s.detail, (grouped.get(s.detail) ?? 0) + 1), s.lossKind !== void 0 && lose(s.lossKind, s.uid ?? `parser-${i}`, s.title ?? "");
  });
  for (let [detail, n2] of [...grouped].slice(0, 100)) notices.push(n2 > 1 ? `${detail} (${n2} times)` : detail);
  for (let e of parsed.events)
    if (e.recurrenceId === null) {
      if (e.duplicate) {
        actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "the same appointment is in the file twice; only the first was read" });
        continue;
      }
      planSingle(e);
    }
  for (let e of parsed.events)
    e.duplicate && notices.push(`duplicate UID "${e.uid}" in file \u2014 occurrence after the first skipped`);
  let seenOverrides = /* @__PURE__ */ new Set(), anyDateAlarm = parsed.events.some((x) => x.recurrenceId !== null && ((x.alarms?.length ?? 0) > 0 || !!x.reminderOff)), noDay = { cancelled: !1, title: null, startWall: null, endWall: null };
  for (let e of parsed.events) {
    if (e.recurrenceId === null || e.duplicate) continue;
    let key2 = `${e.uid}|${e.recurrenceId}`;
    if (seenOverrides.has(key2)) {
      notices.push(`duplicate override for UID "${e.uid}" RECURRENCE-ID ${e.recurrenceId} \u2014 occurrence after the first skipped`);
      continue;
    }
    if (seenOverrides.add(key2), skippedUids.has(e.uid)) continue;
    let id = idOf(e.uid);
    if (existing.tombstonedIds.has(id) || existing.undecidedIds?.has(id)) continue;
    let info = plannedSeries.get(id);
    if (info === void 0 && !plain.has(id) && existing.seriesByBase.has(id) && existing.liveIds.has(id) && (info = storedInfo(id, e), plannedSeries.set(id, info)), info === void 0) {
      planSeparate(e, id);
      continue;
    }
    let rid = e.recurrenceMoment ? keyOf(e.recurrenceMoment, info) : null, isOne = rid === null ? !1 : isDate(info, rid, expandBudget);
    if (rid === null || isOne === !1) {
      lose(e.cancelled ? "removed-date" : "other", e.uid, e.summary);
      continue;
    }
    let cur = info.ov.get(rid);
    if (e.cancelled) {
      actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: info.eventId, recurrenceId: rid, cancelled: !0, title: null, startWall: null, endWall: null }), info.ov.set(rid, { ...noDay, cancelled: !0 });
      continue;
    }
    if (cur?.cancelled) {
      lose("removed-date", e.uid, e.summary);
      continue;
    }
    let ov = pickReminder(e, !0, 0, () => lose("reminder", e.uid, e.summary));
    (ov !== null ? info.rem !== void 0 && JSON.stringify(ov) !== JSON.stringify(info.rem) : info.rem != null && anyDateAlarm) && lose("reminder", e.uid, e.summary);
    let day = `${rid.slice(0, 4)}-${rid.slice(4, 6)}-${rid.slice(6, 8)}`, full = (w) => w === null ? null : /^\d{2}:\d{2}/.test(w) ? `${day}T${w.slice(0, 5)}` : w.slice(0, 16), startWall = null, endWall = null;
    if (e.allDay !== info.allDay)
      lose("changed-date", e.uid, e.summary);
    else if (info.allDay) {
      if (e.startDate !== null && e.endDate !== null) {
        let effStart = full(cur?.startWall ?? null)?.slice(0, 10) ?? day, ew = full(cur?.endWall ?? null), effEnd = ew === null ? addDays(effStart, (info.lenDays ?? 1) - 1) : ew.slice(11, 16) === "00:00" && ew.slice(0, 10) > effStart ? addDays(ew.slice(0, 10), -1) : ew.slice(0, 10);
        (e.startDate !== effStart || e.endDate !== effEnd) && (startWall = `${e.startDate}T00:00`, endWall = `${e.endDate}T23:59`);
      }
    } else if (e.utcStartMs !== null && e.utcEndMs !== null && info.zone !== null) {
      let at = (ms) => `${localDateOf2(ms, info.zone)}T${wallFromUtc(ms, info.zone).slice(0, 5)}`, s0 = at(e.utcStartMs), e0 = at(e.utcEndMs), defStart = `${day}T${rid.slice(9, 11)}:${rid.slice(11, 13)}`, defEnd = info.durMs === void 0 ? null : addMinutes(defStart, Math.round(info.durMs / 6e4));
      (s0 !== (full(cur?.startWall ?? null) ?? defStart) || e0 !== (full(cur?.endWall ?? null) ?? defEnd)) && (startWall = s0, endWall = e0);
    }
    !e.allDay && e.tzId !== null && e.tzId !== info.fileZone && notices.push(`"${e.summary}": a changed date is in zone "${e.tzId}", the series in "${info.fileZone}" \u2014 times re-expressed in the series zone`), (e.description !== "" || e.location) && info.description !== void 0 && withPlace(e) !== info.description && lose("changed-date", e.uid, e.summary);
    let want = e.summary !== "" ? e.summary : info.title ?? "", title = info.title === void 0 ? e.summary !== "" ? e.summary : null : want !== (cur?.title ?? info.title) ? want : null;
    title === null && startWall === null || (actions.push({
      kind: "override",
      uid: e.uid,
      seriesId: info.seriesId,
      eventId: info.eventId,
      recurrenceId: rid,
      cancelled: !1,
      title,
      startWall,
      endWall
    }), info.ov.set(rid, { cancelled: !1, title: title ?? cur?.title ?? null, startWall: startWall ?? cur?.startWall ?? null, endWall: endWall ?? cur?.endWall ?? null }));
  }
  return expandBudget.hit && notices.push("The file has more repeating appointments than Tide can check date by date; the changed and removed dates that were not checked were left out."), { plan: { actions: dead.size === 0 ? actions : actions.filter((x) => !dead.has(x)), losses }, notices };
  function storedInfo(id, e) {
    let st = existing.stored?.get(id), allDay = st ? st.allDay : e.allDay, zone = allDay ? null : existing.tzByBase.get(id) ?? timezoneId(), info = {
      seriesId: existing.seriesByBase.get(id),
      eventId: id,
      allDay,
      zone,
      fileZone: timezoneId(),
      rem: void 0,
      ov: new Map(st?.overrides),
      title: st?.title,
      description: st?.description,
      rule: st?.rule ?? void 0
    };
    if (st) {
      let d0 = localDateOf2(st.startMs, zone ?? timezoneId());
      info.startWall = allDay ? `${d0}T00:00:00` : `${d0}T${wallFromUtc(st.startMs, zone)}`, allDay ? info.lenDays = daysBetween(d0, localDateOf2(st.endMs, timezoneId())) + 1 : info.durMs = st.endMs - st.startMs;
    }
    return info;
  }
  function planSeparate(e, id) {
    if (e.cancelled) return;
    let m = e.recurrenceMoment;
    if (!m) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "the date it changes could not be read" });
      return;
    }
    let ms = m.utcMs ?? (m.floating !== void 0 ? parseDateTime(m.floating, timezoneId()) : null), b = plain.get(id), first = b !== void 0 && (b.base.allDay ? m.date === b.base.startDate : ms !== null && ms === b.base.utcStartMs);
    if (b !== void 0 && first) {
      b.actions.forEach((x) => dead.add(x));
      let o = b.base;
      planSingle({
        ...e,
        uid: o.uid,
        summary: e.summary || o.summary,
        description: e.description || o.description,
        location: e.location || o.location,
        recurrenceId: null,
        recurrenceMoment: null,
        rrule: null,
        exdates: [],
        cancelled: !1,
        duplicate: !1,
        alarms: e.alarms?.length ? e.alarms : o.alarms,
        reminderOff: e.reminderOff ?? o.reminderOff
      });
      return;
    }
    let key2 = ms !== null && !(e.allDay && m.utcMs === null) ? new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z") : m.date.replace(/-/g, "");
    planSingle({ ...e, uid: `${e.uid}|${key2}`, recurrenceId: null, recurrenceMoment: null, rrule: null, exdates: [], duplicate: !1 });
  }
  function planSingle(e) {
    if (e.uid === "" || skippedUids.has(e.uid)) return;
    if (e.cancelled) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "cancelled in the file" }), skippedUids.add(e.uid);
      return;
    }
    let id = idOf(e.uid);
    if (existing.tombstonedIds.has(id)) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "deleted earlier in Tide \u2014 not brought back" }), skippedUids.add(e.uid);
      return;
    }
    if (existing.undecidedIds?.has(id)) {
      actions.push({ kind: "skip", uid: e.uid, title: e.summary, reason: "it is deleted on one device and changed on another; decide that first" }), skippedUids.add(e.uid);
      return;
    }
    let match = existing.liveIds.has(id), seriesId = existing.seriesByBase.get(id), from = actions.length, stored = match && !e.allDay ? existing.tzByBase.get(id) : void 0, kept = (() => {
      let sched = existing.scheduleByEvent?.get(id);
      return sched === void 0 || sched.startMs === e.utcStartMs && sched.endMs === e.utcEndMs;
    })(), zone = e.allDay ? null : (kept ? stored : void 0) ?? timezoneId(), startMs, endMs, spanSec;
    e.allDay ? (startMs = allDayStartMs(e.startDate), endMs = allDayEndMs2(e.endDate ?? e.startDate), spanSec = (Date.parse(`${addDays(e.endDate ?? e.startDate, 1)}T00:00:00Z`) - Date.parse(`${e.startDate}T00:00:00Z`)) / 1e3) : (startMs = e.utcStartMs, endMs = e.utcEndMs, spanSec = (endMs - startMs) / 1e3);
    let startDate = e.allDay ? e.startDate : localDateOf2(startMs, zone), fileZone = e.allDay ? timezoneId() : e.startZone ?? timezoneId(), rrule = null, shift, repeatNotice = null;
    if (e.rrule) {
      try {
        rrule = validateRRule(simplifyRule(e.rrule, e.allDay ? startDate : localDateOf2(startMs, fileZone)), "import_ics"), e.allDay || (rrule = untilAsLocalDate(rrule, startMs, fileZone));
      } catch {
        repeatNotice = `"${e.summary}": the repeat rule "${e.rrule}" is outside Tide's supported subset`;
      }
      if (rrule !== null && !e.allDay) {
        let t = null;
        try {
          t = translateSeries(rrule, startMs, fileZone, zone, expandBudget), t !== null && t !== "same" && validateRRule(t.rule, "import_ics");
        } catch {
          t = null;
        }
        t === null ? (rrule = null, repeatNotice = `"${e.summary}": in this device's time zone the repeat would fall on other weekdays or dates than in the file`) : t !== "same" && (rrule = t.rule, shift = t, t.hourOff && lose("hour-off", e.uid, e.summary));
      }
    }
    rrule === null && (e.exdates?.length ?? 0) > 0 && lose("removed-date", e.uid, e.summary), rrule === null && match && seriesId !== void 0 ? (lose("repeat-kept", e.uid, e.summary), notices.push(`"${e.summary}": the file has no repeat Tide can take over \u2014 the repeat in Tide stays, the other details were taken over`)) : repeatNotice !== null && (lose("repeat", e.uid, e.summary), notices.push(`${repeatNotice} \u2014 imported as a single appointment (it no longer repeats)`));
    let description = withPlace(e), common = { uid: e.uid, eventId: id, title: e.summary, description, startMs, endMs, allDay: e.allDay }, rem = pickReminder(e, rrule !== null, spanSec, () => lose("reminder", e.uid, e.summary)), info = {
      seriesId: seriesId ?? null,
      eventId: id,
      allDay: e.allDay,
      zone,
      fileZone,
      startWall: `${startDate}T${e.allDay ? "00:00:00" : wallFromUtc(startMs, zone)}`,
      durMs: e.allDay ? void 0 : endMs - startMs,
      title: e.summary,
      description,
      rule: rrule ?? void 0,
      rem,
      shift,
      ov: new Map(match ? existing.stored?.get(id)?.overrides : void 0),
      lenDays: e.allDay ? daysBetween(e.startDate, e.endDate ?? e.startDate) + 1 : void 0,
      fileTime: shift && !e.allDay ? wallFromUtc(startMs, fileZone).replace(/:/g, "") : void 0
    };
    if (rrule !== null && info.startWall && isDate(info, info.startWall.slice(0, 19).replace(/[-:]/g, ""), expandBudget) === !1 && !expandBudget.hit && lose("first-date", e.uid, e.summary), match)
      if (seriesId !== void 0) {
        rrule !== null && plannedSeries.set(id, info);
        let moves = [], old = existing.stored?.get(id);
        if (rrule !== null && old !== void 0 && !old.allDay && !e.allDay) {
          let oldTod = wallFromUtc(old.startMs, existing.tzByBase.get(id) ?? zone).replace(/:/g, ""), newTod = wallFromUtc(startMs, zone).replace(/:/g, "");
          if (oldTod !== newTod)
            for (let [k, o] of [...info.ov]) {
              if (k.slice(9) !== oldTod) continue;
              let nk = `${k.slice(0, 9)}${newTod}`, there = info.ov.get(nk);
              there !== void 0 && (!there.cancelled || o.cancelled) || isDate(info, nk, expandBudget) === !1 || moves.push({ k, nk, o, back: there !== void 0 });
            }
        }
        if (rrule !== null && old !== void 0 && old.rule !== null && (old.startMs !== startMs || !rulesEqual(old.rule, rrule, zone))) {
          let wallMs2 = (w) => parseDateTime(`${w.slice(0, 10).replace(/-/g, "")}T${w.slice(11, 16).replace(":", "")}00`, zone);
          for (let [k, o] of [...info.ov]) {
            if (o.cancelled || o.title === null && o.startWall === null || moves.some((m) => m.k === k) || isDate(info, k, expandBudget) !== !1 || expandBudget.hit) continue;
            let title = o.title ?? old.title, day = `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`, sMs = wallMs2(o.startWall ?? `${day}T${k.slice(9, 11)}:${k.slice(11, 13)}`), eMs = o.endWall ? wallMs2(o.endWall) : info.durMs !== void 0 && sMs !== null ? sMs + info.durMs : null, written = (f) => !existing.tombstonedIds.has(idOf(f.uid)) && !existing.undecidedIds?.has(idOf(f.uid)), twin;
            if (e.allDay) {
              let sDay = (o.startWall ?? day).slice(0, 10), ew = o.endWall, eDay = ew ? ew.slice(11, 16) === "00:00" && ew.slice(0, 10) > sDay ? addDays(ew.slice(0, 10), -1) : ew.slice(0, 10) : addDays(sDay, (info.lenDays ?? 1) - 1);
              twin = fileDates.some((f) => f.allDay && f.startDate === sDay && (f.endDate ?? f.startDate) === eDay && f.summary === title && written(f));
            } else
              twin = sMs !== null && eMs !== null && fileDates.some((f) => f.utcStartMs === sMs && f.utcEndMs === eMs && f.summary === title && written(f));
            twin ? (actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: k, cancelled: !0, title: null, startWall: null, endWall: null }), info.ov.set(k, { ...o, cancelled: !0 })) : lose("kept-date", e.uid, title);
          }
        }
        for (let m of moves)
          m.o.cancelled || (actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: m.k, cancelled: !0, title: null, startWall: null, endWall: null }), info.ov.set(m.k, { ...m.o, cancelled: !0 }));
        actions.push({ kind: "update_series_base", ...common, rrule: rrule ?? "" });
        for (let m of moves)
          actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: m.nk, cancelled: m.o.cancelled, title: m.o.title, startWall: m.o.startWall, endWall: m.o.endWall, uncancel: m.back && !m.o.cancelled }), info.ov.set(m.nk, m.o);
      } else
        actions.push({ kind: "update_event", ...common }), rrule !== null && (plannedSeries.set(id, info), actions.push({ kind: "make_series", uid: e.uid, eventId: id, rrule }));
    else rrule !== null ? (plannedSeries.set(id, info), actions.push({ kind: "create_series_base", uid: e.uid, eventId: id, allDay: e.allDay, title: e.summary, description, startMs, endMs, rrule })) : actions.push({ kind: "create_event", uid: e.uid, eventId: id, allDay: e.allDay, title: e.summary, description, startMs, endMs, rrule: null });
    if (rrule !== null) {
      let done = /* @__PURE__ */ new Set();
      for (let m of e.exdates ?? []) {
        let rid = keyOf(m, info);
        if (rid === null || isDate(info, rid, expandBudget) === !1) {
          lose("removed-date", e.uid, e.summary);
          continue;
        }
        done.has(rid) || (done.add(rid), info.ov.set(rid, { cancelled: !0, title: null, startWall: null, endWall: null }), actions.push({ kind: "override", uid: e.uid, seriesId: info.seriesId, eventId: id, recurrenceId: rid, cancelled: !0, title: null, startWall: null, endWall: null }));
      }
    }
    rem !== null && actions.push({ kind: "reminder", uid: e.uid, eventId: id, allDay: e.allDay, ...rem }), rrule === null && plain.set(id, { base: e, actions: actions.slice(from) });
  }
  function withPlace(e) {
    if (!e.location) return e.description;
    let line = `Location: ${e.location}`, notes = e.description;
    if (notes === "") {
      let held = existing.stored?.get(idOf(e.uid))?.description ?? "";
      notes = /^Location: [^\n]*(\n|$)/.test(held) ? held.replace(/^Location: [^\n]*\n?/, "") : held;
    }
    if (notes === line || notes.startsWith(`${line}
`)) return notes;
    let d = notes === "" ? line : `${line}
${notes}`;
    return d.length > LIMITS.notes ? (lose("place", e.uid, e.summary), e.description === "" ? existing.stored?.get(idOf(e.uid))?.description ?? "" : e.description) : d;
  }
}
function buildExistingIndex(core) {
  let liveIds = /* @__PURE__ */ new Set(), scheduleByEvent = /* @__PURE__ */ new Map();
  for (let e of core.listEvents())
    liveIds.add(e.id), e.allDay || scheduleByEvent.set(e.id, { startMs: e.startMs, endMs: e.endMs });
  let tombstonedIds = new Set(
    core.db.prepare(
      "SELECT DISTINCT entity_id FROM entities_tombstones WHERE entity_type IN ('event','series')"
    ).all().map((r) => r.entity_id)
  ), undecidedIds = /* @__PURE__ */ new Set(), hist = new Hist(core.db), removed = core.db.prepare("SELECT DISTINCT entity_id FROM changes WHERE entity_type = 'event' AND field_path = '*' AND operation = 'remove'").all();
  for (let { entity_id: id } of removed) {
    let all = hist.changes(id), live = all.filter((r) => r.field_path === "*" && r.operation === "remove" && !all.some((y) => covers(y, r)));
    if (live.length === 0 && !hasLiveDelete(hist, id)) continue;
    let open = live.some((r) => all.some((y) => y !== r && !(y.field_path === "*" && y.operation === "remove") && !covers(y, r) && !covers(r, y)));
    liveIds.delete(id), (open ? undecidedIds : tombstonedIds).add(id);
  }
  let seriesList = core.listSeries(), seriesByBase = new Map(seriesList.map((s) => [s.baseEventId, s.seriesId])), stored = /* @__PURE__ */ new Map(), ruleByBase = new Map(seriesList.map((s) => [s.baseEventId, s]));
  for (let e of core.listEvents()) {
    let sr = ruleByBase.get(e.id);
    stored.set(e.id, {
      title: e.title,
      description: e.description,
      startMs: e.startMs,
      endMs: e.endMs,
      allDay: e.allDay,
      rule: sr?.recurrenceRule ?? null,
      overrides: new Map((sr?.overrides ?? []).map((o) => [o.recurrenceId, { cancelled: o.cancelled, title: o.title, startWall: o.startWall, endWall: o.endWall }]))
    });
  }
  let tzRows = core.db.prepare(
    "SELECT event_id, tz_id FROM events WHERE tz_id IS NOT NULL"
  ).all(), tzByBase = /* @__PURE__ */ new Map();
  for (let row of tzRows) tzByBase.set(row.event_id, row.tz_id);
  return { liveIds, tombstonedIds, seriesByBase, tzByBase, scheduleByEvent, stored, undecidedIds };
}
function plainFailure(msg) {
  return /endMs|inverted/i.test(msg) ? "its end is before its start" : /startMs|not a valid|integer/i.test(msg) ? "its date or time is not valid" : /[a-z]+_[a-z_]+:|input\.|\bMs\b|\b(?:evt|ser|rem)-/.test(msg) ? "Tide could not store it" : msg;
}
function applyImportPlan(core, plan) {
  let report = { created: [], updated: [], unchanged: [], skipped: [], failed: [], notices: [], reminders: 0, losses: [] }, stored = new Map(core.listEvents().map((ev) => [ev.id, ev])), lastSeq = core.db.prepare("SELECT COALESCE(MAX(local_seq), 0) AS n FROM changes WHERE device_id = ?"), changeCount = () => lastSeq.get(core.selfDeviceId).n, titles = /* @__PURE__ */ new Map();
  for (let a of plan.actions) "title" in a && typeof a.title == "string" && a.title !== "" && !titles.has(a.uid) && titles.set(a.uid, a.title);
  let seriesOf = (eventId) => core.db.prepare(
    "SELECT series_id, recurrence_rule FROM series WHERE base_event_id = ?"
  ).get(eventId), zoneOf = (eventId) => core.db.prepare("SELECT tz_id FROM events WHERE event_id = ?").get(eventId)?.tz_id ?? null, sameLastDay = (a, b) => new Date(a - 1).toDateString() === new Date(b - 1).toDateString(), state = /* @__PURE__ */ new Map(), failedUids = /* @__PURE__ */ new Set(), updateBase = (a) => {
    let cur = stored.get(a.eventId), endMs = cur && cur.allDay && a.allDay && cur.startMs === a.startMs && sameLastDay(cur.endMs, a.endMs) ? cur.endMs : a.endMs;
    core.updateEvent(a.eventId, {
      title: a.title !== "" ? a.title : cur?.title ?? a.title,
      description: a.description !== "" ? a.description : cur?.description ?? "",
      startMs: a.startMs,
      endMs,
      allDay: a.allDay
    });
  };
  for (let a of plan.actions) {
    if (a.kind === "skip") {
      report.skipped.push({ uid: a.uid, reason: a.reason, ...a.title ? { title: a.title } : {} });
      continue;
    }
    if (failedUids.has(a.uid)) continue;
    let before = changeCount(), created = !1;
    try {
      switch (a.kind) {
        case "create_event":
          core.createEventWithId(a.eventId, { title: a.title, description: a.description, startMs: a.startMs, endMs: a.endMs, allDay: a.allDay }), created = !0;
          break;
        case "create_series_base":
          core.createEventWithId(a.eventId, {
            title: a.title,
            description: a.description,
            startMs: a.startMs,
            endMs: a.endMs,
            allDay: a.allDay,
            recurrenceRule: a.rrule
          }), created = !0;
          break;
        case "update_event":
          updateBase(a);
          break;
        case "update_series_base": {
          updateBase(a);
          let series = a.rrule !== "" ? seriesOf(a.eventId) : void 0;
          series && !rulesEqual(series.recurrence_rule, a.rrule, zoneOf(a.eventId)) && core.updateSeriesRule(series.series_id, a.rrule);
          break;
        }
        case "make_series":
          seriesOf(a.eventId) === void 0 && core.makeSeries(a.eventId, a.rrule);
          break;
        case "override": {
          let seriesId = a.seriesId ?? seriesOf(a.eventId)?.series_id;
          if (!seriesId) throw new Error(`override: no series found for base ${a.eventId}`);
          let patch = {
            ...a.cancelled ? { cancelled: !0 } : a.uncancel ? { cancelled: !1 } : {},
            ...a.title !== null ? { title: a.title } : {},
            ...a.startWall !== null ? { start_wall: a.startWall } : {},
            ...a.endWall !== null ? { end_wall: a.endWall } : {}
          };
          Object.keys(patch).length > 0 && core.updateOccurrence(seriesId, a.recurrenceId, patch);
          break;
        }
        case "reminder": {
          let cur = core.reminderFor(a.eventId);
          cur !== null && core.reminderCountFor(a.eventId) === 1 && cur.enabled === a.enabled && (a.allDay ? (cur.atTime ?? DEFAULT_ALL_DAY_REMINDER_TIME) === a.atTime : cur.minutesBefore === a.minutesBefore) || (core.setReminder(a.eventId, { minutesBefore: a.minutesBefore, enabled: a.enabled, atTime: a.atTime }, importReminderMemberId(a.eventId)), report.reminders++);
          break;
        }
      }
    } catch (err2) {
      failedUids.add(a.uid), report.failed.push({ uid: a.uid, reason: plainFailure(err2 instanceof Error ? err2.message : String(err2)), ...titles.has(a.uid) ? { title: titles.get(a.uid) } : {} }), changeCount() > before && !state.has(a.uid) && state.set(a.uid, "updated");
      continue;
    }
    let prev = state.get(a.uid);
    state.set(a.uid, created || prev === "created" ? "created" : changeCount() > before || prev === "updated" ? "updated" : "unchanged");
  }
  for (let [uid, st] of state) report[st].push(uid);
  return report.losses = groupLosses(plan.losses ?? []), report;
}

// src/security/pairing.ts
import { createHash as createHash5, createHmac, randomBytes as randomBytes5, timingSafeEqual } from "node:crypto";
var ERROR_MESSAGES = {
  MALFORMED_JSON: "payload is not valid JSON",
  BAD_VERSION: "unsupported payload version (expected v===2)",
  MISSING_FIELD: "required field absent",
  EXTRA_FIELD: "field outside the schema",
  BAD_TYPE: "field has wrong JSON type",
  BAD_DEVICE_ID: "device_id does not match d-<64 hex>",
  BAD_BASE64: "field is not well-formed base64",
  BAD_PUBLIC_KEY: "public_key is not a 32-byte Ed25519 key",
  SHORT_NONCE: "nonce shorter than 128 bits",
  NONCE_REUSE: "nonce was already seen in a recent pairing ceremony (TR-10)",
  BAD_CONNECT: "connect hint malformed (ip/port invalid)",
  ID_KEY_MISMATCH: "device_id is not derived from public_key",
  BAD_SECRET: "secret is not 16 bytes of canonical base64"
}, PairingError = class extends Error {
  code;
  /** Offending field name, when applicable. */
  field;
  constructor(code, field) {
    super(`pairing:${code}${field ? ` (${field}): ${ERROR_MESSAGES[code]}` : `: ${ERROR_MESSAGES[code]}`}`), this.name = "PairingError", this.code = code, this.field = field;
  }
}, PAIRING_VERSION = 2, PAIRING_SECRET_BYTES = 16;
function freshPairingSecret() {
  return randomBytes5(PAIRING_SECRET_BYTES);
}
function freshNonce() {
  return randomBytes5(16).toString("base64");
}
var PAIRING_NONCE_LRU_LIMIT = 1024;
function createNonceStore() {
  return /* @__PURE__ */ new Map();
}
function isKnownNonce(nonce, store) {
  return store.has(nonce);
}
function recordNonce(nonce, store) {
  if (store.has(nonce)) {
    store.delete(nonce), store.set(nonce, !0);
    return;
  }
  for (store.set(nonce, !0); store.size > PAIRING_NONCE_LRU_LIMIT; ) {
    let oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}
function encodePairingCode(code) {
  return JSON.stringify({
    v: code.v,
    device_id: code.device_id,
    public_key: code.public_key,
    nonce: code.nonce,
    secret: code.secret,
    connect: { ip: code.connect.ip, port: code.connect.port }
  });
}
function isPlainObject(value) {
  return typeof value == "object" && value !== null && !Array.isArray(value);
}
var BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/, DEVICE_ID_RE = /^d-[0-9a-f]{64}$/;
function decodeBase64Strict(value, field) {
  if (value !== "" && !BASE64_RE.test(value)) throw new PairingError("BAD_BASE64", field);
  let buf = Buffer.from(value, "base64");
  if (buf.toString("base64") !== value) throw new PairingError("BAD_BASE64", field);
  return buf;
}
function decodeBase64Exact(value, bytes) {
  if (typeof value != "string" || !BASE64_RE.test(value)) return null;
  let buf = Buffer.from(value, "base64");
  return buf.length !== bytes || buf.toString("base64") !== value ? null : buf;
}
function decodeIdentityFields(parsed, allowed) {
  if (!isPlainObject(parsed)) throw new PairingError("BAD_TYPE", "<root>");
  if (!("v" in parsed)) throw new PairingError("MISSING_FIELD", "v");
  if (typeof parsed.v != "number" || parsed.v !== PAIRING_VERSION)
    throw new PairingError("BAD_VERSION", "v");
  let allow = new Set(allowed);
  for (let key2 of Object.keys(parsed))
    if (!allow.has(key2)) throw new PairingError("EXTRA_FIELD", key2);
  for (let required of ["device_id", "public_key", "nonce"])
    if (!(required in parsed)) throw new PairingError("MISSING_FIELD", required);
  if (typeof parsed.device_id != "string") throw new PairingError("BAD_TYPE", "device_id");
  if (!DEVICE_ID_RE.test(parsed.device_id)) throw new PairingError("BAD_DEVICE_ID", "device_id");
  if (typeof parsed.public_key != "string") throw new PairingError("BAD_TYPE", "public_key");
  let pkBytes = decodeBase64Strict(parsed.public_key, "public_key");
  if (pkBytes.length !== 32) throw new PairingError("BAD_PUBLIC_KEY", "public_key");
  if (deriveDeviceId(pkBytes) !== parsed.device_id)
    throw new PairingError("ID_KEY_MISMATCH", "device_id");
  if (typeof parsed.nonce != "string") throw new PairingError("BAD_TYPE", "nonce");
  if (decodeBase64Strict(parsed.nonce, "nonce").length * 8 < 128) throw new PairingError("SHORT_NONCE", "nonce");
  return parsed;
}
function decodePairingCode(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PairingError("MALFORMED_JSON");
  }
  let p = decodeIdentityFields(parsed, ["v", "device_id", "public_key", "nonce", "secret", "connect"]);
  if (!("secret" in p)) throw new PairingError("MISSING_FIELD", "secret");
  if (decodeBase64Exact(p.secret, PAIRING_SECRET_BYTES) === null)
    throw new PairingError("BAD_SECRET", "secret");
  if (!("connect" in p)) throw new PairingError("MISSING_FIELD", "connect");
  if (!isPlainObject(p.connect)) throw new PairingError("BAD_TYPE", "connect");
  for (let key2 of Object.keys(p.connect))
    if (key2 !== "ip" && key2 !== "port") throw new PairingError("EXTRA_FIELD", `connect.${key2}`);
  if (!("ip" in p.connect) || !("port" in p.connect))
    throw new PairingError("MISSING_FIELD", "connect.ip|port");
  let { ip, port } = p.connect;
  if (typeof ip != "string" || ip.length === 0) throw new PairingError("BAD_CONNECT", "connect.ip");
  if (typeof port != "number" || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new PairingError("BAD_CONNECT", "connect.port");
  return {
    v: 2,
    device_id: p.device_id,
    public_key: p.public_key,
    nonce: p.nonce,
    secret: p.secret,
    connect: { ip, port }
  };
}
function decodeCeremonyPayload(frame) {
  let p = decodeIdentityFields(frame, ["v", "device_id", "public_key", "nonce", "name"]), out = { v: 2, device_id: p.device_id, public_key: p.public_key, nonce: p.nonce };
  return "name" in p && (out.name = p.name), out;
}
var PAIRING_PROOF_LABEL = Buffer.concat([
  Buffer.from("tide-pairing-proof-v2", "ascii"),
  Buffer.from([0])
]), PAIRING_PROOF_BYTES = 32;
function computePairingProof(secret, handshakeHash) {
  return createHmac("sha256", Buffer.from(secret)).update(PAIRING_PROOF_LABEL).update(Buffer.from(handshakeHash)).digest();
}
function pairingProofFrame(secret, handshakeHash) {
  return { kind: "PAIRING_PROOF", proof: computePairingProof(secret, handshakeHash).toString("base64") };
}
function verifyPairingProof(frame, secret, handshakeHash) {
  if (secret === null || secret.length !== PAIRING_SECRET_BYTES || !isPlainObject(frame) || Object.keys(frame).length !== 2 || !("kind" in frame) || !("proof" in frame) || frame.kind !== "PAIRING_PROOF") return !1;
  let got = decodeBase64Exact(frame.proof, PAIRING_PROOF_BYTES);
  if (got === null) return !1;
  let want = computePairingProof(secret, handshakeHash);
  if (got.length !== want.length) return !1;
  let ok = timingSafeEqual(got, want);
  return want.fill(0), got.fill(0), ok;
}
function digestToDigits(digest, digits) {
  let decimal = BigInt("0x" + digest.toString("hex")).toString();
  return decimal.length >= digits ? decimal.slice(0, digits) : decimal.padStart(digits, "0");
}
function safetyNumber(pkA, pkB, transcriptHash) {
  let sorted = [Buffer.from(pkA), Buffer.from(pkB)].sort((a, b) => a.compare(b)), [lo, hi] = sorted, base = createHash5("sha256").update(concat(lo, hi)).digest(), effective = transcriptHash !== void 0 ? createHmac("sha256", Buffer.from(transcriptHash)).update(base).digest() : base, digits = digestToDigits(effective, 40);
  return [0, 8, 16, 24, 32].map((i) => digits.slice(i, i + 8)).join("-");
}
var PairingSession = class _PairingSession {
  /**
   * Process-wide memory of nonces seen by ANY pairing ceremony on this
   * device (TR-10 second clause, Review-3 M-4). Bounded LRU of
   * {@link PAIRING_NONCE_LRU_LIMIT} entries.
   */
  static recentNonces = createNonceStore();
  #state = "idle";
  #local;
  #remote;
  #transcriptHash;
  #remoteVerified = !1;
  #confirmed = !1;
  get state() {
    return this.#state;
  }
  /**
   * §5.1/§5.2: both payloads seen. `remote` comes from scanning the QR
   * (decodePairingPayload); `local` is our own announcement.
   *
   * TR-10 (Review-3 M-4): a remote payload whose nonce was already seen in
   * a recent ceremony is rejected outright (fail-closed: session aborted).
   */
  exchangePayloads(local, remote) {
    if (this.#requireState("idle"), isKnownNonce(remote.nonce, _PairingSession.recentNonces))
      throw this.#state = "aborted", new PairingError("NONCE_REUSE", "nonce");
    this.#local = local, this.#remote = remote, this.#state = "payload_exchanged";
  }
  /** Feed the Noise handshake hash (snow `get_handshake_hash`) for V3 mixing. */
  bindTranscript(handshakeHash) {
    if (this.#requireState("payload_exchanged"), this.#transcriptHash !== void 0) throw new PairingError("BAD_TYPE", "transcript already bound");
    this.#transcriptHash = handshakeHash;
  }
  /**
   * §6.1 V1/V2: byte-compare the remote static identity against the key
   * announced in the QR (scanner side authoritative OOB binding; displayer
   * side self-check). Mismatch => abort, zero partial state retained.
   *
   * BOTH sides are compared in the SAME key space (DC-05 §4/§6.1 V1):
   * the QR's Ed25519 identity key is first converted to its bound X25519
   * form via the deterministic §4 conversion, then compared against
   * `actualRemoteStatic` — which is an X25519 key because it comes from the
   * Noise_XX handshake over Curve25519 statics derived from identities.
   * Comparing raw Ed25519 bytes against Noise static can never match and
   * was exactly the Review-3 H-1 defect.
   */
  verifyRemoteStatic(actualRemoteStatic) {
    if (this.#requireState("payload_exchanged"), this.#remoteVerified) throw new PairingError("BAD_TYPE", "already verified");
    let announcedEd = decodeBase64Strict(this.#remote?.public_key ?? "", "public_key"), announcedX25519;
    try {
      announcedX25519 = Buffer.from(ed25519ToX25519PublicKey(announcedEd));
    } catch {
      throw this.abort(), new PairingError("BAD_PUBLIC_KEY", "QR public_key not convertible to X25519");
    }
    if (!announcedX25519.equals(Buffer.from(actualRemoteStatic)))
      throw this.abort(), new PairingError("BAD_PUBLIC_KEY", "remote_static != X25519(QR public_key)");
    recordNonce(this.#remote.nonce, _PairingSession.recentNonces), this.#remoteVerified = !0;
  }
  /** §6.1 V3: the safety number displayed to the user on THIS side. */
  displaySafetyNumber() {
    return this.#requireReadyToConfirm(), safetyNumber(
      Buffer.from(decodeBase64Strict(this.#local.public_key, "public_key")),
      Buffer.from(decodeBase64Strict(this.#remote.public_key, "public_key")),
      this.#transcriptHash
    );
  }
  /**
   * §5.4/V3: humans compared both screens; pass the programmatic comparison
   * result here. Match => verified; mismatch => abort (no trust entry).
   */
  confirmSafetyNumber(localDisplayed, remoteReported) {
    if (this.#requireReadyToConfirm(), localDisplayed.replaceAll("-", "") !== remoteReported.replaceAll("-", ""))
      throw this.abort(), new PairingError("BAD_PUBLIC_KEY", "safety number mismatch");
    this.#confirmed = !0, this.#state = "verified";
  }
  /**
   * Final transition: persist the trusted-peer entry through `store` (which
   * MUST itself run the canSynchronize-style checks, §6.1 V4). Invoked at
   * most once, only from `verified`. Returns store()'s result.
   */
  storeTrust(store) {
    return this.#requireState("verified"), this.#state = "trusted_stored", store();
  }
  /**
   * §6.3 fail-closed: clear ALL partial state from any reachable point.
   * After abort() nothing about the attempt survives (zero trust mutation —
   * this class never touches the trust store directly anyway; storeTrust is
   * the only bridge and it requires full verification first).
   */
  abort() {
    this.#local = void 0, this.#remote = void 0, this.#transcriptHash = void 0, this.#remoteVerified = !1, this.#confirmed = !1, this.#state !== "trusted_stored" && (this.#state = "aborted");
  }
  /** Internal guard: raw-state checks for early-phase methods. */
  #requireState(expected) {
    if (this.#state !== expected)
      throw new PairingError("BAD_TYPE", `illegal transition request from state "${this.#state}"`);
  }
  /** Internal guard: full preconditions before user confirmation steps (V3). */
  #requireReadyToConfirm() {
    if (this.#state !== "payload_exchanged" || this.#transcriptHash === void 0 || !this.#remoteVerified)
      throw new PairingError(
        "BAD_TYPE",
        `verification order violated (state "${this.#state}", bound=${this.#transcriptHash !== void 0}, v2=${this.#remoteVerified})`
      );
  }
  /** Test/debug introspection: true when no partial material remains. */
  get isCleared() {
    return this.#local === void 0 && this.#remote === void 0 && this.#transcriptHash === void 0 && !this.#remoteVerified && !this.#confirmed;
  }
};

// src/security/revocation_store.ts
function isKnownRevoked(db, deviceId) {
  return db.prepare("SELECT 1 FROM peers WHERE device_id = ? AND status = 'revoked'").get(deviceId) !== void 0;
}
function clearRevokedPeerState(db, deviceId) {
  db.prepare(
    `UPDATE peers SET last_endpoint_host = NULL, last_endpoint_port = NULL,
            last_endpoint_seen = NULL
     WHERE device_id = ?`
  ).run(deviceId);
}
var UnpairError = class extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
    this.name = "UnpairError";
  }
  code;
};
function unpairLocal(db, opts) {
  if (opts.deviceId === opts.selfDeviceId)
    throw new UnpairError("ERR_NOT_PAIRED", "this device cannot unpair itself");
  return db.transaction(() => {
    let row = db.prepare("SELECT status FROM peers WHERE device_id = ?").get(opts.deviceId);
    if (row === void 0) throw new UnpairError("ERR_NOT_PAIRED", "device is not paired");
    return row.status === "revoked" ? { already: !0 } : (db.prepare("UPDATE peers SET status = 'revoked', revoked_at = ? WHERE device_id = ?").run(
      opts.hlcNow(),
      opts.deviceId
    ), clearRevokedPeerState(db, opts.deviceId), opts.beforeCommit?.(), { already: !1 });
  })();
}
function listRemovedDevices(db, selfDeviceId) {
  let revoked = db.prepare(
    "SELECT device_id, display_name, announced_name, revoked_at FROM peers WHERE status = 'revoked' ORDER BY device_id"
  ).all(), labels = deviceNameViews(revoked, selfDeviceId);
  return revoked.map((p, i) => ({
    device_id: p.device_id,
    label: labels[i].label,
    removed_at: p.revoked_at ?? 0
  }));
}

// src/network/pairing_manager.ts
var REVOKED_REPAIR_MESSAGE = "This device was unpaired earlier. To pair it again, start it fresh first.", PairingRefusedError = class extends Error {
  constructor() {
    super(REVOKED_REPAIR_MESSAGE), this.name = "PairingRefusedError";
  }
}, PAIRING_CODE_INVALID_MESSAGE = "This pairing code is no longer valid. Open Devices & sync again on the other device.", PAIRING_UNREACHABLE_MESSAGE = "The other device could not be reached. Check that both devices are on the same network, then try again.", PairingUnreachableError = class extends Error {
  reason;
  constructor(reason) {
    super(PAIRING_UNREACHABLE_MESSAGE), this.name = "PairingUnreachableError", this.reason = reason;
  }
}, PairingCodeInvalidError = class extends Error {
  reason;
  constructor(reason) {
    super(PAIRING_CODE_INVALID_MESSAGE), this.name = "PairingCodeInvalidError", this.reason = reason;
  }
}, PAIRING_OFFER_BOUNDS = Object.freeze({
  proofWaitMs: 1e4,
  maxBadProofs: 3,
  lifetimeMs: 10 * 6e4
}), PAIRING_PROOF_MAX_CIPHER_BYTES = 256, PAIRING_PAYLOAD_MAX_CIPHER_BYTES = 4096;
function badProofLogLine(count) {
  return `[tide] pairing: connection without valid proof closed (${count})`;
}
function sqlPeerStore(db) {
  return {
    store({ deviceId, publicKey, announcedName, pairedAtMs }) {
      if (isKnownRevoked(db, deviceId)) throw new PairingRefusedError();
      if (db.prepare(
        `INSERT INTO peers (device_id, public_key, display_name, announced_name,
                              paired_at, status, last_known_clock)
           VALUES (?, ?, '', ?, ?, 'trusted', '{}')
           ON CONFLICT(device_id) DO UPDATE SET
             public_key = excluded.public_key,
             announced_name = excluded.announced_name,
             paired_at = excluded.paired_at,
             status = 'trusted'
           WHERE peers.status = 'trusted'`
      ).run(
        deviceId,
        Buffer.from(publicKey),
        announcedName,
        Math.floor(pairedAtMs / 1e3)
      ).changes === 0) throw new PairingRefusedError();
      return !0;
    },
    isRevoked(deviceId) {
      return isKnownRevoked(db, deviceId);
    }
  };
}
function listTrustedPeers(db) {
  return db.prepare(
    `SELECT device_id, display_name, announced_name, paired_at,
              last_endpoint_host, last_endpoint_port, last_endpoint_seen
       FROM peers
       WHERE status = 'trusted' ORDER BY paired_at`
  ).all();
}
function recordPeerEndpoint(db, deviceId, host, port, seenMs) {
  db.prepare(
    `UPDATE peers
     SET last_endpoint_host = ?, last_endpoint_port = ?, last_endpoint_seen = ?
     WHERE device_id = ? AND status = 'trusted'`
  ).run(host, port, seenMs, deviceId);
}
function ownNameForPayload(name) {
  if (name == null) return;
  let r = validateName(name);
  if (!r.ok) {
    console.error(`[tide] pairing: own name not sent (${r.rule})`);
    return;
  }
  return r.name ?? void 0;
}
function sessionKeyMatchesCode(remoteStatic, edPublicKeyB64) {
  try {
    let x = ed25519ToX25519PublicKey(Buffer.from(edPublicKeyB64, "base64"));
    return Buffer.from(x).equals(Buffer.from(remoteStatic));
  } catch {
    return !1;
  }
}
function localCeremonyPayload(identity, nonce, name) {
  let p = {
    v: 2,
    device_id: identity.deviceId,
    public_key: Buffer.from(identity.publicKey).toString("base64"),
    nonce
  };
  return name !== void 0 && (p.name = name), p;
}
function receivedAnnouncedName(raw, senderDeviceId) {
  let r = announcedNameFromPeer(raw, senderDeviceId);
  return r.ignored !== void 0 && console.error(`[tide] pairing: peer name ignored (${r.ignored})`), r.name;
}
async function createPairingOffer(opts) {
  let bounds = { ...PAIRING_OFFER_BOUNDS, ...opts.bounds }, ownName = ownNameForPayload(opts.name), resolveOuter, rejectOuter, result = new Promise(
    (res, rej) => {
      resolveOuter = res, rejectOuter = rej;
    }
  ), secret = freshPairingSecret();
  opts.testHooks?.secretBuffer?.(secret);
  let status = "open", badProofs = 0, waiting = /* @__PURE__ */ new Set(), ceremony = null, host = null, lifetimeTimer = null, destroySecret = () => {
    secret !== null && (secret.fill(0), secret = null);
  }, drop = (s) => {
    try {
      s.destroy();
    } catch {
    }
  }, stopListening = () => {
    try {
      host?.close();
    } catch {
    }
  }, finish = (next, err2) => {
    if (status !== "open" && status !== "pairing") return !1;
    status = next, destroySecret(), lifetimeTimer !== null && clearTimeout(lifetimeTimer), lifetimeTimer = null, stopListening();
    for (let s of waiting) drop(s);
    return waiting.clear(), next !== "paired" && (ceremony !== null && drop(ceremony), rejectOuter(err2 ?? new PairingCodeInvalidError(next))), ceremony = null, !0;
  }, onSession = (s) => {
    if (status !== "open") {
      drop(s);
      return;
    }
    waiting.add(s), awaitProof(s);
  };
  async function awaitProof(s) {
    let timer, timeout = new Promise((res) => {
      timer = setTimeout(() => res({ ok: !1 }), bounds.proofWaitMs), timer.unref?.();
    }), got = await Promise.race([
      s.json.receiveBounded(PAIRING_PROOF_MAX_CIPHER_BYTES).catch(() => ({ ok: !1 })),
      timeout
    ]);
    if (clearTimeout(timer), !!waiting.has(s)) {
      if (waiting.delete(s), status === "open" && got.ok && verifyPairingProof(got.value, secret, s.raw.handshakeHash())) {
        status = "pairing", destroySecret(), stopListening();
        for (let other of waiting) drop(other);
        waiting.clear(), ceremony = s, runCeremony(s);
        return;
      }
      drop(s), badProofs++, console.error(badProofLogLine(badProofs)), badProofs >= bounds.maxBadProofs && finish("ended", new PairingCodeInvalidError("bad_proofs"));
    }
  }
  async function runCeremony(session) {
    try {
      let localPayload = localCeremonyPayload(opts.identity, freshNonce(), ownName);
      await session.json.send(localPayload);
      let got = await session.json.receiveBounded(PAIRING_PAYLOAD_MAX_CIPHER_BYTES);
      if (!got.ok) throw new PairingCodeInvalidError("closed");
      let remote = decodeCeremonyPayload(got.value);
      if (opts.store.isRevoked?.(remote.device_id) === !0)
        throw await session.json.send({ kind: "PAIRING_REFUSED", code: "revoked" }), new PairingRefusedError();
      let ps = new PairingSession();
      ps.exchangePayloads(localPayload, remote), ps.bindTranscript(session.raw.handshakeHash()), ps.verifyRemoteStatic(session.raw.remoteStaticKey());
      let safetyNumber2 = ps.displaySafetyNumber();
      if (ps.confirmSafetyNumber(safetyNumber2, safetyNumber2), status !== "pairing") throw new PairingCodeInvalidError("ended");
      ps.storeTrust(
        () => opts.store.store({
          deviceId: remote.device_id,
          publicKey: Buffer.from(remote.public_key, "base64"),
          // DC-28 §4.5: from the encrypted payload.
          announcedName: receivedAnnouncedName(remote.name, remote.device_id),
          pairedAtMs: Date.now()
        })
      ), await session.json.send({ kind: "PAIRING_OK" }), session.done(), finish("paired") && resolveOuter({ peerDeviceId: remote.device_id, safetyNumber: safetyNumber2 });
    } catch (err2) {
      session.done(), ceremony = null, finish(err2 instanceof PairingRefusedError ? "refused" : "ended", err2 instanceof Error ? err2 : new Error(String(err2)));
    }
  }
  try {
    host = await serveSync(opts.identity.privateKey, opts.port ?? 0, onSession);
  } catch (err2) {
    throw status = "cancelled", destroySecret(), err2;
  }
  lifetimeTimer = setTimeout(
    () => finish("ended", new PairingCodeInvalidError("expired")),
    bounds.lifetimeMs
  ), lifetimeTimer.unref?.();
  let base = makePairingPayload(opts.identity, host.actualPort);
  return { qrText: encodePairingCode({
    ...base,
    nonce: freshNonce(),
    secret: secret.toString("base64")
  }), result, cancel: () => {
    finish("cancelled", new Error("pairing offer cancelled"));
  }, status: () => status };
}
function refused(reason) {
  return console.error(`[tide] pairing: code refused (${reason})`), new PairingCodeInvalidError(reason);
}
function isConnRefusedOrClosed(err2) {
  let code = err2?.code;
  return code === "ECONNREFUSED" || code === "ECONNRESET" || err2 instanceof Error && err2.message === "peer closed during handshake" ? !0 : err2 instanceof HandshakeFailedError && err2.message.includes("connection was closed");
}
async function acceptPairingPayload(opts) {
  let ownName = ownNameForPayload(opts.name), code;
  try {
    code = decodePairingCode(opts.qrText);
  } catch (err2) {
    throw err2 instanceof PairingError ? refused(err2.code) : err2;
  }
  if (opts.store.isRevoked?.(code.device_id) === !0)
    throw new PairingRefusedError();
  let secret = decodeBase64Exact(code.secret, PAIRING_SECRET_BYTES), codeKey = Buffer.from(code.public_key, "base64"), conn;
  try {
    conn = await connectSync(opts.identity.privateKey, code.connect.ip, code.connect.port);
  } catch (err2) {
    if (secret.fill(0), isConnRefusedOrClosed(err2)) throw refused("unreachable");
    let errCode = err2?.code, reason = typeof errCode == "string" && /^[A-Z_]+$/.test(errCode) ? errCode : "other";
    throw console.error(`[tide] pairing: connect failed (${reason})`), new PairingUnreachableError(reason);
  }
  let json = conn.json;
  try {
    if (!sessionKeyMatchesCode(conn.raw.remoteStaticKey(), code.public_key))
      throw refused("session_key");
    let h2 = conn.raw.handshakeHash();
    await json.send(pairingProofFrame(secret, h2)), secret.fill(0);
    let first = await json.receiveBounded(PAIRING_PAYLOAD_MAX_CIPHER_BYTES);
    if (!first.ok) throw refused("closed");
    let remote = decodeCeremonyPayload(first.value);
    if (remote.device_id !== code.device_id || !Buffer.from(remote.public_key, "base64").equals(codeKey))
      throw refused("payload_mismatch");
    let localPayload = localCeremonyPayload(opts.identity, freshNonce(), ownName);
    await json.send(localPayload);
    let ps = new PairingSession();
    ps.exchangePayloads(localPayload, remote), ps.bindTranscript(h2), ps.verifyRemoteStatic(conn.raw.remoteStaticKey());
    let safetyNumber2 = ps.displaySafetyNumber();
    ps.confirmSafetyNumber(safetyNumber2, safetyNumber2);
    let ok = await json.receiveBounded(PAIRING_PAYLOAD_MAX_CIPHER_BYTES), msg = ok.ok ? ok.value : null;
    if (msg?.kind === "PAIRING_REFUSED" && msg.code === "revoked")
      throw new PairingRefusedError();
    if (msg?.kind !== "PAIRING_OK")
      throw refused("not_confirmed");
    return ps.storeTrust(
      () => opts.store.store({
        // The code identity, which by S1-S3 equals the session identity.
        deviceId: code.device_id,
        publicKey: codeKey,
        // DC-28 §4.5: the name from the ENCRYPTED payload, never the code.
        announcedName: receivedAnnouncedName(remote.name, code.device_id),
        pairedAtMs: Date.now()
      })
    ), { peerDeviceId: code.device_id, safetyNumber: safetyNumber2 };
  } catch (err2) {
    throw err2 instanceof PairingError ? refused(err2.code) : err2;
  } finally {
    secret.fill(0), conn.done();
  }
}

// src/application/scheduler.ts
function clamp(value, fallback, min, max) {
  return value === void 0 || typeof value != "number" || !Number.isFinite(value) ? fallback : Math.min(max, Math.max(min, value));
}
var Scheduler = class {
  clock;
  settingsInternal;
  /** Pending local changes awaiting the debounced push (§3.3). */
  dirty = !1;
  /** Absolute ms deadline currently armed by the runtime, if any. */
  debounceFireAtMs = null;
  /** Active session lock, keyed by remote peer device_id (§4.1). */
  activePeers = /* @__PURE__ */ new Set();
  /** Consecutive failure count per peer (backoff exponent, §6.1). */
  consecutiveFailures = /* @__PURE__ */ new Map();
  /** Earliest next automatic attempt per peer (absolute ms, §6.1). */
  nextAttemptAt = /* @__PURE__ */ new Map();
  constructor(deps) {
    this.clock = deps.now, this.settingsInternal = {
      debounceSeconds: clamp(
        deps.settings?.debounceSeconds,
        10,
        1,
        300
      ),
      sweepMinutes: clamp(
        deps.settings?.sweepMinutes,
        10,
        5,
        1440
      ),
      maxConcurrentSessions: clamp(
        deps.settings?.maxConcurrentSessions,
        3,
        1,
        10
      )
    };
  }
  // ------------------------------------------------------------------
  // Settings (§3.5: live effect, clamped to bounds)
  // ------------------------------------------------------------------
  getSettings() {
    return this.settingsInternal;
  }
  /** Applies a partial settings update immediately; values clamp to bounds. */
  updateSettings(partial) {
    this.settingsInternal = {
      debounceSeconds: clamp(
        partial.debounceSeconds,
        this.settingsInternal.debounceSeconds,
        1,
        300
      ),
      sweepMinutes: clamp(
        partial.sweepMinutes,
        this.settingsInternal.sweepMinutes,
        5,
        1440
      ),
      maxConcurrentSessions: clamp(
        partial.maxConcurrentSessions,
        this.settingsInternal.maxConcurrentSessions,
        1,
        10
      )
    };
  }
  // ------------------------------------------------------------------
  // Trigger events (§3.1) — pure decisions, no side effects beyond state
  // ------------------------------------------------------------------
  /**
   * Local change applied: mark dirty and (re)start the debounce window.
   * Every change restarts the timer — fires once, debounce seconds after
   * the LAST change.
   */
  onLocalChange() {
    return this.dirty = !0, this.debounceFireAtMs = this.clock() + this.settingsInternal.debounceSeconds * 1e3, { shouldScheduleDebounce: !0, fireAtMs: this.debounceFireAtMs };
  }
  /**
   * Runtime reports the armed debounce timer expired. If changes are still
   * pending, decide a push toward the given available trusted peers,
   * skipping peers with an active session (coalesced, §4.1) or active
   * backoff (§6.1). Otherwise nothing to do.
   *
   * @param availablePeers remote peer device_ids currently known-available
   *   (from the discovery layer). Defaults to none.
   */
  onDebounceFired(availablePeers = []) {
    return this.debounceFireAtMs = null, this.dirty ? (this.dirty = !1, { action: "push", peers: availablePeers.filter((p) => this.isPeerEligible(p)) }) : { action: "noop" };
  }
  /** Application start / main-window foregrounding (§3.2): NOT debounced. */
  onStartup() {
    return { action: "immediate-sync" };
  }
  /** Network change / Wi-Fi reconnect (§3.4): immediate attempt, backoff-bounded. */
  onNetworkChange() {
    return { action: "immediate-sync" };
  }
  /** Periodic background sweep tick (§3.1 row 4). */
  onSweepTick() {
    return { action: "sweep" };
  }
  /** Currently armed debounce deadline, or null when nothing is pending. */
  getDebounceFireAtMs() {
    return this.debounceFireAtMs;
  }
  // ------------------------------------------------------------------
  // Session tracking (§4.1 / §4.2)
  // ------------------------------------------------------------------
  /**
   * Attempts to open a sync session with the peer. Fails (returns false,
   * fully coalesced per §4.1) when:
   *   - a session with this peer is already active, OR
   *   - the peer is in automatic backoff and this is not a manual sync, OR
   *   - the cross-peer concurrency cap is reached (§4.2).
   */
  tryBeginSession(peerId, options = {}) {
    return this.activePeers.has(peerId) || !options.manualSyncBypassesBackoff && this.isBackoffActive(peerId) || !this.canStartSession() ? !1 : (this.activePeers.add(peerId), !0);
  }
  /**
   * Closes a session. On success, backoff state resets entirely (§6.1);
   * on failure, the peer enters/exalates exponential backoff:
   * next attempt allowed at now + min(base * 2^prior_failures, 1h),
   * so the FIRST failure delays by exactly the base of 1 minute (§6.1/TR-7).
   */
  endSession(peerId, success) {
    if (this.activePeers.delete(peerId), success) {
      this.recordSuccess(peerId);
      return;
    }
    let failures = this.consecutiveFailures.get(peerId) ?? 0;
    this.consecutiveFailures.set(peerId, failures + 1), this.nextAttemptAt.set(peerId, this.clock() + this.backoffDelayFor(failures));
  }
  /** Absolute earliest ms at which an automatic attempt to the peer may start. */
  nextAttemptAllowedAt(peerId) {
    return this.nextAttemptAt.get(peerId) ?? 0;
  }
  /** True while automatic triggers must skip the peer (manual sync may not). */
  isBackoffActive(peerId) {
    return this.clock() < this.nextAttemptAllowedAt(peerId);
  }
  /** Any successful session resets that peer's backoff to base (§6.1). */
  recordSuccess(peerId) {
    this.consecutiveFailures.delete(peerId), this.nextAttemptAt.delete(peerId);
  }
  isActive(peerId) {
    return this.activePeers.has(peerId);
  }
  get activeSessionCount() {
    return this.activePeers.size;
  }
  /** Cross-peer concurrency gate (§4.2). */
  canStartSession() {
    return this.activeSessionCount < this.settingsInternal.maxConcurrentSessions;
  }
  backoffDelayFor(failures) {
    return Math.min(6e4 * 2 ** failures, 36e5);
  }
  isPeerEligible(peerId) {
    return !this.isActive(peerId) && !this.isBackoffActive(peerId);
  }
};

// src/application/scheduler_runtime.ts
var defaultLog = (message) => {
  console.log(`[tide-scheduler] ${message}`);
};
function makeSessionOpener(deps) {
  return async ({ deviceId, candidates }) => {
    let outcome = (await deps.dial(deviceId, candidates))?.session?.outcome;
    if (outcome?.state === "incomplete" && outcome.reason === "interrupted")
      try {
        await deps.dial(deviceId, candidates);
      } catch {
      }
    return !0;
  };
}
var SchedulerRuntime = class {
  scheduler;
  deps;
  log;
  debounceTimer = null;
  sweepTimer = null;
  running = !1;
  /** One in-flight session per peer: the lock shared by automatic attempts and manual Sync now. */
  inflight = /* @__PURE__ */ new Map();
  /**
   * Peers due an automatic attempt that could not start yet (session in flight, backoff, concurrency cap).
   * Insertion order = first-in-first-out (DC-13 section 4.2). Drained when a session ends, a backoff passes,
   * or a manual session ends.
   */
  pending = /* @__PURE__ */ new Set();
  pendingTimer = null;
  /** True between stop() and the next start(): no trigger may act then. */
  stopped = !1;
  constructor(deps) {
    this.deps = deps, this.scheduler = deps.scheduler, this.log = deps.log ?? defaultLog;
  }
  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------
  start() {
    if (this.running) return;
    this.running = !0, this.stopped = !1;
    let sweepMinutes = this.scheduler.getSettings().sweepMinutes ?? 10;
    this.sweepTimer = setInterval(() => {
      this.consume(this.scheduler.onSweepTick(), { manual: !1 });
    }, sweepMinutes * 6e4);
    let pending = this.scheduler.getDebounceFireAtMs();
    pending !== null && this.armDebounce(pending), this.pending.size > 0 && this.pump(), this.log(`runtime started (sweep every ${sweepMinutes}min; sweep is UNWIRED/no-op)`);
  }
  stop() {
    this.running = !1, this.stopped = !0, this.debounceTimer !== null && clearTimeout(this.debounceTimer), this.debounceTimer = null, this.sweepTimer !== null && clearInterval(this.sweepTimer), this.sweepTimer = null, this.pendingTimer !== null && clearTimeout(this.pendingTimer), this.pendingTimer = null;
  }
  get isRunning() {
    return this.running;
  }
  // ------------------------------------------------------------------
  // Trigger events (DC-13 §3.1) — thin timers over pure decisions
  // ------------------------------------------------------------------
  /** Local change applied: (re)arm the debounce timer (every change restarts). */
  onLocalChange() {
    this.stopped || this.armDebounce(this.scheduler.onLocalChange().fireAtMs);
  }
  armDebounce(fireAtMs) {
    this.debounceTimer !== null && clearTimeout(this.debounceTimer);
    let delay = Math.max(0, fireAtMs - this.deps.now());
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      let availablePeers = this.deps.listPeers().filter((p) => p.candidates.length > 0).map((p) => p.deviceId);
      this.stopped || this.scheduler.onDebounceFired(availablePeers).action === "noop" || this.enqueue(availablePeers);
    }, delay);
  }
  /**
   * Manual "Sync now" (tray menu / toolbar, DC-19 §4.2): immediate-sync with
   * manualSyncBypassesBackoff=true. NOT debounced.
   */
  manualSyncNow() {
    this.consume({ action: "immediate-sync" }, { manual: !0 });
  }
  /**
   * Manual Sync now: run `fn` (the click's OWN session) once no other session to this peer is in flight.
   * An automatic attempt that finds a session running is DEFERRED (queued, started when it ends); a manual one waits.
   */
  async runExclusive(deviceId, fn) {
    for (let p = this.inflight.get(deviceId); p !== void 0; p = this.inflight.get(deviceId))
      await p.catch(() => {
      });
    let run = fn();
    this.inflight.set(deviceId, run);
    try {
      let result = await run;
      return this.scheduler.recordSuccess(deviceId), result;
    } finally {
      this.inflight.delete(deviceId), this.pump();
    }
  }
  enqueue(ids) {
    for (let id of ids) this.pending.add(id);
    this.pump();
  }
  /** Start the queued peers in FIFO order; whatever cannot start yet stays queued. */
  pump() {
    if (this.stopped || (this.pendingTimer !== null && clearTimeout(this.pendingTimer), this.pendingTimer = null, this.pending.size === 0)) return;
    let peers = this.deps.listPeers(), wakeAt = null;
    for (let id of [...this.pending]) {
      let peer = peers.find((p) => p.deviceId === id);
      if (peer === void 0) {
        this.pending.delete(id);
        continue;
      }
      if (peer.candidates.length > 0) {
        if (this.inflight.has(id)) continue;
        if (this.scheduler.isBackoffActive(id)) {
          let at = this.scheduler.nextAttemptAllowedAt(id);
          (wakeAt === null || at < wakeAt) && (wakeAt = at);
          continue;
        }
        if (!this.scheduler.canStartSession()) break;
      }
      this.pending.delete(id), this.attempt(peer, !1);
    }
    wakeAt !== null && (this.pendingTimer = setTimeout(() => this.pump(), Math.max(0, wakeAt - this.deps.now())));
  }
  /** DC-13 §3.1 startup: immediate sync with every trusted peer (not debounced). */
  onStartup() {
    this.consume(this.scheduler.onStartup(), { manual: !1 });
  }
  /** DC-13 §3.4 Wi-Fi came back (TD-149 WP 4, from network_state): immediate attempt, backoff-bounded. */
  onNetworkChange() {
    this.consume(this.scheduler.onNetworkChange(), { manual: !1 });
  }
  /** DC-21 peer discovery: a trusted peer appeared; sync that peer only (per-peer lock/backoff/cap coalesce). */
  onPeerDiscovered(deviceId) {
    this.stopped || this.inflight.has(deviceId) || this.enqueue([deviceId]);
  }
  /** Exposed for tests/embedders that drive decisions directly. */
  consume(decision, opts) {
    if (!this.stopped)
      switch (decision.action) {
        case "noop":
          return;
        case "sweep":
          this.log("sweep action received: UNWIRED (compaction feature pending) \u2014 no-op");
          return;
        case "immediate-sync":
          if (!opts.manual) return this.enqueue(this.deps.listPeers().map((p) => p.deviceId));
          for (let peer of this.deps.listPeers()) this.attempt(peer, !0);
          return;
        case "push": {
          let wanted = new Set(decision.peers);
          if (!opts.manual) return this.enqueue(this.deps.listPeers().map((p) => p.deviceId).filter((id) => wanted.has(id)));
          for (let peer of this.deps.listPeers()) wanted.has(peer.deviceId) && this.attempt(peer, !0);
          return;
        }
      }
  }
  // ------------------------------------------------------------------
  // Session lifecycle (§4.1 one session per peer, §4.2 concurrency cap)
  // ------------------------------------------------------------------
  async attempt(peer, manual) {
    if (peer.candidates.length === 0) {
      this.log(`peer ${peer.deviceId}: no endpoint known \u2014 skipped`), this.deps.onPeerUnreachable?.();
      return;
    }
    if (this.inflight.has(peer.deviceId)) {
      this.log(`peer ${peer.deviceId}: session not started (another session to this peer is running)`);
      return;
    }
    if (!this.scheduler.tryBeginSession(peer.deviceId, {
      manualSyncBypassesBackoff: manual
    })) {
      this.log(
        `peer ${peer.deviceId}: session not started (active / backoff / concurrency cap${manual ? "; manual bypass did not apply" : ""})`
      );
      return;
    }
    this.deps.onSessionStart?.(peer.deviceId);
    let success = !1, done;
    this.inflight.set(peer.deviceId, new Promise((r) => done = r));
    try {
      success = await this.deps.openSession({
        deviceId: peer.deviceId,
        candidates: peer.candidates
      });
    } catch (err2) {
      this.log(
        `peer ${peer.deviceId}: session failed: ${err2 instanceof Error ? err2.message : String(err2)}`
      ), success = !1;
    } finally {
      this.inflight.delete(peer.deviceId), done(), this.scheduler.endSession(peer.deviceId, success), this.deps.onSessionEnd?.(peer.deviceId, success), success || this.deps.onPeerUnreachable?.();
    }
    this.log(
      `peer ${peer.deviceId}: session ${success ? "succeeded" : "failed"}` + (success ? "" : " \u2014 exponential backoff armed (DC-13 \xA76.1)")
    ), this.pump();
  }
};
function startSchedulerRuntime(deps) {
  let scheduler = new Scheduler({ now: deps.now, settings: deps.settings }), runtime = new SchedulerRuntime({ ...deps, scheduler });
  return runtime.start(), {
    scheduler,
    runtime,
    manualSyncNow: () => runtime.manualSyncNow(),
    onLocalChange: () => runtime.onLocalChange(),
    onStartup: () => runtime.onStartup(),
    onNetworkChange: () => runtime.onNetworkChange(),
    runExclusive: (id, fn) => runtime.runExclusive(id, fn),
    onPeerDiscovered: (id) => runtime.onPeerDiscovered(id),
    stop: () => runtime.stop(),
    // DC-20 §7.1: live-apply — stop (clears timers), update the Scheduler's
    // clamped settings, restart (rebuilds the sweep interval timer; the
    // debounce timer is only armed by the next local change). In-flight
    // sessions are unaffected (beginSession/endSession bookkeeping lives in
    // the Scheduler, not the timers).
    updateSchedulerSettings: (partial) => {
      runtime.stop(), scheduler.updateSettings(partial), runtime.start();
      let s = scheduler.getSettings();
      deps.log?.(
        `settings live-applied (debounce=${s.debounceSeconds}s, sweep=${s.sweepMinutes}min, maxConcurrent=${s.maxConcurrentSessions})`
      );
    }
  };
}

// src/application/reminder_runtime.ts
var REMINDER_CHECK_INTERVAL_MS = 3e4;
function removeObsoleteDelivered(db, nowMs) {
  let rows = db.prepare("SELECT schedule_key, event_id, ends_at_ms FROM delivered_reminders").all(), exists = db.prepare("SELECT 1 FROM events WHERE event_id = ?"), del = db.prepare("DELETE FROM delivered_reminders WHERE schedule_key = ?"), removed = [];
  for (let r of rows)
    (r.ends_at_ms <= nowMs || exists.get(r.event_id) === void 0) && (del.run(r.schedule_key), removed.push(r.schedule_key));
  return db.prepare(
    "DELETE FROM reminder_first_seen WHERE ends_at_ms <= ? OR event_id NOT IN (SELECT event_id FROM events)"
  ).run(nowMs), removed;
}
function createReminderRuntime(deps) {
  let { db, now } = deps, log = deps.log ?? ((line) => console.error(line)), startedAtMs = now(), guard = new Set(
    db.prepare("SELECT schedule_key FROM delivered_reminders").all().map(
      (r) => r.schedule_key
    )
  ), inFlight = /* @__PURE__ */ new Set(), reportedProblems = /* @__PURE__ */ new Set(), insert = db.prepare(
    "INSERT OR REPLACE INTO delivered_reminders (schedule_key, event_id, ends_at_ms, delivered_at_ms) VALUES (?,?,?,?)"
  ), removeObsolete = (nowMs) => {
    for (let key2 of removeObsoleteDelivered(db, nowMs)) guard.delete(key2);
  };
  return { tick: () => {
    try {
      let nowMs = now();
      removeObsolete(nowMs);
      let due = computeDueReminders(
        db,
        nowMs,
        null,
        guard,
        (p) => {
          reportedProblems.has(p.seriesId) || (reportedProblems.add(p.seriesId), log(formatTickProblem(p)));
        },
        Math.max(startedAtMs, nowMs - REMINDER_CHECK_INTERVAL_MS)
      );
      for (let fire of due)
        inFlight.has(fire.key) || (inFlight.add(fire.key), log(`[tide] reminder dispatch: key=${fire.key} missed=${fire.missed}`), deps.deliver(fire, (ok) => {
          if (inFlight.delete(fire.key), !ok) {
            log(`[tide] reminder delivery FAILED (will retry next tick): key=${fire.key}`);
            return;
          }
          try {
            guard.add(fire.key), insert.run(fire.key, fire.entity_id.split("#")[0], fire.event_end_ms ?? nowMs, now()), log(`[tide] reminder delivered: key=${fire.key}`);
          } catch (err2) {
            log(`[tide] reminder record not stored: ${err2 instanceof Error ? err2.name : "error"}`);
          }
        }));
    } catch (err2) {
      log(`[tide] reminder rebuild failed (will retry): ${err2 instanceof Error ? err2.name : "error"}`);
    }
  }, startedAtMs };
}

// src/application/notification_delivery.ts
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
var deadStrategies = /* @__PURE__ */ new Set();
function desktopEntry() {
  let v = process.env.TIDE_DESKTOP_ENTRY;
  return v === void 0 || v === "" ? null : /^[A-Za-z0-9._-]+$/.test(v) ? v : (console.error("[tide] notifications: ignoring invalid TIDE_DESKTOP_ENTRY (allowed: A-Z a-z 0-9 . _ -)"), null);
}
function argsFor(strategy, urgent, summary, body) {
  let entry = desktopEntry();
  switch (strategy) {
    case "notify-send":
      return [
        "--app-name=Tide",
        ...entry ? [`--hint=string:desktop-entry:${entry}`] : [],
        "--category=calendar",
        "--expire-time=10000",
        ...urgent ? ["--urgency=normal"] : [],
        summary,
        body
      ];
    case "gdbus":
      return [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.Notifications",
        "--object-path",
        "/org/freedesktop/Notifications",
        "--method",
        "org.freedesktop.Notifications.Notify",
        "Tide",
        "0",
        "",
        summary,
        body,
        "[]",
        entry ? `{'desktop-entry': <'${entry}'>}` : "{}",
        "10000"
      ];
    case "dbus-send":
      return [
        "--session",
        "--print-reply=literal",
        "--dest=org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications.Notify",
        "string:Tide",
        "uint32:0",
        "string:",
        `string:${summary}`,
        `string:${body}`,
        "array:string:",
        entry ? `dict:string:variant:desktop-entry,string:${entry}` : "dict:string:variant:",
        "int32:10000"
      ];
    default:
      return strategy === "powershell-toast" ? case_powershell_toast_args(summary, body) : strategy === "powershell-messagebox" ? case_powershell_messagebox_args(summary, body) : null;
  }
}
function xmlEscape(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function case_powershell_toast_args(summary, body) {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-Command",
    `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;$x = New-Object Windows.Data.Xml.Dom.XmlDocument;$x.LoadXml('${`<toast><visual><binding template="ToastText02"><text id="1">${xmlEscape(summary)}</text><text id="2">${xmlEscape(body)}</text></binding></visual></toast>`.replace(/'/g, "''")}');$t = New-Object Windows.UI.Notifications.ToastNotification $x;[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Tide').Show($t)`
  ];
}
function case_powershell_messagebox_args(summary, body) {
  let q = (s) => s.replace(/'/g, "''");
  return [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-Command",
    `Add-Type -AssemblyName System.Windows.Forms | Out-Null; [System.Windows.Forms.MessageBox]::Show('${q(body)}', '${q(summary)}')`
  ];
}
var STRATEGIES_LINUX = ["notify-send", "gdbus", "dbus-send"], STRATEGIES_WINDOWS = ["powershell-toast", "powershell-messagebox"], STRATEGIES = process.platform === "win32" ? STRATEGIES_WINDOWS : STRATEGIES_LINUX;
function deliverNotification(fire, onResult) {
  let { summary, body } = renderNotification(fire);
  deliverMessage(summary, body, onResult, { urgent: fire.missed });
}
function deliverMessage(summary, body, onResult, opts = {}) {
  let urgent = opts.urgent === !0, notifyFile = process.env.TIDE_NOTIFY_FILE;
  if (notifyFile !== void 0 && notifyFile !== "") {
    try {
      appendFileSync(notifyFile, `${summary}	${body}
`), onResult(!0);
    } catch {
      onResult(!1);
    }
    return;
  }
  if (process.env.TIDE_PLATFORM === "android") {
    onResult(!1);
    return;
  }
  let settled = !1, settle = (ok) => {
    settled || (settled = !0, onResult(ok));
  }, attempt = (index) => {
    if (index >= STRATEGIES.length) {
      console.error(
        "[tide] desktop notifications: ALL strategies failed this dispatch (a reminder retries on the next rebuild, DC-22 \xA77.1)"
      ), settle(!1);
      return;
    }
    let strategy = STRATEGIES[index];
    if (deadStrategies.has(strategy)) {
      attempt(index + 1);
      return;
    }
    let args = argsFor(strategy, urgent, summary, body);
    if (!args) {
      deadStrategies.add(strategy), attempt(index + 1);
      return;
    }
    console.error(`[tide] notify via ${strategy}`);
    try {
      let [exe, spawnArgs] = strategy === "powershell-toast" || strategy === "powershell-messagebox" ? ["powershell.exe", args] : [strategy, args], child = spawn(exe, spawnArgs, { stdio: "ignore" });
      child.on("error", (err2) => {
        deadStrategies.add(strategy), console.error(
          `[tide] notify strategy "${strategy}" unavailable (${err2.message}); falling back`
        ), attempt(index + 1);
      }), child.on("exit", (code) => {
        code === 0 ? settle(!0) : (deadStrategies.add(strategy), console.error(
          `[tide] notify strategy "${strategy}" exited ${code ?? "signal"}; falling back`
        ), attempt(index + 1));
      }), setTimeout(() => settle(!1), 1e4).unref();
    } catch (err2) {
      deadStrategies.add(strategy), console.error(
        `[tide] notify strategy "${strategy}" spawn threw: ${err2 instanceof Error ? err2.message : String(err2)}`
      ), attempt(index + 1);
    }
  };
  attempt(0);
}

// src/persistence/bridges/sidecar_server.ts
import { isIPv4 } from "node:net";

// src/application/reminder_host.ts
import { createHash as createHash6 } from "node:crypto";
import { readFileSync as readFileSync4, readdirSync, unlinkSync as unlinkSync3 } from "node:fs";
import { join as join4 } from "node:path";
var FIRES_FILE = "reminder_fires.json", DELIVERED_DIR = "delivered", FIRES_DEFAULT_LIMIT = 64, realIo = {
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  },
  read: (p) => readFileSync4(p, "utf8"),
  writeFires: (p, data) => {
    writeFileAtomic(p, data, 384), fsyncDir(join4(p, ".."));
  },
  remove: (p) => unlinkSync3(p)
}, sha2562 = (s) => createHash6("sha256").update(s).digest("hex");
function upcomingFires(db, nowMs, limit = FIRES_DEFAULT_LIMIT) {
  let delivered = new Set(
    db.prepare("SELECT schedule_key FROM delivered_reminders").all().map((r) => r.schedule_key)
  ), seen = /* @__PURE__ */ new Set();
  return computeUpcomingReminders(
    db,
    nowMs,
    delivered,
    limit,
    (p) => {
      seen.has(p.seriesId) || (seen.add(p.seriesId), console.error(formatTickProblem(p)));
    },
    nowMs - REMINDER_CHECK_INTERVAL_MS
  ).map((f) => {
    let { summary, body } = renderNotification(f), m = renderNotification({ ...f, missed: !0 });
    return {
      at_ms: f.fire_at_ms,
      schedule_key: f.key,
      event_id: f.entity_id.split("#")[0],
      ends_at_ms: f.event_end_ms ?? f.fire_at_ms,
      summary,
      body,
      missed: f.missed,
      missed_summary: m.summary,
      missed_body: m.body
    };
  });
}
function readDelivered(dir, names, io) {
  let out = [];
  for (let name of names)
    if (name.endsWith(".json"))
      try {
        let j = JSON.parse(io.read(join4(dir, name))), key2 = j.schedule_key, eventId = j.event_id, ends = j.ends_at_ms, at = j.delivered_at_ms;
        if (typeof key2 != "string" || typeof eventId != "string" || typeof ends != "number" || typeof at != "number" || !Number.isFinite(ends) || !Number.isFinite(at) || sha2562(key2) + ".json" !== name)
          throw new Error("not a delivered marker");
        out.push({ file: name, key: key2, eventId, endsAtMs: ends, deliveredAtMs: at, posted: j.posted !== !1, discarded: j.discarded === !0 });
      } catch (e) {
        console.error(`[tide] delivered marker ${name} ignored: ${e instanceof Error ? e.message : "unreadable"}`);
      }
  return out;
}
function refreshReminderHost(db, dataDir, nowMs, limit = FIRES_DEFAULT_LIMIT, io = realIo) {
  let dir = join4(dataDir, DELIVERED_DIR), files = readDelivered(dir, io.list(dir), io);
  if (files.length > 0) {
    let insert = db.prepare(
      "INSERT OR IGNORE INTO delivered_reminders (schedule_key, event_id, ends_at_ms, delivered_at_ms) VALUES (?,?,?,?)"
    );
    db.transaction(() => {
      for (let f of files) insert.run(f.key, f.eventId, f.endsAtMs, f.deliveredAtMs);
    })(), db.pragma("wal_checkpoint(PASSIVE)");
    let unposted = files.filter((f) => !f.posted).length, discarded = files.filter((f) => f.discarded).length;
    console.error(`[tide] reminders: imported ${files.length} delivered key(s)${unposted > 0 ? `, ${unposted} not posted by the host` : ""}${discarded > 0 ? `, ${discarded} discarded (event ended)` : ""}`);
  }
  removeObsoleteDelivered(db, nowMs);
  let fires = upcomingFires(db, nowMs, limit);
  io.writeFires(join4(dataDir, FIRES_FILE), JSON.stringify({ fires }));
  for (let f of files)
    try {
      io.remove(join4(dir, f.file));
    } catch (e) {
      console.error(`[tide] delivered marker ${f.file} not removed: ${e instanceof Error ? e.message : "error"}`);
    }
  return fires;
}

// src/application/attention_notifier.ts
function attentionMessage(kind, count) {
  let s = count === 1 ? "" : "s";
  return kind === "conflicts" ? {
    summary: "Tide: appointments need a decision",
    body: `${count} appointment${s} changed on two devices at the same time. Open Tide to choose which version to keep.`
  } : {
    summary: "Tide: some changes couldn't be applied",
    body: `${count} change${s} from your other devices couldn't be applied. Open Tide and review them under Sync errors.`
  };
}
var AttentionNotifier = class {
  constructor(deps) {
    this.deps = deps;
  }
  deps;
  known = null;
  // Assumed closed until told otherwise: no startup line when nothing is open (raw-stdio clients read line 1 as a reply).
  open = !1;
  lastSent = { conflicts: -1 / 0, syncErrors: -1 / 0 };
  /**
   * Startup: take the current counts as the baseline (no notification).
   * If they can't be read, start from zero (review r1 M3-C): notifying about
   * an item that already existed beats silently swallowing a new one.
   */
  prime() {
    this.known = this.safeRead() ?? { conflicts: 0, syncErrors: 0 };
  }
  /** After a sync session: notify for each kind whose count rose. */
  check() {
    let cur = this.safeRead();
    if (cur !== null) {
      if (this.known === null) {
        this.known = cur;
        return;
      }
      for (let kind of ["conflicts", "syncErrors"]) {
        let before = this.known[kind], now = cur[kind];
        if (now < before) {
          this.known[kind] = now;
          continue;
        }
        if (now === before) continue;
        if (!this.deps.enabled()) {
          this.known[kind] = now;
          continue;
        }
        if (this.deps.now() - this.lastSent[kind] < 9e5) continue;
        let { summary, body } = attentionMessage(kind, now);
        try {
          this.deps.deliver(summary, body);
        } catch {
        }
        this.lastSent[kind] = this.deps.now(), this.known[kind] = now;
      }
    }
  }
  safeRead() {
    let cur;
    try {
      cur = this.deps.read();
    } catch {
      return null;
    }
    let open = cur.conflicts > 0 || cur.syncErrors > 0;
    return open !== this.open && (this.open = open, this.deps.onOpenChange?.(open)), cur;
  }
};

// src/application/conflicts_ui.ts
var ConflictCommandError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "ConflictCommandError";
  }
  code;
};
function parseJson(s) {
  return JSON.parse(s);
}
function effectiveOf(row) {
  switch (row.operation) {
    case "set":
      return { deleted: !1, value: parseJson(row.payload).value };
    case "member_add":
    case "member_update":
      return { deleted: !1, value: parseJson(row.payload) };
    case "remove":
    case "member_remove":
      return { deleted: !0, value: void 0 };
    default:
      return { deleted: !1, value: parseJson(row.payload) };
  }
}
var ConflictsViewModel = class {
  constructor(db, selfDeviceId, writer) {
    this.db = db;
    this.selfDeviceId = selfDeviceId;
    this.writer = writer;
  }
  db;
  selfDeviceId;
  writer;
  // ------------------------------------------------------------------
  // Badge layer (§3.1) — advisory counts, never gating anything
  // ------------------------------------------------------------------
  /** Unresolved-conflict count per entity id. */
  badgeCounts() {
    let rows = this.db.prepare(
      `SELECT entity_id, COUNT(*) AS c FROM conflicts
         WHERE status = 'unresolved' GROUP BY entity_id`
    ).all();
    return new Map(rows.map((r) => [r.entity_id, r.c]));
  }
  /** Optional global indicator total (§3.1). */
  totalUnresolved() {
    return this.db.prepare(
      "SELECT COUNT(*) AS c FROM conflicts WHERE status = 'unresolved'"
    ).get()?.c ?? 0;
  }
  // ------------------------------------------------------------------
  // List view (§5.2)
  // ------------------------------------------------------------------
  listUnresolved(filter = {}) {
    let clauses = ["c.status = 'unresolved'"], params = {};
    return filter.entity_id !== void 0 && (clauses.push("c.entity_id = @entity_id"), params.entity_id = filter.entity_id), filter.calendar_id !== void 0 && (clauses.push(
      `EXISTS (SELECT 1 FROM events e WHERE e.event_id = c.entity_id
                 AND e.calendar_id = @calendar_id)`
    ), params.calendar_id = filter.calendar_id), (filter.utc_from_ms !== void 0 || filter.utc_to_ms !== void 0) && (clauses.push(
      `EXISTS (SELECT 1 FROM events e WHERE e.event_id = c.entity_id
                 AND (@utc_from_ms IS NULL OR e.utc_start_ms >= @utc_from_ms)
                 AND (@utc_to_ms IS NULL OR e.utc_start_ms <= @utc_to_ms))`
    ), params.utc_from_ms = filter.utc_from_ms ?? null, params.utc_to_ms = filter.utc_to_ms ?? null), this.db.prepare(
      `SELECT c.conflict_id, c.entity_id, c.field_path, c.status,
                (SELECT COUNT(*) FROM conflict_participants p
                 WHERE p.conflict_id = c.conflict_id) AS participant_count
         FROM conflicts c WHERE ${clauses.join(" AND ")}
         ORDER BY c.detected_at_hlc`
    ).all(params).map((r) => ({ ...r }));
  }
  // ------------------------------------------------------------------
  // Detail view (§3.2) — pure read, no detection run, no mutation
  // ------------------------------------------------------------------
  getDetail(conflictId) {
    let c = this.loadConflict(conflictId);
    if (c === void 0)
      throw new ConflictCommandError("not_found", `no conflict ${conflictId}`);
    let participants = this.loadParticipants(conflictId), views = /* @__PURE__ */ new Map();
    for (let cand of stateOf(new Hist(this.db), c.entity_id, c.field_path).cands) views.set(cand.c.change_id, cand);
    let candidates = [], localChangeId = null;
    for (let p of participants) {
      let hist = views.get(p.change_id), eff;
      if (hist !== void 0)
        eff = { deleted: hist.deleted, value: hist.deleted ? void 0 : hist.value };
      else {
        let change = this.db.prepare("SELECT operation FROM changes WHERE change_id = ?").get(p.change_id);
        eff = change !== void 0 ? effectiveOf({ operation: change.operation, payload: p.payload }) : { deleted: !1, value: parseJson(p.payload) };
      }
      p.device_id === this.selfDeviceId && localChangeId === null && (localChangeId = p.change_id), candidates.push({
        change_id: p.change_id,
        device_id: p.device_id,
        device_name: this.deviceName(p.device_id),
        deleted: eff.deleted,
        value: eff.value,
        hlc_timestamp: this.changeHlc(p.change_id)
      });
    }
    return {
      conflict_id: conflictId,
      entity_id: c.entity_id,
      entity_title: this.entityTitleOf(c.entity_id),
      field_path: c.field_path,
      status: c.status,
      candidates,
      local_change_id: localChangeId,
      ...c.status === "resolved_custom" && c.resolved_value !== null ? { resolved_value: parseJson(c.resolved_value) } : {},
      ...c.resolved_at_hlc !== null && c.resolved_at_hlc !== void 0 ? { resolved_at_hlc: c.resolved_at_hlc } : {}
    };
  }
  // ------------------------------------------------------------------
  // Commands (§4 / §6.1)
  // ------------------------------------------------------------------
  /**
   * Resolve one conflict. ONE transaction writes BOTH the winning-value
   * normal change record (fresh local_seq + clock entry, via standard T1)
   * AND the status flip with resolved_at_hlc (TR-1). Returns the new
   * change record.
   */
  resolve(conflictId, option) {
    let c = this.loadConflict(conflictId);
    if (c === void 0)
      throw new ConflictCommandError("not_found", `no conflict ${conflictId}`);
    if (c.status !== "unresolved")
      throw new ConflictCommandError(
        "not_unresolved",
        `conflict already ${c.status}`
      );
    let status, win, chosen = null;
    switch (option.kind) {
      case "keep_mine": {
        let local = this.localParticipant(conflictId);
        status = "resolved_keep_local", chosen = local, win = this.effectiveOfParticipant(local);
        break;
      }
      case "keep_theirs": {
        let locals = this.participantsOf(conflictId).filter(
          (p) => p.device_id === this.selfDeviceId
        ), nonLocal = this.participantsOf(conflictId).filter(
          (p) => p.device_id !== this.selfDeviceId
        ), pick = nonLocal[0];
        if (option.change_id !== void 0) {
          if (pick = nonLocal.find((p) => p.change_id === option.change_id), pick === void 0)
            throw new ConflictCommandError(
              "unknown_candidate",
              `change_id ${option.change_id} is not an incoming participant`
            );
        } else if (nonLocal.length !== 1)
          throw new ConflictCommandError(
            "unknown_candidate",
            "N-way conflict requires an explicit change_id for keep_theirs"
          );
        status = "resolved_keep_incoming", chosen = pick, win = this.effectiveOfParticipant(pick);
        break;
      }
      case "keep_both": {
        status = "resolved_custom", win = { deleted: !1, value: option.value };
        break;
      }
    }
    let record;
    return this.db.transaction(() => {
      this.coverParticipants(conflictId), record = this.writeWinner(c, chosen, win), this.db.prepare(
        `UPDATE conflicts SET status = ?, resolved_value = ?,
           resolved_at_hlc = ? WHERE conflict_id = ?`
      ).run(
        status,
        status === "resolved_custom" ? JSON.stringify(win.value) : null,
        Date.now(),
        conflictId
      );
    })(), record;
  }
  /**
   * A resolution is made by someone who has seen every participant: the device clock covers them all, so the new change
   * dominates each of them (closes the record, DC-03 4.1). On a device that stored them normally this is already true.
   */
  coverParticipants(conflictId) {
    let up = this.db.prepare(
      `INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?)
       ON CONFLICT(peer_device_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)`
    );
    for (let p of this.participantsOf(conflictId)) {
      let clock = parseJson(p.causality_clock);
      for (let [d, sq] of Object.entries(clock)) sq > 0 && up.run(d, sq);
      up.run(p.device_id, p.local_seq);
    }
  }
  /**
   * Write the winner. `chosen` is the participant being replayed (null for a custom value). A delete writes the
   * appointment's remove (and its repeat's); everything else replays the participant's own change.
   */
  writeWinner(c, chosen, win) {
    let h2 = new Hist(this.db), st = stateOf(h2, c.entity_id, c.field_path), cand = chosen === null ? void 0 : st.cands.find((x) => x.c.change_id === chosen.change_id), spec;
    if (cand !== void 0 ? cand.entityRemove : chosen === null && win.deleted)
      spec = { kind: "delete", eventId: baseEventOf(h2, c.entity_id, st.etype) ?? c.entity_id };
    else {
      if (cand === void 0 && chosen !== null)
        throw new ConflictCommandError("unknown_candidate", "the version you chose is no longer available; reload the conflict");
      cand === void 0 ? spec = { kind: "change", entity_type: st.etype, entity_id: c.entity_id, field_path: c.field_path, operation: "set", payload: { value: win.value } } : cand.mapped !== void 0 ? spec = { kind: "change", entity_type: st.etype, entity_id: c.entity_id, field_path: c.field_path, operation: "set", payload: { value: cand.value } } : st.etype === "series" ? spec = { kind: "change", entity_type: "series", entity_id: c.entity_id, field_path: c.field_path, operation: "set", payload: { value: cand.value } } : spec = { kind: "change", entity_type: cand.c.entity_type, entity_id: cand.c.entity_id, field_path: cand.c.field_path, operation: cand.c.operation, payload: cand.c.payload };
    }
    return this.writer !== void 0 ? this.writer.resolveWrite(spec) : spec.kind === "delete" ? createLocalChange(this.db, this.selfDeviceId, { entity_id: spec.eventId, entity_type: "event", field_path: "*", operation: "remove", payload: {}, hlc_now: () => Date.now() }) : createLocalChange(this.db, this.selfDeviceId, { entity_id: spec.entity_id, entity_type: spec.entity_type, field_path: spec.field_path, operation: spec.operation, payload: spec.payload, hlc_now: () => Date.now() });
  }
  /** §4 "Skip / decide later": a strict NO-OP (TR-2). Returns nothing. */
  skip(_conflictId) {
  }
  /**
   * §6.2 UNDO (amended): another normal change record restoring the prior effective value. History is append-only.
   * The conflict is NOT reopened (a later change that dominates all participants closes a record; reopening would
   * depend on a local flag), and no propagation window withholds it.
   */
  undo(conflictId) {
    let c = this.loadConflict(conflictId);
    if (c === void 0)
      throw new ConflictCommandError("not_found", `no conflict ${conflictId}`);
    if (!c.status.startsWith("resolved_"))
      throw new ConflictCommandError("not_unresolved", `cannot undo status ${c.status}`);
    let local = this.localParticipant(conflictId), prior = this.effectiveOfParticipant(local), record;
    return this.db.transaction(() => {
      this.coverParticipants(conflictId), record = this.writeWinner(c, local, prior);
    })(), record;
  }
  /**
   * §5.3 bulk = N SEQUENTIAL INDIVIDUALS through the identical write path.
   * A failure mid-bulk leaves completed items resolved and the rest
   * untouched (each individually consistent, TR-7).
   */
  resolveBulk(decisions) {
    for (let d of decisions) this.resolve(d.conflictId, d.option);
  }
  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------
  loadConflict(conflictId) {
    return this.db.prepare(
      `SELECT conflict_id, entity_id, field_path, status, resolved_value,
                resolved_at_hlc FROM conflicts WHERE conflict_id = ?`
    ).get(conflictId);
  }
  participantsOf(conflictId) {
    return this.db.prepare(
      `SELECT change_id, device_id, local_seq, causality_clock, payload
         FROM conflict_participants WHERE conflict_id = ?
         ORDER BY (device_id = ?) DESC, change_id`
    ).all(conflictId, this.selfDeviceId);
  }
  loadParticipants(conflictId) {
    return this.participantsOf(conflictId);
  }
  /** §4 "local current value" — the participant produced by THIS device. */
  localParticipant(conflictId) {
    let mine = this.participantsOf(conflictId).find(
      (p) => p.device_id === this.selfDeviceId
    );
    if (mine === void 0)
      throw new ConflictCommandError(
        "no_local_participant",
        "keep_mine/undo require a locally produced participant (\xA74)"
      );
    return mine;
  }
  effectiveOfParticipant(p) {
    let change = this.db.prepare(
      "SELECT operation FROM changes WHERE change_id = ?"
    ).get(p.change_id);
    if (change !== void 0)
      return effectiveOf({ operation: change.operation, payload: p.payload });
    let parsed = parseJson(p.payload), deleted = parsed === null || typeof parsed != "object" || Object.keys(parsed).length === 0;
    return { deleted, value: deleted ? void 0 : parsed };
  }
  /**
   * DC-14 Appendix A presentation lookup (pure read): display title of the
   * conflict entity. Events -> their title; series (also occurrence
   * overrides, keyed by series id) -> the base event's title; calendars ->
   * their name. null when unknown (e.g. the entity was removed).
   */
  entityTitleOf(entityId) {
    let ev = this.db.prepare(
      "SELECT title FROM events WHERE event_id = ?"
    ).get(entityId);
    if (ev !== void 0) return ev.title;
    let ser = this.db.prepare(
      `SELECT e.title AS title FROM series s
         LEFT JOIN events e ON e.event_id = s.base_event_id
         WHERE s.series_id = ?`
    ).get(entityId);
    if (ser?.title != null) return ser.title;
    let cal = this.db.prepare(
      "SELECT title FROM calendars WHERE calendar_id = ?"
    ).get(entityId);
    if (cal !== void 0) return cal.title;
    let h2 = new Hist(this.db), base = baseEventOf(h2, entityId, "series") ?? entityId, live = stateOf(h2, base, "title").cands.filter((x) => !x.entityRemove), top = [...live.filter((x) => !live.some((y) => y !== x && y.c.causality_clock[x.c.device_id] !== void 0 && (y.c.causality_clock[x.c.device_id] ?? 0) >= x.c.local_seq && y.c.change_id !== x.c.change_id))].sort((a, b) => a.c.change_id < b.c.change_id ? -1 : 1)[0];
    return typeof top?.value == "string" ? top.value : null;
  }
  changeHlc(changeId2) {
    return this.db.prepare(
      "SELECT hlc_timestamp FROM changes WHERE change_id = ?"
    ).get(changeId2)?.hlc_timestamp ?? 0;
  }
  /**
   * §3.2b device attribution, DC-28 §4.7 label rule: "This device" for
   * self, else nickname > announced name > "Device <short id>" (never the
   * full id). Duplicate labels among one conflict's candidates are
   * disambiguated by the dialog (P7).
   */
  deviceName(deviceId) {
    let row = this.db.prepare(
      "SELECT device_id, display_name, announced_name FROM peers WHERE device_id = ?"
    ).get(deviceId);
    return deviceLabel({
      device_id: deviceId,
      self_device_id: this.selfDeviceId,
      nickname: row?.display_name ?? null,
      announced_name: row?.announced_name ?? null
    });
  }
};

// src/security/revocation.ts
function shortDeviceId(deviceId) {
  return deviceId.length > 16 ? deviceId.slice(0, 16) + "\u2026" : deviceId;
}
function keysEqual(a, b) {
  if (a.length !== b.length) return !1;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}
function canSynchronize(trustStore, peerId, claimedPublicKey) {
  let entry = trustStore.get(peerId);
  return entry === void 0 ? "DENY_UNPAIRED" : claimedPublicKey !== void 0 && (deriveDeviceId(claimedPublicKey) !== peerId || !keysEqual(entry.publicKey, claimedPublicKey)) ? "DENY_KEY_MISMATCH" : entry.status === "revoked" ? "DENY_REVOKED" : "ALLOW";
}

// src/persistence/same_device_question.ts
import { existsSync as existsSync3, readFileSync as readFileSync5 } from "node:fs";
import { join as join5 } from "node:path";
var ANSWERS_FILE = "same_device_answers.json", NOT_OPEN_TEXT = "That question is no longer open.", key = (o, n2) => `${o}|${n2}`, AnswerStore = class {
  constructor(dataDir) {
    this.dataDir = dataDir;
    if (dataDir !== void 0)
      try {
        let p = join5(dataDir, ANSWERS_FILE);
        if (existsSync3(p)) {
          let list = JSON.parse(readFileSync5(p, "utf8"));
          if (Array.isArray(list)) for (let k of list) typeof k == "string" && this.answered.add(k);
        }
      } catch {
      }
  }
  dataDir;
  answered = /* @__PURE__ */ new Set();
  has(o, n2) {
    return this.answered.has(key(o, n2));
  }
  addNo(o, n2) {
    this.answered.add(key(o, n2)), this.dataDir !== void 0 && writeFileAtomic(join5(this.dataDir, ANSWERS_FILE), JSON.stringify([...this.answered]));
  }
};
function openQuestions(db, answers) {
  return db.prepare(
    `SELECT o.device_id AS old_device_id, n.device_id AS new_device_id, n.announced_name AS name
         FROM peers o JOIN peers n
           ON o.announced_name = n.announced_name AND o.device_id <> n.device_id
        WHERE o.status = 'trusted' AND n.status = 'trusted'
          AND o.announced_name IS NOT NULL AND o.announced_name <> ''
          AND (o.paired_at < n.paired_at OR (o.paired_at = n.paired_at AND o.device_id < n.device_id))
        ORDER BY n.paired_at, o.paired_at, o.device_id`
  ).all().filter(
    (q) => !isKnownRevoked(db, q.old_device_id) && !isKnownRevoked(db, q.new_device_id) && !answers.has(q.old_device_id, q.new_device_id)
  );
}

// src/persistence/bridges/sidecar_server.ts
function discoveryKickNoticeLine() {
  return JSON.stringify({ notice: "discovery_kick" });
}
function restoreWarningNoticeLine() {
  return JSON.stringify({ notice: "restore_warning" });
}
function attentionNoticeLine(open) {
  return JSON.stringify({ notice: "attention", open });
}
function remindersUpdatedNoticeLine() {
  return JSON.stringify({ notice: "reminders_updated" });
}
function dataChangedNoticeLine(applied) {
  return JSON.stringify({ notice: "data_changed", source: "sync", applied });
}
function notifyDataChanged(stats, sink) {
  let changed = stats.receivedApplied + (stats.snapshotDeletions ?? 0);
  if (!(changed <= 0 || sink === void 0))
    try {
      sink(changed);
    } catch {
    }
}
function plainBytes(n2) {
  return n2 >= 1024 * 1048576 ? `${Number((n2 / (1024 * 1048576)).toFixed(2))} GB` : n2 >= 1048576 ? `${Math.round(n2 / 1048576)} MB` : `${Math.max(1, Math.round(n2 / 1024))} KB`;
}
var ownSessionRecord = /* @__PURE__ */ new WeakMap(), MAX_INBOUND_SESSIONS = 16, SyncBusyError = class extends Error {
  constructor() {
    super("too many sessions are open at once; this one was ended"), this.name = "SyncBusyError";
  }
}, IdentityMismatchError = class extends Error {
  constructor(message) {
    super(message), this.name = "IdentityMismatchError";
  }
}, SyncRefusedError = class extends Error {
  constructor(decision, deviceId) {
    super(`sync refused: ${decision}${deviceId !== void 0 ? " " + shortDeviceId(deviceId) : ""}`);
    this.decision = decision;
    this.name = "SyncRefusedError";
  }
  decision;
};
function nameRefusal(rule) {
  switch (rule) {
    case "too_many_characters":
      return "This name is too long. Use at most 32 characters.";
    case "too_many_bytes":
      return "This name is too long. Use fewer characters.";
    case "not_string":
      return "This name could not be read.";
    default:
      return "This name contains invisible or control characters. Remove them and try again.";
  }
}
var SyncManager = class {
  constructor(core, identity, dataDir) {
    this.core = core;
    this.identity = identity ?? loadOrCreateIdentity(
      dataDir ?? core.dbPath.replace(/[/\\][^/\\]+$/, "") ?? "."
    ), this.loadLastSync();
  }
  core;
  identity;
  /**
   * TD-006 / DC-16: process-wide Tier-1 tracker, shared by every engine
   * session this sidecar runs, so ladder state persists across sessions.
   * In-memory ONLY — a sidecar restart fails OPEN back to Level 0 (§2.3).
   */
  misbehavior = new PeerMisbehaviorTracker();
  host = null;
  /**
   * DC-26 §3.1: called once per engine session (any direction, any trigger)
   * that applied at least one received change, AFTER the applying
   * transactions committed. Wired to the stdout data notice in main();
   * unset in tests unless a test installs a spy.
   */
  onDataChanged;
  /**
   * Owner 2026-11-23: called once per finished engine session with what it
   * applied and set aside, AFTER the applying transactions committed (same
   * point as onDataChanged). Drives the conflict / sync-error desktop
   * notification (attention_notifier.ts). Must never throw into the session.
   */
  onSessionEnded;
  /** DC-27 §4.3: live engine sessions per remote device (to end on unpair). */
  liveSessions = /* @__PURE__ */ new Map();
  /**
   * A2: the local restore-warning state (marker, mismatch, switch in progress). Installed by main() only; without
   * it (tests that build a SyncManager directly) nothing is ever paused.
   */
  restore;
  /** A2 (design 2.3): where the identity switch finds the files; installed by main(). */
  switchPaths;
  /** A2: called once when a session raised the warning (main() writes the window notice). */
  onRestoreWarning;
  /** A2: stop timers and runtimes before the switch exits (installed by main()). */
  quiesce;
  /** A2: the exit the service performs after the RPC reply has left (installed by main()). */
  requestExit;
  answerStore;
  answers() {
    return this.answerStore ??= new AnswerStore(this.restore?.dataDir);
  }
  /** A2 (design 1.5): the open "same device starting fresh?" questions (derived from the peers table). */
  sameDeviceQuestions() {
    return openQuestions(this.core.db, this.answers());
  }
  /**
   * A2 (design 1.5): answer one open question. "yes" unpairs the old entry here (an ordinary local unpair); "no" keeps both and is remembered, so the question is asked once per pair.
   */
  async answerSameDevice(oldId, newId, answer) {
    if (typeof oldId != "string" || typeof newId != "string") throw new Error("old_device_id and new_device_id required");
    if (answer !== "yes" && answer !== "no") throw new Error('answer must be "yes" or "no"');
    if (!this.sameDeviceQuestions().some((q) => q.old_device_id === oldId && q.new_device_id === newId))
      throw new Error(NOT_OPEN_TEXT);
    return answer === "no" ? (this.answers().addNo(oldId, newId), { ok: !0, answered: "no" }) : { ok: !0, answered: "yes", already: (await this.unpairDevice(oldId, !0)).already };
  }
  /** A2 (design 1.2): sessions still unwinding (their bookkeeping writes must finish before the database closes). */
  liveSessionTotal() {
    let n2 = 0;
    for (let set of this.liveSessions.values()) n2 += set.size;
    return n2;
  }
  /** A2 (design 2.2): sync is paused (warning, mismatch or switch under way). */
  isPaused() {
    return this.restore?.paused() === !0;
  }
  /** A2 (design 2.2, n4): end every live session with a reset, not a drain. Inbound and outgoing alike. */
  endAllSessions() {
    for (let set of [...this.liveSessions.values()])
      for (let s of [...set])
        try {
          s.reset();
        } catch {
        }
  }
  /** A2 (design 2.6): what device_info shows about the warning and the identity record. */
  restoreStatus() {
    let w = this.restore?.warning() ?? null;
    return {
      restore_warning: w === null ? null : { peerLabel: w.peerId === null ? null : this.labelOf(w.peerId), peerId: w.peerId, source: w.source },
      identity_mismatch: this.restore?.mismatch == null ? null : { text: "This calendar data belongs to a different device identity than the key Tide found. Nothing was changed." },
      identity_rebound: this.restore?.identityRebound === !0,
      editing_off: this.isPaused()
    };
  }
  /**
   * A2 (design 2.3): the RPC `start_fresh`. Up-front checks, stop, journal, answer; the exit follows the reply.
   * Refused in a healthy state when no trusted peer exists (m5); allowed in the identity-mismatch state.
   */
  startFresh(confirmed) {
    if (confirmed !== !0) throw new Error("confirmed:true required");
    if (this.restore === void 0 || this.switchPaths === void 0) throw new Error("Start fresh is not available here.");
    if (this.restore.switching) throw new SwitchError("A fresh start is already under way.");
    if (!(listTrustedPeers(this.core.db).length > 0) && this.restore.mismatch === null) throw new SwitchError(NO_PEER_TEXT);
    upFrontChecks(this.switchPaths), writeIntent(this.switchPaths, this.identity.deviceId), this.restore.switching = !0, this.quiesce?.(), this.closeListener(), this.endAllSessions();
    try {
      this.core.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
    }
    return this.requestExit?.(EXIT_FRESH_START), { ok: !0, restarting: !0 };
  }
  /**
   * DC-27 P6/V8 + TD-058: per peer, how many of OUR dialed sessions in a row
   * ended "closed after the handshake, before HELLO" (they refused us at
   * their trust gate). In memory only, by choice: a restart resets it to 0,
   * which can delay a warning but never invent one (no schema change).
   */
  refusedBy = /* @__PURE__ */ new Map();
  /**
   * Completion rule A2: what the last session with each paired device ended
   * as, on both sides of a session (dialed or inbound). In memory only; shown
   * as one line per device in the paired-devices view.
   */
  lastSync = /* @__PURE__ */ new Map();
  /**
   * DC-28 §4.2/§4.3: this device's own name, validated (§4.8), or null.
   * Held in memory only; the shell owns its persistence (config.toml
   * "device_name", P9) and pushes it at start and on every save. It leaves
   * the device ONLY inside the encrypted pairing payload (P3), never in the
   * pasted code (P5), mDNS (D2), sync messages (P6) or logs.
   */
  ownName = null;
  get ownDeviceName() {
    return this.ownName;
  }
  /**
   * Validate and hold the own name ("" / null clears it). Throws a plain
   * sentence (no name text: the shell logs failed calls) when invalid.
   */
  setOwnName(raw) {
    let r = validateName(raw ?? "");
    if (!r.ok) throw new Error(nameRefusal(r.rule));
    return this.ownName = r.name, this.ownName;
  }
  /**
   * DC-28 §4.4/P1: set (or clear with "") the local nickname of a paired
   * device. Stored in peers.display_name (DC-05 §3.1 user-assigned label);
   * never sent anywhere. Returns the device's new §4.9 view.
   */
  setPeerNickname(deviceId, raw) {
    if (typeof deviceId != "string" || deviceId.length === 0)
      throw new Error("device_id required");
    let r = validateName(raw ?? "");
    if (!r.ok) throw new Error(nameRefusal(r.rule));
    if (this.core.db.prepare("UPDATE peers SET display_name = ? WHERE device_id = ? AND status = 'trusted'").run(r.name ?? "", deviceId).changes === 0) throw new Error("This device is not paired.");
    let row = this.core.db.prepare("SELECT device_id, display_name, announced_name FROM peers WHERE device_id = ?").get(deviceId);
    return deviceNameViews([row], this.identity.deviceId)[0];
  }
  /** TD-117 (DC-07 C.3): the stored last outcome per device, read once at start-up. */
  loadLastSync() {
    let rows = this.core.db.prepare("SELECT device_id, at_ms, pull_state, needed, received, reason, message, peer_state FROM peer_last_sync").all();
    for (let r of rows) {
      let pull = r.pull_state === "failed" ? { state: "failed", message: r.message ?? "" } : {
        state: r.pull_state,
        needed: r.needed ?? 0,
        received: r.received ?? 0,
        ...r.reason != null ? { reason: r.reason } : {},
        ...r.message != null ? { message: r.message } : {}
      };
      this.lastSync.set(r.device_id, { at_ms: r.at_ms, pull, peer: r.peer_state });
    }
  }
  get deviceId() {
    return this.identity.deviceId;
  }
  /** The port this sidecar will listen on (requested, if binding pending). */
  resolvedPort(requested) {
    return requested ?? (process.env.TIDE_SYNC_PORT ? Number(process.env.TIDE_SYNC_PORT) : SYNC_DEFAULT_PORT);
  }
  ensureListener(port) {
    return this.host ? this.host.actualPort : (serveSync(
      this.identity.privateKey,
      this.resolvedPort(port),
      (session) => this.onInbound(session)
    ).then(
      (h2) => {
        this.host = h2;
      },
      (err2) => {
        console.error(
          `[tide] sync listener failed to start on port ${this.resolvedPort(port)}:`,
          err2 instanceof Error ? err2.message : err2
        ), console.error(
          "[tide] sync inbound connections are unavailable until the port frees up; the calendar itself is unaffected."
        );
      }
    ), this.resolvedPort());
  }
  /**
   * Close the sync listener (if any). Called on stdin EOF: the parent GUI
   * is gone, so nothing can ever drain this listener again. NOTE: this
   * stops new accepts and drops the listen handle, but established peer
   * sockets and a pending pairing-offer listener (pairing_manager's own
   * serveSync host) are NOT touched — the process.exit(0) in the stdin
   * close handler is what guarantees teardown. Without that exit this
   * method alone would not drain the loop.
   * (investigation: docs/proposals/sidecar-orphan-investigation.md)
   */
  closeListener() {
    this.host?.close(), this.host = null, this.cancelPendingOffer("sidecar listener shutdown");
  }
  /**
   * Registry of the current pending pairing offer (one at a time — creating
   * a new offer supersedes the previous one, matching the Devices UI flow).
   * Tracked so stdin-EOF shutdown and explicit cancel_pairing_offer can
   * close its listener. The stored promise is already caught by the
   * dispatcher; cancel() rejects it with a benign error.
   */
  pendingOffer = null;
  /**
   * DC-05 Appendix B.6 (P7/P8): the status of the most recent offer, kept
   * after it ends so the displayer's UI can show that the code is no longer
   * valid. Holds the status function only, never the code text (B.2).
   */
  latestOfferStatus = null;
  trackPairingOffer(offer) {
    this.cancelPendingOffer("superseded by a newer pairing offer"), this.pendingOffer = { result: offer.result, cancel: offer.cancel }, this.latestOfferStatus = offer.status ?? null;
  }
  /** "none" before any offer; otherwise the latest offer's status. */
  pairingOfferStatus() {
    return this.latestOfferStatus?.() ?? "none";
  }
  cancelPendingOffer(_reason) {
    let offer = this.pendingOffer;
    if (this.pendingOffer = null, !!offer)
      try {
        offer.cancel();
      } catch {
      }
  }
  /** True when `offer` is the currently tracked pending offer. */
  hasPendingOffer(offer) {
    return this.pendingOffer?.cancel === offer.cancel;
  }
  /** Drop the tracking entry without cancelling (ceremony completed). */
  untrackPairingOffer(offer) {
    this.pendingOffer?.cancel === offer.cancel && (this.pendingOffer = null);
  }
  /** Plain-language label of a device (paired name, else short id). */
  labelOf(deviceId) {
    let rows = this.core.db.prepare("SELECT device_id, display_name, announced_name FROM peers WHERE status = 'trusted' ORDER BY paired_at, device_id").all();
    if (!rows.some((r) => r.device_id === deviceId)) {
      let own = this.core.db.prepare("SELECT device_id, display_name, announced_name FROM peers WHERE device_id = ?").get(deviceId);
      rows.push(own ?? { device_id: deviceId, display_name: "", announced_name: null });
    }
    return deviceNameViews(rows, this.identity.deviceId).find((v) => v.device_id === deviceId).label;
  }
  /** "device 2ee25c62" / "device Anna's phone": never a doubled "Device Device ...". */
  deviceRef(deviceId) {
    let label = this.labelOf(deviceId);
    return label.startsWith("Device ") ? `device ${label.slice(7)}` : `device ${label}`;
  }
  /**
   * User-visible wording of a failed session or dial (plain sentences only; the raw
   * technical text goes to the log). One sentence per failure class.
   */
  plainFailure(err2, peerId, inbound = !1) {
    let raw = (e) => e instanceof Error ? e.message : String(e ?? "");
    if (err2 instanceof RestoreSuspectedError) return SYNC_PAUSED_TEXT;
    if (err2 instanceof Error && err2.message === SYNC_PAUSED_TEXT) return SYNC_PAUSED_TEXT;
    let classify = (text, name, midSession = !0) => /incompatible version/i.test(text) ? "The other device runs an incompatible version of Tide. Update Tide on both devices to the same version." : name === "IdentityMismatchError" || /identity mismatch/i.test(text) ? "The device at that address is not the paired device." : name === "PeerClosedBeforeHelloError" || /expected HELLO, got closed/i.test(text) ? inbound ? "The connection was interrupted." : "The other device refused the connection." : midSession && /ECONNRESET/.test(text) ? "The connection was interrupted." : /Could not connect|ECONN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|connect timed out|did not answer as expected|closed during setup/i.test(text) ? `Could not connect to ${this.labelOf(peerId)}.` : /decryption failed|closed in the middle|reset|timed out|closed the connection|EPIPE|socket|stream|carrier/i.test(text) ? "The connection was interrupted." : "The sync could not be completed.";
    if (err2 instanceof NoCandidateSyncedError) {
      if (err2.attempts.length === 0) return `No address is known for ${this.labelOf(peerId)} yet.`;
      for (let a of err2.attempts) if (/incompatible version/i.test(a.detail ?? "")) return classify(a.detail, void 0, !1);
      if (err2.attempts.some((a) => a.outcome === "identity_mismatch")) return classify("", "IdentityMismatchError");
      let session = err2.attempts.find((a) => a.outcome === "session_failed" && /expected HELLO, got closed/i.test(a.detail ?? "")) ?? [...err2.attempts].reverse().find((a) => a.outcome === "session_failed");
      if (session !== void 0) return classify(session.detail ?? "", void 0, !0);
      let connect2 = err2.attempts.find((a) => a.detail !== void 0);
      return connect2 !== void 0 ? classify(connect2.detail, void 0, !1) : `Could not connect to ${this.labelOf(peerId)}.`;
    }
    return classify(raw(err2), err2 instanceof Error ? err2.name : void 0);
  }
  /** The user-facing form of a pull outcome (completion rule O1-O3, A1). */
  describePull(stats, peerId) {
    let o = stats.outcome;
    if (stats.peerRevoked === !0 && (o === void 0 || o.state !== "complete") || o !== void 0 && o.state !== "complete" && isKnownRevoked(this.core.db, peerId))
      return {
        state: "incomplete",
        needed: o?.needed ?? 0,
        received: o?.received ?? 0,
        reason: "removed",
        message: `The sync with ${this.labelOf(peerId)} was stopped: the device was removed.`
      };
    if (o === void 0) return;
    let out = { state: o.state, needed: o.needed, received: o.received };
    if (o.reason === void 0) return out;
    if (out.reason = o.reason, o.reason === "held")
      out.message = `Waiting on a change from ${this.deviceRef(o.held_origin ?? peerId)}`;
    else if (o.reason === "not_accepted") {
      let n2 = o.needed - o.received;
      out.message = `${n2} change${n2 === 1 ? " was" : "s were"} not accepted. Paired devices shows whether a device is being held back.`;
    } else if (o.reason === "runaway")
      out.message = `${this.labelOf(o.limited_origin ?? peerId)} produced far more changes than a person could (over ${LIMITS.haywireCount.toLocaleString("en-US")} within a day by its own clock), so this device stopped accepting changes from it. What it already sent is kept. To use that device again: on that device choose Start fresh, then pair it again; it comes back as a new device.`;
    else if (o.reason === "storage_limit")
      out.message = o.overall === !0 || o.limited_origin === void 0 ? `This device holds the most data it accepts from other devices (${plainBytes(LIMITS.globalBytes)}). New changes from other devices are not stored.` : `${this.labelOf(o.limited_origin)} has sent more data than this device accepts from one device (${plainBytes(LIMITS.originBytes)}). New changes from it are not stored; what is already stored stays. To use that device again: on that device choose Start fresh, then pair it again; it comes back as a new device.`;
    else if (o.reason === "not_servable") {
      let n2 = o.unservable ?? 0;
      out.message = `${this.labelOf(peerId)} couldn't pass on ${n2} change${n2 === 1 ? "" : "s"}: it does not have ${n2 === 1 ? "it" : "them"}.`;
    } else
      out.message = `The connection to ${this.labelOf(peerId)} ended before all changes arrived.`;
    return out;
  }
  /** Remember (and log) how a session with `peerId` ended. */
  recordSession(peerId, stats, failure, inbound = !1) {
    let pull = (stats === void 0 ? void 0 : this.describePull(stats, peerId)) ?? {
      state: "failed",
      // plain sentence for the window; the raw text only goes to the log below
      message: this.plainFailure(failure, peerId, inbound)
    }, rawText = failure instanceof Error ? failure.message : String(failure ?? "the sync did not run"), peer = stats?.outcome === void 0 ? "unknown" : stats.peerReceived ?? "may_not_have_all", entry = { at_ms: Date.now(), pull, peer };
    this.storeLastSync(peerId, entry);
    let text = pull.state === "failed" ? `failed: ${rawText.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200)}` : pull.state === "complete" ? `complete (${pull.received} of ${pull.needed})` : `incomplete (${pull.received} of ${pull.needed}, ${pull.reason ?? "unknown"})`;
    return console.error(
      `[tide] sync with ${shortDeviceId(peerId)}: ${text}; other device ${peer === "complete" ? "has everything" : peer === "unknown" ? "unknown" : "may not have received everything"}`
    ), entry;
  }
  /** Keep `entry` as the last outcome of `peerId`: in memory and in the local-only row (DC-07 C.3). */
  storeLastSync(peerId, entry) {
    let pull = entry.pull, peer = entry.peer;
    try {
      if (this.core.db.prepare("SELECT status FROM peers WHERE device_id = ?").get(peerId)?.status === "revoked") return;
    } catch {
    }
    this.lastSync.set(peerId, entry);
    try {
      this.core.db.prepare(
        `INSERT OR REPLACE INTO peer_last_sync
             (device_id, at_ms, pull_state, needed, received, reason, message, peer_state)
           VALUES (?,?,?,?,?,?,?,?)`
      ).run(
        peerId,
        entry.at_ms,
        pull.state,
        pull.state === "failed" ? null : pull.needed,
        pull.state === "failed" ? null : pull.received,
        pull.state === "failed" ? null : pull.reason ?? null,
        pull.message ?? null,
        peer
      );
    } catch (err2) {
      console.error("[tide] last sync outcome not stored:", err2 instanceof Error ? err2.name : "error");
    }
  }
  /**
   * Run a sync engine session over an authenticated channel.
   *
   * DC-21 D3 (owner amendment, binding): BEFORE any session result is
   * trusted, the handshake's remote static key is verified against the trust
   * store row for `expectedDeviceId` (when the caller attributes the dial to
   * a paired peer — scheduler path). A mismatch throws BEFORE runSession, so
   * nothing is exchanged and nothing is persisted (DC-11 §4.6 silent drop).
   */
  async runEngineSession(session, expectedDeviceId, inbound = !1, attempt) {
    let remoteKeyBuf = Buffer.from(session.raw.remoteStaticKey()), resetOnFailure = !1, closed = !1, slotHeld = !1, closeOnFailure = (err2) => {
      closed || (closed = !0, resetOnFailure && !(err2 instanceof PeerClosedBeforeHelloError) ? session.reset() : resetOnFailure ? session.done() : session.refuse());
    };
    try {
      let trustedRemoteId = this.gateRemoteKey(remoteKeyBuf);
      if (expectedDeviceId !== void 0) {
        let row = this.core.db.prepare(
          "SELECT public_key FROM peers WHERE device_id = ? AND status = 'trusted'"
        ).get(expectedDeviceId), remoteX25519Hex = remoteKeyBuf.toString("hex"), trustedX25519Hex = row ? Buffer.from(
          ed25519ToX25519PublicKey(new Uint8Array(row.public_key))
        ).toString("hex") : null;
        if (row === void 0 || trustedX25519Hex !== remoteX25519Hex)
          throw new IdentityMismatchError(
            `DC-21 D3 identity mismatch: endpoint attributed to ${shortDeviceId(expectedDeviceId)} presented a different handshake key \u2014 session aborted, endpoint NOT persisted (DC-11 \xA74.6 silent drop)`
          );
      }
      if (this.isPaused()) {
        if (!inbound) throw new Error(SYNC_PAUSED_TEXT);
        return resetOnFailure = !0, closed = !0, await session.transport.send({ v: 1, type: "HELLO", device_clock: {}, servable_upto: {} }), session.done(), { sent: 1, receivedApplied: 0, receivedBuffered: 0, receivedDuplicate: 0, remote_device_id: trustedRemoteId };
      }
      if (resetOnFailure = !0, inbound) {
        if (this.inboundActive >= MAX_INBOUND_SESSIONS) throw new SyncBusyError();
        this.inboundActive++, slotHeld = !0;
      }
      let engine = createSyncEngine({
        db: this.core.db,
        selfDeviceId: this.identity.deviceId,
        mutateEntity: makeEntityMutator(),
        misbehavior: this.misbehavior,
        // DC-27 V2: the gate-resolved id; DC-09 trigger state is per engine (per session), so keying is unchanged
        // across sessions.
        peerDeviceId: trustedRemoteId,
        isPeerRevoked: (id) => isKnownRevoked(this.core.db, id),
        onRestoreSuspected: (s) => {
          if (this.restore?.raise({ ...s, source: "session", at: Date.now() }) === !0)
            try {
              this.onRestoreWarning?.();
            } catch {
            }
          console.error(
            `[tide] restore suspected: ${shortDeviceId(trustedRemoteId)} remembers ${s.peerClaim} changes of ours, we hold ${s.ownMax}; sync paused`
          ), this.endAllSessions();
        }
      }), stats;
      this.trackSession(trustedRemoteId, session);
      try {
        try {
          stats = await engine.runSession(session.transport), this.refusedBy.delete(trustedRemoteId);
        } catch (err2) {
          inbound || (err2 instanceof PeerClosedBeforeHelloError ? ((attempt === void 0 || !attempt.refusalCounted) && this.refusedBy.set(trustedRemoteId, (this.refusedBy.get(trustedRemoteId) ?? 0) + 1), attempt !== void 0 && (attempt.refusalCounted = !0)) : attempt !== void 0 ? attempt.otherFailure = !0 : this.refusedBy.delete(trustedRemoteId));
          let own = this.recordSession(
            trustedRemoteId,
            err2?.sessionStats,
            err2,
            inbound
          );
          throw typeof err2 == "object" && err2 !== null && ownSessionRecord.set(err2, own), !inbound && attempt !== void 0 && err2 instanceof PeerClosedBeforeHelloError && (attempt.refusalRecord ??= own), err2;
        }
        session.dialEndpoint !== void 0 && !stats.peerRevoked && recordPeerEndpoint(
          this.core.db,
          trustedRemoteId,
          session.dialEndpoint.host,
          session.dialEndpoint.port,
          Date.now()
        ), notifyDataChanged(stats, this.onDataChanged);
        try {
          this.onSessionEnded?.(stats);
        } catch {
        }
        if (closed = !0, stats.connectionEnded === !0)
          session.done();
        else
          try {
            await session.finish();
          } catch (err2) {
            session.reset();
            let own = this.recordSession(trustedRemoteId, void 0, err2, inbound);
            throw typeof err2 == "object" && err2 !== null && ownSessionRecord.set(err2, own), err2;
          }
        this.recordSession(trustedRemoteId, stats);
      } finally {
        this.untrackSession(trustedRemoteId, session);
      }
      return {
        ...stats,
        outcome: this.describePull(stats, trustedRemoteId),
        remote_device_id: trustedRemoteId
      };
    } catch (err2) {
      throw closeOnFailure(err2), err2;
    } finally {
      slotHeld && this.inboundActive--;
    }
  }
  /** Inbound sessions past the trust gate that are alive (DC-05 B.17). */
  inboundActive = 0;
  /**
   * DC-27 §4.5 gate: match the handshake's remote static key against EVERY
   * peers row (trusted and revoked) and evaluate DC-05 §3.3 canSynchronize
   * with the matched row's stored public key as the claim (the Noise static
   * is derived from it, DC-27 S10). Fails closed: any matching revoked row
   * refuses, even if a trusted row also matches. Returns the device id.
   */
  gateRemoteKey(remoteKeyBuf) {
    let rows = this.core.db.prepare("SELECT device_id, public_key, status FROM peers").all(), remoteHex = remoteKeyBuf.toString("hex"), matches = [];
    for (let row of rows) {
      let x255192;
      try {
        x255192 = Buffer.from(ed25519ToX25519PublicKey(new Uint8Array(row.public_key)));
      } catch {
        continue;
      }
      x255192.toString("hex") === remoteHex && matches.push(row);
    }
    if (matches.length === 0) throw new SyncRefusedError("DENY_UNPAIRED");
    let revoked = matches.find((m2) => m2.status === "revoked");
    if (revoked !== void 0) throw new SyncRefusedError("DENY_REVOKED", revoked.device_id);
    let m = matches[0], store = /* @__PURE__ */ new Map([
      [m.device_id, { publicKey: new Uint8Array(m.public_key), status: m.status }]
    ]), decision = canSynchronize(store, m.device_id, new Uint8Array(m.public_key));
    if (decision !== "ALLOW") throw new SyncRefusedError(decision, m.device_id);
    return m.device_id;
  }
  trackSession(deviceId, session) {
    let set = this.liveSessions.get(deviceId);
    set === void 0 && (set = /* @__PURE__ */ new Set(), this.liveSessions.set(deviceId, set)), set.add(session);
  }
  untrackSession(deviceId, session) {
    let set = this.liveSessions.get(deviceId);
    set?.delete(session), set !== void 0 && set.size === 0 && this.liveSessions.delete(deviceId);
  }
  /** Number of live engine sessions with `deviceId` (tests, diagnostics). */
  liveSessionCount(deviceId) {
    return this.liveSessions.get(deviceId)?.size ?? 0;
  }
  /** TD-058 / DC-05 B.1b: an attempt that never reached the peer (offline, unreachable, identity or own-gate refusal) ends the streak. */
  noteDialUnreachable(deviceId) {
    this.refusedBy.delete(deviceId);
  }
  /**
   * TD-058: a completed ceremony with this device ends the old refusal mark
   * and the stored last outcome (a re-pair must not show the old failure).
   */
  noteCeremonyCompleted(deviceId) {
    this.refusedBy.delete(deviceId), this.lastSync.delete(deviceId);
    try {
      this.core.db.prepare("DELETE FROM peer_last_sync WHERE device_id = ?").run(deviceId);
    } catch {
    }
  }
  /**
   * DC-27 §4.3 / DC-08 §3.7: once a peer is unpaired here its live sessions end. The engine itself also stops at
   * its next message boundary (isPeerRevoked). The Tier-1 throttle is kept: the device's changes still arrive through
   * other devices (DC-16 §2.4 as amended).
   */
  afterPeerRevoked(deviceId) {
    this.refusedBy.delete(deviceId), this.lastSync.delete(deviceId);
    try {
      this.core.db.prepare("DELETE FROM peer_last_sync WHERE device_id = ?").run(deviceId);
    } catch {
    }
    for (let s of this.liveSessions.get(deviceId) ?? [])
      try {
        s.done();
      } catch {
      }
  }
  /**
   * DC-27 §4.3: Unpair = cut the direct link only. Server-side confirmation (P2): refuses unless confirm === true.
   * Idempotent (§4.15): an already revoked peer is a no-op.
   */
  async unpairDevice(deviceId, confirm, opts = {}) {
    if (confirm !== !0) throw new UnpairError("ERR_CONFIRM", "confirm:true required");
    if (typeof deviceId != "string" || deviceId.length === 0)
      throw new UnpairError("ERR_NOT_PAIRED", "device_id required");
    return unpairLocal(this.core.db, {
      deviceId,
      selfDeviceId: this.identity.deviceId,
      hlcNow: () => this.core.hlcNow(),
      beforeCommit: opts.beforeCommit
    }).already ? (console.error(`[tide] unpair: ${shortDeviceId(deviceId)} already revoked; no-op`), { ok: !0, already: !0 }) : (this.afterPeerRevoked(deviceId), console.error(`[tide] unpair: ${shortDeviceId(deviceId)} revoked`), { ok: !0, already: !1 });
  }
  /** DC-27 P8: the Removed devices section. */
  removedDevices() {
    return listRemovedDevices(this.core.db, this.identity.deviceId);
  }
  onInbound(session) {
    this.runEngineSession(session, void 0, !0).catch((err2) => {
      let msg = err2 instanceof Error ? err2.message : String(err2), kind = err2 instanceof SyncRefusedError ? "refused" : "failed", t = this.inboundLogThrottle[kind], now = Date.now();
      if (now - t.last >= 6e4) {
        let extra = t.suppressed > 0 ? ` (+${t.suppressed} more since last report)` : "", clean2 = msg.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
        console.error(
          kind === "refused" ? `[tide] ${clean2}${extra}` : `[tide] inbound sync session ${kind}: ${clean2}${extra}`
        ), t.last = now, t.suppressed = 0;
      } else
        t.suppressed++;
    });
  }
  inboundLogThrottle = {
    refused: { last: 0, suppressed: 0 },
    failed: { last: 0, suppressed: 0 }
  };
  // ------------------------------------------------------------------
  // TD-006 / DC-16 §4: peer-state visibility + explicit recovery actions
  // ------------------------------------------------------------------
  /**
   * Per-peer misbehavior state for the UI (Sync-Errors badge + Paired
   * Devices). Merge of: paired peers, live Tier-1 ladder state, Tier-2
   * durable hard blocks, and the §2.3 durable invalid tally (history).
   */
  peerStateSnapshot(onlyPaired = !1) {
    let peers = listTrustedPeers(this.core.db), blocks = new Map(listHardBlocks(this.core.db).map((b) => [b.producer_device_id, b])), tally = new Map(
      listPeerInvalidTally(this.core.db).map((t) => [t.producer_device_id, t])
    ), known = /* @__PURE__ */ new Set([
      ...peers.map((p) => p.device_id),
      ...this.misbehavior.knownPeers(),
      ...blocks.keys(),
      ...tally.keys()
    ]), out = [], ids = Array.from(known).sort().filter((id) => !onlyPaired || peers.some((p) => p.device_id === id)), names = deviceNameViews(
      ids.map((id) => peers.find((p) => p.device_id === id) ?? { device_id: id }),
      this.identity.deviceId
    );
    for (let [i, id] of ids.entries()) {
      let paired = peers.some((p) => p.device_id === id), peer = peers.find((p) => p.device_id === id), { device_id: _id, ...name } = names[i], t1 = this.misbehavior.getState(id), b = blocks.get(id) ?? null, tl = tally.get(id) ?? null;
      out.push({
        ...t1,
        paired,
        refused_us: (this.refusedBy.get(id) ?? 0) >= 1,
        doesnt_accept: (this.refusedBy.get(id) ?? 0) >= REFUSED_STREAK_TO_WARN,
        ...name,
        paired_at: peer ? peer.paired_at * 1e3 : null,
        ladder_label: LADDER_LABELS[t1.level],
        hard_block: b ? {
          first_triggered_at: b.first_triggered_at,
          last_triggered_at: b.last_triggered_at,
          trigger_count: b.trigger_count
        } : null,
        tally: tl ? { total_invalid: tl.total_invalid, last_invalid_at: tl.last_invalid_at } : null,
        last_sync: this.lastSync.get(id) ?? null
      });
    }
    return out;
  }
  /** §4.2 Tier-1 manual override: one click, back to Level 0 immediately. */
  resetPeerState(deviceId) {
    this.misbehavior.resetPeer(deviceId);
  }
  /**
   * §4.2 Tier-2 Unblock (the UI enforces the two-step confirmation; this is
   * the actual action). Clears the durable row and returns the peer to
   * Tier-1 Level 0 observation.
   */
  unblockPeer(deviceId) {
    let cleared = unhardBlockProducer(this.core.db, deviceId);
    return this.misbehavior.resetPeer(deviceId), cleared;
  }
}, EVENT_INPUT_KEYS = /* @__PURE__ */ new Set([
  "title",
  "description",
  "startMs",
  "endMs",
  "allDay",
  // DC-12: optional RRULE on CREATE (makes the event a series base event).
  // Rejected on update_event — series rule edits go through update_series_rule.
  "recurrenceRule"
]), EVENT_INPUT_KEY_LIST = ["title", "description", "startMs", "endMs", "allDay"];
function fail(msg) {
  throw new Error(msg);
}
function validateEventInput(raw, op) {
  (raw === null || typeof raw != "object" || Array.isArray(raw)) && fail(
    `${op}: input must be an object with fields title, description, startMs, endMs, allDay`
  );
  let input = raw;
  "id" in input && fail(
    `${op}: input.id is not accepted \u2014 event ids are assigned by the sidecar and are not client-settable (update_event targets the id in args.id); the request was rejected without any state change`
  );
  let unknown = Object.keys(input).filter((k) => !EVENT_INPUT_KEYS.has(k));
  unknown.length > 0 && fail(
    `${op}: unknown input field(s): ${unknown.join(", ")} \u2014 allowed: title, description, startMs, endMs, allDay`
  );
  let missing = EVENT_INPUT_KEY_LIST.filter((k) => !(k in input));
  missing.length > 0 && fail(
    `${op}: input is missing required field(s): ${missing.join(", ")} \u2014 the full event input (title, description, startMs, endMs, allDay) is required; partial updates are rejected without any state change`
  ), typeof input.title != "string" && fail(`${op}: input.title must be a string`), typeof input.description != "string" && fail(`${op}: input.description must be a string`);
  for (let k of ["startMs", "endMs"])
    (typeof input[k] != "number" || !Number.isFinite(input[k])) && fail(`${op}: input.${k} must be a finite number`);
  typeof input.allDay != "boolean" && fail(`${op}: input.allDay must be a boolean`);
  let clean2 = {
    title: input.title,
    description: input.description,
    startMs: input.startMs,
    endMs: input.endMs,
    allDay: input.allDay
  };
  return input.recurrenceRule !== void 0 && (op === "update_event" && fail(
    "update_event: input.recurrenceRule is not accepted \u2014 series rule edits go through update_series_rule (the rule is its own DC-12 \xA73 conflict entity)"
  ), typeof input.recurrenceRule != "string" && fail("create_event: input.recurrenceRule must be a string"), clean2.recurrenceRule = validateRRule(input.recurrenceRule, op)), validateEventValues(clean2, op), clean2;
}
function requireEventId(raw, op) {
  return (typeof raw != "string" || raw.trim().length === 0) && fail(`${op}: args.id must be a non-empty string`), raw;
}
function dataDirOf(core) {
  return process.env.TIDE_DATA_DIR ?? core.dbPath.replace(/[/\\][^/\\]+$/, "");
}
var LOCAL_WRITE_OPS = /* @__PURE__ */ new Set([
  "create_event",
  "update_event",
  "delete_event",
  "set_reminder",
  "clear_reminder",
  "update_series_rule",
  "make_series",
  "update_occurrence",
  "resolve_conflict",
  "import_ics"
]);
function makeDispatcher(core, sync) {
  return (op, args) => {
    if (op === "debug_dial_count" && process.env.TIDE_DEBUG_OPS === "1")
      return { sockets: dialSocketCount(), wifi: networkAllowsDial() };
    switch (op) {
      case "ping":
        return { pong: !0, device_id: core.selfDeviceId };
      // TD-149 WP 4: the next fires for a host that delivers them itself (Android). Imports the delivered keys first,
      // writes <dataDir>/reminder_fires.json, then answers with the same list.
      case "reminders_upcoming": {
        (typeof args.now_ms != "number" || !Number.isFinite(args.now_ms)) && fail("reminders_upcoming: args.now_ms must be a number");
        let limit = args.limit === void 0 || args.limit === null ? FIRES_DEFAULT_LIMIT : args.limit;
        return (typeof limit != "number" || !Number.isInteger(limit) || limit < 1 || limit > 1e3) && fail("reminders_upcoming: args.limit must be an integer from 1 to 1000"), { fires: refreshReminderHost(core.db, dataDirOf(core), Math.trunc(args.now_ms), limit) };
      }
      // DC-18 §5: export_ics is its own typed surface op (NOT part of the
      // sync_op allow-list semantics — registered here and in lib.rs's
      // ALLOWED list for the passthrough, mirroring the event-CRUD pattern).
      // READ-ONLY: buildExportInput is pure SELECT; the exporter is a pure
      // function; file placement happens in the shell, not here.
      case "export_ics": {
        args.now_ms !== void 0 && args.now_ms !== null && typeof args.now_ms != "number" && fail("export_ics: args.now_ms must be a number or null");
        let nowMs = typeof args.now_ms == "number" && Number.isFinite(args.now_ms) ? Math.trunc(args.now_ms) : Date.now(), input = buildExportInput(core, nowMs);
        return { ics: exportToIcs(input) };
      }
      // DC-23 §6: import_ics — the applier runs INSIDE the sidecar (EventCore
      // lives here). The shell reads the file and passes the TEXT; the
      // importer stays fs-free. Report JSON is the truth surface.
      case "import_ics": {
        assertEditingAllowed(core.db), typeof args.ics_text != "string" && fail("import_ics: args.ics_text must be the raw .ics file text"), args.ics_text.length > 8 * 1024 * 1024 && fail("import_ics: ics_text exceeds the 8 MiB bound");
        let existingIndex = buildExistingIndex(core), { plan, notices } = planImport(parseIcs(args.ics_text), existingIndex), report = applyImportPlan(core, plan);
        return report.notices.push(...notices), { report };
      }
      case "list_events": {
        let { from_ms: f, to_ms: t } = args;
        for (let [k, v] of [
          ["from_ms", f],
          ["to_ms", t]
        ])
          v != null && typeof v != "number" && fail(`list_events: args.${k} must be a number or null`);
        return core.listEvents({
          fromMs: f ?? null,
          toMs: t ?? null
        });
      }
      case "create_event":
        return core.createEvent(validateEventInput(args.input, "create_event"));
      case "update_event": {
        let id = requireEventId(args.id, "update_event");
        return core.updateEvent(id, validateEventInput(args.input, "update_event"));
      }
      case "delete_event":
        return core.deleteEvent(requireEventId(args.id, "delete_event")), null;
      // Pkg6 (BND-06 allow-list drift): read-only series listing. The op was
      // in lib.rs sync_op's ALLOWED list but unimplemented here (fell through
      // to `unknown op`). Grep evidence (pkg6-report §3): frontend/store.ts
      // listSeries() invokes "list_series" on the desktop path — removal from
      // the allow-list would have permanently disabled the recurrence
      // indicator decoration (the store tolerates absence, but wiring the
      // trivially-listable read restores the intended feature). EventCore
      // listSeries() is a pure SELECT over series + occurrence_overrides
      // (DC-12 §2) — no change records, no mutation, no args.
      case "list_series":
        return core.listSeries();
      // DC-22: reminder member write path (dialog "Remind me" checkbox).
      // Replicates as reminder member_add/update/remove (D5).
      case "get_reminder": {
        typeof args.event_id != "string" && fail("get_reminder: args.event_id required");
        let rem = core.reminderFor(args.event_id);
        return rem === null ? null : { ...rem, count: core.reminderCountFor(args.event_id) };
      }
      case "set_reminder":
        return typeof args.event_id != "string" && fail("set_reminder: args.event_id required"), (typeof args.minutes_before != "number" || !Number.isInteger(args.minutes_before) || args.minutes_before < 0) && fail("set_reminder: args.minutes_before must be a non-negative integer"), typeof args.enabled != "boolean" && fail("set_reminder: args.enabled must be a boolean"), args.at_time !== void 0 && args.at_time !== null && typeof args.at_time != "string" && fail("set_reminder: args.at_time must be a string or null"), core.setReminder(args.event_id, {
          minutesBefore: args.minutes_before,
          enabled: args.enabled,
          atTime: args.at_time ?? null
        }), { set: !0 };
      case "clear_reminder":
        return typeof args.event_id != "string" && fail("clear_reminder: args.event_id required"), core.clearReminder(args.event_id), { cleared: !0 };
      // --- DC-12 §2.1/§3: series write paths. The rule is its own conflict
      // entity (series_id, "recurrence_rule"); occurrence overrides are
      // keyed (series_id, recurrence_id) with per-field DC-03 entities
      // "overrides.<rid>.<field>" (§2.2). Deterministic ok:false on any
      // validation failure; a rejected request never mutates state.
      case "update_series_rule":
        return (typeof args.series_id != "string" || args.series_id.length === 0) && fail("update_series_rule: args.series_id must be a non-empty string"), typeof args.rule != "string" && fail("update_series_rule: args.rule must be a string (RFC 5545 RRULE)"), core.updateSeriesRule(args.series_id, args.rule);
      case "make_series":
        return (typeof args.event_id != "string" || args.event_id.length === 0) && fail("make_series: args.event_id must be a non-empty string"), typeof args.rule != "string" && fail("make_series: args.rule must be a string (RFC 5545 RRULE)"), core.makeSeries(args.event_id, args.rule);
      case "update_occurrence": {
        (typeof args.series_id != "string" || args.series_id.length === 0) && fail("update_occurrence: args.series_id must be a non-empty string");
        let rid = validateRecurrenceId(args.recurrence_id, "update_occurrence"), rawPatch = args.patch;
        (rawPatch === null || typeof rawPatch != "object" || Array.isArray(rawPatch)) && fail("update_occurrence: args.patch must be an object");
        let patch = rawPatch, unknown = Object.keys(patch).filter(
          (k) => !OVERRIDE_FIELDS.includes(k)
        );
        unknown.length > 0 && fail(
          `update_occurrence: unknown patch field(s): ${unknown.join(", ")} \u2014 allowed: ${OVERRIDE_FIELDS.join(", ")}`
        ), Object.keys(patch).length === 0 && fail("update_occurrence: args.patch must set at least one field");
        let clean2 = {};
        patch.cancelled !== void 0 && (typeof patch.cancelled != "boolean" && fail("update_occurrence: patch.cancelled must be a boolean"), clean2.cancelled = patch.cancelled);
        for (let k of ["title", "start_wall", "end_wall", "tz_id"]) {
          let v = patch[k];
          v !== void 0 && ((typeof v != "string" || v.trim().length === 0) && fail(`update_occurrence: patch.${k} must be a non-empty string`), clean2[k] = v);
        }
        return core.updateOccurrence(args.series_id, rid, clean2);
      }
      // --- Pkg5 (QA M-2): read-only Conflicts surface (DC-14 §3.1/§3.2/§5).
      // Delegates to ConflictsViewModel so response shapes are the exact
      // ConflictListItem / ConflictDetailView the frontend bridge consumes.
      // Deliberately READ-ONLY: resolve/skip are DC-14 §4.3 explicit user
      // actions and are NOT exposed over RPC in this package (the shell
      // bridge injection per frontend/conflicts.ts TODO(backend) is the
      // separate write-path work item).
      case "list_conflicts": {
        let vm = new ConflictsViewModel(core.db, core.selfDeviceId, core), filter = {};
        return args.entity_id !== void 0 && (typeof args.entity_id != "string" || args.entity_id.length === 0) && fail("list_conflicts: args.entity_id must be a non-empty string"), typeof args.entity_id == "string" && args.entity_id.length > 0 && (filter.entity_id = args.entity_id), {
          total_unresolved: vm.totalUnresolved(),
          conflicts: vm.listUnresolved(filter)
        };
      }
      case "conflict_detail":
        return (typeof args.conflict_id != "string" || args.conflict_id.length === 0) && fail("conflict_detail: args.conflict_id must be a non-empty string"), new ConflictsViewModel(core.db, core.selfDeviceId, core).getDetail(args.conflict_id);
      // --- DC-14 §4.3 write path: resolve / skip over RPC. Both delegate to
      // ConflictsViewModel commands so the write transaction (winning-value
      // change record + status flip, §6.1) and the TR-2 skip no-op live in
      // exactly one place (the application layer).
      case "resolve_conflict": {
        (typeof args.conflict_id != "string" || args.conflict_id.length === 0) && fail("resolve_conflict: args.conflict_id must be a non-empty string");
        let raw = args.option;
        (raw === null || typeof raw != "object") && fail("resolve_conflict: args.option must be an object");
        let option;
        switch (raw.kind) {
          case "keep_mine":
            option = { kind: "keep_mine" };
            break;
          case "keep_theirs":
            raw.change_id !== void 0 && (typeof raw.change_id != "string" || raw.change_id.length === 0) && fail(
              "resolve_conflict: args.option.change_id must be a non-empty string"
            ), option = raw.change_id === void 0 ? { kind: "keep_theirs" } : { kind: "keep_theirs", change_id: raw.change_id };
            break;
          case "keep_both":
          case "resolved_custom":
            "value" in raw || fail("resolve_conflict: args.option.value is required"), option = { kind: "keep_both", value: raw.value };
            break;
          default:
            fail(
              'resolve_conflict: args.option.kind must be "keep_mine" | "keep_theirs" | "resolved_custom"'
            );
        }
        let vm = new ConflictsViewModel(core.db, core.selfDeviceId, core);
        try {
          return vm.resolve(args.conflict_id, option);
        } catch (e) {
          if (e instanceof RecordLimitError) {
            let t = (core.db.prepare("SELECT title FROM events WHERE event_id = ?").get(e.entityId)?.title ?? e.entityId).slice(0, 60);
            throw new Error(e.untyped(t));
          }
          throw e;
        }
      }
      case "skip_conflict":
        return (typeof args.conflict_id != "string" || args.conflict_id.length === 0) && fail("skip_conflict: args.conflict_id must be a non-empty string"), new ConflictsViewModel(core.db, core.selfDeviceId, core).skip(args.conflict_id), null;
      default:
        throw new Error(`unknown op: ${op}`);
    }
  };
}
var SYNC_CONNECT_TIMEOUT_MS = (() => {
  let raw = process.env.TIDE_SYNC_CONNECT_TIMEOUT_MS, n2 = raw !== void 0 ? Number(raw) : NaN;
  return Number.isFinite(n2) && n2 > 0 ? n2 : 15e3;
})();
function withTimeout(p, ms, message) {
  let timer, guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return (async () => {
    try {
      return await Promise.race([p, guard]);
    } finally {
      clearTimeout(timer), p.catch(() => {
      });
    }
  })();
}
function candidatesForPeer(cache, p) {
  return resolveCandidates(
    cache,
    {
      deviceIds: () => [p.device_id],
      lastKnown: () => p.last_endpoint_host != null && p.last_endpoint_port != null && p.last_endpoint_seen != null ? { host: p.last_endpoint_host, port: p.last_endpoint_port, seen: p.last_endpoint_seen } : null
    },
    p.device_id
  );
}
var NoCandidateSyncedError = class extends Error {
  constructor(attempts) {
    super(
      attempts.length === 0 ? "no address to dial for this device" : "no address synced: " + attempts.map((a) => `${a.host}:${a.port} ${a.outcome}${a.detail ? ` (${a.detail})` : ""}`).join(", ")
    );
    this.attempts = attempts;
    this.name = "NoCandidateSyncedError";
  }
  attempts;
}, REFUSED_STREAK_TO_WARN = 2;
async function dialCandidates(sync, deviceId, candidates) {
  if (sync.isPaused()) throw new Error(SYNC_PAUSED_TEXT);
  let attempts = [], attempt = { refusalCounted: !1, otherFailure: !1 }, reachedPeer = !1;
  for (let { host, port } of candidates) {
    let timeoutMsg = `sync connect timed out waiting for peer ${host}:${port} (no TCP connect / Noise handshake within ${SYNC_CONNECT_TIMEOUT_MS}ms)`, raw, abandon = new AbortController();
    try {
      raw = await withTimeout(
        connectSync(sync.identity.privateKey, host, port, abandon.signal),
        SYNC_CONNECT_TIMEOUT_MS,
        timeoutMsg
      );
    } catch (err2) {
      abandon.abort();
      let timedOut = err2 instanceof Error && err2.message === timeoutMsg;
      attempts.push({
        host,
        port,
        outcome: timedOut ? "connect_timeout" : "connect_failed",
        // TD-064 port: the plain-wording reason of a failed connect/handshake
        // (generic failure or "incompatible version", DC-08 App. C.8) must
        // reach the user; TD-111's attempt list had dropped it.
        ...!timedOut && err2 instanceof Error ? { detail: err2.message } : {}
      });
      continue;
    }
    try {
      let session = await sync.runEngineSession(
        { ...raw, dialEndpoint: { host, port } },
        deviceId,
        !1,
        attempt
      );
      return attempts.push({ host, port, outcome: "synced" }), { endpoint: { host, port }, attempts, session };
    } catch (err2) {
      !(err2 instanceof IdentityMismatchError) && !(err2 instanceof SyncRefusedError) && (reachedPeer = !0), attempts.push({
        host,
        port,
        outcome: err2 instanceof IdentityMismatchError ? "identity_mismatch" : "session_failed",
        ...err2 instanceof Error && !(err2 instanceof IdentityMismatchError) ? { detail: err2.message } : {},
        ...typeof err2 == "object" && err2 !== null && ownSessionRecord.has(err2) ? { record: ownSessionRecord.get(err2) } : {}
      });
    }
  }
  throw reachedPeer ? attempt.refusalCounted ? attempt.refusalRecord !== void 0 && sync.storeLastSync(deviceId, attempt.refusalRecord) : attempt.otherFailure && sync.noteDialUnreachable(deviceId) : sync.noteDialUnreachable(deviceId), new NoCandidateSyncedError(attempts);
}
function makeSyncDispatcher(sync, core, endpoints) {
  let trustedEndpoints = () => listTrustedPeers(core.db).map((p) => ({
    device_id: p.device_id,
    candidates: candidatesForPeer(endpoints.endpointCache, p)
  }));
  return (op, args) => {
    switch (op) {
      // TD-104: which commit this backend was built from (About screen).
      case "build_info":
        return getBuildInfo();
      case "device_info": {
        let peers = listTrustedPeers(core.db);
        return {
          device_id: sync.identity.deviceId,
          // DC-21 §3.4: identity the shell needs to REGISTER this device on
          // mDNS (instance_name must match the §3.3 prefilter the peer's
          // browse cache applies; txt carries only pv [+ dn when opted in],
          // DC-11 §2.3).
          instance_name: buildInstanceName(sync.identity.deviceId),
          txt: buildTxtRecord({}),
          // DC-28 §4.9: { device_id, label, nickname, announced_name,
          // short_id } per peer; label per §4.7, disambiguated in this list.
          paired_peers: deviceNameViews(peers, sync.identity.deviceId).map((v, i) => ({
            ...v,
            paired_at: peers[i].paired_at * 1e3
          })),
          // DC-21 §3.4/D4: the shell registers mDNS on this port (and
          // re-registers goodbye-first on change).
          listening_port: sync.ensureListener(),
          // Batch B (design 2.2.7): how many other devices this device keeps in its own changes; the shell shows a plain
          // line above 500 (it appears only after a forged-name flood).
          device_clock_keys: core.db.prepare("SELECT COUNT(*) AS n FROM device_clock").get().n,
          // A2 (design 2.6): the restore warning, the identity mismatch, and whether editing is off.
          ...sync.restoreStatus()
        };
      }
      // DC-21 §4.3/D7 (bug #1b fix, owner decision B): the shell's manual
      // "Sync now" resolves each paired peer's endpoint through the SAME
      // priority chain the scheduler uses (live mDNS cache first, then
      // last-known from the peers table). No localhost fallback exists at
      // this layer — an unresolvable peer is reported, never guessed.
      case "sync_endpoints":
        return { endpoints: trustedEndpoints() };
      case "pairing_offer": {
        let offerPromise = createPairingOffer({
          identity: sync.identity,
          port: typeof args.port == "number" ? args.port : void 0,
          // DC-28 P3: only the SAVED own name is sent (saving = consent);
          // a caller-supplied args.name is ignored, and the 12-character id
          // placeholder default is gone (no name set -> no "name" key).
          name: sync.ownDeviceName ?? void 0,
          store: sqlPeerStore(core.db)
        });
        return offerPromise.then((o) => {
          let handle = { result: o.result, cancel: o.cancel, status: o.status };
          o.result.then((r) => sync.noteCeremonyCompleted(r.peerDeviceId), () => {
          }), sync.trackPairingOffer(handle), o.result.catch(() => {
          }).finally(() => {
            sync.hasPendingOffer(handle) && sync.untrackPairingOffer(handle);
          });
        }).catch(() => {
        }), offerPromise.then((o) => ({ qr_text: o.qrText }));
      }
      case "pairing_offer_status":
        return { status: sync.pairingOfferStatus() };
      case "cancel_pairing_offer":
        return sync.cancelPendingOffer("user cancel"), { cancelled: !0 };
      case "pairing_accept": {
        if (sync.isPaused()) throw new Error(PAIRING_PAUSED_TEXT);
        if (typeof args.qr_text != "string")
          throw new Error("qr_text required");
        return acceptPairingPayload({
          identity: sync.identity,
          qrText: args.qr_text,
          name: sync.ownDeviceName ?? void 0,
          // DC-28 P3 (see pairing_offer)
          store: sqlPeerStore(core.db)
        }).then((r) => (sync.noteCeremonyCompleted(r.peerDeviceId), r)).then((r) => ({
          peer_device_id: r.peerDeviceId,
          safety_number: r.safetyNumber
        }));
      }
      case "sync_now": {
        if (typeof args.device_id != "string" || args.device_id.length === 0)
          throw new Error("device_id required");
        let deviceId = args.device_id, peer = listTrustedPeers(core.db).find((p) => p.device_id === deviceId);
        if (peer === void 0) throw new Error("device is not a trusted paired peer");
        let dialOnce = () => dialCandidates(sync, deviceId, candidatesForPeer(endpoints.endpointCache, peer));
        return (endpoints.exclusive ? endpoints.exclusive(deviceId, dialOnce) : dialOnce()).then(
          (r) => ({
            device_id: deviceId,
            endpoint: r.endpoint,
            attempts: r.attempts.map(({ record: _r, ...a }) => a),
            session: r.session,
            outcome: r.session.outcome
          }),
          (err2) => {
            if (console.error(
              `[tide] sync with ${shortDeviceId(deviceId)} failed: ${(err2 instanceof Error ? err2.message : String(err2)).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 400)}`
            ), err2 instanceof NoCandidateSyncedError) {
              let own = [...err2.attempts].reverse().find((a) => a.record !== void 0);
              if (own !== void 0 && own.record.pull.state !== "failed")
                return {
                  device_id: deviceId,
                  endpoint: { host: own.host, port: own.port },
                  attempts: err2.attempts.map(({ record: _r, ...a }) => a),
                  outcome: own.record.pull
                };
            }
            throw new Error(sync.plainFailure(err2, deviceId));
          }
        );
      }
      // TD-001 §2 Option A "Sync Errors": read-only quarantine listing for
      // the UI badge + dialog. No retry/delete surface exists by design.
      case "list_quarantine": {
        let limit = typeof args.limit == "number" && args.limit > 0 ? Math.floor(args.limit) : void 0;
        return {
          rows: listQuarantine(core.db, { limit }),
          total: countQuarantined(core.db)
        };
      }
      // TD-005: active/resolved/total counts for the Sync-Errors badge
      // (badge counts ACTIVE only; resolved rows are archived diagnostics).
      case "quarantine_stats":
        return listQuarantineStats(core.db);
      // TD-005 remainder: per-item Retry — runs the single record through
      // the SAME revalidation apply path used at restart. Idempotent; safe
      // against concurrent restart (both paths are transactional and
      // dedupe on the changes UNIQUE key). Prune afterwards so the
      // resolved-row retention cap holds after each new resolution.
      case "retry_quarantine": {
        if (typeof args.quarantine_id != "number" || !Number.isInteger(args.quarantine_id))
          throw new Error("quarantine_id required");
        let result = retryQuarantineRecord(
          core.db,
          args.quarantine_id,
          makeEntityMutator()
        );
        return pruneResolvedQuarantine(core.db), result;
      }
      // TD-005 remainder: per-item Delete (give up on record). Requires the
      // explicit confirm flag (defense-in-depth behind the UI's two-step
      // confirmation, DC-15 §3.5). Retains the row with
      // resolved_reason='user_deleted' and guarantees the skipped_seqs
      // entry exists so the stream stays unblocked.
      case "delete_quarantine": {
        if (typeof args.quarantine_id != "number" || !Number.isInteger(args.quarantine_id))
          throw new Error("quarantine_id required");
        let result = deleteQuarantineByUser(core.db, args.quarantine_id, {
          confirm: args.confirm === !0
        });
        return pruneResolvedQuarantine(core.db), result;
      }
      // Dismiss a duplicate-content warning: hides the warning row only.
      // Never skips a change (no skipped_seqs row, no change state touched).
      case "dismiss_quarantine_warning": {
        if (typeof args.quarantine_id != "number" || !Number.isInteger(args.quarantine_id))
          throw new Error("quarantine_id required");
        let result = dismissQuarantineWarning(core.db, args.quarantine_id);
        return pruneResolvedQuarantine(core.db), result;
      }
      // --- TD-006 / DC-16 §4: peer misbehavior visibility + recovery ------
      // Read-only per-peer state (Sync-Errors badge section + Paired Devices).
      case "peer_state":
        return { peers: sync.peerStateSnapshot() };
      // O4 Paired Devices list: identity id, display name, paired-since,
      // last-seen (null: not tracked), Tier-1 + Tier-2 state per device.
      case "list_paired_devices":
        return {
          self_device_id: sync.identity.deviceId,
          devices: sync.peerStateSnapshot(!0)
        };
      // §4.2 Tier-1: "Reset peer state" — one click, no confirmation.
      case "reset_peer_state": {
        if (typeof args.device_id != "string" || args.device_id.length === 0)
          throw new Error("device_id required");
        return sync.resetPeerState(args.device_id), { ok: !0 };
      }
      // §4.2 Tier-2: "Unblock" — two-step confirmation lives in the UI;
      // this executes the cleared action and returns to Level 0.
      case "unblock_peer": {
        if (typeof args.device_id != "string" || args.device_id.length === 0)
          throw new Error("device_id required");
        return { ok: !0, cleared: sync.unblockPeer(args.device_id) };
      }
      // DC-27 §4.2/§4.3: Unpair. The sidecar refuses without confirm:true
      // (P2) — the UI's two-step confirmation is not the only guard.
      case "unpair_device":
        return sync.unpairDevice(args.device_id, args.confirm);
      // A2 (design 1.5): the open "same device starting fresh?" questions and their answers.
      case "list_same_device_questions":
        return { questions: sync.sameDeviceQuestions() };
      case "answer_same_device_question":
        return sync.answerSameDevice(args.old_device_id, args.new_device_id, args.answer);
      // A2 (design 2.3): the identity switch. The reply leaves first; the exit follows it (see main()).
      case "start_fresh":
        return sync.startFresh(args.confirmed);
      // DC-27 §4.11 / P8: Removed devices.
      case "list_removed_devices":
        return { removed: sync.removedDevices() };
      // DC-28 §4.2/P9: the shell pushes the saved own name (at start and on
      // every save) and persists the normalized value this returns. Not in
      // the shell's sync_op allow-list: only the shell's own set/get device
      // name commands call it.
      case "set_device_name":
        return { device_name: sync.setOwnName(args.name) };
      // DC-28 §4.4/P1: local nickname for a paired device ("" clears).
      case "set_peer_nickname":
        return sync.setPeerNickname(args.device_id, args.nickname);
      default:
        throw new Error(`unknown op: ${op}`);
    }
  };
}
async function handleLine(dispatcher, line) {
  let response;
  try {
    let req = JSON.parse(line);
    if (req.id == null && typeof req.notification == "string")
      return req.notification === "mdns_event" && dispatcher("mdns_event", req.args ?? {}), "";
    if (typeof req.op != "string") throw new Error("missing op");
    try {
      response = {
        id: req.id ?? null,
        ok: !0,
        result: await Promise.resolve(dispatcher(req.op, req.args ?? {}))
      };
    } catch (e) {
      response = {
        id: req.id ?? null,
        ok: !1,
        error: e instanceof Error ? e.message : String(e)
      };
    }
  } catch (e) {
    response = {
      id: null,
      ok: !1,
      error: `bad request line: ${e instanceof Error ? e.message : String(e)}`
    };
  }
  return JSON.stringify(response);
}
function startupRestoreChecks(db, identity, restore, retry = {}) {
  let guarded = (file, fn) => retryStartupWrite(file, fn, retry.tries, retry.waitMs), ownMax = () => db.prepare("SELECT COALESCE(MAX(local_seq), 0) AS m FROM changes WHERE device_id = ?").get(identity.deviceId).m, row = db.prepare("SELECT device_id FROM identity WHERE singleton = 1").get();
  if (row === void 0 ? db.prepare("INSERT INTO identity (singleton, device_id, public_key) VALUES (1, ?, ?)").run(
    identity.deviceId,
    Buffer.from(identity.publicKey)
  ) : row.device_id !== identity.deviceId && (listTrustedPeers(db).length === 0 ? (db.prepare("UPDATE identity SET device_id = ?, public_key = ? WHERE singleton = 1").run(
    identity.deviceId,
    Buffer.from(identity.publicKey)
  ), restore.identityRebound = !0, guarded(SENT_MARK_FILE, () => restore.writeSentMark(0)), console.error("[tide] identity file was missing: a new identity was created and the calendar was kept")) : (restore.mismatch = { database_device_id: row.device_id, key_device_id: identity.deviceId }, console.error("[tide] this calendar data belongs to a different device identity than the key found; sync is off"))), restore.mismatch === null) {
    let own = ownMax(), mark = restore.readSentMark();
    mark > own ? guarded(MARKER_FILE, () => restore.raise({ peerId: null, peerClaim: mark, ownMax: own, source: "startup", at: Date.now() })) && console.error(`[tide] restore suspected at start: the high-water number ${mark} is ahead of the database (${own}); sync paused`) : (!restore.sentMarkExists() || mark < own) && guarded(SENT_MARK_FILE, () => restore.writeSentMark(own)), restore.flushSentMark(), restore.highWater = Math.max(mark, own);
  }
  setLocalWriteHooks(db, {
    editRefusal: () => restore.paused() ? EDITING_OFF_TEXT : null,
    seqFloor: () => restore.highWater,
    afterCommit: (seq, committed) => {
      if (!committed) {
        restore.highWaterDirty = !0;
        return;
      }
      restore.highWater = Math.max(restore.highWater, seq), restore.writeSentMark(restore.highWater);
    }
  });
}
var PAIRING_PAUSED_TEXT = "Pairing is not available while syncing is paused on this device. Start fresh first.", RESTARTING_TEXT = "Tide is restarting with a new identity. Please wait a moment.";
function makeSwitchGate(restore, inner) {
  return (op, args) => {
    if (!restore.switching || op === "start_fresh") return inner(op, args);
    if (op === "mdns_event" || op === "mdns_snapshot") return { applied: !1 };
    throw new Error(RESTARTING_TEXT);
  };
}
async function finishSwitchExit(sync, db, code, exit, maxTurns = 5e3) {
  await new Promise((r) => setImmediate(r));
  for (let i = 0; sync.liveSessionTotal() > 0; i++) {
    if (i >= maxTurns) {
      console.error("[tide] start fresh: sessions did not end in time; closing the database anyway");
      break;
    }
    await new Promise((r) => setImmediate(r));
  }
  try {
    db.close();
  } catch (e) {
    console.error("[tide] start fresh: database close failed:", e instanceof Error ? e.message : String(e));
  }
  exit(code);
}
function main() {
  let clockOffsetRaw = process.env.TIDE_TEST_CLOCK_OFFSET_MS;
  if (clockOffsetRaw !== void 0 && /^-?\d+$/.test(clockOffsetRaw.trim())) {
    let offsetMs = Number(clockOffsetRaw.trim()), realDateNow = Date.now.bind(Date);
    Date.now = () => realDateNow() + offsetMs, console.error("[tide] test clock offset active");
  }
  let dbPath = process.env.TIDE_DB_PATH;
  dbPath || (console.error("tide-sidecar: TIDE_DB_PATH is required"), process.exit(2));
  let dataDir = process.env.TIDE_DATA_DIR ?? dbPath.replace(/[/\\][^/\\]+$/, "") ?? ".", switchPaths = { dbPath, dataDir }, switched = !1;
  try {
    switched = rollForward(switchPaths);
  } catch (e) {
    let msg = e instanceof Error ? e.message : String(e);
    console.error(`[tide] cannot start: ${msg}`), process.exit(exitCodeFor(e));
  }
  let syncIdentity;
  try {
    syncIdentity = loadOrCreateIdentity(dataDir);
  } catch (e) {
    console.error(`[tide] cannot start: ${e instanceof Error ? e.message : String(e)}`), process.exit(e instanceof KeyUnreadableError ? EXIT_KEY_UNREADABLE : 1);
  }
  console.error(`[tide] build ${getBuildInfo().label}`);
  let core = new EventCore(dbPath, syncIdentity.deviceId, { silentDefaultCalendar: switched }), restore = new RestoreState(dataDir);
  try {
    startupRestoreChecks(core.db, syncIdentity, restore);
  } catch (e) {
    console.error(`[tide] cannot start: ${e instanceof StartupFilesError || e instanceof Error ? e.message : String(e)}`), process.exit(e instanceof StartupFilesError ? EXIT_FILES_LOCKED : 1);
  }
  try {
    let bf = backfillConflictState(core.db, makeEntityMutator());
    bf.separated.length > 0 && console.error(
      `[tide] start-up: ${bf.separated.length} date(s) you changed separately are now their own appointment(s) (separate appointments created)`
    );
  } catch (err2) {
    console.error("[tide] conflict back-fill failed, not starting:", err2 instanceof Error ? err2.message : String(err2)), process.exit(2);
  }
  markStillInvalidQuarantine(core.db), runStartupAudit(core.db, syncIdentity.deviceId);
  try {
    let rr = replayReminderHistory(core.db);
    (rr.applied > 0 || rr.unresolved > 0) && console.error(
      `[tide] reminder replay: examined=${rr.examined} applied=${rr.applied} unresolved=${rr.unresolved}`
    );
  } catch (err2) {
    console.error("[tide] reminder replay failed:", err2 instanceof Error ? err2.message : String(err2));
  }
  let sync = new SyncManager(core, syncIdentity);
  sync.restore = restore, sync.switchPaths = switchPaths, sync.onRestoreWarning = () => process.stdout.write(restoreWarningNoticeLine() + `
`), sync.onDataChanged = (applied) => {
    refreshFires(), process.stdout.write(dataChangedNoticeLine(applied) + `
`);
  };
  let notifyAttention = process.env.TIDE_NOTIFY_ATTENTION !== "0", attention = new AttentionNotifier({
    onOpenChange: (open) => process.stdout.write(attentionNoticeLine(open) + `
`),
    read: () => ({
      conflicts: new ConflictsViewModel(core.db, core.selfDeviceId, core).totalUnresolved(),
      syncErrors: listQuarantineStats(core.db).active
    }),
    deliver: (summary, body) => deliverMessage(summary, body, (ok) => {
      console.error(`[tide] attention notice ${ok ? "shown" : "NOT shown (no notification service)"}`);
    }),
    now: () => Date.now(),
    enabled: () => notifyAttention
  });
  attention.prime(), sync.onSessionEnded = (stats) => {
    (stats.receivedApplied > 0 || stats.receivedQuarantined > 0) && attention.check();
  };
  let attentionTimer = setInterval(() => attention.check(), 6e4);
  attentionTimer.unref();
  let dispatchOps = makeDispatcher(core), hostReminders = process.env.TIDE_REMINDER_DELIVERY === "host", refreshFires = () => {
    if (hostReminders)
      try {
        refreshReminderHost(core.db, dataDir, Date.now()), process.stdout.write(remindersUpdatedNoticeLine() + `
`);
      } catch (e) {
        console.error("[tide] reminder fire list not written:", e instanceof Error ? e.message : String(e));
      }
  }, dispatch = (op, args) => {
    let r = dispatchOps(op, args);
    return op === "reminders_upcoming" && hostReminders && process.stdout.write(remindersUpdatedNoticeLine() + `
`), r;
  }, endpointCache = new EndpointCache(), schedulerHandle = null, onNetworkState = null, syncDispatch = makeSyncDispatcher(sync, core, {
    endpointCache,
    exclusive: (id, fn) => schedulerHandle ? schedulerHandle.runExclusive(id, fn) : fn()
  }), afterLocalWrite = (op, result) => {
    if (!LOCAL_WRITE_OPS.has(op)) return result;
    let arm = () => {
      schedulerHandle?.onLocalChange(), refreshFires();
    };
    return result instanceof Promise ? result.then((r) => (arm(), r)) : (arm(), result);
  }, afterRetry = (op, result) => op !== "retry_quarantine" ? result : result instanceof Promise ? result.then((r) => (refreshFires(), r)) : (refreshFires(), result), combined = (op, args) => op === "update_settings" ? (() => {
    if (schedulerHandle === null)
      throw new Error("scheduler runtime not started");
    let partial = {}, num = (k) => {
      let v = args[k];
      return typeof v == "number" && Number.isFinite(v) ? v : void 0;
    };
    partial.debounceSeconds = num("sync_debounce_seconds"), partial.sweepMinutes = num("sweep_interval_minutes"), partial.maxConcurrentSessions = num("max_concurrent_sessions"), schedulerHandle.updateSchedulerSettings(partial);
    let na = args.notify_attention;
    return typeof na == "boolean" && (notifyAttention = na), { applied: !0, next_start_only: "max_incremental_backlog" };
  })() : op.startsWith("sync_") || op === "device_info" || op === "build_info" || op === "pairing_offer" || op === "pairing_accept" || op === "cancel_pairing_offer" || op === "pairing_offer_status" || op === "list_quarantine" || op === "quarantine_stats" || op === "retry_quarantine" || op === "delete_quarantine" || op === "dismiss_quarantine_warning" || op === "peer_state" || op === "list_paired_devices" || op === "reset_peer_state" || op === "unblock_peer" || op === "unpair_device" || op === "list_removed_devices" || op === "start_fresh" || op === "list_same_device_questions" || op === "answer_same_device_question" || // DC-28: own name (shell-only) + local nickname
  op === "set_device_name" || op === "set_peer_nickname" ? afterRetry(op, syncDispatch(op, args)) : afterLocalWrite(op, dispatch(op, args)), pairedDeviceIds = () => listTrustedPeers(core.db).map((p) => p.device_id), expectedPrefixes = () => {
    let map = /* @__PURE__ */ new Map();
    for (let deviceId of pairedDeviceIds())
      map.set(instancePrefix(deviceId), deviceId);
    return map;
  }, ATTENTION_OPS = /* @__PURE__ */ new Set([
    "resolve_conflict",
    "retry_quarantine",
    "delete_quarantine",
    "dismiss_quarantine_warning"
  ]), withAttention = (op, args) => {
    let out = combinedWithMdns(op, args);
    return ATTENTION_OPS.has(op) && Promise.resolve(out).then(
      () => attention.check(),
      () => attention.check()
    ), out;
  }, combinedWithMdns = (op, args) => {
    if (op === "mdns_event") {
      let e = args;
      if (e.kind !== "added" && e.kind !== "removed" || typeof e.instance_name != "string" || !Array.isArray(e.hosts) || !e.hosts.every((h2) => typeof h2 == "string") || typeof e.port != "number")
        return console.error("[tide] mdns_event: malformed event ignored"), { applied: !1 };
      let deviceId = matchInstanceToPeer(e.instance_name, pairedDeviceIds());
      if (deviceId === void 0)
        return { applied: !1 };
      let before = endpointCache.getForDevice(deviceId);
      endpointCache.applyEvent(e, deviceId);
      let now = endpointCache.getForDevice(deviceId);
      return e.kind === "added" && now !== void 0 && (before === void 0 || before.port !== now.port || [...before.hosts].sort().join(",") !== [...now.hosts].sort().join(",")) && schedulerHandle?.onPeerDiscovered(deviceId), { applied: !0 };
    }
    if (op === "network_state") {
      let a = args;
      typeof a.wifi != "boolean" && fail("network_state: args.wifi must be a boolean");
      let ip = a.ipv4 === void 0 ? null : a.ipv4;
      return ip !== null && (typeof ip != "string" || !isIPv4(ip)) && fail("network_state: args.ipv4 must be a dotted IPv4 address or null"), onNetworkState?.(a.wifi, ip), {};
    }
    if (op === "mdns_snapshot") {
      let entries = args.entries;
      return Array.isArray(entries) ? { applied: endpointCache.applySnapshot(entries, expectedPrefixes()), available: !0 } : { applied: 0, available: !1 };
    }
    return combined(op, args);
  }, rl = createInterface({ input: process.stdin }), gated = makeSwitchGate(restore, (op, args) => withAttention(op, args)), pendingExit = null, isStartFresh = (l) => /"op"\s*:\s*"start_fresh"/.test(l);
  rl.on("line", (line) => {
    let trimmed = line.trim();
    trimmed && handleLine(gated, trimmed).then((out) => {
      try {
        restore.settleHighWater(core.db, syncIdentity.deviceId);
      } catch (e) {
        console.error("[tide] high-water file not updated:", e instanceof Error ? e.message : String(e));
      }
      let exitCode = pendingExit !== null && isStartFresh(trimmed) ? pendingExit : null, leave = () => {
        finishSwitchExit(sync, core.db, exitCode, (c) => process.exit(c));
      };
      out !== "" ? process.stdout.write(out + `
`, exitCode === null ? void 0 : leave) : exitCode !== null && leave();
    });
  });
  let reminderTimer;
  if (hostReminders)
    refreshFires();
  else {
    let reminderRuntime = createReminderRuntime({
      db: core.db,
      now: Date.now,
      deliver: deliverNotification
    });
    reminderRuntime.tick();
    let tickOverride = Number(process.env.TIDE_REMINDER_TICK_MS);
    reminderTimer = setInterval(
      () => reminderRuntime.tick(),
      Number.isFinite(tickOverride) && tickOverride > 0 ? tickOverride : REMINDER_CHECK_INTERVAL_MS
    );
  }
  let schedulerRuntime = startSchedulerRuntime({
    now: () => Date.now(),
    onPeerUnreachable: () => {
      process.stdout.write(discoveryKickNoticeLine() + `
`);
    },
    listPeers: () => {
      let peers = listTrustedPeers(core.db);
      return sync.isPaused() || !networkAllowsDial() ? [] : peers.map((p) => ({
        deviceId: p.device_id,
        candidates: candidatesForPeer(endpointCache, p)
      }));
    },
    openSession: makeSessionOpener({
      dial: (deviceId, candidates) => dialCandidates(sync, deviceId, candidates)
    }),
    log: (m) => console.error(`[tide] ${m}`)
  });
  schedulerHandle = schedulerRuntime;
  let startupDone = !1, runStartupSync = () => {
    startupDone || !networkAllowsDial() || (startupDone = !0, schedulerRuntime.onStartup());
  };
  onNetworkState = (wifi, ipv4) => {
    let wasUp = setNetworkState(wifi, ipv4);
    console.error(`[tide] network_state wifi=${wifi} ipv4=${ipv4 ?? "none"}`), startupDone ? wifi && !wasUp && schedulerRuntime.onNetworkChange() : runStartupSync();
  }, runStartupSync(), sync.quiesce = () => {
    reminderTimer !== void 0 && clearInterval(reminderTimer), clearInterval(attentionTimer), schedulerRuntime.stop();
  }, sync.requestExit = (code) => {
    pendingExit = code;
  }, rl.on("close", () => {
    restore.flushSentMark(), sync.closeListener(), setImmediate(() => process.exit(0)), core.db.close();
  });
}
var self = process.argv[1] ?? "";
process.env.VITEST === void 0 && /sidecar\.(mjs|ts|cjs)$/.test(self) && main();
export {
  IdentityMismatchError,
  MAX_INBOUND_SESSIONS,
  NoCandidateSyncedError,
  PAIRING_PAUSED_TEXT,
  REFUSED_STREAK_TO_WARN,
  RESTARTING_TEXT,
  SYNC_CONNECT_TIMEOUT_MS,
  SyncBusyError,
  SyncManager,
  SyncRefusedError,
  attentionNoticeLine,
  dataChangedNoticeLine,
  dialCandidates,
  discoveryKickNoticeLine,
  finishSwitchExit,
  handleLine,
  makeDispatcher,
  makeSwitchGate,
  makeSyncDispatcher,
  notifyDataChanged,
  remindersUpdatedNoticeLine,
  restoreWarningNoticeLine,
  startupRestoreChecks,
  withTimeout
};
/*! Bundled license information:

@noble/ed25519/index.js:
  (*! noble-ed25519 - MIT License (c) 2019 Paul Miller (paulmillr.com) *)

@noble/curves/utils.js:
@noble/curves/abstract/modular.js:
@noble/curves/abstract/curve.js:
@noble/curves/abstract/edwards.js:
@noble/curves/abstract/montgomery.js:
@noble/curves/ed25519.js:
  (*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) *)
*/
