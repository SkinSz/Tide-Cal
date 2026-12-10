// A2 (design r3 section 1.5 "same laptop starting fresh?", test plan 13 and the real-instance part of 14), on REAL
// instances over real Noise TCP and real SQLite (tests/real_sidecar.ts). The supervisor's part of Start fresh is
// played by the test (wait for the exit, start again on the same folder), and so is the shell's part of the device
// name: the backend holds its own name in memory only (DC-28 P9), so the test pushes `set_device_name` at every start,
// BEFORE pairing, exactly as the shell does. Pairing announces that saved name (DC-28 P3).
//
// Batch C (owner 2026-12-10): a retired removal is an ordinary local unpair of the old id; no record, no cutoff,
// no clamp. Test 13b and the cutoff combining rule are gone with the cutoff (design C r2 section 5, R5).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import {
  mk, writeEvents, ownMax, changeIds, eventCount, tryBoth, tryDial, sleep, dropFolders, readyNamed, readyAllNamed, startAgain, stopKeep, q,
} from "./helpers/a2_real.ts";

const TAG = "a2same";
let bundle = "";
const all: RealSidecar[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
  dropFolders([]);
});
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 300_000;

interface Question { old_device_id: string; new_device_id: string; name: string }
const questions = async (d: RealSidecar): Promise<Question[]> => (await d.rpc("list_same_device_questions", {})).questions;
const errOf = async (p: Promise<unknown>): Promise<string> => { try { await p; return ""; } catch (e) { return e instanceof Error ? e.message : String(e); } };
const peerStatus = (d: RealSidecar, id: string): string | undefined => q<{ status: string }>(d, "SELECT status FROM peers WHERE device_id = ?", id)[0]?.status;
const noRecordTables = (d: RealSidecar): boolean => q(d, "SELECT name FROM sqlite_master WHERE name IN ('revocation_records', 'revocation_acks')").length === 0;

/** The shell restarts the process; it then pushes the saved name again. */
async function restartNamed(d: RealSidecar, name: string): Promise<void> {
  await stopKeep(d);
  await startAgain(d);
  await d.rpc("set_device_name", { name });
}
/** "Start fresh" (request, supervisor restart, shell pushes the saved name, which Start fresh keeps). Returns the old id. */
async function startFresh(d: RealSidecar, name: string): Promise<string> {
  const oldId = d.deviceId;
  await d.rpc("start_fresh", { confirmed: true }, 120_000);
  await d.exited;
  await startAgain(d);
  await d.rpc("set_device_name", { name });
  expect(d.deviceId, "a new identity").not.toBe(oldId);
  // paired_at has whole-second resolution and the question orders old/new by it (device id breaks a tie): a real
  // "start fresh" is never in the same second as the earlier pairing, so the test lets the second pass too.
  await sleep(1100);
  return oldId;
}
/** Laptop (name "Laptop") paired with Bravo and Charlie; Laptop wrote `n` events and all three converged. */
async function trio(n = 3) {
  const a = dev("Laptop"), b = dev("Bravo"), c = dev("Charlie");
  await readyAllNamed([a, b, c]);
  await pairDevices(a, b);
  await pairDevices(a, c);
  await pairDevices(b, c);
  await writeEvents(a, n, "Lap");
  await tryBoth(a, b);
  await tryBoth(a, c);
  await tryBoth(b, c);
  return { a, b, c };
}

describe("13/1.5: when the question is asked", () => {
  test("a device that starts fresh and re-pairs under the same name triggers exactly one question on the device it pairs with; none before", async () => {
    const { a, b, c } = await trio();
    expect(await questions(b), "no question before anything happened").toEqual([]);
    const oldId = await startFresh(a, "Laptop");
    expect(await questions(b), "no question before the new device pairs").toEqual([]);
    await pairDevices(a, b);
    const qs = await questions(b);
    expect(qs, "exactly one question on Bravo").toEqual([{ old_device_id: oldId, new_device_id: a.deviceId, name: "Laptop" }]);
    await tryBoth(a, b);
    expect(await questions(b), "still exactly one after a sync").toHaveLength(1);
    expect(await questions(c), "Charlie has not met the new device: no question there").toEqual([]);
    await pairDevices(a, c);
    expect(await questions(c), "Charlie asks once it pairs with it").toHaveLength(1);
  }, T);

  test("a different name gives no question", async () => {
    const { a, b } = await trio();
    await startFresh(a, "Tablet");
    await pairDevices(a, b);
    expect(await questions(b)).toEqual([]);
    expect(peerStatus(b, a.deviceId)).toBe("trusted");
  }, T);

  test("two unrelated devices with different names never ask each other", async () => {
    const { a, b, c } = await trio();
    expect(await questions(a)).toEqual([]);
    expect(await questions(b)).toEqual([]);
    expect(await questions(c)).toEqual([]);
  }, T);
});

