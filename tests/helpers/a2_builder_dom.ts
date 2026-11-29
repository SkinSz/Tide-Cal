// A2 builder rig (not a test file): a minimal in-test DOM (the repo ships no jsdom) and drivers for the REAL
// frontend modules restore_warning.ts and editing_state.ts.
import {
  applyRestoreView, renderStartFreshBlock, startFreshRequest, type RestoreView,
} from "../../frontend/restore_warning.ts";
import { EDIT_CONTROL_IDS } from "../../frontend/editing_state.ts";

type Handler = (ev?: unknown) => void;
class FakeEl {
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  className = "";
  title = "";
  type = "";
  hidden = false;
  disabled = false;
  checked = false;
  dataset: Record<string, string> = {};
  private own = "";
  private handlers: Record<string, Handler[]> = {};
  constructor(public tagName: string, public id = "") {}
  get textContent(): string { return this.own + this.children.map((c) => c.textContent).join(" "); }
  set textContent(v: string) { this.children = []; this.own = v; }
  classList = {
    toggle: (c: string, on?: boolean): void => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      if (on ?? !set.has(c)) set.add(c); else set.delete(c);
      this.className = [...set].join(" ");
    },
  };
  appendChild(n: FakeEl): FakeEl { n.parent = this; this.children.push(n); return n; }
  append(...ns: Array<FakeEl | string>): void {
    for (const n of ns) {
      if (typeof n === "string") { const t = new FakeEl("#text"); t.own = n; this.appendChild(t); } else this.appendChild(n);
    }
  }
  addEventListener(ev: string, fn: Handler): void { (this.handlers[ev] ??= []).push(fn); }
  fire(ev: string): void { for (const h of this.handlers[ev] ?? []) h({}); }
  click(): void { if (!this.disabled) this.fire("click"); }
  all(): FakeEl[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  buttons(): FakeEl[] { return this.all().filter((e) => e.tagName === "button"); }
  byText(t: string): FakeEl { const hit = this.all().find((e) => e.tagName === "button" && e.textContent.trim() === t); if (!hit) throw new Error(`no button "${t}"`); return hit; }
}

function installDom(): { byId: Map<string, FakeEl>; body: FakeEl } {
  const byId = new Map<string, FakeEl>();
  const body = new FakeEl("body");
  for (const id of [...EDIT_CONTROL_IDS, "editing-off-line", "restore-banner"]) byId.set(id, new FakeEl(id.startsWith("btn") || id.startsWith("menu") || id.startsWith("ev-") ? "button" : "div", id));
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new FakeEl(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
    body,
  };
  return { byId, body };
}

export async function bannerFor(view: RestoreView) {
  const { byId } = installDom();
  const banner = byId.get("restore-banner")!;
  let opened = 0;
  applyRestoreView(view, banner as unknown as HTMLElement, { openStartFresh: () => { opened++; } });
  const explanation = banner.all().find((e) => e.className === "restore-explanation");
  const before = explanation?.hidden;
  if (banner.buttons().length > 0) banner.byText("What does this mean?").click();
  const after = explanation?.hidden;
  if (banner.buttons().length > 0) banner.byText("Start fresh...").click();
  return {
    hidden: banner.hidden,
    text: banner.all().filter((e) => e.tagName === "p").map((p) => p.textContent).join("\n"),
    buttons: banner.buttons().map((b) => b.textContent.trim()),
    explanation: explanation?.textContent ?? "",
    explanationHiddenBefore: before,
    explanationHiddenAfterClick: after,
    openedDevices: opened,
    disabledControls: EDIT_CONTROL_IDS.filter((id) => byId.get(id)!.disabled) as string[],
    editingOffLine: byId.get("editing-off-line")!.hidden ? "" : byId.get("editing-off-line")!.textContent,
  };
}

export async function blockFor(o: { pairedCount: number; view: RestoreView | null; walk?: boolean }) {
  installDom();
  const host = new FakeEl("div");
  const requests: Array<{ op: string; args: Record<string, unknown> }> = [];
  const rec = async (op: string, args: Record<string, unknown>): Promise<unknown> => { requests.push({ op, args }); return null; };
  renderStartFreshBlock(host as unknown as HTMLElement, o.view, o.pairedCount, { startFresh: () => startFreshRequest(rec) });
  const open = host.byText("Start fresh...");
  const out: Record<string, unknown> = {
    startDisabled: open.disabled,
    texts: host.all().filter((e) => e.tagName === "p" || e.tagName === "li").map((e) => e.textContent.trim()),
  };
  if (o.walk) {
    const panel = host.all().find((e) => e.className === "start-fresh-panel")!;
    out.panelHiddenBefore = panel.hidden;
    open.click();
    out.panelHiddenAfterOpen = panel.hidden;
    out.confirmTexts = panel.all().map((e) => e.textContent.trim());
    const go = panel.byText("Start fresh");
    const box = panel.all().find((e) => e.type === "checkbox")!;
    out.goDisabledUntilTick = go.disabled;
    go.click(); // a click on a disabled button does nothing
    out.requests = [...requests];
    box.checked = true; box.fire("change");
    out.goEnabledAfterTick = !go.disabled;
    go.click();
    await Promise.resolve();
    out.requestsAfterGo = [...requests];
    out.statusAfterGo = panel.all().filter((e) => e.tagName === "p").map((e) => e.textContent.trim()).find((t) => t.startsWith("Restarting"));
    // Cancel returns
    const panel2Host = new FakeEl("div");
    renderStartFreshBlock(panel2Host as unknown as HTMLElement, o.view, o.pairedCount, { startFresh: async () => undefined });
    const p2 = panel2Host.all().find((e) => e.className === "start-fresh-panel")!;
    panel2Host.byText("Start fresh...").click();
    p2.byText("Cancel").click();
    out.panelHiddenAfterCancel = p2.hidden;
  }
  return out as Record<string, any>;
}

/** One element standing for the question host (not a test). */
export async function questionRig() {
  installDom();
  const host = new FakeEl("div");
  (globalThis as Record<string, unknown>).document = {
    ...((globalThis as Record<string, unknown>).document as object),
    createElement: (tag: string) => new FakeEl(tag),
  };
  return { byId: { host } as Record<string, FakeEl> };
}

/** Each edit control keeps ITS OWN tooltip through off and on again (not the btn-new one, not the sentence). */
export async function tooltipRoundTrip() {
  const { byId } = installDom();
  for (const id of EDIT_CONTROL_IDS) byId.get(id)!.title = `own tooltip of ${id}`;
  const banner = byId.get("restore-banner")!;
  const warned: RestoreView = { restore_warning: { peerLabel: "L", peerId: "d", source: "session" }, identity_mismatch: null, editing_off: true };
  applyRestoreView(warned, banner as unknown as HTMLElement, { openStartFresh: () => undefined });
  const during = Object.fromEntries(EDIT_CONTROL_IDS.map((id) => [id, byId.get(id)!.title]));
  applyRestoreView({ restore_warning: null, identity_mismatch: null, editing_off: false }, banner as unknown as HTMLElement, { openStartFresh: () => undefined });
  const after = Object.fromEntries(EDIT_CONTROL_IDS.map((id) => [id, byId.get(id)!.title]));
  return { during, after };
}
