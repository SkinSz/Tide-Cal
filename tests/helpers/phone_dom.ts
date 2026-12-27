// A small DOM for the phone UI tests (the repo ships no jsdom/happy-dom, and a new
// dependency needs the owner's say). It parses the REAL frontend/index.html, so
// the order of elements is the one the app has. It is not a browser: no layout,
// no CSS. Selectors: tag, #id, .class, [attr], [attr=value], :not(...), descendant
// and child combinators, comma lists.
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Listener = (e: FEvent) => void;

export class FEvent {
  type: string;
  target: FNode | null = null;
  defaultPrevented = false;
  cancelable: boolean;
  bubbles: boolean;
  detail: unknown;
  stopped = false;
  [k: string]: unknown;
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    this.cancelable = Boolean(init.cancelable);
    this.bubbles = init.bubbles !== false;
    Object.assign(this, init);
  }
  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this.stopped = true;
  }
}
export class FCustomEvent extends FEvent {}

abstract class FNode {
  parentNode: FEl | null = null;
  listeners = new Map<string, Listener[]>();
  captures = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener, capture?: unknown): void {
    if (capture === true) {
      this.captures.set(type, [...(this.captures.get(type) ?? []), fn]);
      return;
    }
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  dispatchEvent(e: FEvent): boolean {
    e.target = this;
    const path: FNode[] = [];
    for (let n: FNode | null = this; n; n = n.parentNode) path.unshift(n);
    for (const n of path) if (!e.stopped) for (const fn of n.captures.get(e.type) ?? []) fn(e);
    for (let n: FNode | null = this; n && !e.stopped; n = n.parentNode) {
      for (const fn of [...(n.listeners.get(e.type) ?? [])]) fn(e);
      if (!e.bubbles) break;
    }
    return !e.defaultPrevented;
  }
  get parentElement(): FEl | null {
    return this.parentNode;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  abstract get textContent(): string;
  // A failing expect() prints its operands; the node graph is circular and huge, so print a short tag instead (else vitest can spin for hours).
  toJSON(): string {
    const e = this as unknown as { localName?: string; id?: string };
    return e.localName ? `<${e.localName}${e.id ? `#${e.id}` : ""}>` : "#text";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toJSON();
  }
}

class FText extends FNode {
  constructor(public data: string) {
    super();
  }
  get textContent(): string {
    return this.data;
  }
}

// --- selectors ----------------------------------------------------------------
interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: Array<{ name: string; value?: string }>;
  nots: Compound[];
}

