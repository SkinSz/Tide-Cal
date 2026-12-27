// Merge-fix test 6 (finding 3, probe P2): a device that once refused a long note (of ANOTHER appointment) deletes a separate
// appointment, or cancels its date, while another device edits it or makes it repeat. All three devices must ask the same question
// (DC-03 delete versus concurrent edit), the deleting device must show NO false "set aside" entry for the other device's change,
// and after Keep and after Delete all devices hold the same rows with no open question and no new "set aside" entry. REAL devices.
// Convergence checks are soft so that every difference is reported; setup checks are hard.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  LONG, RID_1, SHORT, T, buildDebugBundle, ev, expectSameRows, listConflicts, mesh, openKeys, pairDevices, q, quarantineRows, removeDebugBundle, restart, sepEvents,
  start, stateOf, syncWith, type RealSidecar,
} from "./helpers/mergefix_real.ts";

let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildDebugBundle("mfxf3"); }, 300_000);
afterAll(() => removeDebugBundle("mfxf3"));
afterEach(async () => { for (const d of live.splice(0)) await d.stop(); });
const DEFAULT = { NOTES: 5000 };
const RULE_MO = "FREQ=WEEKLY;BYDAY=MO;COUNT=6";
const RULE_TU = "FREQ=WEEKLY;BYDAY=TU;COUNT=6";

/** The rows a device holds, without the unrelated long-note appointment (only its holder A has that row, by design). */
const view = (d: RealSidecar) => { const v = stateOf(d); return { ...v, events: v.events.filter((e: any) => e.title !== "unrelated") }; };
/** Set-aside entries on `d` that wait for a missing appointment (the user reads them as "set aside too"). */
const dependents = (d: RealSidecar) => quarantineRows(d).filter((r) => !r.resolved && r.reason === "depends_on_quarantined_change").map((r) => `${r.raw?.entity_id}/${r.raw?.field_path}#${r.seq}`);

async function answerAll(d: RealSidecar, other: RealSidecar, answer: "keep" | "delete"): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const open = await listConflicts(d);
    if (open.length === 0) return;
    const c = open[0]!;
    if (answer === "keep") { await d.rpc("resolve_conflict", { conflict_id: c.conflict_id, option: { kind: "keep_mine" } }); continue; }
    const det = await d.rpc("conflict_detail", { conflict_id: c.conflict_id });
    const theirs = det.candidates.find((x: any) => x.device_id === other.deviceId);
    await d.rpc("resolve_conflict", { conflict_id: c.conflict_id, option: theirs ? { kind: "keep_theirs", change_id: theirs.change_id } : { kind: "keep_mine" } });
  }
}

describe("6 P2 over real transport", () => {
  for (const kind of ["make", "title"] as const) for (const how of ["delete", "cancel"] as const) for (const answer of ["keep", "delete"] as const) {
    test(`6 ${kind === "make" ? "A makes the separate appointment repeat" : "A edits the separate appointment's title"}; C ${how === "delete" ? "deletes it" : "cancels its date"}; answer: ${answer}`, async () => {
      const A = await start("A", bundle, live, { NOTES: 100_000 }), B = await start("B", bundle, live, DEFAULT), C = await start("C", bundle, live, DEFAULT);
      await pairDevices(A, B); await pairDevices(A, C); await pairDevices(B, C);
      await A.rpc("create_event", { input: ev("unrelated", LONG) }); // C and B refuse this long note
      await A.rpc("create_event", { input: ev("base", "ok", { recurrenceRule: RULE_MO }) });
      const sid = (await A.rpc("list_series")).find((s: any) => s.recurrenceRule === RULE_MO).seriesId as string;
      await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "DENTIST" } });
      await restart(A, DEFAULT);
      await mesh([A, B, C], 3);
      expect(quarantineRows(C).filter((r) => !r.resolved).length, "setup: C refused the long note of the other appointment").toBeGreaterThan(0);
      await A.rpc("update_series_rule", { series_id: sid, rule: RULE_TU }); // the date becomes its own appointment on A
      if (how === "delete") await mesh([A, B, C], 3); else await syncWith(B, A);
      const sep = sepEvents(A);
      expect(sep, "setup: A lists the date as its own appointment").toHaveLength(1);
      if (how === "delete") { expect(sepEvents(C), "setup: C lists it too").toEqual(sep); await C.rpc("delete_event", { id: sep[0] }); }
      else await C.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { cancelled: true } });
      if (kind === "make") await A.rpc("make_series", { event_id: sep[0], rule: "FREQ=DAILY;COUNT=3" });
      else { const cur = (await A.rpc("list_events", { from_ms: null, to_ms: null })).find((x: any) => x.id === sep[0]); await A.rpc("update_event", { id: sep[0], input: { title: "new", description: cur.description, startMs: cur.startMs, endMs: cur.endMs, allDay: cur.allDay } }); }
      await mesh([A, B, C], 3);
      // the question
      const keys = [A, B, C].map((d) => openKeys(d));
      expect(keys[0]!.length, "A shows a question").toBeGreaterThan(0);
      expect.soft(keys[1], "B asks the same question as A").toEqual(keys[0]);
      expect.soft(keys[2], "C (the deleting device) asks the same question as A").toEqual(keys[0]);
      expect.soft((await listConflicts(C)).length, "C shows the question in its list").toBeGreaterThan(0);
      expect.soft(dependents(C), "C lists no false 'set aside' entry for A's change").toEqual([]);
      expect.soft(dependents(B), "B lists no 'set aside' entry for A's change").toEqual([]);
      // the answer, given on A
      await answerAll(A, C, answer);
      await mesh([A, B, C], 3);
      for (const d of [A, B, C]) {
        expect.soft(openKeys(d), `after ${answer}: ${d.name} has no open question`).toEqual([]);
        expect.soft((await d.rpc("list_conflicts", {})).total_unresolved, `after ${answer}: ${d.name} shows none`).toBe(0);
        expect.soft(dependents(d), `after ${answer}: ${d.name} lists no 'set aside' entry for the separate appointment`).toEqual([]);
      }
      expect.soft(view(B), "after the answer: B holds what A holds").toEqual(view(A));
      expect.soft(view(C), "after the answer: C holds what A holds").toEqual(view(A));
      if (answer === "delete") for (const d of [A, B, C]) expect.soft(sepEvents(d), `after Delete: ${d.name} has no separate appointment`).toEqual([]);
      else for (const d of [A, B, C]) expect.soft(sepEvents(d), `after Keep: ${d.name} still has it`).toEqual(sep);
      for (const d of [A, B, C]) await restart(d, DEFAULT);
      expect.soft(view(B), "after a restart: B holds what A holds").toEqual(view(A));
      expect.soft(view(C), "after a restart: C holds what A holds").toEqual(view(A));
      void SHORT; void q; void expectSameRows;
    }, T);
  }
});