describe("13/1.5: the answers", () => {
  test("Yes removes the old entry (an ordinary local unpair); the old entry's appointments stay; the question closes", async () => {
    const { a, b } = await trio(4);
    const oldId = await startFresh(a, "Laptop");
    await pairDevices(a, b);
    const eventsBefore = eventCount(b);
    const changesBefore = changeIds(b);
    expect(eventsBefore, "setup: Bravo holds the old Laptop's appointments").toBeGreaterThanOrEqual(4);
    const r = await b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "yes" });
    expect(r).toEqual({ ok: true, answered: "yes", already: false });
    expect(peerStatus(b, oldId), "the old entry is unpaired (direct link cut)").toBe("revoked");
    expect(peerStatus(b, a.deviceId), "the new entry stays trusted").toBe("trusted");
    const paired = (await b.rpc("list_paired_devices")).devices.map((d: any) => d.device_id);
    expect(paired).not.toContain(oldId);
    expect(paired).toContain(a.deviceId);
    expect(eventCount(b), "the old entry's appointments stay").toBe(eventsBefore);
    expect(changeIds(b), "no change was removed").toEqual(changesBefore);
    expect(noRecordTables(b), "no record store: nothing is signed or sent").toBe(true);
    expect(q<{ t: number }>(b, "SELECT revoked_at AS t FROM peers WHERE device_id = ?", oldId)[0]!.t, "revoked_at stamped").toBeGreaterThan(0);
    expect(await questions(b), "the question is closed").toEqual([]);
    expect(await errOf(b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "yes" })))
      .toBe("That question is no longer open.");
  }, T);

  test("an answer other than yes/no is refused", async () => {
    const { a, b } = await trio();
    const oldId = await startFresh(a, "Laptop");
    await pairDevices(a, b);
    expect(await errOf(b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "maybe" })))
      .toBe('answer must be "yes" or "no"');
    expect(await questions(b), "the refused answer closed nothing").toHaveLength(1);
  }, T);

  test("No keeps both entries and is never asked again, also after a restart", async () => {
    const { a, b } = await trio();
    const oldId = await startFresh(a, "Laptop");
    await pairDevices(a, b);
    const r = await b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "no" });
    expect(r).toEqual({ ok: true, answered: "no" });
    expect(peerStatus(b, oldId)).toBe("trusted");
    expect(peerStatus(b, a.deviceId)).toBe("trusted");
    expect(await questions(b)).toEqual([]);
    await tryBoth(a, b);
    expect(await questions(b), "not asked again after more sessions").toEqual([]);
    await restartNamed(b, "Bravo");
    expect(await questions(b), "not asked again after a restart").toEqual([]);
    expect(peerStatus(b, oldId), "still both kept").toBe("trusted");
    expect(await errOf(b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "no" })))
      .toBe("That question is no longer open.");
  }, T);

  test("a pending question survives a restart and can still be answered", async () => {
    const { a, b } = await trio();
    const oldId = await startFresh(a, "Laptop");
    await pairDevices(a, b);
    expect(await questions(b)).toHaveLength(1);
    await restartNamed(b, "Bravo");
    expect(await questions(b), "the same question after the restart").toEqual([{ old_device_id: oldId, new_device_id: a.deviceId, name: "Laptop" }]);
    const r = await b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "yes" });
    expect(r.answered).toBe("yes");
    expect(peerStatus(b, oldId)).toBe("revoked");
  }, T);
});

