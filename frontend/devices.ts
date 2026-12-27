// Tide Devices & Sync surface: device identity, paired peers, pairing
// ceremony entry points, and manual "Sync now".
//
// Data access goes through Tauri `sync_op` passthrough (typed commands may
// replace it later). In a plain browser (vite dev without the shell) this
// module degrades honestly: buttons are disabled with a note.
type Json = Record<string, unknown>;

import { invoke } from "@tauri-apps/api/core";
import { shortId, type PairedDeviceEntry } from "./device-label.ts";
import { createNameEditor } from "./name_editor.ts";
import { manualSyncLine, type ManualSyncEntry } from "./sync_lines.ts";
import { isPhone } from "./phone.ts";
import { resetMode, setOfferCode, setOfferNote, setPairingMessage, showTextMode, toggleMode } from "./pairing_layout.ts";
import { decodeQrPixels, looksLikePairingCode } from "./pairing_qr.ts";
import { readImagePixels } from "./qr_image.ts";
import { CAMERA_OFF_TEXT, scanPairingCode } from "./scan.ts";
import { renderStartFreshBlock, startFreshRequest, type RestoreView } from "./restore_warning.ts";

/** Tauri `sync_op` passthrough; shared by the Devices and Sync Errors views. */
export async function syncOp<T = Json>(op: string, args: Json = {}): Promise<T> {
  // Same IPC mechanism as store.ts. In a plain browser (vite dev without the
  // shell) __TAURI_INTERNALS__ is absent -> degrade honestly.
  if (!("__TAURI_INTERNALS__" in globalThis)) {
    throw new Error("not running inside the Tide desktop shell");
  }
  return (await invoke("sync_op", { op, args })) as T;
}

interface DeviceInfo extends Partial<RestoreView> {
  /** Batch B (design 2.2.7): how many other devices this device keeps in its own changes (a normal group has fewer than 20). */
  device_clock_keys?: number;
  device_id: string;
  /** DC-28 §4.9 views (label computed by the sidecar, §4.7). */
  paired_peers: Array<PairedDeviceEntry & { short_id: string; paired_at: number }>;
  listening_port: number;
}

/** DC-28 own name as the shell stores it (config.toml "device_name", P9). */
export interface OwnDeviceName {
  device_name: string | null;
  /** P2: OS-family suggestion ("Linux PC", "Windows PC"); never the hostname. */
  suggestion: string;
}

/** DC-28 §4.3 (P3): the help text IS the consent statement. */
export const OWN_NAME_HELP = "Shown on devices you pair with from now on.";

/** Text of the "This device:" line's name part (P11: only place it shows). */
export function ownNameLineText(name: string | null): string {
  return name ?? "No name yet";
}

async function getOwnName(): Promise<OwnDeviceName> {
  if (!("__TAURI_INTERNALS__" in globalThis)) {
    throw new Error("not running inside the Tide desktop shell");
  }
  return (await invoke("get_device_name")) as OwnDeviceName;
}

async function renderOwnName(): Promise<void> {
  const nameEl = el<HTMLElement>("self-device-name");
  try {
    const own = await getOwnName();
    nameEl.textContent = ownNameLineText(own.device_name);
    nameEl.classList.toggle("muted", own.device_name === null);
  } catch (err) {
    console.warn("[tide] get_device_name unavailable:", err);
    nameEl.textContent = ownNameLineText(null);
  }
}

/**
 * DC-28 §4.4: edit the own name in place. Pre-filled with the saved name,
 * or with the P2 OS-family SUGGESTION, which is saved only on Save.
 */
async function openOwnNameEditor(): Promise<void> {
  const host = el<HTMLDivElement>("self-name-editor");
  if (host.childElementCount > 0) return; // already open
  let own: OwnDeviceName = { device_name: null, suggestion: "" };
  try {
    own = await getOwnName();
  } catch (err) {
    log(`Renaming isn't available right now: ${String(err)}`);
    return;
  }
  const editor = createNameEditor({
    initial: own.device_name ?? own.suggestion,
    help: OWN_NAME_HELP,
    save: async (value) => {
      await invoke("set_device_name", { name: value });
    },
    close: () => {
      host.textContent = "";
      void renderOwnName();
    },
  });
  host.appendChild(editor);
  editor.querySelector("input")?.focus();
}

