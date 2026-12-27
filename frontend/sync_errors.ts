// Tide TD-001 §2 Option A "Sync Errors" surface: badge + read-only dialog
// listing durable quarantine rows. Diagnostics ONLY — no per-item retry or
// delete exists anywhere in this module (by design; DC-04 §4.3b/TR-10).
//
// Reason codes are shown VERBATIM; raw metadata is expandable via <details>.
// Data comes through the Tauri `sync_op` passthrough (no new Rust commands).
import { syncOp } from "./devices.ts";
import {
  fallbackDeviceLabel,
  ladderPlain,
  localDateTime,
  resolveDeviceLabel,
  shortId,
  type PairedDeviceEntry,
} from "./device-label.ts";

export interface QuarantineRow {
  quarantine_id: number;
  quarantine_reason: string;
  received_at_hlc: number;
  sender_device_id: string;
  raw_record: string;
  /** TD-005 lifecycle: epoch-ms of resolution; null/undefined = still active */
  resolved_at_hlc?: number | null;
  /** TD-005: why the row was resolved; null/undefined = still active */
  resolved_reason?: string | null;
}

/** One display row of the Sync Errors dialog. */
export interface SyncErrorView {
  quarantine_id: number;
  /** producer short id ("<8 hex>", DC-28 §4.7; "(unknown)" when unparsable) */
  producer: string;
  /** producer local_seq parsed out of raw_record (-1 when unparsable) */
  seq: number;
  /** full sender device id (resolved to a display label at render time) */
  sender: string;
  /** reason code VERBATIM (never interpreted/reworded) */
  reason: string;
  /** TD-005 remainder: short plain-language sentence for the reason code */
  reason_human: string;
  received_at_hlc: number;
  raw: string;
  /** TD-005: true once the row is resolved (archived, not deleted) */
  resolved: boolean;
  /** TD-005: resolution reason (e.g. "revalidated_on_restart"); null while active */
  resolved_reason: string | null;
}

/**
 * TD-005 remainder: plain-language sentences for the machine reason codes
 * validateChangeRecord emits. Codes arrive as
 * "invalid_change_record:<detail>" (see sync_engine's quarantine branch);
 * the bare detail and the bare code are also mapped. The technical code is
 * ALWAYS shown alongside the sentence — information is never hidden.
 * Unknown codes fall back to the code verbatim.
 */
const REASON_HINTS: Record<string, string> = {
  invalid_change_record: "The record failed validation for this version.",
  invalid_member_id:
    "The record contains a field this version doesn't recognize.",
  missing_field:
    "The record is missing a required field this version expects.",
  bad_seq: "The record's sequence number is missing or invalid.",
  bad_operation:
    "The record uses an operation this version doesn't recognize.",
  bad_entity_type:
    "The record has a data type this version doesn't recognize.",
  id_mismatch: "The record's ID doesn't match its contents.",
  waiting_on_change:
    "This change is waiting for an earlier change from another device (shown as the sender) that has not arrived. It applies by itself once that change arrives.",
  depends_on_quarantined_change:
    "This change edits an item whose original record was set aside as unusable on this device, so it was set aside too.",
  duplicate_seq_different_content:
    "A change arrived twice with different content. The first copy was kept. The other device may have been restored from an older backup.",
};

/**
 * TD-005 remainder: map a quarantine reason code to a short plain-language
 * sentence. Real codes emitted by the engine are
 * "invalid_change_record:" + the validator's error MESSAGE (e.g.
 * "invalid operation upsert"), so matching is keyword-based over the detail
 * part; exact short-code hits are tried first. The technical code is ALWAYS
 * shown alongside — information is never hidden. Unknown codes fall back to
 * the code itself — the UI never invents a meaning it doesn't have.
 */
/**
 * DC-26 v2 A.2 / TR-10: only a retry that APPLIED the record changed local
 * data, so only that one asks the calendar to redraw (in-window event,
 * picked up by data_refresh.ts once this dialog closes).
 */