describe("13a: Yes loses nothing of the old tail", () => {
  test("Bravo holds only part of the old tail and answers Yes; Charlie holds all; the fresh device ends with the old id's whole history", async () => {
    const { a, b, c } = await trio(50);
    const base = ownMax(a); // the old id's own numbering (its changes are numbered from 1; a few are not events)
    expect(ownMax(b, a.deviceId), "setup: Bravo holds the base").toBe(base);
    await writeEvents(a, 5, "Tail");
    const total = ownMax(a);
    expect(total, "setup: five more changes").toBeGreaterThanOrEqual(base + 5);
    await tryBoth(a, c); // only Charlie gets the tail
    const oldId = a.deviceId;
    expect(ownMax(c, oldId), "setup: Charlie holds all of it").toBe(total);
    expect(ownMax(b, oldId), "setup: Bravo holds only the part (the base)").toBe(base);
    await startFresh(a, "Laptop");
    await pairDevices(a, b);
    await pairDevices(a, c);
    const r = await b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "yes" });
    expect(r.answered).toBe("yes");
    for (let i = 0; i < 3; i++) { await tryBoth(a, b); await tryBoth(a, c); await tryBoth(b, c); }
    expect(ownMax(a, oldId), "the fresh device has the old id's whole history").toBe(total);
    expect(q(a, "SELECT COUNT(*) AS n FROM changes WHERE device_id = ?", oldId)[0].n).toBe(total);
    expect(ownMax(b, oldId), "Bravo itself also reaches the whole history (no clamp exists)").toBe(total);
    expect(peerStatus(b, oldId), "direct link cut on Bravo").toBe("revoked");
  }, T);
});

describe("14 (batch C): Yes on one device does not cut the others; an entry unpaired on purpose is never asked about", () => {
  test("Yes on Bravo alone: Charlie keeps trusting the old id and still asks; answering there cuts only Charlie's link", async () => {
    const { a, b, c } = await trio(5);
    const oldId = await startFresh(a, "Laptop");
    await pairDevices(a, b);
    await pairDevices(a, c);
    await b.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "yes" });
    expect(peerStatus(b, oldId)).toBe("revoked");
    expect(peerStatus(c, oldId), "Charlie was told nothing: still trusts the old id (iii)").toBe("trusted");
    expect(await questions(c), "Charlie still asks").toHaveLength(1);
    expect(noRecordTables(b) && noRecordTables(c)).toBe(true);
    await c.rpc("answer_same_device_question", { old_device_id: oldId, new_device_id: a.deviceId, answer: "yes" });
    expect(peerStatus(c, oldId)).toBe("revoked");
    expect([peerStatus(b, a.deviceId), peerStatus(c, a.deviceId)]).toEqual(["trusted", "trusted"]);
  }, T);

  test("a stolen laptop unpaired on Bravo on purpose is never asked about there; its later changes still reach Bravo through Charlie, no clamp", async () => {
    const a = dev("Laptop"), b = dev("Bravo"), c = dev("Charlie"), f = dev("Fresh");
    await readyAllNamed([a, b, c]);
    await readyNamed(f, "Laptop");
    await pairDevices(a, b); await pairDevices(a, c); await pairDevices(b, c);
    await writeEvents(a, 20, "Lap");
    await tryBoth(a, b); await tryBoth(a, c); await tryBoth(b, c);
    const stolen = a.deviceId;
    const cut = ownMax(a);
    await b.rpc("unpair_device", { device_id: stolen, confirm: true });
    expect(peerStatus(b, stolen)).toBe("revoked");
    await sleep(2000); // an urgent push, if one still existed, would have reached Charlie by now
    expect(peerStatus(c, stolen), "Charlie was told nothing and still trusts the stolen laptop").toBe("trusted");
    await writeEvents(a, 10, "Thief");
    await tryBoth(a, c);
    const thiefTop = ownMax(c, stolen);
    expect(thiefTop, "setup: Charlie took the thief's tail").toBeGreaterThan(cut);
    await sleep(1100);
    await pairDevices(f, b);
    await pairDevices(f, c);
    expect(await questions(b), "Bravo never asks about an entry it unpaired on purpose (iv)").toEqual([]);
    expect(await questions(c)).toEqual([{ old_device_id: stolen, new_device_id: f.deviceId, name: "Laptop" }]);
    for (let i = 0; i < 3; i++) { await tryBoth(b, c); await tryBoth(f, b); await tryBoth(f, c); }
    expect(ownMax(b, stolen), "no cutoff anywhere: the tail reaches Bravo through Charlie").toBe(thiefTop);
    expect(peerStatus(b, stolen)).toBe("revoked");
  }, T);
});
