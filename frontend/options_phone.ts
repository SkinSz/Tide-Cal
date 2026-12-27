// Options as a screen inside the app (DC-29 4.17). The desktop opens a separate window with Save and Cancel; a phone
// shows one scrolling page of choices from short fixed lists. Each choice is stored the moment it is picked (nothing
// to validate, so nothing to lose when Back is pressed). The sync tuning, the tray and the autostart choices are not
// shown: the phone's schedule is fixed by the product and it has neither a tray nor an autostart.
import { loadAbout, readGeneralChoices, saveGeneralChoice, type GeneralKey } from "./options.ts";
import { refreshReminderHint } from "./reminder_permission.ts";

const $ = (id: string): HTMLElement | null => document.getElementById(id);

interface Group {
  key: GeneralKey;
  title: string;
  choices: Array<[value: string, label: string]>;
  hint: string;
}

export const OPTION_GROUPS: Group[] = [
  {
    key: "general_theme",
    title: "Look",
    choices: [["dark", "Dark"], ["light", "Light"]],
    hint: "Pick how Tide looks. Tide keeps your choice — it never changes on its own.",
  },
  {
    key: "general_time_format",
    title: "Time format",
    choices: [["24h", "24-hour (13:45)"], ["12h", "12-hour (1:45 PM)"]],
    hint: "How times appear when you add or edit events. Calendar data is stored the same way either way.",
  },
  {
    key: "general_locale",
    title: "Date & number format",
    choices: [["system", "System default"], ["de", "31.12.2026 · 1.234,5"], ["en-GB", "31/12/2026 · 1,234.5"], ["en-US", "12/31/2026 · 1,234.5"]],
    hint: "How dates and numbers appear in the editor and in calendar headings, shown as day, month, year. Takes effect the next time you open Tide after closing it.",
  },
  {
    key: "general_notify_attention",
    title: "Notifications",
    choices: [["on", "On"], ["off", "Off"]],
    hint: "Tells you when appointments changed on two devices at once, or when changes from another device couldn't be applied. At most one message of each kind every 15 minutes. Appointment reminders are not affected.",
  },
];

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function showError(text: string): void {
  const box = $("options-error");
  if (!box) return;
  box.textContent = text;
  box.hidden = text === "";
}

function group(g: Group, current: string): HTMLElement {
  const sec = el("section", "opt-section");
  const h = el("h3", "", g.title);
  h.id = `opt-h-${g.key}`;
  const list = el("div", "opt-radios");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-labelledby", h.id);
  for (const [value, label] of g.choices) {
    const row = el("label", "opt-radio");
    const input = el("input");
    input.type = "radio";
    input.name = `opt-${g.key}`;
    input.value = value;
    input.checked = value === current;
    input.addEventListener("change", () => {
      if (!input.checked) return;
      const stored = g.key === "general_notify_attention" ? value === "on" : value;
      saveGeneralChoice(g.key, stored).then(
        () => showError(""),
        (err) => {
          showError(`Could not save this choice: ${String(err)}`);
          void fill(); // show what is really stored
        },
      );
    });
    row.append(input, el("span", "", label));
    list.append(row);
  }
  sec.append(h, list, el("p", "muted opt-hint", g.hint));
  return sec;
}

function about(): HTMLElement {
  const sec = el("section", "opt-section");
  sec.append(el("h3", "", "About"));
  for (const [label, id] of [["Version", "about-version"], ["Build", "about-build"], ["App build", "about-shell-build"]] as const) {
    const row = el("div", "opt-about-row");
    const value = el("span", "", "…");
    value.id = id;
    row.append(el("span", "opt-label", label), value);
    sec.append(row);
  }
  return sec;
}

/** Filled by refreshReminderHint (4.17a): what is off, with the button to the system setting. */
function reminderHintBox(): HTMLElement {
  const box = el("div");
  box.id = "opt-remind-hint";
  box.hidden = true;
  const line = el("p", "muted");
  line.id = "opt-remind-hint-text";
  line.setAttribute("role", "status");
  const open = el("button");
  open.id = "opt-remind-hint-open";
  open.type = "button";
  box.append(line, open);
  return box;
}

/** (Re)build the page from what the shell has stored. */
async function fill(): Promise<void> {
  const body = $("options-body");
  if (!body) return;
  let now: Record<GeneralKey, string> = { general_theme: "dark", general_time_format: "24h", general_locale: "system", general_notify_attention: "on" };
  let failed = "";
  try {
    const c = await readGeneralChoices();
    now = { ...c, general_notify_attention: c.general_notify_attention ? "on" : "off" } as Record<GeneralKey, string>;
  } catch (err) {
    failed = `Could not load the settings: ${String(err)}`;
  }
  const err = el("p", "dialog-error");
  err.id = "options-error";
  err.setAttribute("role", "alert");
  const reminders = el("section", "opt-section");
  reminders.append(
    el("h3", "", "Reminders"),
    el("p", "", "Reminders arrive as notifications on this phone."),
    reminderHintBox(),
  );
  body.replaceChildren(err, ...OPTION_GROUPS.map((g) => group(g, now[g.key])), reminders, about());
  showError(failed);
  void refreshReminderHint("opt-remind-hint", true, true);
  void loadAbout();
}

// Back from the system settings: the reminder line may no longer be true.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && ($("options-dialog") as HTMLDialogElement | null)?.open) void refreshReminderHint("opt-remind-hint", true, true);
});

/** menu.ts calls this on a phone instead of opening the Options window. */
export async function openOptionsScreen(): Promise<void> {
  const dlg = $("options-dialog") as HTMLDialogElement | null;
  if (!dlg) return;
  await fill();
  dlg.showModal();
}
