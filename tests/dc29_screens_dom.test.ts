// DC-29 slice 6c, DOM tests (TR names in the test names): Devices & sync, pairing, Paired devices, sync status and
// Sync now, pull to sync, import and export results, the question for a file from another app, Options as a
// screen, the restart wording, and the Back rows of 4.19 for all of these. Real index.html and real modules.
import { afterEach, describe, expect, test, vi } from "vitest";
import { FEl, FEvent, installDom, settle, touch, type PhoneEnv } from "./helpers/phone_dom.ts";
import { qrSvg } from "../frontend/pairing_qr.ts";
import { encodePairingCode } from "../src/security/pairing.ts";

/** A code with the shape the core writes (the same encoder the pairing_offer path uses). */
const shapedCode = (): string =>
  encodePairingCode({
    v: 2, device_id: "d-" + "ab".repeat(32), public_key: Buffer.alloc(32, 7).toString("base64"), nonce: Buffer.alloc(16, 3).toString("base64"),
    secret: Buffer.alloc(16, 9).toString("base64"), connect: { ip: "192.168.100.123", port: 47471 },
  } as never);

/** Draw the dark modules of a qrSvg() string into RGBA pixels, as a browser would show the picture. */
function rasterize(svg: string): { data: Uint8ClampedArray; width: number; height: number } {
  const [, full, scale] = /viewBox="0 0 (\d+) \d+" width="(\d+)"/.exec(svg)!.map(Number) as [number, number, number];
  const n = full!, px = scale! / n;
  const data = new Uint8ClampedArray(scale! * scale! * 4).fill(255);
  for (const m of svg.matchAll(/M(\d+),(\d+)h1v1h-1z/g))
    for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) {
      const i = ((Number(m[2]) * px + y) * scale! + Number(m[1]) * px + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 0;
    }
  return { data, width: scale!, height: scale! };
}

type Handler = (args: Record<string, unknown>) => unknown;
const rpc = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  ops: {} as Record<string, (args: Record<string, unknown>) => unknown>,
  cmds: {} as Record<string, (args: Record<string, unknown>) => unknown>,
  listeners: new Map<string, Array<(e: { payload: unknown }) => void>>(),
  messages: [] as unknown[],
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
    rpc.calls.push([cmd, args]);
    if (cmd === "sync_op") {
      const f = rpc.ops[String(args.op)];
      if (!f) throw new Error(`no op ${String(args.op)}`);
      return f((args.args ?? {}) as Record<string, unknown>);
    }
    const g = rpc.cmds[cmd];
    return g ? g(args) : null;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
    rpc.listeners.set(name, [...(rpc.listeners.get(name) ?? []), cb]);
    return () => rpc.listeners.set(name, (rpc.listeners.get(name) ?? []).filter((f) => f !== cb));
  },
  emit: async () => {},
}));
const qrPx = vi.hoisted(() => ({ next: null as null | { data: Uint8ClampedArray; width: number; height: number } }));
vi.mock("../frontend/qr_image.ts", () => ({ readImagePixels: async () => qrPx.next }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: async () => "/tmp/holiday.ics",
  save: async () => "/tmp/tide.ics",
  message: async (...a: unknown[]) => void rpc.messages.push(a),
}));

let env: PhoneEnv;
const $ = (id: string): FEl => env.doc.getElementById(id)!;
const flush = async () => {
  for (let i = 0; i < 12; i++) await settle();
};
const text = (e: FEl | null | undefined) => (e?.textContent ?? "").replace(/\s+/g, " ").trim();
const emit = (name: string, payload: unknown = {}) => (rpc.listeners.get(name) ?? []).forEach((f) => f({ payload }));
const count = (cmd: string) => rpc.calls.filter(([c]) => c === cmd).length;
const opCount = (op: string) => rpc.calls.filter(([c, a]) => c === "sync_op" && (a as { op: string }).op === op).length;

const peerRow = (id: string, label: string) => ({
  device_id: id, level: 0, recommend_unpair: false, window_invalid: 0, window_total: 1, window_ratio: 0, dropped_while_throttled: 0,
  paired: true, label, short_id: id.slice(0, 8), nickname: null, announced_name: label, paired_at: 1, ladder_label: "", hard_block: null, tally: null,
  last_sync: { at_ms: new Date(2026, 11, 18, 9, 2).getTime(), pull: { state: "complete" }, peer: "complete" },
});
let paired: Array<ReturnType<typeof peerRow>> = [];