export function notifyRetryOutcome(
  outcome: string,
  target: EventTarget = document,
): boolean {
  if (outcome !== "applied") return false;
  target.dispatchEvent(new Event("tide:data-changed"));
  return true;
}

export function humanReason(code: string): string {
  if (REASON_HINTS[code]) return REASON_HINTS[code]!;
  const m = /^invalid_change_record:(.+)$/.exec(code);
  if (!m) return code;
  const d = m[1]!;
  if (REASON_HINTS[d]) return REASON_HINTS[d]!; // short-code detail form
  if (/^invalid operation /.test(d)) {
    return "The record uses an operation this version doesn't recognize.";
  }
  if (/^invalid entity_type /.test(d)) {
    return "The record has a data type this version doesn't recognize.";
  }
  if (d.startsWith("change_id ") && d.includes("!=")) {
    return "The record's ID doesn't match its contents.";
  }
  if (d.includes("local_seq")) {
    return "The record's sequence number is missing or invalid.";
  }
  if (d.includes("non-finite number")) {
    return "The record contains a number this version can't represent.";
  }
  if (d.startsWith("bad_id")) {
    return "The record names a device in a way this version doesn't accept.";
  }
  if (d.includes("causality_clock")) {
    return "The record's version information is malformed.";
  }
  if (d.includes("hlc_timestamp")) {
    return "The record's timestamp is missing or invalid.";
  }
  if (d.startsWith("invalid ")) {
    return "The record is missing a required field this version expects.";
  }
  return code; // unknown detail: fall back to the code VERBATIM
}

/**
 * Owner-approved card redesign (2026-08-27): severity glyph in the headline.
 * "Permanent" = the record is structurally incompatible with this version
 * (unrecognized op/type/field, or ID mismatch) — Retry can never fix it.
 * Everything else (clock/seq/timestamp malformations, unknown codes) is
 * treated as possibly-transient: ⚠. Unknown codes stay ⚠ — we never claim
 * permanence we can't prove.
 */
export function isPermanentReason(code: string): boolean {
  if (
    code === "invalid_member_id" ||
    code === "bad_operation" ||
    code === "bad_entity_type" ||
    code === "id_mismatch"
  ) {
    return true;
  }
  const m = /^invalid_change_record:(.+)$/.exec(code);
  if (!m) return false;
  const d = m[1]!;
  return (
    ["invalid_member_id", "bad_operation", "bad_entity_type", "id_mismatch"].includes(d) ||
    /^invalid operation /.test(d) ||
    /^invalid entity_type /.test(d) ||
    (d.startsWith("change_id ") && d.includes("!=")) ||
    d.includes("non-finite number")
  );
}

/**
 * Relative timestamp for the card headline ("2h ago"); the absolute local
 * time rides along for the title attribute (hover). Pure in `now` so tests
 * are deterministic.
 */
export function relativeTime(
  ms: number,
  now: number = Date.now(),
): { rel: string; abs: string } {
  const abs = new Date(ms).toLocaleString();
  if (!Number.isFinite(ms)) return { rel: "", abs };
  const s = Math.round((now - ms) / 1000);
  if (s < 45) return { rel: "just now", abs };
  const m = Math.round(s / 60);
  if (m < 60) return { rel: `${m}m ago`, abs };
  const h = Math.round(m / 60);
  if (h < 24) return { rel: `${h}h ago`, abs };
  const d = Math.round(h / 24);
  return { rel: `${d}d ago`, abs };
}

/**
 * Affected-data line for the card context: best-effort extraction of the
 * event title (payload.value of a field_path="title" upsert/set, or any
 * string payload.value) from the raw record. Unparsable / titleless records
 * degrade to the entity_id, then to "" (caller omits the line).
 */
