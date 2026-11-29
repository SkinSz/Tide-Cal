// A2 (design r3 section 1.5 "same laptop starting fresh?", test plan 13 and the real-instance part of 14), on REAL
// instances over real Noise TCP and real SQLite (tests/real_sidecar.ts). The supervisor's part of Start fresh is
// played by the test (wait for the exit, start again on the same folder), and so is the shell's part of the device
// name: the backend holds its own name in memory only (DC-28 P9), so the test pushes `set_device_name` at every start,
// BEFORE pairing, exactly as the shell does. Pairing announces that saved name (DC-28 P3).
//
// Not observable at this level (said, not invented): test 13b (the retired unpair performs no `readCutoff` retry while
// `applied_upto` moves) and the pure combining-rule matrix of test 14 (finite+finite, order of arrival) have no
// surface in a real process; they belong to the in-process unit tests (tests/a2_retired_cutoffs.test.ts).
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
const cutoffs = (d: RealSidecar, id: string): Array<number | null> =>
  q<{ c: number | null }>(d, "SELECT revoked_after_seq AS c FROM revocation_records WHERE revoked_device_id = ? AND verification_state = 'valid' ORDER BY revoked_after_seq", id).map((r) => r.c);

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
  test("Yes removes the old entry (a retired identity); the old entry's appointments stay; the question closes", async () => {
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
    expect(cutoffs(b, oldId), "the record is signed with the never-clamp cutoff").toEqual([Number.MAX_SAFE_INTEGER]);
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
    expect(ownMax(b, oldId), "Bravo itself also reaches the whole history (a retired identity is not clamped)").toBe(total);
    expect(peerStatus(b, oldId), "direct link cut on Bravo").toBe("revoked");
  }, T);
});

describe("14: a stolen laptop already unpaired is never asked about and stays clamped", () => {
  test("unpaired at 50 on Bravo; a later Yes on Charlie (which never heard of that) does not lift Bravo's clamp: 51..60 are not accepted", async () => {
    const a = dev("Laptop"), b = dev("Bravo"), c = dev("Charlie"), f = dev("Fresh");
    await readyAllNamed([a, b, c]);
    await readyNamed(f, "Laptop"); // the new device carries the same name as the stolen one
    await pairDevices(a, b);
    await pairDevices(a, c);
    await pairDevices(b, c);
    await writeEvents(a, 50, "Lap");
    await tryBoth(a, b); await tryBoth(a, c); await tryBoth(b, c);
    const stolen = a.deviceId;
    const cut = ownMax(a); // the "50" of the design: everything the laptop had written when it was stolen
    expect(ownMax(b, stolen), "setup: Bravo holds 1..cut").toBe(cut);
    expect(ownMax(c, stolen), "setup: Charlie holds 1..cut").toBe(cut);

    // Charlie is offline while Bravo unpairs, so Bravo's "told" push cannot reach it: Charlie has not heard of the unpair
    // (a revocation record travels to the devices the unpairing device tells; DC-27).
    await stopKeep(c);
    await b.rpc("unpair_device", { device_id: stolen, confirm: true });
    expect(peerStatus(b, stolen)).toBe("revoked");
    expect(cutoffs(b, stolen), "the ordinary unpair is clamped at what Bravo held (documented R3)").toEqual([cut]);
    await startAgain(c);
    await c.rpc("set_device_name", { name: "Charlie" });
    expect(peerStatus(c, stolen), "setup: Charlie still trusts the stolen laptop").toBe("trusted");

    // the thief keeps writing and syncs with Charlie, which trusts it and takes the tail
    await writeEvents(a, 10, "Thief");
    await tryBoth(a, c);
    expect(ownMax(c, stolen), "setup: Charlie took the thief's tail").toBeGreaterThanOrEqual(cut + 10);
    const thiefTop = ownMax(c, stolen);
    expect(cutoffs(c, stolen), "setup: Charlie holds no record about the stolen laptop").toEqual([]);

    // a new device with the same name pairs with Bravo (never asked: the entry was unpaired on purpose) and Charlie (asked)
    await sleep(1100); // paired_at has whole-second resolution
    await pairDevices(f, b);
    await pairDevices(f, c);
    expect(await questions(b), "Bravo never asks about an entry it unpaired on purpose").toEqual([]);
    expect(await questions(c), "Charlie, which still trusts the old entry, asks").toEqual([{ old_device_id: stolen, new_device_id: f.deviceId, name: "Laptop" }]);

    // a (mistaken) Yes on Charlie, then Bravo meets Charlie (Bravo dials first: Charlie still offers the tail)
    const r = await c.rpc("answer_same_device_question", { old_device_id: stolen, new_device_id: f.deviceId, answer: "yes" });
    expect(r.answered).toBe("yes");
    expect(cutoffs(c, stolen), "Charlie holds a never-clamp record for the old id").toEqual([Number.MAX_SAFE_INTEGER]);
    await tryDial(b, c);
    for (let i = 0; i < 3; i++) { await tryBoth(b, c); await tryBoth(f, b); await tryBoth(f, c); }

    expect(cutoffs(b, stolen), "Bravo now holds BOTH records: its own cut and Charlie's never-clamp").toEqual([cut, Number.MAX_SAFE_INTEGER]);
    expect(thiefTop, "setup: the thief's tail is real").toBeGreaterThan(cut);
    expect(ownMax(b, stolen), "Bravo is still clamped: the thief's tail is not accepted").toBe(cut);
    expect(q(b, "SELECT COUNT(*) AS n FROM changes WHERE device_id = ?", stolen)[0].n).toBe(cut);
    expect(peerStatus(b, stolen)).toBe("revoked");
  }, T);
});
