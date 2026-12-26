// Tide DC-23 §8: import surface. User-invoked burger-menu action only.
// Flow: OS open dialog (approved plugin) -> read file via the shell command
// (the shell reads the file, sidecar stays fs-free) -> ImportReport shown.
import { open, message } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { reportOutcome } from "./phone_io.ts";

interface ImportReport {
  created: string[];
  updated: string[];
  unchanged: string[];
  skipped: Array<{ uid: string; reason: string; title?: string }>;
  failed: Array<{ uid: string; reason: string; title?: string }>;
  notices: string[];
  reminders: number;
  losses: Array<{ kind: string; count: number; titles: string[] }>;
}

/** DC-23 A.9.2: what could not be taken over, in plain words. */
const LOSS_TEXT: Record<string, string> = {
  reminder: "Reminders that could not be taken over",
  repeat: "These no longer repeat (Tide cannot show such a repeat, so they are single appointments)",
  "removed-date": "Removed dates that could not be matched",
  timezone: "Time zones Tide does not know (times are read as UTC)",
  "hour-off": "Repeating appointments from another time zone, where some dates fall an hour off because the clocks change on different days",
  "changed-date": "Changed dates with details Tide cannot keep (own notes or place, whole-day or timed switched)",
  categories: "Categories (not imported)",
  "repeat-kept": "Appointments whose repeat in the file Tide could not take over (the repeat in Tide stays)",
  "kept-date": "Changed dates that no longer fit their repeat; each is now an appointment of its own, check for a double",
  "extra-date": "Extra single dates (not imported)",
  "first-date": "Repeats whose first date is not one of their own dates (Tide does not show that first date)",
  damaged: "The file is damaged: an appointment or time zone block is not closed",
  place: "Places left out because the notes would be too long",
  attendees: "Invited people (not imported)",
  attachments: "Attachments (not imported)",
  links: "Links (not imported)",
  other: "Other details that could not be taken over",
};

const MAX_TITLES = 5; // per kind, then "and N more"
const MAX_FAILED = 20;
const MAX_TEXT = 80; // A.9.6

/** A text from the file on one line, cut at 80 characters. */
function oneLine(t: string): string {
  const x = t.replace(/\s+/g, " ").trim();
  return x.length > MAX_TEXT ? `${x.slice(0, MAX_TEXT - 1)}…` : x;
}

/** A failure reason for people: no ids, no function names. */
function plainReason(reason: string): string {
  return reason
    .replace(/^[a-z_]+: /i, "")
    .replace(/\b(?:evt|ser|rem|d)-[0-9a-z-]{6,}/gi, "this appointment")
    .trim();
}

/** The window text of a report: counts, then losses by kind with titles. No ids, no internal words. */
export function importSummary(r: ImportReport): string {
  const deleted = r.skipped.filter((s) => s.reason.startsWith("deleted earlier")).length;
  const lines = [
    `New: ${r.created.length}`,
    `Updated: ${r.updated.length}`,
    `Unchanged: ${r.unchanged.length}`,
    `Deleted earlier, left out: ${deleted}`,
    `Failed: ${r.failed.length}`,
    `Reminders taken over: ${r.reminders}`,
  ];
  const other = r.skipped.length - deleted;
  if (other > 0) {
    lines.push(`Left out for other reasons: ${other}`);
    for (const x of r.skipped.filter((q) => !q.reason.startsWith("deleted earlier")).slice(0, MAX_FAILED)) lines.push(`  ${x.title ? `${oneLine(x.title)}: ` : ""}${x.reason}`);
    if (other > MAX_FAILED) lines.push(`  and ${other - MAX_FAILED} more`);
  }
  for (const l of r.losses) {
    lines.push("", `${LOSS_TEXT[l.kind] ?? LOSS_TEXT.other}: ${l.count}`);
    const shown = l.titles.slice(0, MAX_TITLES).map(oneLine);
    if (shown.length > 0) lines.push(shown.map((t) => `  ${t}`).join("\n"));
    if (l.count > shown.length && shown.length > 0) lines.push(`  and ${l.count - shown.length} more`);
  }
  if (r.failed.length > 0) {
    lines.push("", "Could not be saved:");
    for (const f of r.failed.slice(0, MAX_FAILED)) lines.push(`  ${f.title ? `${oneLine(f.title)}: ` : ""}${oneLine(plainReason(f.reason))}`);
    if (r.failed.length > MAX_FAILED) lines.push(`  and ${r.failed.length - MAX_FAILED} more`);
  }
  return lines.join("\n");
}

/**
 * A file another app handed to Tide (DC-29 4.16b). The address is a content:// address; reading it needs the
 * Android file plumbing of the file-sharing work (WP 9), which the shell does not offer yet. Until then the answer
 * is one plain sentence, and nothing is read or imported.
 */
export async function importFromUri(_uri: string): Promise<string> {
  throw new Error("Adding a calendar file from another app is not available in this version yet.");
}

let inFlight = false;

export async function importCalendar(): Promise<void> {
  if (inFlight) return; // debounce double-clicks
  inFlight = true;
  try {
    const source = await open({
      title: "Import calendar (.ics)",
      multiple: false,
      directory: false,
      filters: [{ name: "iCalendar", extensions: ["ics"] }],
    });
    if (!source || typeof source !== "string") return; // cancelled
    const res = await invoke<{ report: ImportReport }>("import_ics", { source_path: source });
    const r = res.report;
    await reportOutcome("Import complete", importSummary(r), false, () =>
      message(importSummary(r), {
        title: "Import complete",
        kind: r.failed.length > 0 ? "warning" : "info",
      }),
    );
    // The calendar store refreshes on its own change events (sidecar push);
    // imported edits are normal local changes, so no special reload here.
  } catch (e) {
    await reportOutcome("Import failed", `Import failed: ${String(e)}`, true, () =>
      message(`Import failed: ${String(e)}`, {
        title: "Import failed",
        kind: "error",
      }),
    );
  } finally {
    inFlight = false;
  }
}