export function affectedData(raw: string): string {
  try {
    const r = JSON.parse(raw) as {
      payload?: { value?: unknown };
      entity_id?: unknown;
    };
    const v = r.payload?.value;
    if (typeof v === "string" && v.trim()) return v;
    if (typeof r.entity_id === "string" && r.entity_id) return r.entity_id;
  } catch {
    /* unparsable raw record: no context line */
  }
  return "";
}

/**
 * Pure shaping of quarantine rows for display (unit-testable without DOM).
 * Nothing here interprets the record — producer/seq are read from the raw
 * record when it is shape-compatible, else shown as unavailable.
 */
/**
 * Batch B (design 1.2): the quiet sentences for a change that was refused for its size or text length. Plain words only
 * (no internal terms); null for every other reason code.
 */
function limitSentence(code: string, producer: string, raw: string): string | null {
  const m = /^invalid_change_record:(record_too_large|field_too_long)\b/.exec(code);
  if (m === null) return null;
  const from = producer.length > 0 ? `device ${shortId(producer)}` : "another device";
  let rec: Record<string, unknown> = {};
  try {
    rec = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    /* unparsable: generic wording below */
  }
  if (m[1] === "record_too_large") {
    const size = typeof rec.size === "number" && rec.size > 0 ? `${Math.ceil(rec.size / 1024).toLocaleString("en-US")} KB; ` : "";
    return `A change from ${from} was too big (${size}the most Tide accepts is 128 KB) and was set aside. Nothing from it was applied. The rest of that device's changes are unaffected.`;
  }
  const value = (rec.payload as { value?: unknown } | undefined)?.value;
  const path = typeof rec.field_path === "string" ? rec.field_path : "";
  const text = (o: unknown, k: string): number => (typeof o === "object" && o !== null && typeof (o as Record<string, unknown>)[k] === "string" ? ((o as Record<string, string>)[k] as string).length : 0);
  let what = "text";
  if (text(value, "description") > 5000 || (path === "description" && typeof value === "string" && value.length > 5000)) what = "notes longer than 5,000 characters";
  else if (text(value, "title") > 500 || (path === "title" && typeof value === "string" && value.length > 500)) what = "a title longer than 500 characters";
  else what = "text longer than the limit";
  return `A change from ${from} has ${what} and was set aside. Nothing from it was applied.`;
}

export function shapeQuarantineRows(rows: QuarantineRow[]): SyncErrorView[] {
  return rows.map((r) => {
    let producer = "";
    let seq = -1;
    try {
      const raw = JSON.parse(r.raw_record) as {
        device_id?: unknown;
        local_seq?: unknown;
      };
      if (typeof raw.device_id === "string") producer = raw.device_id;
      if (typeof raw.local_seq === "number" && Number.isInteger(raw.local_seq)) {
        seq = raw.local_seq;
      }
    } catch {
      /* unparsable raw record: show placeholders, raw JSON stays expandable */
    }
    return {
      quarantine_id: r.quarantine_id,
      producer: producer ? shortId(producer) : "(unknown)",
      seq,
      sender: r.sender_device_id,
      reason: r.quarantine_reason,
      reason_human: limitSentence(r.quarantine_reason, producer, r.raw_record) ?? humanReason(r.quarantine_reason),
      received_at_hlc: r.received_at_hlc,
      raw: r.raw_record,
      resolved: r.resolved_at_hlc != null,
      resolved_reason: r.resolved_reason ?? null,
    };
  });
}

function dlg(): HTMLDialogElement {
  return document.getElementById("sync-errors-dialog") as HTMLDialogElement;
}

function el<T extends HTMLElement>(id: string): T {
  return dlg().querySelector(`#${id}`) as T;
}

// ---------------------------------------------------------------------------
// TD-006 / DC-16 §4.1: per-peer misbehavior state in the Sync-Errors surface
// (extended badge/dialog, NOT a new screen). Level 0 peers add nothing —
// healthy peers stay silent (no noise).
// ---------------------------------------------------------------------------