function dlg(): HTMLDialogElement {
  return document.getElementById("devices-dialog") as HTMLDialogElement;
}

function el<T extends HTMLElement>(id: string): T {
  return dlg().querySelector(`#${id}`) as T;
}

function setBusy(b: boolean): void {
  el<HTMLButtonElement>("devices-busy").hidden = !b;
}

// The offer lifecycle (owner spec 2026-12-25): opening the screen creates an offer by itself and shows its QR code;
// leaving the screen (close, Back on a phone) cancels it. An expired offer is replaced silently while the screen stays open.
/** Bumped by every start and every end of an offer: an answer that arrives after that is stale and ignored. */
let offerGen = 0;
/** The core holds an offer of this device that this screen has not cancelled. */
let offerLive = false;
/** startOffer calls waiting for the core's answer. */
let creating = 0;

/** True while the clipboard may still hold the shown code (it carries a one-time secret). */
let codeOnClipboard = false;

/** Best effort: empty the clipboard when the offer ends, so the secret does not linger there. */
function forgetCopiedCode(): void {
  if (!codeOnClipboard) return;
  codeOnClipboard = false;
  navigator.clipboard?.writeText("").catch(() => {});
}

/** Copy the shown code so it can be moved to the other device. */
async function copyPairingCode(): Promise<void> {
  const out = el<HTMLTextAreaElement>("pairing-code-out");
  const status = document.getElementById("pairing-copy-status");
  if (!out?.value) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(out.value);
    ok = true;
  } catch {
    // WebKitGTK may refuse the async clipboard; the selection copy still works.
    out.select();
    ok = document.execCommand("copy");
  }
  if (ok) codeOnClipboard = true;
  if (status) status.textContent = ok ? "Copied." : "Select the code and press Ctrl+C.";
}

/**
 * The single text for every refused or ended pairing code (older format,
 * expired, used up, ended after wrong attempts, malformed). Mirrors
 * PAIRING_CODE_INVALID_MESSAGE in the backend.
 */
export const CODE_INVALID_TEXT = "This pairing code is no longer valid. Open Devices & sync again on the other device.";

/** The other device could not be reached (mirrors PAIRING_UNREACHABLE_MESSAGE). */
export const UNREACHABLE_TEXT =
  "The other device could not be reached. Check that both devices are on the same network, then try again.";

/** How often the shown code's state is checked while the dialog is open. */
export const OFFER_POLL_MS = 2000;
let offerPoll: ReturnType<typeof setTimeout> | null = null;

function stopOfferPoll(): void {
  if (offerPoll !== null) clearTimeout(offerPoll);
  offerPoll = null;
}

function scheduleOfferPoll(): void {
  stopOfferPoll();
  offerPoll = setTimeout(() => void pollOffer(), OFFER_POLL_MS);
}

/** Leaving the screen, or accepting another device's code: this device's own offer ends (cancel sent once). */
async function endOffer(): Promise<void> {
  offerGen++;
  stopOfferPoll();
  const wasLive = offerLive;
  offerLive = false;
  setOfferCode("");
  const status = document.getElementById("pairing-copy-status");
  if (status) status.textContent = "";
  forgetCopiedCode();
  if (wasLive) await syncOp("cancel_pairing_offer", {}).catch(() => {});
}

