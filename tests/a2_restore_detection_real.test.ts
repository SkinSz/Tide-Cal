// A2 (design r3, test plan 1-4, 8a, 22, 23a): the restore warning, on REAL instances over real Noise TCP.
// Every device is a real backend process (tests/real_sidecar.ts); "restore" = stop the instance, replace its data
// folder with an earlier copy, start it. Nothing is stood in.
//
// Guards by design (they pass on the old code AND must keep passing; they pin documented limits of the detection):
//   test 3, test 4b (silent divergence in the missed cases), test 22 (no false warning on honest devices).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { buildSidecar, removeBuild, pairDevices, type RealSidecar } from "./real_sidecar.ts";
import {
  mk, writeEvents, ownMax, rowsOf, allRows, hasMarker, readMarker, status, tryBoth, tryDial, backupFolder, restoreFolder,
  dropFolders, makeClaim, readyAllNamed, waitFor, stopKeep, startAgain, pairedView, sleep,
} from "./helpers/a2_real.ts";

const TAG = "a2det";
let bundle = "";
const all: RealSidecar[] = [];
const kept: string[] = [];
beforeAll(() => { bundle = buildSidecar(TAG); }, 180_000);
afterAll(() => { removeBuild(TAG); });
afterEach(async () => {
  for (const d of all.splice(0)) { try { await d.stop(); } catch { /* best effort */ } }
  dropFolders(kept);
});
const dev = (n: string): RealSidecar => mk(n, bundle, all);
const T = 300_000;

/** A, B, C paired with each other; A has written 50 events and all three converged. Returns the A folder copy. */
/** The user's longest debounce: A's own push of new writes must not reach B or C by itself in a slow test run. */
const quiet = (d: RealSidecar) => d.rpc("update_settings", { sync_debounce_seconds: 120 });

async function threeConverged() {
  const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
  await readyAllNamed([a, b, c]);
  await pairDevices(a, b);
  await pairDevices(a, c);
  await pairDevices(b, c);
  // A's own push of new writes (10 s default debounce) would reach B or C on its own when this test is slow;
  // the user's longest setting keeps A quiet, so only the test's own Sync now calls move data. Assertions unchanged.
  await quiet(a);
  await writeEvents(a, 50, "Base");
  await tryBoth(a, b);
  await tryBoth(a, c);
  const base = ownMax(a);
  expect(ownMax(b, a.deviceId), "setup: B holds all of A's 50 changes").toBe(base);
  expect(ownMax(c, a.deviceId), "setup: C holds all of A's 50 changes").toBe(base);
  const bak = await backupFolder(a, kept);
  await quiet(a); // the backup restarted A: its settings are the defaults again
  return { a, b, c, bak, base };
}

describe("1-3: restore of the whole folder", () => {
  test("1: restored device sees the warning naming the reporter at the first session, nothing is pulled, nothing crashes", async () => {
    const { a, b, bak, base } = await threeConverged();
    await writeEvents(a, 5, "Tail");
    await tryBoth(a, b);
    expect(ownMax(b, a.deviceId), "setup: B knows the 5 lost changes").toBe(base + 5);
    await restoreFolder(a, bak); await quiet(a);
    expect(ownMax(a), "setup: A is back at its old count").toBe(base);
    expect(hasMarker(a), "no warning before any session").toBe(false);
    const before = allRows(b);
    await tryDial(a, b);
    await waitFor(() => hasMarker(a), 20_000, "the restore marker on A");
    const w = (await status(a)).restore_warning;
    expect(w, "status carries a warning").not.toBeNull();
    expect(JSON.stringify(w), "the warning names the reporting device").toContain(b.name);
    expect(allRows(b), "B's stored changes are unchanged").toBe(before);
    expect(ownMax(a, a.deviceId), "A did not take anything over its own numbers").toBe(base);
    expect(a.proc.exitCode, "the warning does not take the process down").toBeNull();
    await stopKeep(a);
    expect(a.proc.exitCode, "clean exit on a normal stop").toBe(0);
    await startAgain(a);
    expect(hasMarker(a), "the pause survives a restart").toBe(true);
  }, T);

  test("2: fewer new writes than the lost tail, before the first sync: warning, and the new writes never reach B", async () => {
    const { a, b, bak, base } = await threeConverged();
    await writeEvents(a, 5, "Tail");
    await tryBoth(a, b);
    await restoreFolder(a, bak); await quiet(a);
    await writeEvents(a, 2, "New");
    expect(ownMax(a), "setup: 2 new < tail of 5").toBe(base + 2);
    const before = allRows(b);
    await tryBoth(a, b);
    await waitFor(() => hasMarker(a), 20_000, "the restore marker on A");
    expect(allRows(b), "B stores none of A's two new changes and loses nothing").toBe(before);
  }, T);

  test("3 (guard, documented limit): as many or more new writes than the lost tail: NO warning, and the two devices silently disagree", async () => {
    const { a, b, bak, base } = await threeConverged();
    await writeEvents(a, 5, "Tail");
    await tryBoth(a, b);
    const bTail = rowsOf(b, a.deviceId, base + 1, base + 5);
    await restoreFolder(a, bak); await quiet(a);
    await writeEvents(a, 8, "New");
    await tryBoth(a, b);
    expect(hasMarker(a), "no warning in this missed case").toBe(false);
    const aNew = rowsOf(a, a.deviceId, base + 1, base + 5);
    expect(aNew, "same numbers, different content on the two devices (pinned limitation)").not.toBe(bTail);
  }, T);
});