/** Wire shape of one entry of the `peer_state` op result (sidecar). */
export interface PeerStateRow {
  device_id: string;
  level: number;
  recommend_unpair: boolean;
  window_invalid: number;
  window_total: number;
  window_ratio: number;
  dropped_while_throttled: number;
  paired: boolean;
  /** DC-28 §4.9: label computed by the sidecar (§4.7, P7 per list). */
  label: string;
  short_id: string;
  nickname: string | null;
  announced_name: string | null;
  paired_at: number | null;
  ladder_label: string;
  hard_block: {
    first_triggered_at: number;
    last_triggered_at: number;
    trigger_count: number;
  } | null;
  tally: { total_invalid: number; last_invalid_at: number } | null;
  /** DC-27 P6: our last session attempt with this peer was refused. */
  refused_us?: boolean;
  doesnt_accept?: boolean;
  /** Completion rule A2: how the last session with this device ended (null: none since start). */
  last_sync?: import("./sync_lines.ts").LastSyncRow | null;
}

/** One display row of the per-peer state section. */
export interface PeerStateView {
  device_id: string;
  display: string;
  /** DC-16 §3 ladder level 0-3 (+ hard-block flag rendered separately) */
  level: number;
  label: string;
  /** true when the peer must appear in the UI (Level 1+ or hard-blocked) */
  notable: boolean;
  /** human one-liner: level, window counts, drop counter, hard block */
  summary: string;
  /** L4 RECOMMENDATION only — never an executed state (DC-16 D7) */
  recommend_unpair: boolean;
}

/** Pure shaping (unit-testable without DOM). Verbatim numbers, no spin. */
export function shapePeerStates(rows: PeerStateRow[]): PeerStateView[] {
  return rows.map((r) => {
    const hardBlocked = r.hard_block !== null;
    const notable = r.level > 0 || hardBlocked;
    const parts: string[] = [];
    if (r.level > 0 || hardBlocked) {
      if (r.level > 0) parts.push(ladderPlain(r.level));
      parts.push(
        `${r.window_invalid} of ${r.window_total} recent changes couldn't be used` +
          ` (${Math.round(r.window_ratio * 100)}%)`,
      );
      if (r.dropped_while_throttled > 0) {
        parts.push(`${r.dropped_while_throttled} ignored while paused`);
      }
      if (hardBlocked && r.hard_block) {
        parts.push(
          `blocked since ${localDateTime(r.hard_block.first_triggered_at)}` +
            ` (triggered ${r.hard_block.trigger_count} time${r.hard_block.trigger_count === 1 ? "" : "s"})`,
        );
      }
    }
    return {
      device_id: r.device_id,
      display: r.label && r.label.length > 0 ? r.label : fallbackDeviceLabel(r.device_id),
      level: r.level,
      label: r.ladder_label,
      notable,
      summary: parts.join(" — "),
      recommend_unpair: r.recommend_unpair === true,
    };
  });
}

/** Render the per-peer state section (notable peers only; silence at L0). */
function renderPeerStates(): void {
  const box = el<HTMLDivElement>("peer-state-list");
  box.innerHTML = "";
  void (async () => {
    let rows: PeerStateRow[] = [];
    try {
      rows = (await syncOp<{ peers: PeerStateRow[] }>("peer_state")).peers;
    } catch {
      return; // shell unavailable: leave the section empty (honest degrade)
    }
    const views = shapePeerStates(rows).filter((v) => v.notable);
    if (views.length === 0) return; // DC-16 §4.1: Level 0 adds nothing
    const heading = document.createElement("h3");
    heading.textContent = "Devices sending unusable changes";
    box.appendChild(heading);
    for (const v of views) {
      const row = document.createElement("div");
      row.className = "sync-error-row peer-state-row";
      const name = document.createElement("strong");
      name.textContent = v.display;
      const state = document.createElement("div");
      state.className = "muted";
      state.textContent = v.summary;
      row.append(name, state);
      if (v.recommend_unpair) {
        const rec = document.createElement("div");
        rec.className = "muted";
        rec.textContent =
          "This device keeps sending changes that can't be used. Consider unpairing it (Paired devices → Unpair...). That stops only this device from syncing with it; to stop its changes completely, unpair it on every one of your devices. Nothing happens automatically.";
        // DC-27 §4.1: Level 4 links to the one Unpair button (Paired
        // Devices row); it opens that dialog and never unpairs by itself.
        const open = document.createElement("button");
        open.type = "button";
        open.textContent = "Open Paired Devices";
        open.addEventListener("click", () => {
          document.getElementById("btn-paired-devices")?.click();
        });
        row.append(rec, open);
      }
      box.appendChild(row);
    }
  })();
}