/** Create this device's offer and show its code. A failure shows the plain text with "Try again". */
async function startOffer(): Promise<void> {
  const gen = ++offerGen;
  stopOfferPoll();
  setOfferNote("");
  setOfferCode("");
  setBusy(true);
  creating++;
  try {
    const res = await syncOp<{ qr_text: string }>("pairing_offer", {});
    if (!dlg().open) {
      // The screen was left while the offer was being made: it must not outlive the screen.
      await syncOp("cancel_pairing_offer", {}).catch(() => {});
      return;
    }
    if (gen !== offerGen) {
      // Stale answer (an accept or a pause ended this offer while it was made). Unless a newer offer owns the core's
      // slot, it would stay open with nothing showing it.
      if (creating === 1 && !offerLive) await syncOp("cancel_pairing_offer", {}).catch(() => {});
      return;
    }
    offerLive = true;
    setOfferCode(res.qr_text);
    scheduleOfferPoll();
  } catch (err) {
    if (gen === offerGen) setOfferNote(`Couldn't create a pairing code: ${String(err)}`, true);
  } finally {
    creating--;
    setBusy(false);
  }
}


/**
 * Check the shown code once. An offer that ended (lifetime ran out, too many wrong attempts, a refused or failed
 * ceremony) is replaced by a new one, silently; a completed pairing refreshes the list and starts no new offer. Runs
 * only while the dialog is open.
 */
export async function pollOffer(): Promise<void> {
  offerPoll = null;
  if (!dlg()?.open) return;
  const gen = offerGen;
  let status: unknown;
  try {
    status = (await syncOp<{ status?: unknown }>("pairing_offer_status")).status;
  } catch {
    status = undefined; // try again on the next tick
  }
  if (gen !== offerGen) return; // the offer was ended or replaced while we asked
  if (status === "paired") {
    await endOffer();
    setOfferNote(PAIRED_NOTE);
    await renderDeviceInfo();
    return;
  }
  if (status === "ended" || status === "refused" || status === "cancelled" || status === "none") {
    if (status === "refused") log(REFUSED_OFFER_TEXT);
    offerLive = false;
    forgetCopiedCode();
    await startOffer();
    return;
  }
  scheduleOfferPoll(); // open, pairing, or not readable right now
}

/** Shown in place of the QR code after a pairing: the next offer starts when the screen is opened again. */
export const PAIRED_NOTE = "Paired. Open this screen again to pair another device.";

async function renderDeviceInfo(): Promise<void> {
  try {
    void renderOwnName();
    const info = await syncOp<DeviceInfo>("device_info");
    // DC-28 §4.7: the short id, a complete token (no "...", TD-032).
    el<HTMLElement>("self-device-id").textContent = shortId(info.device_id);
    // The id is for telling devices apart when asked; it stays out of the line itself.
    el<HTMLElement>("self-device-name").title = `Device id ${shortId(info.device_id)}`;
    // Owner (smoke test 2026-08-27): the listening port is dev noise —
    // hidden from the UI (still available in logs/debug).
    const portEl = el<HTMLElement>("self-listen-port");
    if (portEl.parentElement) portEl.parentElement.hidden = true;
    // A2: the restore warning, the identity-mismatch text and the Start fresh action ("This device" block).
    const sfHost = document.getElementById("start-fresh-block");
    if (sfHost !== null) {
      renderStartFreshBlock(
        sfHost,
        { restore_warning: info.restore_warning ?? null, identity_mismatch: info.identity_mismatch ?? null, identity_rebound: info.identity_rebound },
        info.paired_peers.length,
        { startFresh: () => startFreshRequest(syncOp) },
      );
      // A warning needs to be seen first; without one, Start fresh waits under "Recovery".
      const warned = Boolean(info.restore_warning || info.identity_mismatch);
      const slot = document.getElementById(warned ? "start-fresh-slot-top" : "devices-recovery");
      if (slot !== null && sfHost.parentElement !== slot) slot.appendChild(sfHost);
    }
    // Batch B (design 2.2.7): a plain line only above 500 entries; it appears after a forged-name flood, never in honest use.
    if (sfHost !== null) {
      let line = document.getElementById("clock-keys-line");
      if (line === null) {
        line = document.createElement("p");
        line.id = "clock-keys-line";
        line.className = "muted";
      }
      sfHost.after(line); // follows the Start fresh block wherever it moved
      const keys = info.device_clock_keys ?? 0;
      line.hidden = keys <= 500;
      line.textContent =
        keys > 500
          ? `This device's list of other devices has grown to an unusual size (${keys.toLocaleString("en-US")} entries; a normal group has fewer than 20). This points to a damaged or hostile paired device. Saving changes may soon stop working; your calendar stays readable.`
          : "";
    }
    document.dispatchEvent(new Event("tide:devices-changed")); // A2: a pairing may have just completed
    const list = el<HTMLDivElement>("peers-list");
    list.textContent = "";
    if (info.paired_peers.length === 0) {
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent =
        "No paired devices yet. Show the QR code on one device and load it on the other.";
      list.appendChild(p);
      return;
    }
    for (const p of info.paired_peers) {
      const row = document.createElement("div");
      row.className = "peer-row";
      const name = document.createElement("strong");
      name.textContent = p.label; // DC-28 §4.8: untrusted text, textContent only
      const id = document.createElement("span");
      id.className = "muted";
      id.textContent = `id ${shortId(p.device_id)}`;
      row.append(name, id);
      list.appendChild(row);
    }
  } catch (err) {
    console.warn("[tide] device_info unavailable:", err);
    el<HTMLElement>("self-device-id").textContent = "unavailable";
  }
}

