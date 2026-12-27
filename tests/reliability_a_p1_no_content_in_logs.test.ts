// Step A, P1 (DC-13 amendment A.3): the background service never writes calendar content to its
// error output. REAL processes only: two real `dist/<tag>/sidecar.mjs` backends run by node, real
// Noise TCP between them, real SQLite. Unique marker words sit in title, description and location
// and travel through every logging path: create, edit, delete, sync (including a conflict), a
// quarantined change, a reminder (delivery fails: no notification service on PATH), an import, and
// failure paths of each. After all of it, no marker may appear anywhere in stderr.
//
// Safety: PATH points at an empty directory so no real desktop notification can ever be shown, and
// TIDE_NOTIFY_FILE (seam, see SEAMS.md) redirects deliveries to a file once implemented.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RealSidecar, buildSidecar, removeBuild, pairDevices, syncWith,
} from "./real_sidecar.ts";

const TAG = "reliability-a-p1";
const M = {
  title: "MKRTITLEzq81",
  description: "MKRDESCzq82",
  location: "MKRLOCzq83",
  edited: "MKREDITzq84",
  mine: "MKRMINEzq85",
  theirs: "MKRTHEIRSzq86",
  doomed: "MKRDOOMEDzq87",
  ics: "MKRICSzq88",
  tamper: "MKRTAMPERzq89",
  bad: "MKRBADzq90",
  remind: "MKRREMINDzq91",
};
const ALL_MARKERS = Object.values(M);

let bundle: string;
let scratch: string;
let a: RealSidecar;
let b: RealSidecar;
// Non-JSON stdout lines: the shell forwards these to the app log too (console.log in the backend).
const stdoutText: string[] = [];
function captureStdout(s: RealSidecar): void {
  const orig = s.start.bind(s);
  s.start = () => {
    orig();
    let buf = "";
    s.proc.stdout!.on("data", (c: string) => {
      buf += c;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try { JSON.parse(line); } catch { stdoutText.push(line); }
      }
    });
  };
}

const HOUR = 3_600_000;
const FAR = Date.UTC(2031, 5, 1, 9, 0, 0);

function baseEnv(): NodeJS.ProcessEnv {
  return {
    PATH: join(scratch, "empty-path"), // no notify-send / gdbus / dbus-send: delivery cannot show anything
    TIDE_NOTIFY_FILE: join(scratch, "notifications.log"), // seam: redirect deliveries to a file
  };
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "tide-relA-p1-"));
  mkdirSync(join(scratch, "empty-path"));
  bundle = buildSidecar(TAG);
  a = new RealSidecar("p1a", bundle, 0, baseEnv());
  b = new RealSidecar("p1b", bundle, 0, baseEnv());
  captureStdout(a);
  captureStdout(b);
  a.start();
  b.start();
  await a.ready();
  await b.ready();
}, 180_000);

