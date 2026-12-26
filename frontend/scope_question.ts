// "This appointment only, or the whole series?" question, shown when a change
// to one date of a repeating appointment is saved, deleted or dragged.
// One shared native <dialog id="scope-dialog"> (modal: Tab stays inside it,
// Escape = Cancel, focus starts on the safe "Only this appointment" button and
// returns to where it was afterwards).

export type ScopeChoice = "occurrence" | "series";
export type ScopeKind = "save" | "delete" | "move" | "end";

const QUESTIONS: Record<ScopeKind, string> = {
  save: "Change only this appointment, or the whole series?",
  delete: "Delete only this appointment, or the whole series?",
  move: "Move only this appointment, or the whole series?",
  end: "End the series on this date? Later dates will be removed.",
};

let pending: ((c: ScopeChoice | null) => void) | null = null;
let returnTo: HTMLElement | null = null;

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function settle(choice: ScopeChoice | null): void {
  const resolve = pending;
  if (!resolve) return;
  pending = null;
  const d = el<HTMLDialogElement>("scope-dialog");
  if (d.open !== false) d.close();
  document.dispatchEvent?.(new CustomEvent("tide:sheets-changed")); // lift inert before focusing (the close event is async)
  const back = returnTo;
  returnTo = null;
  back?.focus?.();
  resolve(choice);
}

/** Wire the dialog's buttons once at startup (called from initDialog). */
export function initScopeQuestion(): void {
  el("scope-one").addEventListener("click", () => settle("occurrence"));
  el("scope-all").addEventListener("click", () => settle("series"));
  el("scope-cancel").addEventListener("click", () => settle(null));
  // Escape (or any other close) = Cancel.
  el("scope-dialog").addEventListener("close", () => settle(null));
}

/** Ask the question; resolves with the choice, or null for Cancel/Escape. */
export function askScope(kind: ScopeKind): Promise<ScopeChoice | null> {
  settle(null); // a stale question can never stay pending
  const d = el<HTMLDialogElement>("scope-dialog");
  el("scope-question").textContent = QUESTIONS[kind];
  // "end" has one real choice ("series" = End series here); the safe default focus is Cancel.
  const end = kind === "end";
  el("scope-one").hidden = end;
  el("scope-all").textContent = end ? "End series here" : "Whole series";
  el("scope-all").classList.toggle("danger", kind === "delete" || end);
  returnTo = (document.activeElement as HTMLElement | null) ?? null;
  return new Promise((resolve) => {
    pending = resolve;
    d.showModal();
    document.dispatchEvent?.(new CustomEvent("tide:sheets-changed"));
    el(end ? "scope-cancel" : "scope-one").focus();
  });
}