async function fetchQuarantine(): Promise<{
  rows: QuarantineRow[];
  total: number;
}> {
  return syncOp<{ rows: QuarantineRow[]; total: number }>("list_quarantine");
}

interface QuarantineStats {
  active: number;
  resolved: number;
  total: number;
}

/**
 * TD-005: badge counts ACTIVE quarantine rows only — resolved rows are
 * archived diagnostics, not pending problems. Falls back to the pre-TD-005
 * total (list_quarantine) when the stats op is unavailable.
 */
export async function fetchQuarantineStats(): Promise<QuarantineStats> {
  try {
    return await syncOp<QuarantineStats>("quarantine_stats");
  } catch {
    // Older sidecar without quarantine_stats: keep the badge working.
    const { total } = await fetchQuarantine();
    return { active: total, resolved: 0, total };
  }
}

/** Update the toolbar badge count (called on init + dialog close + syncs). */
function setBadgeCount(text: string): void {
  document.getElementById("sync-errors-count")!.textContent = text;
  // Streamlined toolbar: shown while something needs a look, while the count
  // is still loading ("…"), and when it can't be read ("?"); hidden at 0.
  // The menu drawer's "Sync errors…" entry always reaches the dialog.
  const btn = document.getElementById("btn-sync-errors");
  if (btn) btn.hidden = text === "0";
}

/**
 * Startup channel-readiness retry (TD-011): the main webview starts loading
 * while the Rust shell's `setup()` is still spawning/pinging the sidecar, so
 * the badge's first quarantine_stats call can hit "tide sidecar unavailable".
 * That is a TRANSIENT channel-not-ready state, not a data problem — so the
 * badge shows a loading ellipsis and retries on a short bounded backoff
 * until the first successful answer. The "?" is shown only when every
 * retry is exhausted (sidecar genuinely absent/dead), never during the
 * startup window. Bounded so a permanently broken install still reports.
 */
const BADGE_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000];
let badgeRetryTimer: ReturnType<typeof setTimeout> | undefined;

export async function refreshSyncErrorsBadge(attempt = 0): Promise<void> {
  const btn = document.getElementById("btn-sync-errors");
  if (!btn) return;
  let stats: QuarantineStats;
  try {
    stats = await fetchQuarantineStats();
  } catch (err) {
    console.warn(
      `[tide] quarantine stats unavailable (attempt ${attempt + 1}):`,
      err,
    );
    if (attempt < BADGE_RETRY_DELAYS_MS.length) {
      // Channel not ready yet (startup race): show "pending", retry.
      setBadgeCount("…");
      clearTimeout(badgeRetryTimer);
      badgeRetryTimer = setTimeout(
        () => void refreshSyncErrorsBadge(attempt + 1),
        BADGE_RETRY_DELAYS_MS[attempt],
      );
      return;
    }
    setBadgeCount("?");
    return;
  }
  clearTimeout(badgeRetryTimer);
  setBadgeCount(String(stats.active));
  btn.classList?.toggle("has-sync-errors", stats.active > 0);
  btn.title =
    stats.active > 0
      ? `${stats.active} item${stats.active === 1 ? "" : "s"} couldn't be synced — click to review`
      : "No sync problems";
}

