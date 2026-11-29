// Tide DC-14: Conflict Resolution UI — headless view-model + command API.
//
// This is the APPLICATION LAYER of the normative Conflicts surface
// (DC-14, APPROVED 2026-08-25). No Tauri/frontend code lives here; a UI
// binds to this API later. Semantics implemented:
//
//   P1  Explicit human action only — every status transition out of
//       "unresolved" flows through a command method below. Nothing here
//       runs timers or heuristics (TR-8).
//   P2  No blocking — this module never gates entity reads/writes; it
//       only reports badge counts (§3.1). No modal concept exists.
//   P3  Undo (amended, batch A1, DC-14 6.2) — undo() writes the prior
//       effective value as an ordinary new change record and does NOT reopen
//       the conflict (closure is derived from stored history, DC-03 3.8).
//   P4  No timestamp winners — HLCs are surfaced as presentation-only
//       metadata; no option ordering, ranking, or pre-selection anywhere.
//
// Write path (§6.1): each resolution executes inside ONE transaction:
// createLocalChange (fresh local_seq + causality clock entry) plus the
// conflicts.status flip. better-sqlite3 nests transactions as SAVEPOINTs,
// so T1 inside our outer transaction stays atomic (crash-safe per DC-07 §7).
//
// Status mapping (§4): keep_mine -> resolved_keep_local,
// keep_theirs -> resolved_keep_incoming, keep_both/custom ->
// resolved_custom (+resolved_value), skip -> NO WRITE (TR-2).

import { deviceLabel } from "../domain/device_names.ts";
import type { Database } from "better-sqlite3";
import { createLocalChange } from "../persistence/database.ts";
import { Hist, baseEventOf, stateOf, type Cand } from "../persistence/conflict_state.ts";
import type { ChangeRecord, VectorClock } from "../sync/change_record.ts";

/**
 * Where a resolution is written. The sidecar passes the EventCore (it owns the entity mutator and the restore bundle);
 * without one (in-process tests on a bare database) the participant's own change is written without a row write.
 */
export interface ResolutionWriter {
  resolveWrite(
    spec:
      | { kind: "delete"; eventId: string }
      | {
          kind: "change";
          entity_type: ChangeRecord["entity_type"];
          entity_id: string;
          field_path: string;
          operation: ChangeRecord["operation"];
          payload: ChangeRecord["payload"];
        },
  ): ChangeRecord;
}

export type ConflictStatus =
  | "unresolved"
  | "resolved_keep_local"
  | "resolved_keep_incoming"
  | "resolved_custom"
  | "obsolete";

export class ConflictCommandError extends Error {
  constructor(
    public code:
      | "not_found"
      | "not_unresolved"
      | "no_local_participant"
      | "unknown_candidate",
    message: string,
  ) {
    super(message);
    this.name = "ConflictCommandError";
  }
}

/** §4 exact option-to-status mapping — the ONLY terminal outcomes. */
export type ResolutionOption =
  | { kind: "keep_mine" }
  | { kind: "keep_theirs"; /** Required when >1 non-local participant (N-way, §3.2c). */ change_id?: string }
  | { kind: "keep_both"; value: unknown };

export interface CandidateView {
  change_id: string;
  device_id: string;
  /** Paired-device display name; "This device" for self (§3.2b). */
  device_name: string;
  /** True when this side is a deletion ("value was removed", §3.2b). */
  deleted: boolean;
  /** Effective value (undefined when deleted). */
  value: unknown;
  /** PRESENTATION ONLY (P4): never used for ordering or pre-selection. */
  hlc_timestamp: number;
}

/**
 * DC-14 Appendix A (presentation only): what kind of entity a conflict is
 * about. Not part of any RPC shape; the UI infers it (frontend/conflicts.ts
 * inferEntityKind) so "title" can read "Calendar name" vs "Title".
 */
export type ConflictEntityKind = "event" | "series" | "calendar" | "unknown";