function parseCompound(src: string): Compound {
  const c: Compound = { classes: [], attrs: [], nots: [] };
  let rest = src;
  const notRe = /:not\(([^)]*(?:\[[^\]]*\])?[^)]*)\)/g;
  rest = rest.replace(notRe, (_m, inner: string) => {
    c.nots.push(parseCompound(inner));
    return "";
  });
  const re = /(^[a-zA-Z][\w-]*|#[\w-]+|\.[\w-]+|\[[^\]]+\])/g;
  for (const m of rest.matchAll(re)) {
    const t = m[0];
    if (t[0] === "#") c.id = t.slice(1);
    else if (t[0] === ".") c.classes.push(t.slice(1));
    else if (t[0] === "[") {
      const [name, ...v] = t.slice(1, -1).split("=");
      c.attrs.push({ name: name!, value: v.length ? v.join("=").replace(/^["']|["']$/g, "") : undefined });
    } else c.tag = t.toLowerCase();
  }
  return c;
}

function matchCompound(el: FEl, c: Compound): boolean {
  if (c.tag && el.localName !== c.tag) return false;
  if (c.id && el.id !== c.id) return false;
  if (!c.classes.every((k) => el.classList.contains(k))) return false;
  if (!c.attrs.every((a) => (a.value === undefined ? el.hasAttribute(a.name) : el.getAttribute(a.name) === a.value))) return false;
  return !c.nots.some((n) => matchCompound(el, n));
}

type Step = { comb: " " | ">"; c: Compound };
function parseSelector(sel: string): Step[][] {
  return sel.split(/,(?![^\[]*\])/).map((g) => {
    const steps: Step[] = [];
    const tokens = g.trim().replace(/\s*>\s*/g, " > ").split(/\s+(?![^\[]*\])/);
    let comb: " " | ">" = " ";
    for (const t of tokens) {
      if (t === ">") comb = ">";
      else {
        steps.push({ comb, c: parseCompound(t) });
        comb = " ";
      }
    }
    return steps;
  });
}

function matchesSteps(el: FEl, steps: Step[], i: number): boolean {
  const s = steps[i]!;
  if (!matchCompound(el, s.c)) return false;
  if (i === 0) return true;
  if (s.comb === ">") return el.parentNode !== null && matchesSteps(el.parentNode, steps, i - 1);
  for (let p = el.parentNode; p; p = p.parentNode) if (matchesSteps(p, steps, i - 1)) return true;
  return false;
}

// --- elements -----------------------------------------------------------------
export class FEl extends FNode {
  ownerDocument: FDocument | null = null;
  attrs = new Map<string, string>();
  childNodes: FNode[] = [];
  innerHTMLValue = "";
  scrollTop = 0;
  style: Record<string, unknown> & { setProperty(k: string, v: string): void } = (() => {
    const props = new Map<string, string>();
    return Object.assign(Object.create(null), {
      props,
      setProperty: (k: string, v: string) => void props.set(k, v),
      getPropertyValue: (k: string) => props.get(k) ?? "",
    });
  })();
  constructor(public localName: string, owner: FDocument | null) {
    super();
    this.ownerDocument = owner;
  }
  get tagName(): string {
    return this.localName.toUpperCase();
  }
  // attributes and reflected properties
  getAttribute(n: string): string | null {
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string): void {
    this.attrs.set(n, String(v));
  }
  removeAttribute(n: string): void {
    this.attrs.delete(n);
  }
  hasAttribute(n: string): boolean {
    return this.attrs.has(n);
  }
  private bool(n: string, v: boolean): void {
    if (v) this.attrs.set(n, "");
    else this.attrs.delete(n);
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  set id(v: string) {
    this.setAttribute("id", v);
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }
  set hidden(v: boolean) {
    this.bool("hidden", v);
  }
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(v: boolean) {
    this.bool("disabled", v);
  }
  get open(): boolean {
    return this.hasAttribute("open");
  }
  get title(): string {
    return this.getAttribute("title") ?? "";
  }
  set title(v: string) {
    this.setAttribute("title", v);
  }
  get type(): string {
    return this.getAttribute("type") ?? "";
  }
  set type(v: string) {
    this.setAttribute("type", v);
  }
  get lang(): string {
    return this.getAttribute("lang") ?? "";
  }
  set lang(v: string) {
    this.setAttribute("lang", v);
  }
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => list().includes(c),
      add: (...cs: string[]) => void (self.className = [...new Set([...list(), ...cs])].join(" ")),
      remove: (...cs: string[]) => void (self.className = list().filter((c) => !cs.includes(c)).join(" ")),
      toggle: (c: string, force?: boolean) => {
        const on = force ?? !list().includes(c);
        if (on) this.classList.add(c);
        else this.classList.remove(c);
        return on;
      },
    };
  }
  get dataset(): Record<string, string | undefined> {
    const self = this;
    const key = (p: string | symbol) => "data-" + String(p).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
    return new Proxy({} as Record<string, string | undefined>, {
      get: (_t, p) => self.attrs.get(key(p)),
      set: (_t, p, v) => (self.attrs.set(key(p), String(v)), true),
      deleteProperty: (_t, p) => (self.attrs.delete(key(p)), true),
      has: (_t, p) => self.attrs.has(key(p)),
    });
  }
  get innerHTML(): string {
    return this.innerHTMLValue;
  }
  set innerHTML(v: string) {
    this.innerHTMLValue = v;
  }
  // tree
  get children(): FEl[] {
    return this.childNodes.filter((n): n is FEl => n instanceof FEl);
  }
  get nextSibling(): FNode | null {
    const sib = this.parentNode?.childNodes ?? [];
    return sib[sib.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(v: string) {
    this.replaceChildren(...(v === "" ? [] : [v]));
  }
  private adopt(n: FNode | string): FNode {
    const node = typeof n === "string" ? new FText(n) : n;
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    return node;
  }
  appendChild<T extends FNode>(n: T): T {
    const node = this.adopt(n);
    this.childNodes.push(node);
    return n;
  }
  append(...ns: Array<FNode | string>): void {
    for (const n of ns) {
      const node = this.adopt(n);
      this.childNodes.push(node);
    }
  }
  prepend(...ns: Array<FNode | string>): void {
    const first = this.childNodes[0] ?? null;
    for (const n of ns) this.insertBefore(typeof n === "string" ? new FText(n) : n, first);
  }
  insertBefore<T extends FNode>(n: T, ref: FNode | null): T {
    this.adopt(n);
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, n);
    return n;
  }
  removeChild(n: FNode): void {
    this.childNodes = this.childNodes.filter((c) => c !== n);
    n.parentNode = null;
  }
  replaceChildren(...ns: Array<FNode | string>): void {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...ns);
  }
  contains(n: FNode | null): boolean {
    for (let p: FNode | null = n; p; p = p.parentNode) if (p === this) return true;
    return false;
  }
  matches(sel: string): boolean {
    return parseSelector(sel).some((steps) => matchesSteps(this, steps, steps.length - 1));
  }
  closest(sel: string): FEl | null {
    for (let e: FEl | null = this; e; e = e.parentNode) if (e.matches(sel)) return e;
    return null;
  }
  querySelectorAll(sel: string): FEl[] {
    const out: FEl[] = [];
    const walk = (e: FEl) => {
      for (const c of e.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): FEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  // behaviour
  focus(): void {
    // like a browser: an element inside an [inert] subtree cannot take focus
    for (let n: FEl | null = this; n; n = n.parentNode as FEl | null) if (n.hasAttribute?.("inert")) return;
    if (this.ownerDocument && !this.hidden) this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new FEvent("click"));
  }
  scrollIntoView(): void {}
  /** Insert siblings right after this node (used by the delete confirmation and the editor chrome). */
  after(...ns: Array<FNode | string>): void {
    const parent = this.parentNode;
    if (!parent) return;
    let ref = this.nextSibling;
    for (const n of ns) {
      const node = typeof n === "string" ? new FText(n) : n;
      parent.insertBefore(node, ref);
    }
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  }
  showModal(): void {
    this.setAttribute("open", "");
  }
  close(): void {
    if (!this.open) return;
    this.removeAttribute("open");
    // like a browser: the close event is queued, not synchronous (so code must not rely on its handlers before the next task)
    queueMicrotask(() => this.dispatchEvent(new FEvent("close", { bubbles: false })));
  }
}

export class FDocument extends FEl {
  documentElement!: FEl;
  body!: FEl;
  activeElement: FEl | null = null;
  readyState = "complete";
  constructor() {
    super("#document", null);
    this.ownerDocument = this;
  }
  createElement(tag: string): FEl {
    return new FEl(tag.toLowerCase(), this);
  }
  createTextNode(data: string): FNode {
    return new FText(data);
  }
  getElementById(id: string): FEl | null {
    return this.querySelector(`#${id}`);
  }
}

// --- HTML ---------------------------------------------------------------------
const VOID = new Set(["meta", "link", "input", "br", "img", "hr"]);
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };
const decode = (s: string): string => s.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m]!);

function parseInto(doc: FDocument, html: string): void {
  const root = doc.createElement("html");
  doc.append(root);
  doc.documentElement = root;
  const stack: FEl[] = [root];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)/gi;
  for (const m of html.matchAll(re)) {
    const top = stack[stack.length - 1]!;
    if (m[1]) {
      const name = m[1].toLowerCase();
      while (stack.length > 1 && stack.pop()!.localName !== name);
    } else if (m[2]) {
      const name = m[2].toLowerCase();
      if (name === "html") {
        for (const a of m[3]!.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/g)) root.setAttribute(a[1]!, decode(a[2] ?? a[3] ?? a[4] ?? ""));
        continue;
      }
      const el = doc.createElement(name);
      for (const a of m[3]!.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/g)) el.setAttribute(a[1]!, decode(a[2] ?? a[3] ?? a[4] ?? ""));
      if (name === "body") doc.body = el;
      top.append(el);
      if (!VOID.has(name)) stack.push(el);
    } else if (m[4] !== undefined) {
      if (top.localName === "script" || top.localName === "style" || top.localName === "title") continue;
      top.append(decode(m[4]));
    }
  }
}

