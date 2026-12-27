// Merge-fix check r6, finding 2 (DC-12 TR-10): real Noise TCP. A separate appointment of a separate appointment goes when its base is not listed.
import { afterAll, beforeAll, expect, test } from "vitest";
import { LONG, SHORT, T, buildDebugBundle, ev, mesh, pairDevices, removeDebugBundle, restart, save, sepEvents, start, HOUR, type RealSidecar } from "./helpers/mergefix_real.ts";
let b = ""; beforeAll(() => { b = buildDebugBundle("r6fixnest"); }, 300_000); afterAll(() => removeDebugBundle("r6fixnest"));
for (const seen of [false, true]) test(`nested separate appointment, time change ${seen ? "saw" : "concurrent with"} the own repeat`, async () => {
  const live: RealSidecar[] = []; const D = { NOTES: 5000 }, BIG = { NOTES: 100_000 };
  try {
    const A = await start("A", b, live, BIG), B = await start("B", b, live, BIG), C = await start("C", b, live, D);
    await pairDevices(A, B); await pairDevices(C, A); await pairDevices(C, B);
    const e = await A.rpc("create_event", { input: ev("base", LONG, { recurrenceRule: "FREQ=WEEKLY;BYDAY=MO;COUNT=12" }) });
    const sid = (await A.rpc("list_series"))[0].seriesId;
    await A.rpc("update_occurrence", { series_id: sid, recurrence_id: "20270201T090000", patch: { title: "S1" } });
    await A.rpc("update_series_rule", { series_id: sid, rule: "FREQ=WEEKLY;BYDAY=TU;COUNT=10" }); await mesh([A, B], 2);
    const s1 = sepEvents(A)[0]!; const ch = (await A.rpc("make_series", { event_id: s1, rule: "FREQ=WEEKLY;BYDAY=MO;COUNT=6" })).seriesId;
    await A.rpc("update_occurrence", { series_id: ch, recurrence_id: "20270208T090000", patch: { start_wall: "2027-02-09T15:00", end_wall: "2027-02-09T16:00" } });
    if (seen) await mesh([A, B], 2);
    const s = (await B.rpc("list_events", { from_ms: null, to_ms: null })).find((x: any) => x.id === s1);
    await save(B, s1, { startMs: s.startMs + HOUR, endMs: s.endMs + HOUR, description: "ok" }); await mesh([A, B], 3);
    expect(sepEvents(A), "setup").toHaveLength(2);
    await restart(A, D); await restart(B, D); await mesh([A, B, C], 3);
    for (const d of [A, B, C]) expect.soft(sepEvents(d), `${d.name}: none before the repair`).toEqual([]);
    await save(A, e.id, { description: SHORT }); await mesh([A, B, C], 3);
    for (const d of [B, C]) expect.soft(sepEvents(d), d.name).toEqual(sepEvents(A));
  } finally { for (const d of live) await d.stop(); }
}, T);