interface Boot {
  menu: typeof import("../frontend/menu.ts");
  back: typeof import("../frontend/back.ts");
  devices: typeof import("../frontend/devices.ts");
  io: typeof import("../frontend/phone_io.ts");
  imp: typeof import("../frontend/import_dialog.ts");
  exp: typeof import("../frontend/export.ts");
}
async function boot(width = 360, o: { pairedRows?: Array<ReturnType<typeof peerRow>> } = {}): Promise<Boot> {
  vi.resetModules();
  rpc.calls = [];
  rpc.messages = [];
  rpc.listeners = new Map();
  paired = o.pairedRows ?? [peerRow("aaaa1111bbbb2222", "Laptop")];
  rpc.ops = {
    device_info: () => ({ device_id: "self0000", paired_peers: paired.map((p) => ({ device_id: p.device_id, label: p.label, short_id: p.short_id, paired_at: 1 })), listening_port: 1 }),
    list_paired_devices: () => ({ devices: paired }),
    list_conflicts: () => ({ total_unresolved: 0, conflicts: [] }),
    quarantine_stats: () => ({ active: 0, resolved: 0, total: 0 }),
    list_quarantine: () => ({ rows: [], total: 0 }),
    list_removed_devices: () => ({ removed: [] }),
    peer_state: () => ({ peers: [] }),
    pairing_offer: () => ({ qr_text: "TIDE1:abcdef" }),
    pairing_offer_status: () => ({ status: "open" }),
    pairing_accept: () => ({ peer_device_id: "aaaa1111bbbb2222", safety_number: "11111 22222 33333" }),
    unpair_device: () => ({}),
  };
  rpc.cmds = {
    get_settings: () => ({ "general.theme": "dark", "general.time_format": "24h", "general.locale": "system", "general.notify_attention": true, "general.minimize_to_tray": false, sync_debounce_seconds: 10, sweep_interval_minutes: 10, max_concurrent_sessions: 3, max_incremental_backlog: 1000 }),
    set_settings: (a) => a.settings,
    get_device_name: () => ({ device_name: "Maya's phone", suggestion: "Android phone" }),
    manual_sync_now: () => ({}),
    import_ics: () => ({ report: { created: ["a"], updated: [], unchanged: [], skipped: [], failed: [], notices: [], reminders: 0, losses: [] } }),
    export_ics: () => 10,
    shell_build_info: () => "shell 0.2.1",
  };
  env = installDom(width);
  (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  const menu = await import("../frontend/menu.ts");
  const back = await import("../frontend/back.ts");
  const sheets = await import("../frontend/phone_sheets.ts");
  const screens = await import("../frontend/phone_screens.ts");
  const syncNow = await import("../frontend/sync_now.ts");
  const io = await import("../frontend/phone_io.ts");
  const imp = await import("../frontend/import_dialog.ts");
  const exp = await import("../frontend/export.ts");
  const devices = await import("../frontend/devices.ts");
  const pd = await import("../frontend/paired_devices.ts");
  const se = await import("../frontend/sync_errors.ts");
  const phone = await import("../frontend/phone.ts");
  menu.initMenu();
  back.initBack();
  sheets.initSheets();
  screens.initScreens();
  syncNow.initSyncNow();
  io.initPhoneIo({ importUri: imp.importFromUri });
  devices.initDevices();
  pd.initPairedDevices();
  se.initSyncErrors();
  phone.initPhone({
    getMode: () => "month", setMode: () => {}, navigate: () => {}, closeDrawer: menu.closeDrawer, newEvent: () => {}, render: () => {},
    syncNow: syncNow.syncNow, notify: io.showSnackbar,
  });
  await flush();
  return { menu, back, devices, io, imp, exp };
}
afterEach(async () => {
  // An open Devices & sync keeps its 2 s offer poll, which would then run in the next test.
  const devices = env?.doc.getElementById("devices-dialog") as unknown as { open: boolean; close(): void } | null | undefined;
  if (devices?.open) devices.close();
  await flush();
  env?.restore();
  delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

const SCREEN_OPEN: Array<[string, () => void]> = [
  ["devices-dialog", () => $("btn-devices").click()],
  ["sync-errors-dialog", () => $("btn-sync-errors").click()],
  ["options-dialog", () => $("menu-options").click()],
];

describe("TR-12 rows for the 6c screens: Back and Escape", () => {
  test("TR-12 Devices & sync, Sync errors and Options: Back closes the screen and answers handled; the bare calendar answers not handled", async () => {
    const { back } = await boot();
    for (const [id, openIt] of SCREEN_OPEN) {
      openIt();
      await flush();
      expect($(id).open, id).toBe(true);
      expect(back.handleBack(), id).toBe(true);
      await flush();
      expect($(id).open, id).toBe(false);
    }
    expect(back.handleBack()).toBe(false);
  });

  test("TR-12 Paired devices opens over Devices & sync; Back goes to Devices & sync, then to the calendar", async () => {
    const { back } = await boot();
    $("btn-devices").click();
    await flush();
    $("btn-paired-devices").click();
    await flush();
    expect($("paired-devices-dialog").open && $("devices-dialog").open).toBe(true);
    expect(back.handleBack()).toBe(true);
    await flush();
    expect($("paired-devices-dialog").open).toBe(false);
    expect($("devices-dialog").open).toBe(true);
    expect(back.handleBack()).toBe(true);
    await flush();
    expect($("devices-dialog").open).toBe(false);
  });

  test("TR-12 Escape on a screen is Back: the same function, so Paired devices does not take Devices & sync down with it", async () => {
    const { back } = await boot();
    $("btn-devices").click();
    await flush();
    $("btn-paired-devices").click();
    await flush();
    $("paired-devices-dialog").dispatchEvent(new FEvent("keydown", { key: "Escape", cancelable: true }));
    await flush();
    expect($("paired-devices-dialog").open).toBe(false);
    expect($("devices-dialog").open).toBe(true);
    void back;
  });

  test("TR-12 the import question: Back is Cancel (nothing is read), the import result: Back is OK", async () => {
    const { back } = await boot();
    await flush();
    emit("tide://share-in", { uri: "content://x/y/plan.ics", mime: "text/calendar" });
    await flush();
    expect($("share-dialog").open).toBe(true);
    expect(back.handleBack()).toBe(true);
    await flush();
    expect($("share-dialog").open).toBe(false);
    expect(count("import_ics")).toBe(0);
    $("menu-import").click();
    await flush();
    expect($("result-dialog").open).toBe(true);
    expect(back.handleBack()).toBe(true);
    await flush();
    expect($("result-dialog").open).toBe(false);
  });

  test("4.2f 4.21c a screen makes the page behind inert, takes focus on its title, and hands focus back after it closes", async () => {
    const { back } = await boot();
    const opener = $("btn-devices");
    opener.focus();
    // opened from the drawer: the entry is hidden afterwards, so the calendar title takes the focus then
    $("btn-menu").click();
    $("btn-devices").click();
    await flush();
    expect($("toolbar").hasAttribute("inert")).toBe(true);
    expect(env.doc.activeElement).toBe($("devices-title"));
    back.handleBack();
    await flush();
    expect($("toolbar").hasAttribute("inert")).toBe(false);
    expect(env.doc.activeElement).toBe($("cal-label"));
  });
});

describe("TR-14: Devices & sync, pairing", () => {
  const outVal = () => ($("pairing-code-out") as unknown as { value: string }).value;
  const openScreen = async () => {
    $("btn-devices").click();
    await flush();
  };

  test("TR-14 the status block with Sync now is shown on a phone, and so is Paste from clipboard (inside the text mode)", async () => {
    await boot();
    expect($("devices-status").hidden).toBe(false);
    expect(text($("btn-sync-now-devices"))).toBe("Sync now");
    expect($("btn-pairing-paste").hidden).toBe(false);
    expect($("pairing-code-entry").contains($("btn-pairing-paste"))).toBe(true);
  });

  test("owner spec 2026-12-25: opening the screen creates the offer by itself; QR mode shows the QR code, the short line, Load QR image and the toggle; no Create code, no Cancel offer, no step list", async () => {
    await boot();
    await openScreen();
    expect(opCount("pairing_offer")).toBe(1);
    expect($("pairing-qr-slot").hidden).toBe(false);
    expect($("pairing-qr").getAttribute("alt")).toBe("QR code for pairing");
    expect(($("pairing-qr").getAttribute("src") ?? "").startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(text($("pairing-line"))).toBe("Show this code to your other device, or load a picture of its code.");
    expect($("btn-pairing-load-qr").hidden).toBe(false);
    expect((($("btn-pairing-load-qr")) as unknown as { disabled: boolean }).disabled).toBe(false);
    expect(text($("btn-pairing-input-toggle"))).toBe("Use a pairing code instead");
    expect($("pairing-code-entry").hidden).toBe(true); // code text, box for the other code, Pair device: all behind the toggle
    expect(env.doc.getElementById("btn-pairing-show")).toBeNull();
    expect(env.doc.getElementById("btn-pairing-cancel")).toBeNull();
    expect(env.doc.querySelectorAll(".pairing-steps").length).toBe(0);
    $("devices-dialog").close();
  });

  test("owner spec 2026-12-25: the toggle swaps to text mode (code text + Copy + the box + Pair device) and back; never QR and text together", async () => {
    await boot();
    await openScreen();
    $("btn-pairing-input-toggle").click();
    expect($("pairing-qr-slot").hidden).toBe(true);
    expect($("btn-pairing-load-qr").hidden).toBe(true);
    expect($("pairing-code-entry").hidden).toBe(false);
    expect($("pairing-step-show").hidden).toBe(false);
    expect(outVal()).toBe("TIDE1:abcdef");
    expect($("btn-pairing-copy").hidden).toBe(false);
    expect(text($("btn-pairing-input-toggle"))).toBe("Use a QR code instead");
    for (const id of ["pairing-code-in", "btn-pairing-accept", "btn-pairing-paste"]) expect($("pairing-code-entry").contains($(id))).toBe(true);
    expect($("pairing-qr").getAttribute("src")).toBeNull();
    $("btn-pairing-input-toggle").click();
    expect($("pairing-qr-slot").hidden).toBe(false);
    expect($("btn-pairing-load-qr").hidden).toBe(false);
    expect($("pairing-code-entry").hidden).toBe(true);
    expect(text($("btn-pairing-input-toggle"))).toBe("Use a pairing code instead");
    expect(opCount("pairing_offer")).toBe(1); // swapping never makes a new offer
    $("devices-dialog").close();
  });

  test("owner spec 2026-12-25: a layout switch with the offer live keeps the QR code and the mode, and creates no second offer", async () => {
    await boot();
    await openScreen();
    $("btn-pairing-input-toggle").click(); // text mode
    env.setWidth(1280); // desktop
    env.setWidth(360); // phone again
    await flush();
    expect($("pairing-code-entry").hidden).toBe(false);
    expect(outVal()).toBe("TIDE1:abcdef");
    $("btn-pairing-input-toggle").click();
    expect($("pairing-qr-slot").hidden).toBe(false);
    expect($("pairing-qr").getAttribute("src")).not.toBeNull();
    expect(opCount("pairing_offer")).toBe(1);
    $("devices-dialog").close();
  });

  test("owner spec 2026-12-25: leaving the screen (close, and Back on a phone) sends cancel_pairing_offer exactly once; the QR is gone", async () => {
    const { back } = await boot();
    await openScreen();
    back.handleBack(); // Back on a phone closes the screen
    await flush();
    expect($("devices-dialog").open).toBe(false);
    expect(opCount("cancel_pairing_offer")).toBe(1);
    expect($("pairing-qr-slot").hidden).toBe(true);
    expect($("pairing-qr").getAttribute("src")).toBeNull();
    expect(outVal()).toBe("");
    await openScreen(); // opened again: a fresh offer, QR mode first
    expect(opCount("pairing_offer")).toBe(2);
    expect($("pairing-qr-slot").hidden).toBe(false);
    $("devices-dialog").close();
    await flush();
    expect(opCount("cancel_pairing_offer")).toBe(2);
  });

  test("owner spec 2026-12-25: an offer that expires while the screen is open is replaced without a banner or a log line", async () => {
    const { devices } = await boot();
    await openScreen();
    let n = 0;
    rpc.ops.pairing_offer = () => ({ qr_text: `TIDE1:next${++n}` });
    rpc.ops.pairing_offer_status = () => ({ status: "ended" });
    await devices.pollOffer();
    await flush();
    expect(opCount("pairing_offer")).toBe(2);
    expect(outVal()).toBe("TIDE1:next1");
    expect($("pairing-qr-slot").hidden).toBe(false);
    expect($("pairing-offer-note").hidden).toBe(true);
    expect($("devices-log").children.length).toBe(0);
    $("devices-dialog").close();
  });

  test("owner spec 2026-12-25: if creating the offer fails, the plain error shows in place of the QR code with Try again; Try again works", async () => {
    await boot();
    rpc.ops.pairing_offer = () => {
      throw new Error("sidecar not ready");
    };
    await openScreen();
    expect($("pairing-qr-slot").hidden).toBe(true);
    expect(text($("pairing-offer-note"))).toContain("Couldn't create a pairing code:");
    expect($("btn-pairing-retry").hidden).toBe(false);
    rpc.ops.pairing_offer = () => ({ qr_text: "TIDE1:ok" });
    $("btn-pairing-retry").click();
    await flush();
    expect($("pairing-qr-slot").hidden).toBe(false);
    expect($("pairing-offer-note").hidden).toBe(true);
    expect($("btn-pairing-retry").hidden).toBe(true);
    $("devices-dialog").close();
  });

  test("owner spec 2026-12-25: a pairing completed on this offer starts no new offer", async () => {
    const { devices } = await boot();
    await openScreen();
    rpc.ops.pairing_offer_status = () => ({ status: "paired" });
    await devices.pollOffer();
    await flush();
    expect(opCount("pairing_offer")).toBe(1);
    expect($("pairing-qr-slot").hidden).toBe(true);
    expect(text($("pairing-offer-note"))).toBe(devices.PAIRED_NOTE);
    $("devices-dialog").close();
  });

  test("owner spec 2026-12-25: accepting a code first ends this device's own offer, then pairs; success starts no new offer, failure brings the QR code back", async () => {
    await boot();
    await openScreen();
    const order: string[] = [];
    rpc.ops.cancel_pairing_offer = () => (order.push("cancel"), {});
    rpc.ops.pairing_accept = () => (order.push("accept"), { peer_device_id: "aaaa1111bbbb2222", safety_number: "1 2 3" });
    $("btn-pairing-input-toggle").click();
    ($("pairing-code-in") as unknown as { value: string }).value = "TIDE1:other";
    $("btn-pairing-accept").click();
    await flush();
    expect(order).toEqual(["cancel", "accept"]);
    expect(opCount("pairing_offer")).toBe(1);
    expect(outVal()).toBe("");
    $("devices-dialog").close();
    await flush();
    // failure: the offer is back
    await openScreen();
    rpc.ops.pairing_accept = () => {
      throw new Error("This pairing code is no longer valid. Open Devices & sync again on the other device.");
    };
    ($("pairing-code-in") as unknown as { value: string }).value = "TIDE1:bad";
    $("btn-pairing-accept").click();
    await flush();
    expect(opCount("pairing_offer")).toBe(3);
    expect(outVal()).toBe("TIDE1:abcdef");
    $("devices-dialog").close();
  });

  describe("Scan QR code (WP 13)", () => {
    interface Cam { track: { stop: ReturnType<typeof vi.fn> }; asked: unknown[]; show: (px: { data: Uint8ClampedArray; width: number; height: number }) => void }
    /** A camera whose picture the test chooses; `fail` = the user or the phone refuses it. */
    const camera = (fail?: Error): Cam => {
      let px: ReturnType<typeof rasterize> = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
      const track = { stop: vi.fn() };
      const asked: unknown[] = [];
      vi.stubGlobal("navigator", {
        userAgent: "Mozilla/5.0 (Linux; Android 16; wv)",
        mediaDevices: { getUserMedia: async (c: unknown) => { asked.push(c); if (fail) throw fail; return { getTracks: () => [track] }; } },
      });
      const video = $("scan-video") as unknown as Record<string, unknown>;
      video.play = async () => {};
      const size = (): void => void ((video.videoWidth = px.width), (video.videoHeight = px.height));
      size();
      const make = env.doc.createElement.bind(env.doc);
      (env.doc as unknown as { createElement: (t: string) => unknown }).createElement = (t: string) =>
        t === "canvas" ? { width: 0, height: 0, getContext: () => ({ drawImage: () => {}, getImageData: () => ({ data: px.data }) }) } : make(t);
      return { track, asked, show: (p) => ((px = p), size()) };
    };
    const start = async (fail?: Error): Promise<{ cam: Cam } & Boot> => {
      const b = await boot();
      const cam = camera(fail);
      await openScreen();
      expect($("btn-pairing-scan").hidden).toBe(false);
      $("btn-pairing-scan").click();
      await flush();
      return { cam, ...b };
    };

    test("the desktop has no scan button, and the texts there do not speak of scanning", async () => {
      await boot();
      await openScreen();
      expect($("btn-pairing-scan").hidden).toBe(true);
      expect(text($("pairing-line"))).toBe("Show this code to your other device, or load a picture of its code.");
    });
    test("a Tide code in the camera picture pairs through the same op, once; the camera goes off", async () => {
      const { cam } = await start();
      expect($("scan-dialog").open).toBe(true);
      expect(cam.asked).toEqual([expect.objectContaining({ audio: false })]);
      expect(opCount("pairing_accept")).toBe(0);
      const code = shapedCode();
      const sent: unknown[] = [];
      rpc.ops.pairing_accept = (a) => (sent.push(a), { peer_device_id: "aaaa1111bbbb2222", safety_number: "1 2 3" });
      cam.show(rasterize(qrSvg(code, 3)));
      await vi.waitFor(() => expect(sent).toEqual([{ qr_text: code }]), { timeout: 5000 });
      await flush();
      expect($("scan-dialog").open).toBe(false);
      expect($("devices-dialog").open).toBe(true);
      expect(cam.track.stop).toHaveBeenCalledTimes(1);
      expect(sent.length).toBe(1);
    });
    test("another QR code (Wi-Fi) is named, sends nothing and scanning goes on", async () => {
      const { cam } = await start();
      cam.show(rasterize(qrSvg("WIFI:S:home;T:WPA;P:x;;", 4)));
      await vi.waitFor(() => expect(text($("scan-message"))).toBe("That is not a Tide pairing code."), { timeout: 5000 });
      expect($("scan-dialog").open).toBe(true);
      expect(opCount("pairing_accept")).toBe(0);
      expect(cam.track.stop).not.toHaveBeenCalled();
      $("scan-dialog").close();
      await flush();
    });
    test("Back ends the scan, stops the camera and returns to Devices & sync; this device's own code is still offered", async () => {
      const { cam, back } = await start();
      expect(back.handleBack()).toBe(true);
      await flush();
      expect([$("scan-dialog").open, $("devices-dialog").open]).toEqual([false, true]);
      expect(cam.track.stop).toHaveBeenCalledTimes(1);
      expect(opCount("cancel_pairing_offer")).toBe(0);
      expect($("pairing-qr-slot").hidden).toBe(false);
    });
    test("camera refused: the plain line and the box to paste the code", async () => {
      await start(new Error("NotAllowedError"));
      expect($("scan-dialog").open).toBe(false);
      expect(text($("pairing-message"))).toBe("Camera access is off. Paste the code instead, or allow the camera in Android settings.");
      expect($("pairing-code-entry").hidden).toBe(false);
    });
    test("Enter code instead shows the box and stops the camera", async () => {
      const { cam } = await start();
      $("scan-enter").click();
      await flush();
      expect(cam.track.stop).toHaveBeenCalledTimes(1);
      expect($("pairing-code-entry").hidden).toBe(false);
      expect($("pairing-message").hidden).toBe(true);
    });
    const see = (v: "visible" | "hidden"): void => {
      (document as unknown as Record<string, unknown>).visibilityState = v;
      document.dispatchEvent(new FEvent("visibilitychange") as unknown as Event);
    };
    /** The scan is open, the system still asks; `answer` hands over the camera. */
    const asking = async (): Promise<{ stops: () => number[]; answer: () => Promise<void> }> => {
      await boot();
      camera();
      const waiting: ((s: unknown) => void)[] = [];
      const tracks: { stop: ReturnType<typeof vi.fn> }[] = [];
      (navigator.mediaDevices as unknown as Record<string, unknown>).getUserMedia = () => new Promise((r) => waiting.push(r));
      await openScreen();
      $("btn-pairing-scan").click();
      $("btn-pairing-scan").click(); // a double tap asks once
      await flush();
      expect(waiting.length).toBe(1);
      return {
        stops: () => tracks.map((t) => t.stop.mock.calls.length),
        answer: async () => {
          const t = { stop: vi.fn() };
          tracks.push(t);
          waiting.shift()!({ getTracks: () => [t] });
          await flush();
        },
      };
    };
    test("a camera that arrives after Back is switched off at once", async () => {
      const a = await asking();
      $("scan-dialog").close();
      await flush();
      await a.answer();
      expect(a.stops()).toEqual([1]);
    });
    test("a camera that arrives while Tide is hidden is switched off, and asked for again when Tide is back", async () => {
      const a = await asking();
      see("hidden");
      await a.answer();
      expect(a.stops()).toEqual([1]);
      expect($("scan-dialog").open).toBe(true);
      see("visible");
      await a.answer();
      expect(a.stops()).toEqual([1, 0]);
      $("scan-dialog").close();
      await flush();
      expect(a.stops()).toEqual([1, 1]);
    });
    test("a camera picture that cannot be played counts as no camera, and the camera is switched off", async () => {
      const a = await asking();
      ($("scan-video") as unknown as Record<string, unknown>).play = async () => { throw new Error("NotSupportedError"); };
      await a.answer();
      expect(a.stops()).toEqual([1]);
      expect($("scan-dialog").open).toBe(false);
      expect($("pairing-code-entry").hidden).toBe(false);
    });
    test("another app in front stops the camera", async () => {
      const { cam } = await start();
      (document as unknown as Record<string, unknown>).visibilityState = "hidden";
      document.dispatchEvent(new FEvent("visibilitychange") as unknown as Event);
      await flush();
      expect(cam.track.stop).toHaveBeenCalledTimes(1);
      expect($("scan-dialog").open).toBe(false);
    });
  });

  test("owner spec 2026-12-25: a loaded QR picture ends the own offer, then pairs through the same op; a picture without a QR code shows the message, sends no accept and keeps the own offer", async () => {
    const { devices } = await boot();
    await openScreen();
    const code = shapedCode();
    const file = $("pairing-qr-file") as unknown as FEl & { files: unknown[] };
    // blank picture first
    qrPx.next = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
    file.files = [{}];
    file.dispatchEvent(new FEvent("change"));
    await flush();
    expect(opCount("pairing_accept")).toBe(0);
    expect(opCount("cancel_pairing_offer")).toBe(0);
    expect(outVal()).toBe("TIDE1:abcdef");
    expect(text($("devices-log"))).toContain(devices.NO_QR_TEXT);
    expect(devices.NO_QR_TEXT).toBe("No pairing QR code was found in that picture. Try another picture, or use the pairing code instead.");
    // valid picture
    let args: unknown;
    rpc.ops.pairing_accept = (a) => ((args = a), { peer_device_id: "aaaa1111bbbb2222", safety_number: "1 2 3" });
    qrPx.next = rasterize(qrSvg(code, 3));
    file.files = [{}];
    file.dispatchEvent(new FEvent("change"));
    await flush();
    expect(args).toEqual({ qr_text: code });
    expect(opCount("cancel_pairing_offer")).toBe(1);
    expect(opCount("pairing_accept")).toBe(1);
    $("devices-dialog").close();
  });

  test("review 1: two quick taps on Pair device send one accept; after success no new offer starts and the Paired note stays", async () => {
    await boot();
    await openScreen();
    let release!: () => void;
    rpc.ops.pairing_accept = () => new Promise((r) => (release = () => r({ peer_device_id: "aaaa1111bbbb2222", safety_number: "1 2 3" })));
    $("btn-pairing-input-toggle").click();
    ($("pairing-code-in") as unknown as { value: string }).value = "TIDE1:other";
    $("btn-pairing-accept").click();
    await flush();
    expect(($("btn-pairing-accept") as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(($("btn-pairing-load-qr") as unknown as { disabled: boolean }).disabled).toBe(true);
    expect(($("btn-pairing-paste") as unknown as { disabled: boolean }).disabled).toBe(true);
    $("btn-pairing-accept").click(); // the second tap
    await flush();
    release();
    await flush();
    expect(opCount("pairing_accept")).toBe(1);
    expect(opCount("pairing_offer")).toBe(1);
    expect(text($("pairing-offer-note"))).toBe("Paired. Open this screen again to pair another device.");
    expect(($("btn-pairing-accept") as unknown as { disabled: boolean }).disabled).toBe(false);
    $("devices-dialog").close();
  });

  test("review 2: an accept while the offer is being created cancels the late offer (it would stay open with nothing showing it)", async () => {
    await boot();
    let release!: () => void;
    rpc.ops.pairing_offer = () => new Promise((r) => (release = () => r({ qr_text: "TIDE1:late" })));
    $("btn-devices").click();
    await flush(); // offer request is out, no answer yet
    $("btn-pairing-input-toggle").click();
    ($("pairing-code-in") as unknown as { value: string }).value = "TIDE1:other";
    $("btn-pairing-accept").click();
    await flush();
    release();
    await flush();
    expect(opCount("pairing_accept")).toBe(1);
    expect(opCount("cancel_pairing_offer")).toBe(1);
    expect(outVal()).toBe("");
    $("devices-dialog").close();
    await flush();
    expect(opCount("cancel_pairing_offer")).toBe(1); // a normal close later adds nothing: nothing was live
  });

  test("review 4 and 5: a picture that is not a pairing code (a web address) shows the message inline, sends nothing, keeps the own offer", async () => {
    const { devices } = await boot();
    await openScreen();
    const file = $("pairing-qr-file") as unknown as FEl & { files: unknown[] };
    qrPx.next = rasterize(qrSvg("https://example.com/wifi?x=1", 3));
    file.files = [{}];
    file.dispatchEvent(new FEvent("change"));
    await flush();
    expect(opCount("pairing_accept")).toBe(0);
    expect(opCount("cancel_pairing_offer")).toBe(0);
    expect(outVal()).toBe("TIDE1:abcdef");
    expect($("pairing-message").hidden).toBe(false);
    expect(text($("pairing-message"))).toBe(devices.NO_QR_TEXT);
    $("devices-dialog").close();
  });

  test("review 4: a refused code shows its sentence inline in the pairing area, and the QR code comes back", async () => {
    const { devices } = await boot();
    await openScreen();
    rpc.ops.pairing_accept = () => {
      throw new Error(devices.CODE_INVALID_TEXT);
    };
    $("btn-pairing-input-toggle").click();
    ($("pairing-code-in") as unknown as { value: string }).value = "TIDE1:bad";
    $("btn-pairing-accept").click();
    await flush();
    expect(text($("pairing-message"))).toBe("This pairing code is no longer valid. Open Devices & sync again on the other device.");
    expect(outVal()).toBe("TIDE1:abcdef"); // the message survives the new offer
    $("devices-dialog").close();
    await flush();
    expect($("pairing-message").hidden).toBe(true); // leaving clears it
  });

  test("review 8: with no code shown (after a pairing) no line says to show or copy it", async () => {
    const { devices } = await boot();
    await openScreen();
    rpc.ops.pairing_offer_status = () => ({ status: "paired" });
    await devices.pollOffer();
    await flush();
    expect(text($("pairing-line"))).toBe("Load a picture of the code of your other device.");
    $("btn-pairing-input-toggle").click();
    expect(text($("pairing-line"))).toBe("Paste the code of your other device.");
    $("devices-dialog").close();
  });

  test("TR-14 a successful pairing shows the result card with the name and the safety number; Done hides it", async () => {
    await boot();
    $("btn-devices").click();
    await flush();
    $("btn-pairing-input-toggle").click();
    ($("pairing-code-in") as unknown as { value: string }).value = "TIDE1:abcdef";
    $("btn-pairing-accept").click();
    await flush();
    expect($("pairing-result").hidden).toBe(false);
    expect(text($("pairing-result-title"))).toBe("Paired with Laptop");
    expect(text($("pairing-result-number"))).toBe("Safety number: 11111 22222 33333. Check that Laptop shows the same number.");
    expect(text($("devices-log").children[0])).toContain("safety number 11111 22222 33333"); // kept in the log too
    $("btn-pairing-done").click();
    expect($("pairing-result").hidden).toBe(true);
  });

  test("TR-24 the code is pasted, never typed: the paste button fills the box from the clipboard; a refused clipboard says how to paste by hand", async () => {
    await boot();
    $("btn-devices").click();
    await flush();
    vi.stubGlobal("navigator", { clipboard: { readText: async () => "  TIDE1:from-the-clipboard\n" } });
    $("btn-pairing-paste").click();
    await flush();
    expect(($("pairing-code-in") as unknown as { value: string }).value).toBe("TIDE1:from-the-clipboard");
    vi.stubGlobal("navigator", { clipboard: { readText: async () => Promise.reject(new Error("denied")) } });
    $("btn-pairing-paste").click();
    await flush();
    expect(text($("devices-log").children[0])).toBe("The clipboard could not be read. Press and hold in the box, then choose Paste.");
    const box = $("pairing-code-in");
    expect(box.getAttribute("autocapitalize")).toBe("off");
    expect(box.getAttribute("spellcheck")).toBe("false");
    expect(text(box.closest("fieldset"))).not.toMatch(/\btype\b/i);
  });

  test("peer text is never HTML: a device name with markup stays text in the pairing card", async () => {
    await boot(360, { pairedRows: [peerRow("aaaa1111bbbb2222", "<img src=x onerror=alert(1)>")] });
    $("btn-devices").click();
    await flush();
    $("btn-pairing-input-toggle").click();
    ($("pairing-code-in") as unknown as { value: string }).value = "TIDE1:abcdef";
    $("btn-pairing-accept").click();
    await flush();
    expect(text($("pairing-result-title"))).toBe("Paired with <img src=x onerror=alert(1)>");
    expect($("pairing-result").querySelectorAll("img").length).toBe(0);
  });
});

describe("TR-15: Unpair", () => {
  test("TR-15 the panel text equals unpairPanelText (DC-27 4.1); Cancel and Unpair are two buttons in the stacked action box", async () => {
    await boot();
    const pd = await import("../frontend/paired_devices.ts");
    $("btn-devices").click();
    await flush();
    $("btn-paired-devices").click();
    await flush();
    const unpair = $("paired-devices-list").querySelectorAll("button").find((b) => text(b).startsWith("Unpair"))!;
    unpair.click();
    await flush();
    const want = pd.unpairPanelText("Laptop", false);
    const panel = $("paired-devices-list").querySelector(".unpair-panel")!;
    expect(text(panel.querySelector("h4, strong, p"))).toContain(want.heading);
    for (const line of want.lines) expect(text(panel)).toContain(line);
    expect(panel.querySelectorAll(".unpair-panel-actions button").map((b) => text(b))).toEqual([want.cancel, want.confirm]);
    expect(opCount("unpair_device")).toBe(0); // nothing happens until the second tap
  });
});

/** The code sets name and value as properties (a browser reflects them; this small DOM keeps them as plain fields). */
const radio = (key: string, value: string): FEl & { checked: boolean } =>
  env.doc.querySelectorAll("#options-body input").find((i) => (i as unknown as { name: string; value: string }).name === `opt-${key}` && (i as unknown as { value: string }).value === value) as FEl & { checked: boolean };

describe("TR-16: Options as a screen", () => {
  test("TR-16 only Look, Time format, Date & number format, Notifications, Upcoming appointments, Swipe to Week view, Reminders, About; no follow-system, tuning, tray or autostart", async () => {
    await boot();
    $("menu-options").click();
    await flush();
    expect($("options-dialog").open).toBe(true);
    expect(env.doc.querySelectorAll("#options-body h3").map((h) => text(h))).toEqual(["Look", "Time format", "Date & number format", "Notifications", "Upcoming appointments", "Swipe to Week view", "Reminders", "About"]);
    const all = text($("options-dialog"));
    expect(all).not.toMatch(/follow|automatic|tray|Start Tide with|Wait before syncing|Background check|Save|Cancel/i);
    expect(env.doc.getElementById("opt-sync-debounce")).toBeNull();
    expect(text($("options-body"))).toContain("Tide keeps your choice — it never changes on its own.");
    expect(text($("options-body"))).toContain("the next time you open Tide after closing it");
    expect($("opt-remind-hint").hidden).toBe(true); // 4.17a: its button exists only while something is off
    expect(env.doc.querySelectorAll("#options-dialog button").filter((b) => b.id !== "opt-remind-hint-open").map((b) => text(b))).toEqual(["←", "Close"]); // Back and the footer the phone hides
  });

  test("4.17a Reminders: with notifications off the line and the button to the settings show, also before the system question was asked", async () => {
    await boot();
    rpc.cmds.notification_permission_state = () => ({ enabled: false, needs_request: true, can_ask: true });
    $("menu-options").click();
    await flush();
    expect($("opt-remind-hint").hidden).toBe(false);
    expect(text($("opt-remind-hint-text"))).toBe("Notifications are off for Tide, so reminders will not show.");
    expect(text($("opt-remind-hint-open"))).toBe("Open settings");
    ($("opt-remind-hint-open") as unknown as { onclick: () => void }).onclick();
    expect(count("open_notification_settings")).toBe(1);
  });

  test("the two calendar choices are kept on this phone, not in the shell's settings, and redraw the calendar at once", async () => {
    await boot();
    $("menu-options").click();
    await flush();
    let redraws = 0;
    env.doc.addEventListener("tide:refresh", () => redraws++);
    for (const [key, value] of [["tide.coming_up", "off"], ["tide.week_side", "left"]] as const) {
      const r = radio(key, value);
      r.checked = true;
      r.dispatchEvent(new FEvent("change"));
    }
    await flush();
    expect([env.store.get("tide.coming_up"), env.store.get("tide.week_side"), redraws]).toEqual(["off", "left", 2]);
    expect(count("set_settings")).toBe(0);
    const keep = localStorage.setItem;
    localStorage.setItem = () => { throw new Error("full"); };
    const on = radio("tide.coming_up", "on");
    on.checked = true;
    on.dispatchEvent(new FEvent("change"));
    await flush();
    localStorage.setItem = keep;
    expect($("options-error").hidden).toBe(false);
    expect(radio("tide.coming_up", "off").checked).toBe(true); // shows what is really stored
  });
  test("TR-16 choosing Light sets data-theme and stores it at once, without a Save button, and keeps the other saved values", async () => {
    await boot();
    $("menu-options").click();
    await flush();
    const light = radio("general_theme", "light");
    light.checked = true;
    light.dispatchEvent(new FEvent("change"));
    await vi.waitFor(() => expect(count("set_settings")).toBeGreaterThan(0), { timeout: 5000 }); // the save loads a module first: slow on a busy machine
    await flush(); // a second, unwanted save would show up here
    const set = rpc.calls.filter(([c]) => c === "set_settings");
    expect(set.length).toBe(1);
    const sent = (set[0]![1] as { settings: Record<string, unknown> }).settings;
    expect(sent["general.theme"]).toBe("light");
    expect(sent["sync_debounce_seconds"]).toBe(10); // the record goes back whole: nothing else changes
    expect(sent["general.time_format"]).toBe("24h");
    expect(env.doc.documentElement.dataset.theme).toBe("light");
    expect(env.store.get("tide.theme")).toBe("light");
  });

  test("review 7: two quick choices are stored one after the other, so the second keeps the first", async () => {
    await boot();
    $("menu-options").click();
    await flush();
    let stored: Record<string, unknown> = (rpc.cmds.get_settings as () => Record<string, unknown>)();
    const release: Array<() => void> = [];
    rpc.cmds.get_settings = () => ({ ...stored });
    rpc.cmds.set_settings = (a) =>
      new Promise((res) => release.push(() => { stored = (a as { settings: Record<string, unknown> }).settings; res(null); }));
    const light = radio("general_theme", "light");
    light.checked = true;
    light.dispatchEvent(new FEvent("change"));
    const h12 = radio("general_time_format", "12h");
    h12.checked = true;
    h12.dispatchEvent(new FEvent("change"));
    await flush();
    expect(release.length).toBe(1); // the second save waits for the first
    release[0]!();
    await flush();
    release[1]!();
    await flush();
    expect(stored["general.theme"]).toBe("light");
    expect(stored["general.time_format"]).toBe("12h");
  });

  test("TR-16 the Notifications choice is stored as a yes/no under the same key the desktop uses", async () => {
    await boot();
    $("menu-options").click();
    await flush();
    const off = radio("general_notify_attention", "off");
    off.checked = true;
    off.dispatchEvent(new FEvent("change"));
    await flush();
    const sent = (rpc.calls.filter(([c]) => c === "set_settings")[0]![1] as { settings: Record<string, unknown> }).settings;
    expect(sent["general.notify_attention"]).toBe(false);
  });
});

describe("TR-26 pull down to sync, Sync now, the status lines (4.15)", () => {
  const grid = (): FEl => $("calendar-grid");
  const pull = (dy: number, dx = 10) => {
    touch(grid(), "touchstart", 180, 200);
    touch(grid(), "touchend", 180 + dx, 200 + dy);
  };

  test("TR-26 dy +80 dx 10 at the top calls sync_now once; dy +40 none; dy +80 at scrollTop 100 none; dy +80 dx 80 none", async () => {
    await boot();
    pull(40);
    pull(80, 80);
    grid().scrollTop = 100;
    pull(80);
    await flush();
    expect(count("manual_sync_now")).toBe(0);
    grid().scrollTop = 0;
    pull(80);
    await flush();
    expect(count("manual_sync_now")).toBe(1);
    emit("tide://sync-results", []);
    await flush();
  });

  test("TR-26 a second pull while the first sync runs does not start another; at the end the snackbar (role status) shows the status text as it is then", async () => {
    await boot();
    pull(80);
    await flush();
    pull(80);
    await flush();
    expect(count("manual_sync_now")).toBe(1);
    expect(["btn-sync-now-devices", "btn-sync-now-menu"].map((id) => [text($(id)), $(id).disabled])).toEqual([["Syncing…", true], ["Syncing…", true]]);
    expect($("snackbar").hidden).toBe(true);
    emit("tide://sync-results", [{ device_id: "aaaa1111bbbb2222", ok: true }]);
    await flush();
    expect($("snackbar").getAttribute("role")).toBe("status");
    expect($("snackbar").hidden).toBe(false);
    expect(text($("snackbar"))).toBe(text($("sync-status")));
    expect(text($("snackbar"))).toMatch(/^Synced with Laptop · /);
    expect(["btn-sync-now-devices", "btn-sync-now-menu"].map((id) => [text($(id)), $(id).disabled])).toEqual([["Sync now", false], ["Sync now", false]]);
    expect($("pull-indicator").hidden).toBe(true);
  });

  test("TR-26 round indicator: appears while pulling, turns ready at 64, spins while the sync runs, is gone at the end", async () => {
    await boot();
    const ind = $("pull-indicator");
    const move = (dy: number) => grid().dispatchEvent(new FEvent("touchmove", { touches: [{ clientX: 180, clientY: 200 + dy }] }));
    touch(grid(), "touchstart", 180, 200);
    move(10);
    expect(ind.hidden).toBe(true);
    move(40);
    expect(ind.hidden).toBe(false);
    expect(ind.getAttribute("data-state")).toBe("pulling");
    expect((ind.style as unknown as { getPropertyValue(k: string): string }).getPropertyValue("--pull")).toBe("0.625");
    expect(text($("pull-text"))).toBe("Pull down to sync");
    move(70);
    expect(ind.getAttribute("data-state")).toBe("ready");
    expect(text($("pull-text"))).toBe("Release to sync");
    touch(grid(), "touchend", 180, 270);
    await flush();
    expect(count("manual_sync_now")).toBe(1);
    expect(ind.hidden).toBe(false);
    expect(ind.getAttribute("data-state")).toBe("refreshing");
    expect(text($("pull-text"))).toBe("Syncing…");
    emit("tide://sync-results", [{ device_id: "aaaa1111bbbb2222", ok: true }]);
    await flush();
    expect(ind.hidden).toBe(true);
    expect(text($("snackbar"))).toMatch(/^Synced with Laptop · /);
  });

  test("TR-26 a pull released before 64 shows nothing and starts nothing", async () => {
    await boot();
    touch(grid(), "touchstart", 180, 200);
    grid().dispatchEvent(new FEvent("touchmove", { touches: [{ clientX: 180, clientY: 240 }] }));
    touch(grid(), "touchend", 180, 240);
    await flush();
    expect($("pull-indicator").hidden).toBe(true);
    expect(count("manual_sync_now")).toBe(0);
  });

  test("TR-26 no pull while a sheet or the drawer is open, or in a field", async () => {
    await boot();
    $("btn-menu").click();
    pull(80);
    await flush();
    expect(count("manual_sync_now")).toBe(0);
    $("btn-menu-close").click();
    $("btn-devices").click();
    await flush();
    pull(80);
    await flush();
    expect(count("manual_sync_now")).toBe(0);
  });

  test("4.15b Sync now button: one run at a time, a plain reason when the shell cannot start, and the buttons come back", async () => {
    await boot();
    rpc.cmds.manual_sync_now = () => {
      throw "sync already in flight";
    };
    const { syncNow } = await import("../frontend/sync_now.ts");
    expect(await syncNow()).toBe("A sync is already running.");
    rpc.cmds.manual_sync_now = () => {
      throw "no peers are paired";
    };
    expect(await syncNow()).toBe("No devices are paired yet.");
    expect(text($("btn-sync-now-menu"))).toBe("Sync now");
    expect($("btn-sync-now-menu").disabled).toBe(false);
  });

  test("4.15a the status text and its detail show as two visible lines, with the device lines wrapped as text", async () => {
    await boot(360, { pairedRows: [peerRow("aaaa1111bbbb2222", "Laptop"), peerRow("bbbb2222cccc3333", "Studio")] });
    const { refreshSyncStatus } = await import("../frontend/sync_status.ts");
    await refreshSyncStatus();
    expect(text($("sync-status"))).toMatch(/^Synced with 2 devices · /);
    expect($("sync-detail-menu").textContent.split("\n")).toEqual(["Laptop: Last sync 09:02: complete", "Studio: Last sync 09:02: complete"]);
    expect($("sync-detail-devices").textContent).toBe($("sync-detail-menu").textContent);
    expect(text($("devices-status-text"))).toBe(text($("sync-status")));
    // the status line comes first in the drawer block, then its detail, then the button
    const block = $("drawer-status").children.map((c) => c.id || c.className);
    expect(block[0]).toBe("sync-status");
  });
});

describe("4.15a the status line while Devices & sync is open", () => {
  test("a pairing and a sync that brought changes update it at once, not at the next 30 s check", async () => {
    await boot(360, { pairedRows: [] });
    const { initSyncStatus } = await import("../frontend/sync_status.ts");
    initSyncStatus();
    $("btn-devices").click();
    await flush();
    const shown = () => text($("devices-status-text"));
    await vi.waitFor(() => expect(shown()).toBe("No devices paired"));
    paired = [{ ...peerRow("aaaa1111bbbb2222", "Laptop"), last_sync: null as never }];
    ($("pairing-code-in") as unknown as { value: string }).value = "code";
    $("btn-pairing-accept").click();
    await vi.waitFor(() => expect(shown()).toBe("Not synced yet"), { timeout: 2000 });
    paired = [peerRow("aaaa1111bbbb2222", "Laptop")];
    emit("tide://data-changed", { applied: 1 });
    await vi.waitFor(() => expect(shown()).toMatch(/^Synced with Laptop/), { timeout: 2000 });
  });
});

describe("4.16 import and export on a phone", () => {
  test("TR-23 the import result is a bottom sheet with the report text, OK closes it; a failure is marked as one", async () => {
    const { imp } = await boot();
    await imp.importCalendar();
    expect($("result-dialog").open).toBe(true);
    expect(text($("result-title"))).toBe("Import complete");
    expect($("result-text").textContent).toBe(imp.importSummary({ created: ["a"], updated: [], unchanged: [], skipped: [], failed: [], notices: [], reminders: 0, losses: [] }));
    expect($("result-dialog").dataset.bad).toBe("0");
    expect(rpc.messages.length).toBe(0); // no native box on a phone
    $("result-ok").click();
    expect($("result-dialog").open).toBe(false);
    rpc.cmds.import_ics = () => {
      throw new Error("import_ics: cannot read /x");
    };
    await imp.importCalendar();
    expect(text($("result-title"))).toBe("Import failed");
    expect($("result-dialog").dataset.bad).toBe("1");
  });

  test("TR-23 export: success is a short snackbar and no sheet; a failure is the Export failed sheet", async () => {
    const { exp } = await boot();
    await exp.exportCalendar();
    expect(text($("snackbar"))).toBe("Calendar file ready.");
    expect($("result-dialog").open).toBe(false);
    expect(rpc.messages.length).toBe(0);
    rpc.cmds.export_ics = () => {
      throw new Error("not writable");
    };
    await exp.exportCalendar();
    expect($("result-dialog").open).toBe(true);
    expect(text($("result-title"))).toBe("Export failed");
  });

  test("desktop unchanged: at 900 px the same calls use the native message box and open no sheet", async () => {
    const { imp, exp } = await boot(900);
    await imp.importCalendar();
    await exp.exportCalendar();
    expect(rpc.messages.length).toBe(2);
    expect(($("result-dialog") as FEl).open).toBe(false);
    expect($("snackbar").hidden).toBe(true);
  });

  test("review 8: a sync that could not start leaves no end-of-sync listener behind", async () => {
    await boot();
    const before = (rpc.listeners.get("tide://sync-results") ?? []).length;
    rpc.cmds.manual_sync_now = () => {
      throw "no peers are paired";
    };
    const { syncNow } = await import("../frontend/sync_now.ts");
    await syncNow();
    expect((rpc.listeners.get("tide://sync-results") ?? []).length).toBe(before);
  });

  test("review 11: a second file replaces the open question; one Import tap imports once, the newest file", async () => {
    const { io } = await boot();
    const seen: string[] = [];
    const h = { importUri: async (u: string) => (seen.push(u), "ok") };
    io.askShareIn("content://media/1/first.ics", h);
    io.askShareIn("content://media/2/second.ics", h);
    expect(text($("share-title"))).toBe("Add appointments from second.ics?");
    $("share-import").click();
    await flush();
    expect(seen).toEqual(["content://media/2/second.ics"]);
    expect($("share-dialog").open).toBe(false);
  });

  test("TR-23 a file from another app: the question comes first, nothing is read, Cancel imports nothing; the name is shown as text", async () => {
    await boot();
    await flush();
    emit("tide://share-in", { uri: "file:///sdcard/x.ics" });
    emit("tide://share-in", { uri: 5 });
    await flush();
    expect($("share-dialog").open).toBe(false); // only content addresses count
    emit("tide://share-in", { uri: "content://media/42/%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E.ics" });
    await flush();
    expect($("share-dialog").open).toBe(true);
    expect(text($("share-title"))).toBe("Add appointments from <img src=x onerror=alert(1)>.ics?");
    expect($("share-title").querySelectorAll("img").length).toBe(0);
    expect(count("import_ics")).toBe(0);
    $("share-cancel").click();
    await flush();
    expect($("share-dialog").open).toBe(false);
    expect(count("import_ics")).toBe(0);
    expect(count("get_reminder")).toBe(0);
  });

  test("TR-23 Import on the question reads nothing yet: one plain sentence says it is not available in this version", async () => {
    await boot();
    await flush();
    emit("tide://share-in", { uri: "content://media/42/data" });
    await flush();
    expect(text($("share-title"))).toBe("Add appointments from this file?");
    $("share-import").click();
    await flush();
    expect(count("import_ics")).toBe(0);
    expect(text($("result-title"))).toBe("Import failed");
    expect(text($("result-text"))).toBe("Adding a calendar file from another app is not available in this version yet.");
  });
});

describe("DC-13 A.5 wording on a phone", () => {
  test("the exhausted notice says close and open again on a phone, and keeps the desktop sentence there", async () => {
    const { io } = await boot();
    expect(io.serviceExhaustedText(true)).toBe("Tide's background service keeps stopping. Close Tide and open it again. Sync and reminders are not working until then.");
    expect(io.serviceExhaustedText(true)).not.toMatch(/restart/i);
    expect(io.serviceExhaustedText(false)).toBe("Tide's background service keeps stopping. Please restart Tide. Sync and reminders are not working until then.");
  });
});