function renderList(rows: QuarantineRow[]): void {
  void renderListAsync(rows);
}

/**
 * Owner-approved card redesign (2026-08-27): cards under an "Active (N)"
 * header, resolved rows collapsed below. Device labels come from
 * device_info (paired labels + our own id); on failure the label helper
 * degrades to "Device <short id>" (DC-28 §4.7).
 */
async function renderListAsync(rows: QuarantineRow[]): Promise<void> {
  const list = el<HTMLDivElement>("sync-errors-list");
  list.innerHTML = "";
  let paired: PairedDeviceEntry[] | null = null;
  let selfId: string | null = null;
  try {
    const info = await syncOp<{
      device_id: string;
      paired_peers: PairedDeviceEntry[];
    }>("device_info");
    paired = info.paired_peers;
    selfId = info.device_id;
  } catch {
    /* label degrade: "Device <short id>" instead of names */
  }
  const label = (id: string): string => resolveDeviceLabel(id, paired, selfId);
  if (rows.length === 0) {
    list.innerHTML =
      '<p class="muted">Nothing needs your attention. Sync is healthy.</p>';
    return;
  }
  const views = shapeQuarantineRows(rows);
  const active = views.filter((v) => !v.resolved);
  const resolved = views.filter((v) => v.resolved);
  if (active.length === 0 && resolved.length > 0) {
    list.innerHTML =
      '<p class="muted">Nothing needs your attention. Sync is healthy.</p>';
  } else {
    const heading = document.createElement("h3");
    heading.textContent = `Active (${active.length})`;
    list.appendChild(heading);
    for (const view of active) list.appendChild(renderErrorCard(view, label));
  }
  if (resolved.length > 0) {
    // TD-005: resolved rows collapse under an archive section — visible,
    // searchable history, but out of the way of live problems.
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.className = "muted";
    summary.textContent = `Resolved (${resolved.length})`;
    details.appendChild(summary);
    for (const view of resolved)
      details.appendChild(renderErrorCard(view, label));
    list.appendChild(details);
  }
}