afterAll(async () => {
  await a?.stop();
  await b?.stop();
  removeBuild(TAG);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function stopKeepData(s: RealSidecar): Promise<void> {
  s.proc.stdin!.end();
  await Promise.race([s.exited, new Promise((r) => setTimeout(r, 5000))]);
  if (s.proc.exitCode === null) {
    s.proc.kill("SIGKILL"); // by handle
    await s.exited;
  }
}
async function startAgain(s: RealSidecar): Promise<void> {
  s.start();
  await s.ready();
}

describe("P1: no calendar content in the backend's error output (real processes)", () => {
  test("P1: markers in title, description and location never reach stderr through any logging path", async () => {
    // --- pair and create (content on both devices)
    await pairDevices(a, b);
    const created = await a.rpc("create_event", {
      input: {
        title: M.title, description: M.description,
        startMs: FAR, endMs: FAR + HOUR, allDay: false,
      },
    });
    const eid: string = created.id;
    const doomed = await a.rpc("create_event", {
      input: { title: M.doomed, description: M.description, startMs: FAR + 24 * HOUR, endMs: FAR + 25 * HOUR, allDay: false },
    });
    await syncWith(a, b);
    await syncWith(b, a);

    // --- edit + delete (local and replicated)
    await a.rpc("update_event", {
      id: eid,
      input: { title: M.edited, description: M.description, startMs: FAR, endMs: FAR + HOUR, allDay: false },
    });
    await a.rpc("delete_event", { id: doomed.id });
    await syncWith(a, b);
    await syncWith(b, a);

    // --- conflict: both devices edit the same event before they see each other's edit
    await a.rpc("update_event", {
      id: eid,
      input: { title: M.mine, description: M.description, startMs: FAR, endMs: FAR + HOUR, allDay: false },
    });
    await b.rpc("update_event", {
      id: eid,
      input: { title: M.theirs, description: M.description, startMs: FAR + HOUR, endMs: FAR + 2 * HOUR, allDay: false },
    });
    await syncWith(a, b);
    await syncWith(b, a);
    const nConflicts = (await a.rpc("list_conflicts", {})).total_unresolved + (await b.rpc("list_conflicts", {})).total_unresolved;
    expect(nConflicts, "precondition: the conflict path really ran").toBeGreaterThan(0);

    // --- failure paths: rejected input that carries markers, an invalid import, an unreachable peer
    // (events have no location field in input: a location marker is rejected as an unknown field)
    await expect(a.rpc("create_event", { input: { title: M.bad, description: M.description, location: M.location, startMs: FAR, endMs: FAR + HOUR, allDay: false } })).rejects.toThrow();
    await expect(
      a.rpc("create_event", { input: { title: M.bad, description: M.description, startMs: "x", endMs: 1, allDay: false } }),
    ).rejects.toThrow();
    await expect(a.rpc("update_event", { id: "evt-nonexistent", input: { title: M.bad, description: M.description, startMs: FAR, endMs: FAR + HOUR, allDay: false } })).rejects.toThrow();
    await expect(a.rpc("import_ics", { ics_text: `BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:${M.bad}\nDESCRIPTION:${M.description}\nLOCATION:${M.location}\nDTSTART:garbage\nEND:VEVENT\n` })).resolves.toBeDefined();

    // --- import (valid)
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t//EN", "BEGIN:VEVENT", "UID:p1-import-1@test",
      "DTSTAMP:20270101T000000Z", "DTSTART:20310701T090000Z", "DTEND:20310701T100000Z",
      `SUMMARY:${M.ics}`, `DESCRIPTION:${M.ics}${M.description}`, `LOCATION:${M.location}`, "END:VEVENT", "END:VCALENDAR", "",
    ].join("\r\n");
    await a.rpc("import_ics", { ics_text: ics });
    await a.rpc("import_ics", { ics_text: ics }); // second run: duplicate path

    // --- quarantine: B's stored change is tampered with while B is down (marker inside an
    // empty field path), then B serves it and A refuses it.
    const quarantineEvent = await b.rpc("create_event", {
      input: { title: M.tamper, description: M.description, startMs: FAR + 48 * HOUR, endMs: FAR + 49 * HOUR, allDay: false },
    });
    await stopKeepData(b);
    {
      const db = new Database(join(b.dir, "tide.db"));
      const rows = db.prepare("SELECT change_id, payload FROM changes WHERE entity_id = ? ").all(quarantineEvent.id) as Array<{ change_id: string; payload: string }>;
      expect(rows.length, "precondition: a title change exists to tamper with").toBeGreaterThan(0);
      for (const r of rows) {
        // An empty field path keeps the record, with its content, on the wire but fails validation.
        db.prepare("UPDATE changes SET field_path = '' WHERE change_id = ?").run(r.change_id);
      }
      db.close();
    }
    await startAgain(b);
    await syncWith(a, b).catch(() => undefined); // may report an error: that is a path under test
    const quarantined = await a.rpc("list_quarantine", {});
    expect(quarantined.total, "precondition: a change really was quarantined").toBeGreaterThan(0);

    // --- unreachable peer (sync error path)
    await stopKeepData(b);
    await expect(syncWith(a, b, { timeoutMs: 20_000 })).rejects.toThrow();

    // --- reminder: known BEFORE its moment, the service is down over the moment, restarts while the appointment
    // still runs -> delivered as MISSED (Step B C.6/C.13: a reminder first seen after its moment would stay silent,
    // so it must be created before the moment).
    // Deterministic: no waiting on the real clock. The reminder is set 9 minutes before its moment; the service then
    // restarts with its own clock (TIDE_TEST_CLOCK_OFFSET_MS, SEAMS S-4) 20 minutes ahead: the moment lies before the
    // service start (down over it) and the appointment (1 hour, starting in 10 minutes) is still running.
    const remindStart = Date.now() + 10 * 60_000;
    const r = await a.rpc("create_event", {
      input: { title: M.remind, description: M.description, startMs: remindStart, endMs: remindStart + HOUR, allDay: false },
    });
    await a.rpc("set_reminder", { event_id: r.id, minutes_before: 1, enabled: true });
    await stopKeepData(a);
    a.extraEnv.TIDE_TEST_CLOCK_OFFSET_MS = String(20 * 60_000);
    const reminderMark = a.stderr.length;
    await startAgain(a);
    // the initial reminder check runs at start; wait for its dispatch line
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !a.stderr.slice(reminderMark).some((l) => l.includes("reminder delivered: key=")) && !stdoutText.some((l) => l.includes("reminder dispatch"))) {
      await new Promise((res) => setTimeout(res, 200));
    }
    await new Promise((res) => setTimeout(res, 1500));
    expect(a.stderr.slice(reminderMark).some((l) => l.includes("reminder delivered: key=")), "precondition: the reminder path really ran (delivered via the TIDE_NOTIFY_FILE seam)").toBe(true);
    // the notify file is the delivery channel (not a log): content there is expected, so it is NOT part of the leak checks
    const notifyPath = join(scratch, "notifications.log");
    expect(existsSync(notifyPath) && readFileSync(notifyPath, "utf8").trim().length > 0, "precondition: the seam wrote a line to the notify file").toBe(true);

    expect(stdoutText.some((l) => l.includes("reminder dispatch")) || a.stderr.some((l) => l.includes("reminder dispatch")), "precondition: the reminder dispatch line appeared (on stderr or stdout)").toBe(true);
    const everythingOut = stdoutText.join("\n");
    const leakedOut = ALL_MARKERS.filter((m) => everythingOut.includes(m));
    expect(leakedOut, `markers found in non-JSON stdout lines: ${leakedOut.join(", ")}`).toEqual([]);
    // Every line either backend wrote to its error output, across all phases (the buffers are never cleared).
    const everything = [...a.stderr, ...b.stderr].join("\n");
    const leaked = ALL_MARKERS.filter((m) => everything.includes(m));
    expect(leaked, `markers found in backend error output: ${leaked.join(", ")}`).toEqual([]);
  }, 240_000);
});

