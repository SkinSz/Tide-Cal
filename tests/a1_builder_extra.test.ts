// Batch A1 - tests written by the BUILDER (not the independent test author) for the seams the builder defined:
//   * the debug-only calendar op (design section 11) works in a debug bundle: arguments and field paths are
//     { calendar_id?, title?, color? } and field paths "title" / "color" of entity type "calendar";
//   * calendar title and colour conflicts through that op: ONE record per field, the bootstrap race is no conflict
//     ([A1-15]);
//   * plain-language labels: "Calendar colour" ([A1-37]);
//   * the one-time local notice ops (local_notices / local_notice_seen) used by the window (design 8.9).
// Real devices over real Noise TCP, like the rest of batch A1. A blind reviewer should judge these separately.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, buildSidecar, removeBuild, type RealSidecar } from "./real_sidecar.ts";
import { guardProcess, setTz } from "./helpers/stepb_helpers.ts";
import { TZ_REAL, q } from "./helpers/stepb_real.ts";
import {
  ORDERS, RID_1, RULE_BIWEEKLY, changesOf, makeTrio, openKeys, openRecords, seedSeries, sepIdOf, settleLine, sync, type Trio,
} from "./helpers/a1_real.ts";
import { classifyField, fieldLabel, inferEntityKind } from "../frontend/conflicts.ts";
import { separatedNoteText } from "../frontend/notices.ts";

guardProcess();
setTz(TZ_REAL);
const T = 600_000;
const live: RealSidecar[] = [];
const DEBUG_DIR = join(REPO_ROOT, "dist", "stepb", "a1-builder-extra");
let debugBundle = "";
let releaseBundle = "";
beforeAll(() => {
  rmSync(DEBUG_DIR, { recursive: true, force: true });
  debugBundle = join(DEBUG_DIR, "sidecar.mjs");
  const r = spawnSync("npm", ["run", "--silent", "sidecar:build", "--", "--debug-seams", `--outfile=${debugBundle}`], { cwd: REPO_ROOT, encoding: "utf8" });
  if (r.status !== 0 || !existsSync(debugBundle)) throw new Error(`debug build failed (exit ${r.status}): ${r.stdout}${r.stderr}`);
  releaseBundle = buildSidecar("a1x");
}, 360_000);
afterAll(() => { rmSync(DEBUG_DIR, { recursive: true, force: true }); removeBuild("a1x"); });
afterEach(async () => { for (const d of live.splice(0)) { try { await d.stop(); } catch { /* best effort */ } } });

const cal = (d: RealSidecar) => q<{ title: string; color: string | null }>(d, "SELECT title, color FROM calendars WHERE calendar_id = 'local'")[0]!;
const calChanges = (d: RealSidecar, field: string) => changesOf(d, "local", field).filter((c) => c.entity_type === "calendar");

describe("[A1-38] the debug calendar op in a debug bundle", () => {
  test("title and colour are written through the normal change path: row and change record, entity type calendar, fields title and color", async () => {
    const t = await makeTrio(debugBundle, live, "x38");
    const before = calChanges(t.a, "title").length;
    const res = await t.a.rpc("debug_set_calendar", { title: "Work", color: "#ff0000" });
    expect(res.written).toEqual(["title", "color"]);
    expect(cal(t.a)).toEqual({ title: "Work", color: "#ff0000" });
    expect(calChanges(t.a, "title")).toHaveLength(before + 1);
    const c = calChanges(t.a, "color").pop()!;
    expect([c.entity_type, c.operation, c.payloadObj]).toEqual(["calendar", "set", { value: "#ff0000" }]);
    await t.a.rpc("debug_set_calendar", { color: null });
    expect(cal(t.a).color).toBeNull();
  }, T);

  test("bad arguments are refused and nothing is written", async () => {
    const t = await makeTrio(debugBundle, live, "x38b");
    const n = q<any>(t.a, "SELECT COUNT(*) n FROM changes")[0].n;
    await expect(t.a.rpc("debug_set_calendar", {})).rejects.toThrow(/title and\/or color/);
    await expect(t.a.rpc("debug_set_calendar", { title: "" })).rejects.toThrow(/title/);
    await expect(t.a.rpc("debug_set_calendar", { color: 7 })).rejects.toThrow(/color/);
    await expect(t.a.rpc("debug_set_calendar", { calendar_id: "", title: "x" })).rejects.toThrow(/calendar_id/);
    expect(q<any>(t.a, "SELECT COUNT(*) n FROM changes")[0].n).toBe(n);
  }, T);

  test("the release bundle used by the other tests does not know the op", async () => {
    const t = await makeTrio(releaseBundle, live, "x38c");
    await expect(t.a.rpc("debug_set_calendar", { title: "Nope" })).rejects.toThrow(/unknown op/);
  }, T);
});