export interface ConflictDetailView {
  conflict_id: string;
  entity_id: string;
  entity_title: string | null;
  field_path: string;
  status: ConflictStatus;
  candidates: CandidateView[];
  /** Local (this-device) candidate, when one exists (§4 "Keep mine"). */
  local_change_id: string | null;
  /** Resolved custom value, when status is resolved_custom. */
  resolved_value?: unknown;
  resolved_at_hlc?: number;
}

export interface ConflictListItem {
  conflict_id: string;
  entity_id: string;
  field_path: string;
  status: ConflictStatus;
  participant_count: number;
}

export interface ListFilter {
  entity_id?: string;
  /** Filter by calendar of the affected event entity (§5.2 minimum filter). */
  calendar_id?: string;
  /** Date-range filter over the affected entity (§5.2), ms since epoch. */
  utc_from_ms?: number;
  utc_to_ms?: number;
}

interface ParticipantRow {
  change_id: string;
  device_id: string;
  local_seq: number;
  causality_clock: string;
  payload: string;
}

function parseJson(s: string): unknown {
  return JSON.parse(s) as unknown;
}

/** Effective value of a stored change row (mirrors DC-03 effectiveValue). */
function effectiveOf(row: { operation: string; payload: string }): {
  deleted: boolean;
  value: unknown;
} {
  switch (row.operation) {
    case "set":
      return { deleted: false, value: (parseJson(row.payload) as { value: unknown }).value };
    case "member_add":
    case "member_update":
      return { deleted: false, value: parseJson(row.payload) };
    case "remove":
    case "member_remove":
      return { deleted: true, value: undefined };
    default:
      return { deleted: false, value: parseJson(row.payload) };
  }
}

/**
 * Headless Conflicts surface. Constructed over the SQLite database;
 * all commands are synchronous and atomic. The UI layer renders what
 * the view methods return and forwards user intent to the command
 * methods — nothing else may move a conflict out of "unresolved".
 */
export class ConflictsViewModel {
  constructor(
    private readonly db: Database,
    private readonly selfDeviceId: string,
    private readonly writer?: ResolutionWriter,
  ) {}

  // ------------------------------------------------------------------
  // Badge layer (§3.1) — advisory counts, never gating anything
  // ------------------------------------------------------------------

  /** Unresolved-conflict count per entity id. */
  badgeCounts(): Map<string, number> {
    const rows = this.db
      .prepare<[], { entity_id: string; c: number }>(
        `SELECT entity_id, COUNT(*) AS c FROM conflicts
         WHERE status = 'unresolved' GROUP BY entity_id`,
      )
      .all();
    return new Map(rows.map((r) => [r.entity_id, r.c]));
  }

  /** Optional global indicator total (§3.1). */
  totalUnresolved(): number {
    const row = this.db
      .prepare<[], { c: number }>(
        "SELECT COUNT(*) AS c FROM conflicts WHERE status = 'unresolved'",
      )
      .get();
    return row?.c ?? 0;
  }

  // ------------------------------------------------------------------
  // List view (§5.2)
  // ------------------------------------------------------------------

  listUnresolved(filter: ListFilter = {}): ConflictListItem[] {
    const clauses: string[] = ["c.status = 'unresolved'"];
    const params: Record<string, unknown> = {};
    if (filter.entity_id !== undefined) {
      clauses.push("c.entity_id = @entity_id");
      params.entity_id = filter.entity_id;
    }
    if (filter.calendar_id !== undefined) {
      clauses.push(
        `EXISTS (SELECT 1 FROM events e WHERE e.event_id = c.entity_id
                 AND e.calendar_id = @calendar_id)`,
      );
      params.calendar_id = filter.calendar_id;
    }
    if (filter.utc_from_ms !== undefined || filter.utc_to_ms !== undefined) {
      clauses.push(
        `EXISTS (SELECT 1 FROM events e WHERE e.event_id = c.entity_id
                 AND (@utc_from_ms IS NULL OR e.utc_start_ms >= @utc_from_ms)
                 AND (@utc_to_ms IS NULL OR e.utc_start_ms <= @utc_to_ms))`,
      );
      params.utc_from_ms = filter.utc_from_ms ?? null;
      params.utc_to_ms = filter.utc_to_ms ?? null;
    }
    const rows = this.db
      .prepare<Record<string, unknown>, {
        conflict_id: string;
        entity_id: string;
        field_path: string;
        status: ConflictStatus;
        participant_count: number;
      }>(
        `SELECT c.conflict_id, c.entity_id, c.field_path, c.status,
                (SELECT COUNT(*) FROM conflict_participants p
                 WHERE p.conflict_id = c.conflict_id) AS participant_count
         FROM conflicts c WHERE ${clauses.join(" AND ")}
         ORDER BY c.detected_at_hlc`,
      )
      .all(params);
    return rows.map((r) => ({ ...r }));
  }