// --- environment --------------------------------------------------------------
export interface PhoneEnv {
  doc: FDocument;
  /** Change the window width/pointer; `change` listeners of matchMedia run. */
  setWidth(w: number): void;
  /** Landscape phone: a coarse pointer and a window shorter than 500 (width stays wide). */
  setLandscape(coarse: boolean, height: number): void;
  store: Map<string, string>;
  restore(): void;
}

/** Install document, window, matchMedia, localStorage and Event on globalThis, loaded from the real index.html. */
export function installDom(width = 360): PhoneEnv {
  const doc = new FDocument();
  parseInto(doc, readFileSync(join(import.meta.dirname, "../../frontend/index.html"), "utf8"));
  const store = new Map<string, string>();
  const mqListeners: Array<() => void> = [];
  let coarse = false;
  const winListeners: Array<[string, Listener]> = [];
  const win: Record<string, unknown> = {
    innerWidth: width,
    innerHeight: 800,
    addEventListener: (t: string, fn: Listener) => void winListeners.push([t, fn]),
    dispatchEvent: (e: FEvent) => winListeners.forEach(([t, fn]) => t === e.type && fn(e)),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  const g = globalThis as Record<string, unknown>;
  const saved = ["document", "window", "matchMedia", "localStorage", "Event", "CustomEvent"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const set = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  set("document", doc);
  set("window", win);
  set("Event", FEvent);
  set("CustomEvent", FCustomEvent);
  set("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  });
  set("matchMedia", (q: string) => ({
    // Only the phone query is modelled: a phone-width window matches it.
    matches:
      (q.includes("max-width: 599px") && (win.innerWidth as number) < 600) ||
      (q.includes("(pointer: coarse) and (max-height: 499px)") && coarse && (win.innerHeight as number) < 500),
    addEventListener: (_t: string, fn: () => void) => void mqListeners.push(fn),
  }));
  void g;
  return {
    doc,
    store,
    setWidth(w) {
      win.innerWidth = w;
      for (const fn of mqListeners) fn();
    },
    setLandscape(c, h) {
      coarse = c;
      win.innerHeight = h;
      for (const fn of mqListeners) fn();
    },
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete g[k];
      }
    },
  };
}

/** Let pending promise work and zero-delay timers finish. */
export const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

export function touch(target: FNode, type: "touchstart" | "touchend", x: number, y: number): void {
  const t = [{ clientX: x, clientY: y }];
  target.dispatchEvent(new FEvent(type, type === "touchstart" ? { touches: t } : { changedTouches: t }));
}

/** Document order of elements (for the reading-order tests). */
export function docOrder(doc: FDocument, ids: string[]): string[] {
  const seen: string[] = [];
  const walk = (e: FEl) => {
    for (const c of e.children) {
      if (ids.includes(c.id)) seen.push(c.id);
      walk(c);
    }
  };
  walk(doc.documentElement);
  return seen;
}