/** True while an accept runs: a second tap must not send a second accept. */
let accepting = false;

function setAcceptControls(disabled: boolean): void {
  for (const id of ["btn-pairing-accept", "btn-pairing-scan", "btn-pairing-load-qr", "btn-pairing-paste"]) {
    const b = document.getElementById(id) as HTMLButtonElement | null;
    if (b) b.disabled = disabled;
  }
}

/** A pairing message shows in the pairing area (a phone shows the log far below); the log keeps the line too. */
function pairingMessage(text: string): void {
  setPairingMessage(text);
  log(text);
}

async function acceptPairing(fromQr?: string): Promise<void> {
  if (accepting) return;
  const input = el<HTMLTextAreaElement>("pairing-code-in");
  const text = fromQr ?? input.value.trim();
  if (!text) return;
  accepting = true;
  setAcceptControls(true);
  setPairingMessage("");
  setBusy(true);
  try {
    await endOffer(); // this device's own offer ends before it pairs as the accepting side
    const res = await syncOp<{ peer_device_id: string; safety_number: string }>(
      "pairing_accept",
      { qr_text: text },
    );
    // Same human sees both screens on one machine in practice; still verify
    // numbers match when both sides run locally. DC-28 §4.10: the label of
    // the new peer, never a truncated id.
    const who = await peerLabel(res.peer_device_id);
    log(`Pairing complete: paired with ${who} (safety number ${res.safety_number}).`);
    if (isPhone()) showPairingResult(who, res.safety_number);
    if (fromQr === undefined) input.value = "";
    setOfferNote(PAIRED_NOTE); // no new offer until the screen is opened again
    await renderDeviceInfo();
  } catch (err) {
    const card = document.getElementById("pairing-result");
    if (card) card.hidden = true;
    // DC-27 P10: a refused re-pair of an unpaired device shows the exact
    // sentence; every refused code shows the single code text. Both are
    // own local texts, never peer-supplied.
    const text = String(err);
    pairingMessage(
      text.includes(REVOKED_REPAIR_TEXT)
        ? REVOKED_REPAIR_TEXT
        : text.includes(CODE_INVALID_TEXT)
          ? CODE_INVALID_TEXT
          : text.includes(UNREACHABLE_TEXT)
            ? UNREACHABLE_TEXT
            : `Pairing didn't complete: ${text}`,
    );
    if (dlg().open) void startOffer(); // this device's own offer was ended above: the QR code comes back
  } finally {
    accepting = false;
    setAcceptControls(false);
    setBusy(false);
  }
}

/** DC-29 4.14: on a phone the end of a pairing is a card with the safety number, not only a log line. Text only. */
function showPairingResult(who: string, safetyNumber: string): void {
  const card = document.getElementById("pairing-result");
  if (!card) return;
  document.getElementById("pairing-result-title")!.textContent = `Paired with ${who}`;
  document.getElementById("pairing-result-number")!.textContent =
    `Safety number: ${safetyNumber}. Check that ${who} shows the same number.`;
  card.hidden = false;
  card.scrollIntoView?.({ block: "center" });
}

