// A2 (design 1.2, n8): "editing is off" while the restore warning or an identity mismatch is shown.
// One tiny holder, no DOM knowledge beyond ids: every edit entry point of the window asks isEditingOff() and the
// controls below are disabled. The backend refuses the writes as well (the guard at createLocalChange); this is
// the visible half.

/** The one sentence shown wherever editing is refused. The backend uses the same text. */
export const EDITING_OFF_LINE = "Editing is off until you Start fresh.";

/** Controls that add, change, delete or import. (Undo has no control in this version.) */
export const EDIT_CONTROL_IDS = ["btn-new", "menu-import", "ev-save", "ev-delete"] as const;

let off = false;

export function isEditingOff(): boolean {
  return off;
}

/** Turn editing off or on: disables/enables the controls, shows the line, and tells the window. */
export function setEditingOff(value: boolean): void {
  off = value;
  for (const id of EDIT_CONTROL_IDS) {
    const el = document.getElementById(id) as HTMLButtonElement | null;
    if (el === null) continue;
    // Each control keeps its own tooltip: remembered the first time it is turned off, put back when editing returns.
    if (value && el.dataset.defaultTitle === undefined) el.dataset.defaultTitle = el.title;
    el.disabled = value;
    el.title = value ? EDITING_OFF_LINE : el.dataset.defaultTitle ?? el.title;
  }
  document.body?.classList.toggle("editing-off", value);
  // The phone's "New event" button inside an empty day follows the same rule (DC-29 4.18c).
  // (a test double may have no querySelectorAll)
  const empties = typeof document.querySelectorAll === "function" ? document.querySelectorAll<HTMLButtonElement>(".day-empty-new") : [];
  for (const b of Array.from(empties)) {
    b.disabled = value;
    b.title = value ? EDITING_OFF_LINE : "";
  }
  const line = document.getElementById("editing-off-line");
  if (line !== null) {
    line.textContent = value ? EDITING_OFF_LINE : "";
    line.hidden = !value;
  }
}