describe("[A1-15] calendar title and colour on two devices", () => {
  test("the bootstrap race (every new device names its calendar 'My Calendar') is no conflict, on three devices in a line", async () => {
    const t = await makeTrio(debugBundle, live, "x15a");
    await settleLine(t);
    for (const d of t.all) {
      expect(openKeys(d), d.name).toEqual([]);
      expect(cal(d).title, d.name).toBe("My Calendar");
    }
  }, T);

  test.each(ORDERS.slice(0, 3))("different titles and different colours make ONE record per field on every device; each device keeps its own value ($name)", async ({ steps }) => {
    const t: Trio = await makeTrio(debugBundle, live, "x15b");
    await settleLine(t);
    await t.a.rpc("debug_set_calendar", { title: "Home", color: "#00ff00" });
    await t.b.rpc("debug_set_calendar", { title: "Work", color: "#0000ff" });
    for (const [x, y] of steps) await sync(t, x, y);
    await settleLine(t);
    const part = (d: RealSidecar, field: string) => changesOf(d, "local", field).filter((c) => c.device_id === d.deviceId).pop()!.change_id;
    const want = (field: string) => `local|${field}|${[part(t.a, field), part(t.b, field)].sort().join(",")}`;
    for (const d of t.all) expect(openKeys(d), d.name).toEqual([want("color"), want("title")].sort());
    expect(cal(t.a)).toEqual({ title: "Home", color: "#00ff00" });
    expect(cal(t.b)).toEqual({ title: "Work", color: "#0000ff" });
  }, T);

  test("the same title on two devices is no conflict; keeping my colour closes that record everywhere and the rows end equal", async () => {
    const t = await makeTrio(debugBundle, live, "x15c");
    await settleLine(t);
    await t.a.rpc("debug_set_calendar", { title: "Shared" });
    await t.b.rpc("debug_set_calendar", { title: "Shared", color: "#111111" });
    await t.a.rpc("debug_set_calendar", { color: "#222222" });
    await settleLine(t);
    const recs = openRecords(t.c);
    expect(recs.map((r) => r.field_path), "only the colour is in conflict").toEqual(["color"]);
    const list = (await t.a.rpc("list_conflicts", {})).conflicts;
    await t.a.rpc("resolve_conflict", { conflict_id: list[0].conflict_id, option: { kind: "keep_mine" } });
    await settleLine(t);
    for (const d of t.all) {
      expect(openKeys(d), d.name).toEqual([]);
      expect(cal(d), d.name).toEqual({ title: "Shared", color: "#222222" });
    }
  }, T);
});

describe("[A1-37] plain language", () => {
  test("a calendar colour conflict reads 'Calendar colour' and is recognised as a calendar field", () => {
    const kind = inferEntityKind("color", "local", "My Calendar", new Set(["evt-1"]));
    expect(kind).toBe("calendar");
    const fk = classifyField("color", kind);
    expect(fk.kind).toBe("calendar_colour");
    const label = fieldLabel(fk, { dateFormat: "dmy", timeFormat: "24h" } as never);
    expect(label).toBe("Calendar colour");
    expect(label).not.toMatch(/\b(identity|sequence|clock|participant|hash|orphan|override|tombstone)\b/i);
  });
  test("the note about a date that became its own appointment is one plain line (one date, several dates)", () => {
    expect(separatedNoteText(1)).toBe("1 date you changed separately is now its own appointment.");
    expect(separatedNoteText(3)).toBe("3 dates you changed separately are now their own appointments.");
    for (const n of [1, 3]) expect(separatedNoteText(n)).not.toMatch(/\b(identity|sequence|clock|participant|hash|orphan|override|tombstone)\b/i);
  });
});

describe("one-time local notices (design 8.9)", () => {
  test("a device that merges a separated date gets ONE unseen notice; reading it shows it, marking it seen hides it; the saving device has none", async () => {
    const t = await makeTrio(releaseBundle, live, "xn");
    const { sid } = await seedSeries(t);
    await t.a.rpc("update_series_rule", { series_id: sid, rule: RULE_BIWEEKLY });
    await t.b.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_1, patch: { title: "Dentist" } });
    await settleLine(t);
    const sep = sepIdOf(sid, RID_1);
    for (const d of t.all) {
      const n = (await d.rpc("local_notices", {})).notices as Array<{ notice_id: string; kind: string }>;
      expect(n.map((x) => [x.notice_id, x.kind]), d.name).toEqual([[sep, "separate_appointment"]]);
    }
    await t.c.rpc("local_notice_seen", { notice_id: sep });
    expect((await t.c.rpc("local_notices", {})).notices, "seen once, not shown again").toEqual([]);
    expect((await t.a.rpc("local_notices", {})).notices, "marking one device's notice does not touch another's").toHaveLength(1);
    await expect(t.c.rpc("local_notice_seen", {})).rejects.toThrow(/notice_id/);
  }, T);
});
