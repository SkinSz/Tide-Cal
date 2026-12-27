// Merge-fix test 5 (finding 2, probe P6; lead ruling 2): a long note on a repeating appointment, one date made its own appointment,
// that appointment deleted, the rule set back, then the note shortened after the update. Every device ends with the same visible
// dates, also after a restart and on a fresh device (retries arrive one by one on it). GUARD: a date the user really cancelled
// stays cancelled in every one of these flows, also when the cancel came from a calendar file import. REAL devices.
// The convergence checks are soft (all of them are reported); the guard checks are hard.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  LONG, RID_2, RID_3, SHORT, T, buildDebugBundle, expectSameRows, expectSameVisible, mesh, pairDevices, q, removeDebugBundle, restart, save, sepEvents, start,
  syncWith, visible, ev, type RealSidecar,
} from "./helpers/mergefix_real.ts";

let bundle = "";
const live: RealSidecar[] = [];
beforeAll(() => { bundle = buildDebugBundle("mfxf2"); }, 300_000);
afterAll(() => removeDebugBundle("mfxf2"));
afterEach(async () => { for (const d of live.splice(0)) await d.stop(); });
const DEFAULT = { NOTES: 5000 };
const BIG = { NOTES: 100_000 };
const RULE_MO = "FREQ=WEEKLY;BYDAY=MO;COUNT=12";
const RULE_TU = "FREQ=WEEKLY;BYDAY=TU;COUNT=10";
const CANCELLED_CHIP = "2027-02-08T09:00";

const icsCancel = (uid: string): string => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//mergefix//EN",
  "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z", "DTSTART;TZID=Europe/Berlin:20270118T090000", "DTEND;TZID=Europe/Berlin:20270118T100000",
  "SUMMARY:base", `DESCRIPTION:${SHORT}`, `RRULE:${RULE_MO}`, "END:VEVENT",
  "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z", "RECURRENCE-ID;TZID=Europe/Berlin:20270208T090000", "DTSTART;TZID=Europe/Berlin:20270208T090000",
  "DTEND;TZID=Europe/Berlin:20270208T100000", "SUMMARY:base", "STATUS:CANCELLED", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

type Cancel = "none" | "by the user" | "by a calendar file import";
describe("5 P6 over real transport", () => {
  for (const delSynced of [false, true]) for (const cancel of ["none", "by the user", "by a calendar file import"] as Cancel[]) {
    test(`5 long note; own appointment deleted${delSynced ? " and synced" : ""}, rule set back, note shortened; a date cancelled: ${cancel}`, async () => {
      const A = await start("A", bundle, live, BIG), B = await start("B", bundle, live, BIG), C = await start("C", bundle, live, DEFAULT);
      await pairDevices(A, B); await pairDevices(C, A); await pairDevices(C, B);
      const e = await A.rpc("create_event", { input: ev("base", LONG, { recurrenceRule: RULE_MO }) });
      const sid = (await A.rpc("list_series"))[0].seriesId as string;
      await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_2, patch: { title: "DENTIST" } });
      if (cancel === "by the user") await A.rpc("update_occurrence", { series_id: sid, recurrence_id: RID_3, patch: { cancelled: true } });
      await A.rpc("update_series_rule", { series_id: sid, rule: RULE_TU }); // the date no longer fits: its own appointment
      await syncWith(B, A);
      const sep = sepEvents(A);
      expect(sep, "setup: the date became its own appointment on A").toHaveLength(1);
      await A.rpc("delete_event", { id: sep[0] });
      await A.rpc("update_series_rule", { series_id: sid, rule: RULE_MO });
      if (delSynced) await syncWith(B, A);
      await restart(A, DEFAULT); await restart(B, DEFAULT); // the update: the long note is no longer valid
      await save(A, e.id, { description: SHORT });
      await mesh([A, B, C], 3);
      if (cancel === "by a calendar file import") {
        const rep = (await A.rpc("import_ics", { ics_text: icsCancel(e.id) })).report;
        expect(rep.failed, "setup: the import applied").toEqual([]);
        await mesh([A, B, C], 3);
      }
      const hasCancel = cancel !== "none";
      const stage = async (label: string, ds: RealSidecar[]): Promise<void> => {
        const first = visible(ds[0]!);
        for (const d of ds.slice(1)) expect.soft(visible(d), `${label}: ${d.name} draws what ${ds[0]!.name} draws`).toEqual(first);
        for (const d of ds.slice(1)) expect.soft(sepEvents(d), `${label}: ${d.name} lists the same separate appointments`).toEqual(sepEvents(ds[0]!));
        expect.soft(first.filter((x) => x.startsWith("DENTIST")), `${label}: the changed date is drawn exactly once, on every device`).toHaveLength(1);
        for (const d of ds) {
          // GUARD (hard): a date the user cancelled is never drawn and its row stays cancelled
          if (hasCancel) {
            expect(visible(d).some((x) => x.endsWith(CANCELLED_CHIP)), `${label}: ${d.name} still hides the cancelled date`).toBe(false);
            expect(q<any>(d, "SELECT cancelled FROM occurrence_overrides WHERE recurrence_id = ?", RID_3).map((r) => r.cancelled), `${label}: ${d.name} cancelled row`).toEqual([1]);
          }
        }
      };
      await stage("after the sync", [A, B, C]);
      expectSameRows([A, B, C], "after the sync");
      for (const d of [A, B, C]) await restart(d, DEFAULT);
      await stage("after a restart", [A, B, C]);
      const D = await start("D", bundle, live, DEFAULT);
      await pairDevices(D, A); await pairDevices(D, B); await pairDevices(D, C);
      await syncWith(D, B); await syncWith(D, C); await syncWith(D, A); await mesh([A, B, C, D], 2);
      await stage("a fresh device joined", [A, B, C, D]);
      expectSameVisible([A, B, C, D], "fresh device");
      expect.soft(visible(A).filter((x) => x.startsWith("DENTIST")), "the date that was deleted as its own appointment shows again (lead ruling 2)").toEqual(["DENTIST|2027-02-01T09:00"]);
    }, T);
  }
});