export const NO_QR_TEXT =
  "No pairing QR code was found in that picture. Try another picture, or use the pairing code instead.";

/** "Load QR image": read the picture, then pair exactly as "Pair device" does with the code found in it. */
async function loadQrImage(file: File | undefined): Promise<void> {
  if (!file || accepting) return;
  let code: string | null = null;
  try {
    const px = await readImagePixels(file);
    code = px ? decodeQrPixels(px.data, px.width, px.height) : null;
  } catch {
    code = null;
  }
  // A Wi-Fi or web-address QR code is not a pairing code: nothing is sent and this device's own offer stays.
  if (!code || !looksLikePairingCode(code.trim())) {
    pairingMessage(NO_QR_TEXT);
    return;
  }
  await acceptPairing(code.trim());
}

let scanning = false;

/** "Scan QR code": the camera reads the code, then pairing runs exactly as "Pair device" does. */
async function scanQrCode(): Promise<void> {
  if (accepting || scanning) return;
  scanning = true;
  setPairingMessage("");
  try {
    const r = await scanPairingCode();
    if (typeof r === "object") return await acceptPairing(r.code);
    if (r === "cancelled") return;
    showTextMode();
    document.getElementById("btn-pairing-input-toggle")?.focus(); // the scan button is hidden now; the box would open the keyboard
    if (r === "off") pairingMessage(CAMERA_OFF_TEXT);
  } finally {
    scanning = false;
  }
}

/** The code is about 300 characters and is never typed (DC-05): the clipboard fills the box. */
async function pasteCode(): Promise<void> {
  try {
    el<HTMLTextAreaElement>("pairing-code-in").value = (await navigator.clipboard.readText()).trim();
  } catch {
    log("The clipboard could not be read. Press and hold in the box, then choose Paste.");
  }
}

/** DC-28 §4.7 label of one paired peer; "Device <short id>" if unknown. */
async function peerLabel(deviceId: string): Promise<string> {
  try {
    const info = await syncOp<DeviceInfo>("device_info");
    const hit = info.paired_peers.find((p) => p.device_id === deviceId);
    if (hit && hit.label) return hit.label;
  } catch {
    /* fall through to the short id */
  }
  return `Device ${shortId(deviceId)}`;
}

/** TD-043: shown on the device whose code a removed device tried to use. */
export const REFUSED_OFFER_TEXT =
  "Pairing refused: the other device was unpaired earlier. Start it fresh, then create a new code here.";

/** DC-27 §4.13 P10 wording (mirrors REVOKED_REPAIR_MESSAGE in the sidecar). */
export const REVOKED_REPAIR_TEXT =
  "This device was unpaired earlier. To pair it again, start it fresh first.";

function log(msg: string): void {
  const box = el<HTMLDivElement>("devices-log");
  const line = document.createElement("div");
  line.textContent = msg;
  box.prepend(line);
}

// ---------------------------------------------------------------------------
// DC-24 §6.4 (2026-10-12): Windows firewall degraded-mode notice + Try again.
// The Rust shell emits tide://firewall-degraded when the firewall ruleset
// could not be established; this surfaces a persistent, dismissible notice
// in the Devices & Sync dialog with an explicit Try again button that
// invokes the retry_firewall command. Never auto-retries (§6.4: re-attempts
// only at the user's explicit action).
// ---------------------------------------------------------------------------

async function retryFirewall(): Promise<void> {
  const notice = document.getElementById("firewall-notice");
  const text = document.getElementById("firewall-notice-text");
  const btn = document.getElementById("firewall-retry") as HTMLButtonElement | null;
  setBusy(true);
  if (btn) btn.disabled = true;
  try {
    if (!("__TAURI_INTERNALS__" in globalThis)) throw new Error("not in shell");
    const { invoke } = await import("@tauri-apps/api/core");
    const ok = (await invoke("retry_firewall")) as boolean;
    if (ok) {
      notice!.hidden = true;
      log("Firewall: rules established — sync enabled.");
    } else {
      text!.textContent = FIREWALL_STILL_DEGRADED;
    }
  } catch (err) {
    text!.textContent = `${FIREWALL_STILL_DEGRADED} (${String(err)})`;
  } finally {
    setBusy(false);
    if (btn) btn.disabled = false;
  }
}

