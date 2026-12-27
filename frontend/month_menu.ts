// The month list under the period label (owner 2026-12-27, phone and desktop): the twelve months of the year that is
// shown; choosing one jumps the month view there.
import { uiLocale } from "./device-label.ts";

const $ = (id: string): HTMLElement | null => document.getElementById(id);

/** True when it closed an open list (the Android back button asks). */
export function closeMonthMenu(refocus = false): boolean {
  const menu = $("month-menu");
  if (!menu) return false;
  menu.remove();
  $("cal-label")?.setAttribute("aria-expanded", "false");
  if (refocus) $("cal-label")?.focus?.({ preventScroll: true });
  return true;
}

export function initMonthMenu(hooks: { shown: () => { year: number; month: number }; go: (year: number, month: number) => void }): void {
  const label = $("cal-label");
  if (!label) return;
  const open = (): void => {
    const { year, month } = hooks.shown();
    const menu = document.createElement("div");
    menu.id = "month-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", `Months of ${year}`);
    const r = label.getBoundingClientRect();
    menu.style.top = `${r.bottom}px`;
    menu.style.left = `${r.left}px`;
    menu.style.maxHeight = `calc(100dvh - ${r.bottom + 8}px - var(--safe-bottom, 0px))`;
    const items = Array.from({ length: 12 }, (_, m) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "time-option" + (m === month ? " picked" : "");
      b.setAttribute("role", "menuitem");
      if (m === month) b.setAttribute("aria-current", "true");
      b.textContent = new Date(year, m, 1).toLocaleDateString(uiLocale(), { month: "long" });
      b.addEventListener("click", () => {
        closeMonthMenu(true);
        hooks.go(year, m);
      });
      menu.appendChild(b);
      return b;
    });
    menu.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (step === 0) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(at + step + 12) % 12]!.focus();
    });
    // Tab leaves the list: close it, or it would keep showing a year that the arrows may have left behind.
    menu.addEventListener("focusout", (e) => {
      const to = e.relatedTarget as Node | null;
      if (to && to !== label && !menu.contains(to)) closeMonthMenu();
    });
    document.body.appendChild(menu);
    label.setAttribute("aria-expanded", "true");
    items[month]!.focus();
  };
  const toggle = (): void => {
    if (!closeMonthMenu()) open();
  };
  label.addEventListener("click", toggle);
  label.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    toggle();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && closeMonthMenu(true)) e.preventDefault();
  });
  document.addEventListener("pointerdown", (e) => {
    const t = e.target as HTMLElement | null;
    if (!t?.closest?.("#month-menu, #cal-label")) closeMonthMenu();
  });
  window.addEventListener("resize", () => closeMonthMenu()); // its place under the label is no longer right
}
