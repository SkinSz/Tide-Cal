// A <select> stand-in for the hand-made DOM stubs of the dialog tests. It follows the standard HTMLSelectElement API the
// product uses: options, add(option, before), remove(index), option.remove(), option.selected, selectedIndex, and a value
// that is "" when it names no option. Not a test file.
interface El {
  children: any[];
  parentElement: any;
  appendChild(c: any): any;
  textContent: string;
}
export function attachSelect(sel: El & Record<string, any>, values: Array<[string, string] | string>, initial: string, mkOption: () => El & Record<string, any>): void {
  let current: any = null;
  let none = false;
  const adopt = (o: any): void => {
    Object.defineProperty(o, "selected", { configurable: true, get: () => current === o, set: (v: boolean) => { if (v) { current = o; none = false; } } });
    Object.defineProperty(o, "text", { configurable: true, get: () => o.textContent, set: (v: string) => { o.textContent = v; } });
    Object.defineProperty(o, "label", { configurable: true, get: () => o.textContent, set: (v: string) => { o.textContent = v; } });
  };
  const insert = (o: any, before: any): any => {
    if (o.parentElement) o.remove();
    const at = before === null || before === undefined ? -1 : typeof before === "number" ? before : sel.children.indexOf(before);
    o.parentElement = sel;
    if (at < 0 || at >= sel.children.length) sel.children.push(o); else sel.children.splice(at, 0, o);
    adopt(o);
    if (current === null && !none && sel.children.length === 1) current = o; // a browser selects the first option
    return o;
  };
  sel.appendChild = (o: any) => insert(o, null);
  sel.append = (...os: any[]) => { for (const o of os) insert(o, null); };
  sel.add = (o: any, before?: any) => { insert(o, before ?? null); };
  sel.insertBefore = (o: any, before: any) => insert(o, before);
  sel.remove = (i?: number) => { if (typeof i === "number") sel.children[i]?.remove(); };
  sel.replaceChildren = (...os: any[]) => { for (const c of sel.children.splice(0)) c.parentElement = null; current = null; for (const o of os) insert(o, null); };
  Object.defineProperty(sel, "options", { configurable: true, get: () => sel.children });
  Object.defineProperty(sel, "length", { configurable: true, get: () => sel.children.length });
  Object.defineProperty(sel, "selectedIndex", {
    configurable: true,
    get: () => (current && sel.children.includes(current) ? sel.children.indexOf(current) : none ? -1 : sel.children.length ? 0 : -1),
    set: (i: number) => { current = sel.children[i] ?? null; none = current === null; },
  });
  // DomEl declares `value` as an own field: redefine it as the select's accessor.
  Object.defineProperty(sel, "value", {
    configurable: true,
    get: () => (current && sel.children.includes(current) ? current.value : none ? "" : sel.children[0]?.value ?? ""),
    set: (x: string) => {
      const hit = sel.children.find((o) => o.value === String(x));
      current = hit ?? null;
      none = hit === undefined;
    },
  });
  for (const v of values) {
    const [value, label] = typeof v === "string" ? [v, v] : v;
    const o = mkOption();
    o.value = value; o.textContent = label;
    insert(o, null);
  }
  sel.value = initial;
}