const FIREWALL_STILL_DEGRADED =
  "Windows Firewall rules could still not be created. Sync stays off until the rules exist.";

function wireFirewallNotice(): void {
  document
    .getElementById("firewall-retry")
    ?.addEventListener("click", () => void retryFirewall());
  // Listen for the shell's degraded event; show the notice with the
  // message text from the shell. Browser dev (no shell) never fires it.
  if ("__TAURI_INTERNALS__" in globalThis) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string>("tide://firewall-degraded", (ev) => {
          const notice = document.getElementById("firewall-notice");
          const text = document.getElementById("firewall-notice-text");
          if (notice && text) {
            text.textContent = ev.payload;
            notice.hidden = false;
          }
        }),
      )
      .catch((err) => console.warn("[tide] event listen unavailable:", err));
    // Manual Sync now: the shell sends the per-device results when the pass
    // is over; one line per device in the log of this dialog.
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<ManualSyncEntry[]>("tide://sync-results", (ev) => {
          for (const e of Array.isArray(ev.payload) ? ev.payload : []) {
            log(manualSyncLine(e.name ?? e.device_id, e));
          }
        }),
      )
      .catch((err) => console.warn("[tide] event listen unavailable:", err));
  }
}

/** A2: the banner's "Start fresh..." opens Devices & sync, where the action and its confirmation live. */
/** Opening the screen: the list is read, and this device's offer is created at once (its QR code shows first). */
function openScreen(): void {
  dlg().showModal();
  resetMode();
  setPairingMessage("");
  void renderDeviceInfo();
  void startOffer();
}

/** A2: the banner's "Start fresh..." opens Devices & sync, where the action and its confirmation live. */
export function openDevicesDialog(): void {
  openScreen();
}

export function initDevices(): void {
  document.getElementById("btn-devices")?.addEventListener("click", openScreen);
  document
    .getElementById("devices-close")
    ?.addEventListener("click", () => dlg().close());
  document
    .getElementById("btn-pairing-accept")
    ?.addEventListener("click", () => void acceptPairing());
  document.getElementById("btn-pairing-retry")?.addEventListener("click", () => void startOffer());
  document
    .getElementById("btn-pairing-copy")
    ?.addEventListener("click", () => void copyPairingCode());
  document.getElementById("btn-pairing-input-toggle")?.addEventListener("click", toggleMode);
  document.getElementById("btn-pairing-scan")?.addEventListener("click", () => void scanQrCode());
  document.getElementById("btn-pairing-load-qr")?.addEventListener("click", () => document.getElementById("pairing-qr-file")?.click());
  document.getElementById("pairing-qr-file")?.addEventListener("change", (e) => {
    const f = e.target as HTMLInputElement;
    const file = f.files?.[0];
    f.value = ""; // the same picture can be chosen again
    void loadQrImage(file);
  });
  document.getElementById("btn-pairing-paste")?.addEventListener("click", () => void pasteCode());
  document.getElementById("btn-pairing-done")?.addEventListener("click", () => {
    document.getElementById("pairing-result")!.hidden = true;
  });
  document
    .getElementById("btn-rename-self")
    ?.addEventListener("click", () => void openOwnNameEditor());
  // Leaving the screen cancels its offer (Back on a phone closes the dialog too). When the whole app closes, the
  // sidecar closes the offer itself (stdin-EOF shutdown).
  dlg()?.addEventListener("close", () => {
    void endOffer();
    setOfferNote("");
    setPairingMessage("");
    resetMode();
    const host = document.getElementById("self-name-editor");
    if (host) host.textContent = ""; // an unsaved rename is discarded
    const card = document.getElementById("pairing-result");
    if (card) card.hidden = true;
  });
  wireFirewallNotice();
}
