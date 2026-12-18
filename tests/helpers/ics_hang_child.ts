// Child process for the hostile-input tests (DC-23 M13): runs ONE job and prints a JSON line. The parent kills it after a
// timeout, so a hang FAILS the test instead of blocking the test run. Not a test file.
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCore } from "../../src/persistence/bridges/event_core.ts";
import { makeDispatcher } from "../../src/persistence/bridges/sidecar_server.ts";
import { expandOccurrences } from "../../src/domain/recurrence_conflicts.ts";
import { expandSeriesEvents } from "../../frontend/calendar.ts";

const job = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { kind: string; icsPath?: string; noChips?: boolean; rule?: string; startMs?: number };
const dir = mkdtempSync(join(tmpdir(), "tide-child-"));
const core = new EventCore(join(dir, "tide.db"), "d-" + "c".repeat(64));
const out: Record<string, unknown> = { kind: job.kind };
const t0 = Date.now();
try {
  if (job.kind === "import") {
    const r = (makeDispatcher(core)("import_ics", { ics_text: readFileSync(job.icsPath!, "utf8") }) as { report: any }).report;
    out.created = r.created.length; out.failed = r.failed.length; out.failedReasons = r.failed.map((f: any) => f.reason);
    out.series = core.listSeries().length; out.events = core.listEvents().length; out.lossKinds = (r.losses ?? []).map((l: any) => l.kind);
    // the calendar expansion of whatever was stored, over ten years
    if (!job.noChips) {
      const evs = core.listEvents({ fromMs: new Date(2027, 0, 1).getTime(), toMs: new Date(2037, 0, 1).getTime() });
      out.chips = expandSeriesEvents(evs, core.listSeries(), new Date(2027, 0, 1), new Date(2037, 0, 1)).length;
    }
  } else if (job.kind === "expand") {
    // the expansion itself, for a stored rule: directly and through the calendar
    out.direct = expandOccurrences({ series_id: "s", base_start_wall: "2027-06-15T09:00", tz_id: "local", recurrence_rule: job.rule! }, "20270101T000000", "20371231T235959").length;
    let created = false;
    try {
      core.createEvent({ title: "Big interval", description: "", startMs: job.startMs!, endMs: job.startMs! + 1_800_000, allDay: false, recurrenceRule: job.rule });
      created = core.listSeries().length === 1;
    } catch { /* a rule Tide does not accept is refused: fine */ }
    out.created = created;
    const evs = core.listEvents({ fromMs: new Date(2027, 0, 1).getTime(), toMs: new Date(2037, 0, 1).getTime() });
    out.chips = expandSeriesEvents(evs, core.listSeries(), new Date(2027, 0, 1), new Date(2037, 0, 1)).length;
  } else throw new Error(`unknown job ${job.kind}`);
  out.ms = Date.now() - t0;
  process.stdout.write(JSON.stringify(out) + "\n");
} finally {
  try { core.db.close(); } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true });
}