/** Owner-approved card layout: human headline, context line, contained details. */
function renderErrorCard(
  view: SyncErrorView,
  label: (id: string) => string,
): HTMLDivElement {
  const card = document.createElement("div");
  card.className = "sync-error-card";

  // Headline: severity glyph + plain-language reason + relative timestamp.
  const head = document.createElement("div");
  head.className = "sync-error-head";
  const title = document.createElement("strong");
  title.className = "reason-human";
  title.textContent = isPermanentReason(view.reason)
    ? `✖ ${view.reason_human}`
    : `⚠ ${view.reason_human}`;
  const when = relativeTime(view.received_at_hlc);
  const time = document.createElement("span");
  time.className = "muted sync-error-time";
  time.textContent = when.rel;
  time.title = when.abs; // absolute local time on hover
  head.append(title, time);

  // Context line: sender device label + affected data (best effort).
  const ctx = document.createElement("div");
  ctx.className = "muted sync-error-context";
  const affected = affectedData(view.raw);
  // Owner note (smoke test): id + seq side-by-side read as one jumble —
  // stack them on their own line so they parse as separate facts.
  ctx.textContent = `From: ${label(view.sender)}` + (affected ? ` — “${affected}”` : "");
  // Record number and sequence are diagnosis aids: they live under
  // "Technical details" below, not in the card's readable lines.
  const metaIds = document.createElement("div");
  metaIds.className = "muted sync-error-ids";
  metaIds.textContent = `Record #${view.quarantine_id}` + (view.seq >= 0 ? ` · sequence ${view.seq}` : "");

  // Technical reason code + raw metadata demoted into a collapsed, contained
  // details block — must never widen the dialog (CSS containment in style.css).
  const details = document.createElement("details");
  details.className = "sync-error-details";
  const summary = document.createElement("summary");
  summary.textContent = "Technical details";
  const code = document.createElement("code");
  code.className = "muted";
  code.textContent = view.reason; // verbatim reason code — never hidden
  const pre = document.createElement("pre");
  pre.textContent = view.raw;
  details.append(summary, metaIds, code, pre);

  card.append(head, ctx, details);
  if (view.resolved) {
    // TD-005: show both the original quarantine reason (above) and how the
    // row was resolved. Archive only — no retry/discard actions.
    const res = document.createElement("div");
    res.className = "muted";
    res.textContent = `resolved: ${resolvedHint(view.resolved_reason, view.reason)}`;
    card.appendChild(res);
    return card;
  }

  // --- TD-005 remainder: per-item actions on ACTIVE rows only ------------
  const actions = document.createElement("div");
  actions.className = "sync-error-actions";
  let revertTimer: ReturnType<typeof setTimeout> | undefined;

  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Retry";
  retry.title = "Re-check this record now and apply it if it has become valid.";
  retry.addEventListener("click", () => {
    clearTimeout(revertTimer);
    retry.disabled = true;
    retry.textContent = "Retrying…";
    void (async () => {
      let note: string;
      try {
        const r = await syncOp<{ outcome: string }>("retry_quarantine", {
          quarantine_id: view.quarantine_id,
        });
        // DC-26 v2 (owner 2026-11-14, review O-2): an applied retry changed
        // local data; the calendar redraws once this dialog is closed.
        notifyRetryOutcome(r.outcome);
        note = retryNote(r.outcome, view.reason);
      } catch (err) {
        note = `Retry failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      const noteEl = document.createElement("span");
      noteEl.className = "muted";
      noteEl.textContent = note;
      actions.replaceChildren(noteEl);
      await refreshListAndBadge();
    })();
  });

  // Rows that only warn about an arrival (the stored copy is kept) are
  // dismissed; every other row is SKIPPED on this device: the change is never
  // applied here and the device keeps going without it.
  const isWarning = isWarningOnlyReason(view.reason);
  const discard = document.createElement("button");
  discard.type = "button";
  discard.textContent = isWarning ? "Dismiss this warning" : "Skip this change on this device";
  discard.title = isWarning
    ? "Hide this warning. The copy this device already holds is kept."
    : "Never apply this change on this device and carry on without it. Other devices are not affected, but this one will differ from them.";
  discard.addEventListener("click", () => {
    // DC-15 §3.5 two-step confirmation (destructive action), in-app:
    // state what happens, require an explicit second click, revert after a
    // timeout so the armed state never lingers.
    clearTimeout(revertTimer);
    const warn = document.createElement("span");
    warn.className = "delete-warning";
    warn.textContent = isWarning
      ? "This warning will be hidden. The copy this device already holds is kept."
      : "This device will skip this change for good. It will not be applied here, " +
        "so this device will differ from the others. The other devices are not told.";
    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.textContent = isWarning ? "Confirm dismiss?" : "Confirm skip?";
    confirmBtn.addEventListener("click", () => {
      clearTimeout(revertTimer);
      confirmBtn.disabled = true;
      void (async () => {
        let note: string;
        try {
          if (isWarning) {
            // Hides the warning only; it never skips a change.
            await syncOp("dismiss_quarantine_warning", { quarantine_id: view.quarantine_id });
          } else {
            await syncOp("delete_quarantine", {
              quarantine_id: view.quarantine_id,
              confirm: true, // explicit flag — the op refuses without it
            });
          }
          note = isWarning
            ? "Warning dismissed."
            : "Change skipped on this device. Later changes from the same device still sync.";
        } catch (err) {
          note = `${isWarning ? "Dismiss" : "Skip"} failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        const noteEl = document.createElement("span");
        noteEl.className = "muted";
        noteEl.textContent = note;
        actions.replaceChildren(noteEl);
        await refreshListAndBadge();
      })();
    });
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => {
      clearTimeout(revertTimer);
      actions.replaceChildren(...(isWarning ? [discard] : [retry, discard]));
    });
    actions.replaceChildren(warn, confirmBtn, cancelBtn);
    revertTimer = setTimeout(() => actions.replaceChildren(...(isWarning ? [discard] : [retry, discard])), 8000);
  });

  // A warning has nothing to re-check: it can only be dismissed.
  if (isWarning) actions.append(discard);
  else actions.append(retry, discard);
  card.appendChild(actions);
  return card;
}