describe("4: the first device met never saw the lost tail", () => {
  test("4a: restore to 50 with no new writes; B (never saw the tail) gives no warning; C (saw it) does", async () => {
    const { a, b, c, bak, base } = await threeConverged();
    await writeEvents(a, 5, "Tail");
    await tryBoth(a, c); // only C receives 51..55
    expect(ownMax(c, a.deviceId)).toBe(base + 5);
    expect(ownMax(b, a.deviceId), "setup: B never saw the tail").toBe(base);
    await restoreFolder(a, bak); await quiet(a);
    await tryBoth(a, b);
    expect(hasMarker(a), "no warning at B").toBe(false);
    await tryDial(a, c);
    await waitFor(() => hasMarker(a), 20_000, "the restore marker after meeting C");
    expect(JSON.stringify((await status(a)).restore_warning)).toContain(c.name);
  }, T);

  test("4b (guard, documented limit): 5 new writes first, then C: 55 <= 55, no warning, silent divergence", async () => {
    const { a, b, c, bak, base } = await threeConverged();
    await writeEvents(a, 5, "Tail");
    await tryBoth(a, c);
    const cTail = rowsOf(c, a.deviceId, base + 1, base + 5);
    await restoreFolder(a, bak); await quiet(a);
    await tryBoth(a, b);
    await writeEvents(a, 5, "New");
    await tryBoth(a, c);
    expect(hasMarker(a), "no warning in this missed case").toBe(false);
    expect(rowsOf(a, a.deviceId, base + 1, base + 5), "the new numbers hold other content than C's").not.toBe(cTail);
  }, T);
});

describe("8a, 23a: a lying peer", () => {
  test("8a: B claims 999 changes of A: banner names B, sync with C is paused too, unpairing B does NOT clear the warning", async () => {
    const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
    await readyAllNamed([a, b, c]);
    await pairDevices(a, b);
    await pairDevices(a, c);
    await writeEvents(a, 3);
    await tryBoth(a, b);
    await tryBoth(a, c);
    await makeClaim(b, a.deviceId, 999);
    await tryDial(a, b);
    await waitFor(() => hasMarker(a), 20_000, "the marker after B's claim");
    expect(JSON.stringify((await status(a)).restore_warning)).toContain(b.name);
    expect(JSON.stringify((await status(a)).restore_warning), "the banner never advises unpairing").not.toMatch(/unpair/i);

    // paused with C as well: nothing is pulled from C and A dials nobody
    await writeEvents(c, 1, "FromC");
    const cOnly = ownMax(c);
    const dial = await tryDial(a, c);
    expect(dial.ok, "Sync now on the paused device returns the paused reason, not a success").toBe(false);
    await tryDial(c, a);
    expect(ownMax(a, c.deviceId), "nothing from C arrived while paused").toBeLessThan(cOnly);

    const markerBefore = JSON.stringify(readMarker(a));
    await a.rpc("unpair_device", { device_id: b.deviceId, confirm: true });
    expect(JSON.stringify(readMarker(a)), "unpairing the reporter leaves the marker untouched").toBe(markerBefore);
    expect((await status(a)).restore_warning, "and the warning stays").not.toBeNull();
    const again = await tryDial(a, c);
    expect(again.ok, "still paused with C").toBe(false);
    expect(ownMax(a, c.deviceId), "still nothing from C").toBeLessThan(cOnly);
  }, T);

  test("23a: a second device reporting the same problem leaves one warning; unpairing the first reporter does not clear it", async () => {
    const a = dev("Alpha"), b = dev("Bravo"), c = dev("Charlie");
    await readyAllNamed([a, b, c]);
    await pairDevices(a, b);
    await pairDevices(a, c);
    await writeEvents(a, 3);
    await tryBoth(a, b);
    await tryBoth(a, c);
    await makeClaim(b, a.deviceId, 999);
    await makeClaim(c, a.deviceId, 998);
    await tryDial(a, b);
    await waitFor(() => hasMarker(a), 20_000, "the marker");
    await a.rpc("unpair_device", { device_id: b.deviceId, confirm: true });
    await tryDial(c, a);
    await tryDial(a, c);
    expect((await status(a)).restore_warning, "still exactly one warning, not cleared").not.toBeNull();
    expect(hasMarker(a)).toBe(true);
  }, T);
});

describe("22: no false warning on honest devices (guard)", () => {
  test("22 (guard): 4 real devices on a chain with a cross link, many sessions and edits: nobody ever warns", async () => {
    const ds = ["Alpha", "Bravo", "Charlie", "Delta"].map(dev);
    await readyAllNamed(ds);
    const links: Array<[number, number]> = [[0, 1], [1, 2], [2, 3], [0, 2]];
    for (const [i, j] of links) await pairDevices(ds[i]!, ds[j]!);
    for (let round = 0; round < 12; round++) {
      await writeEvents(ds[round % 4]!, 2);
      const [i, j] = links[round % links.length]!;
      await Promise.all([tryDial(ds[i]!, ds[j]!), tryDial(ds[j]!, ds[i]!)]);
    }
    for (let k = 0; k < 2; k++) for (const [i, j] of links) await tryBoth(ds[i]!, ds[j]!);
    await sleep(500);
    for (const d of ds) {
      expect(hasMarker(d), `${d.name}: no restore marker`).toBe(false);
      expect((await status(d)).restore_warning, `${d.name}: no warning shown`).toBeNull();
    }
    const v = await pairedView(ds[0]!, ds[1]!.deviceId);
    expect(v.refused_us, "and no refusal either").toBe(false);
  }, T);
});