  // ------------------------------------------------------------------
  // Detail view (§3.2) — pure read, no detection run, no mutation
  // ------------------------------------------------------------------

  getDetail(conflictId: string): ConflictDetailView {
    const c = this.loadConflict(conflictId);
    if (c === undefined) {
      throw new ConflictCommandError("not_found", `no conflict ${conflictId}`);
    }
    const participants = this.loadParticipants(conflictId);
    const views = new Map<string, Cand>();
    for (const cand of stateOf(new Hist(this.db), c.entity_id, c.field_path).cands) views.set(cand.c.change_id, cand);
    const candidates: CandidateView[] = [];
    let localChangeId: string | null = null;
    for (const p of participants) {
      const hist = views.get(p.change_id);
      let eff: { deleted: boolean; value: unknown };
      if (hist !== undefined) {
        eff = { deleted: hist.deleted, value: hist.deleted ? undefined : hist.value };
      } else {
        // §7.2: participant payloads must exist while unresolved; render from the stored participant payload
        // rather than fabricating a value.
        const change = this.db
          .prepare<[string], { operation: string }>("SELECT operation FROM changes WHERE change_id = ?")
          .get(p.change_id);
        eff = change !== undefined ? effectiveOf({ operation: change.operation, payload: p.payload }) : { deleted: false, value: parseJson(p.payload) };
      }
      // The FIRST self participant (participantsOf order) — the same one
      // keep_mine / undo resolve to via localParticipant().
      if (p.device_id === this.selfDeviceId && localChangeId === null) {
        localChangeId = p.change_id;
      }
      candidates.push({
        change_id: p.change_id,
        device_id: p.device_id,
        device_name: this.deviceName(p.device_id),
        deleted: eff.deleted,
        value: eff.value,
        hlc_timestamp: this.changeHlc(p.change_id),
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
      ...(c.status === "resolved_custom" && c.resolved_value !== null
        ? { resolved_value: parseJson(c.resolved_value as string) }
        : {}),
      ...(c.resolved_at_hlc !== null && c.resolved_at_hlc !== undefined
        ? { resolved_at_hlc: c.resolved_at_hlc }
        : {}),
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
  resolve(conflictId: string, option: ResolutionOption): ChangeRecord {
    const c = this.loadConflict(conflictId);
    if (c === undefined) {
      throw new ConflictCommandError("not_found", `no conflict ${conflictId}`);
    }
    if (c.status !== "unresolved") {
      throw new ConflictCommandError(
        "not_unresolved",
        `conflict already ${c.status}`,
      );
    }

    // Decide status + winning value WITHOUT consulting any timestamp (P4).
    let status: ConflictStatus;
    let win: { deleted: boolean; value: unknown };
    let chosen: ParticipantRow | null = null;
    switch (option.kind) {
      case "keep_mine": {
        const local = this.localParticipant(conflictId); // throws when absent
        status = "resolved_keep_local";
        chosen = local;
        win = this.effectiveOfParticipant(local);
        break;
      }
      case "keep_theirs": {
        const locals = this.participantsOf(conflictId).filter(
          (p) => p.device_id === this.selfDeviceId,
        );
        const nonLocal = this.participantsOf(conflictId).filter(
          (p) => p.device_id !== this.selfDeviceId,
        );
        let pick = nonLocal[0];
        if (option.change_id !== undefined) {
          pick = nonLocal.find((p) => p.change_id === option.change_id);
          if (pick === undefined) {
            throw new ConflictCommandError(
              "unknown_candidate",
              `change_id ${option.change_id} is not an incoming participant`,
            );
          }
        } else if (nonLocal.length !== 1) {
          throw new ConflictCommandError(
            "unknown_candidate",
            "N-way conflict requires an explicit change_id for keep_theirs",
          );
        }
        void locals;
        status = "resolved_keep_incoming";
        chosen = pick!;
        win = this.effectiveOfParticipant(pick!);
        break;
      }
      case "keep_both": {
        status = "resolved_custom";
        win = { deleted: false, value: option.value };
        break;
      }
    }

    let record!: ChangeRecord;
    const tx = this.db.transaction(() => {
      this.coverParticipants(conflictId);
      // Step 1 (§6.1.1): the chosen participant's OWN change (type, entity, field, operation, payload), written
      // through the entity mutator in this transaction, so the resolver's own row changes with it (decision 93).
      record = this.writeWinner(c, chosen, win);
      // Step 2 (§6.1.2): status flip in the SAME transaction.
      this.db
        .prepare(
          `UPDATE conflicts SET status = ?, resolved_value = ?,
           resolved_at_hlc = ? WHERE conflict_id = ?`,
        )
        .run(
          status,
          status === "resolved_custom" ? JSON.stringify(win.value) : null,
          Date.now(),
          conflictId,
        );
    });
    tx();
    return record;
  }

  /**
   * A resolution is made by someone who has seen every participant: the device clock covers them all, so the new change
   * dominates each of them (closes the record, DC-03 4.1). On a device that stored them normally this is already true.
   */
  private coverParticipants(conflictId: string): void {
    const up = this.db.prepare(
      `INSERT INTO device_clock (peer_device_id, max_seq) VALUES (?, ?)
       ON CONFLICT(peer_device_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)`,
    );
    for (const p of this.participantsOf(conflictId)) {
      const clock = parseJson(p.causality_clock) as Record<string, number>;
      for (const [d, sq] of Object.entries(clock)) if (sq > 0) up.run(d, sq);
      up.run(p.device_id, p.local_seq);
    }
  }

  /**
   * Write the winner. `chosen` is the participant being replayed (null for a custom value). A delete writes the
   * appointment's remove (and its repeat's); everything else replays the participant's own change.
   */
  private writeWinner(
    c: { entity_id: string; field_path: string },
    chosen: ParticipantRow | null,
    win: { deleted: boolean; value: unknown },
  ): ChangeRecord {
    const h = new Hist(this.db);
    const st = stateOf(h, c.entity_id, c.field_path);
    const cand = chosen === null ? undefined : st.cands.find((x) => x.c.change_id === chosen.change_id);
    let spec:
      | { kind: "delete"; eventId: string }
      | { kind: "change"; entity_type: ChangeRecord["entity_type"]; entity_id: string; field_path: string; operation: ChangeRecord["operation"]; payload: ChangeRecord["payload"] };
    // The chosen participant's OWN operation is replayed (DC-03 4.4). Only a whole-entity remove deletes the appointment
    // (and its repeat); a reminder's member_remove, or any other field-level remove, is written as that very change.
    if (cand !== undefined ? cand.entityRemove : chosen === null && win.deleted) {
      const eventId = baseEventOf(h, c.entity_id, st.etype) ?? c.entity_id;
      spec = { kind: "delete", eventId };
    } else if (cand === undefined && chosen !== null) {
      // the chosen change is not among the candidates (e.g. compacted away): never guess, never infer a whole delete
      throw new ConflictCommandError("unknown_candidate", "the version you chose is no longer available; reload the conflict");
    } else if (cand === undefined) {
      // a custom value: an ordinary set of the conflict entity
      spec = { kind: "change", entity_type: st.etype, entity_id: c.entity_id, field_path: c.field_path, operation: "set", payload: { value: win.value } };
    } else if (cand.mapped !== undefined) {
      // a projection of a whole-event set, or a changed date seen as a field of its own appointment
      spec = { kind: "change", entity_type: st.etype, entity_id: c.entity_id, field_path: c.field_path, operation: "set", payload: { value: cand.value } as never };
    } else if (st.etype === "series") {
      spec = { kind: "change", entity_type: "series", entity_id: c.entity_id, field_path: c.field_path, operation: "set", payload: { value: cand.value } as never };
    } else {
      spec = { kind: "change", entity_type: cand.c.entity_type, entity_id: cand.c.entity_id, field_path: cand.c.field_path, operation: cand.c.operation, payload: cand.c.payload };
    }
    if (this.writer !== undefined) return this.writer.resolveWrite(spec);
    // no writer (bare database): the change record alone
    if (spec.kind === "delete") {
      return createLocalChange(this.db, this.selfDeviceId, { entity_id: spec.eventId, entity_type: "event", field_path: "*", operation: "remove", payload: {}, hlc_now: () => Date.now() });
    }
    return createLocalChange(this.db, this.selfDeviceId, { entity_id: spec.entity_id, entity_type: spec.entity_type, field_path: spec.field_path, operation: spec.operation, payload: spec.payload, hlc_now: () => Date.now() });
  }

  /** §4 "Skip / decide later": a strict NO-OP (TR-2). Returns nothing. */
  skip(_conflictId: string): void {
    /* intentional no-op — skipping must not write anything */
  }

  /**
   * §6.2 UNDO (amended): another normal change record restoring the prior effective value. History is append-only.
   * The conflict is NOT reopened (a later change that dominates all participants closes a record; reopening would
   * depend on a local flag), and no propagation window withholds it.
   */
  undo(conflictId: string): ChangeRecord {
    const c = this.loadConflict(conflictId);
    if (c === undefined) {
      throw new ConflictCommandError("not_found", `no conflict ${conflictId}`);
    }
    if (!c.status.startsWith("resolved_")) {
      throw new ConflictCommandError("not_unresolved", `cannot undo status ${c.status}`);
    }
    // Prior effective value = the LOCAL participant at resolution time (§4).
    const local = this.localParticipant(conflictId);
    const prior = this.effectiveOfParticipant(local);
    let record!: ChangeRecord;
    this.db.transaction(() => {
      this.coverParticipants(conflictId);
      record = this.writeWinner(c, local, prior);
    })();
    return record;
  }

  /**
   * §5.3 bulk = N SEQUENTIAL INDIVIDUALS through the identical write path.
   * A failure mid-bulk leaves completed items resolved and the rest
   * untouched (each individually consistent, TR-7).
   */
  resolveBulk(decisions: Array<{ conflictId: string; option: ResolutionOption }>): void {
    for (const d of decisions) this.resolve(d.conflictId, d.option);
  }

  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------

  private loadConflict(
    conflictId: string,
  ):
    | {
        conflict_id: string;
        entity_id: string;
        field_path: string;
        status: ConflictStatus;
        resolved_value: string | null;
        resolved_at_hlc: number | null;
      }
    | undefined {
    return this.db
      .prepare<[string], {
        conflict_id: string;
        entity_id: string;
        field_path: string;
        status: ConflictStatus;
        resolved_value: string | null;
        resolved_at_hlc: number | null;
      }>(
        `SELECT conflict_id, entity_id, field_path, status, resolved_value,
                resolved_at_hlc FROM conflicts WHERE conflict_id = ?`,
      )
      .get(conflictId);
  }

  private participantsOf(conflictId: string): ParticipantRow[] {
    return this.db
      .prepare<[string, string], ParticipantRow>(
        `SELECT change_id, device_id, local_seq, causality_clock, payload
         FROM conflict_participants WHERE conflict_id = ?
         ORDER BY (device_id = ?) DESC, change_id`,
      )
      .all(conflictId, this.selfDeviceId);
  }

  private loadParticipants(conflictId: string): ParticipantRow[] {
    return this.participantsOf(conflictId);
  }

  /** §4 "local current value" — the participant produced by THIS device. */
  private localParticipant(conflictId: string): ParticipantRow {
    const mine = this.participantsOf(conflictId).find(
      (p) => p.device_id === this.selfDeviceId,
    );
    if (mine === undefined) {
      throw new ConflictCommandError(
        "no_local_participant",
        "keep_mine/undo require a locally produced participant (§4)",
      );
    }
    return mine;
  }

  private effectiveOfParticipant(p: ParticipantRow): {
    deleted: boolean;
    value: unknown;
  } {
    const change = this.db
      .prepare<[string], { operation: string }>(
        "SELECT operation FROM changes WHERE change_id = ?",
      )
      .get(p.change_id);
    if (change !== undefined) {
      return effectiveOf({ operation: change.operation, payload: p.payload });
    }
    // Fallback without fabricating values: infer deletion from empty payload.
    const parsed = parseJson(p.payload) as Record<string, unknown>;
    const deleted =
      parsed === null ||
      typeof parsed !== "object" ||
      Object.keys(parsed).length === 0;
    return { deleted, value: deleted ? undefined : parsed };
  }

  /**
   * DC-14 Appendix A presentation lookup (pure read): display title of the
   * conflict entity. Events -> their title; series (also occurrence
   * overrides, keyed by series id) -> the base event's title; calendars ->
   * their name. null when unknown (e.g. the entity was removed).
   */
  private entityTitleOf(entityId: string): string | null {
    const ev = this.db
      .prepare<[string], { title: string }>(
        "SELECT title FROM events WHERE event_id = ?",
      )
      .get(entityId);
    if (ev !== undefined) return ev.title;
    const ser = this.db
      .prepare<[string], { title: string | null }>(
        `SELECT e.title AS title FROM series s
         LEFT JOIN events e ON e.event_id = s.base_event_id
         WHERE s.series_id = ?`,
      )
      .get(entityId);
    if (ser?.title != null) return ser.title;
    const cal = this.db
      .prepare<[string], { title: string }>(
        "SELECT title FROM calendars WHERE calendar_id = ?",
      )
      .get(entityId);
    if (cal !== undefined) return cal.title;
    // the rows are gone (the appointment or its repeat was deleted here): name it from stored history
    const h = new Hist(this.db);
    const base = baseEventOf(h, entityId, "series") ?? entityId;
    const t = stateOf(h, base, "title");
    const live = t.cands.filter((x) => !x.entityRemove);
    const max = live.filter((x) => !live.some((y) => y !== x && y.c.causality_clock[x.c.device_id] !== undefined && (y.c.causality_clock[x.c.device_id] ?? 0) >= x.c.local_seq && y.c.change_id !== x.c.change_id));
    const top = [...max].sort((a, b) => (a.c.change_id < b.c.change_id ? -1 : 1))[0];
    return typeof top?.value === "string" ? top.value : null;
  }

  private changeHlc(changeId: string): number {
    const row = this.db
      .prepare<[string], { hlc_timestamp: number }>(
        "SELECT hlc_timestamp FROM changes WHERE change_id = ?",
      )
      .get(changeId);
    return row?.hlc_timestamp ?? 0;
  }

  /**
   * §3.2b device attribution, DC-28 §4.7 label rule: "This device" for
   * self, else nickname > announced name > "Device <short id>" (never the
   * full id). Duplicate labels among one conflict's candidates are
   * disambiguated by the dialog (P7).
   */
  private deviceName(deviceId: string): string {
    const row = this.db
      .prepare<[string], { device_id: string; display_name: string; announced_name: string | null }>(
        "SELECT device_id, display_name, announced_name FROM peers WHERE device_id = ?",
      )
      .get(deviceId);
    return deviceLabel({
      device_id: deviceId,
      self_device_id: this.selfDeviceId,
      nickname: row?.display_name ?? null,
      announced_name: row?.announced_name ?? null,
    });
  }
}

/** Convenience: build a causality-clock type re-export for callers/tests. */
export type { VectorClock };