/** Plain-language labels for resolved_reason codes (verbatim fallback). */
const RESOLVED_HINTS: Record<string, string> = {
  revalidated_on_restart: "applied after re-validation",
  retried_by_user: "applied after you clicked Retry",
  user_deleted: "skipped on this device by you (never applied here; this device now differs from the others)",
  dismissed_by_user: "dismissed by you (the copy this device held was kept)",
};

/**
 * Plain-language result of a Retry click. Only "applied"/"duplicate" mean
 * something was applied; a blocked row says what it is waiting for.
 */
export function retryNote(outcome: string, reasonCode: string): string {
  if (outcome === "applied" || outcome === "duplicate") return "Applied.";
  if (outcome === "buffered") return "Still blocked by an earlier missing record.";
  if (reasonCode === "waiting_on_change") return "Still waiting for the missing change.";
  if (reasonCode === "depends_on_quarantined_change") {
    return "Still blocked: a change it depends on is still set aside.";
  }
  return "Still invalid — it stays set aside here.";
}

/** Reason codes that only warn about an arrival (nothing was left unapplied). */
export function isWarningOnlyReason(code: string): boolean {
  return code === "duplicate_seq_different_content";
}

/**
 * Plain-language text for a resolved row. A user "delete" is a skip on this
 * device, except for warning-only rows, where it is just a dismissal.
 */
export function resolvedHint(resolvedReason: string | null, reasonCode: string): string {
  if (resolvedReason === "user_deleted" && isWarningOnlyReason(reasonCode)) {
    return RESOLVED_HINTS.dismissed_by_user!; // older rows: a warning dismissed before the dismiss action existed
  }
  return RESOLVED_HINTS[resolvedReason ?? ""] ?? resolvedReason ?? "unknown";
}

/** Re-render the dialog list + badge after a retry/delete action. */
async function refreshListAndBadge(): Promise<void> {
  try {
    renderList((await fetchQuarantine()).rows);
  } catch {
    /* leave the current list as-is */
  }
  await refreshSyncErrorsBadge();
}

export function initSyncErrors(): void {
  document
    .getElementById("btn-sync-errors")
    ?.addEventListener("click", () => {
      void (async () => {
        try {
          renderList((await fetchQuarantine()).rows);
        } catch (err) {
          console.warn("[tide] list_quarantine unavailable:", err);
          renderList([]);
        }
        // Badge FIX (2026-08-27): the badge only refreshed at app init and on
        // dialog close, so rows that appeared after init (seeding, incoming
        // sync while the app idles) left it stale — the smoke test saw badge
        // "0" over a dialog full of rows. Re-sync the badge every time the
        // surface is opened so it converges with the list the user sees.
        void refreshSyncErrorsBadge();
        renderPeerStates(); // TD-006 §4.1: per-peer ladder / hard-block state
        dlg().showModal();
      })();
    });
  document
    .getElementById("sync-errors-close")
    ?.addEventListener("click", () => {
      dlg().close();
      void refreshSyncErrorsBadge();
    });
  // Refresh the badge after any manual sync completes (devices/sync flows
  // dispatch this event; safe no-op when nothing dispatches it).
  document.addEventListener("tide:sync-done", () => {
    void refreshSyncErrorsBadge();
  });
  void refreshSyncErrorsBadge();
}
