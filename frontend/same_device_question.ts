// A2 (design r3 1.5, N2 option 1): the question "Is this the same laptop starting fresh?" on the OLD entry's
// device. The words are one block here (test-visible). Names are untrusted text: textContent only.

export interface SameDeviceQuestion {
  old_device_id: string;
  new_device_id: string;
  name: string;
}

export const BTN_YES = "Yes, remove the old entry";
export const BTN_NO = "No, keep both";

/** The two lines of the question, with the announced name where the design puts <Laptop>. */
export function questionLines(name: string): string[] {
  return [
    `${name} has just paired as a new device. Is this the same laptop starting fresh?`,
    "If yes, Tide removes the old entry. Everything the old entry made stays here, including changes that have not reached every device yet. The old entry is cut off wherever this removal reaches: this device and the devices this device tells. To remove it everywhere, answer Yes on each of your devices.",
  ];
}

/** Render every open question into `host` (hidden when none). `answer` sends the reply; the list re-reads after. */
export function renderQuestions(
  host: HTMLElement,
  questions: SameDeviceQuestion[],
  answer: (q: SameDeviceQuestion, a: "yes" | "no") => Promise<void>,
  reload: () => void,
): void {
  host.textContent = "";
  host.hidden = questions.length === 0;
  for (const q of questions) {
    const box = document.createElement("div");
    box.className = "same-device-question";
    for (const l of questionLines(q.name)) {
      const p = document.createElement("p");
      p.textContent = l;
      box.appendChild(p);
    }
    const mk = (label: string, a: "yes" | "no"): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => {
        b.disabled = true;
        answer(q, a).then(reload, (err: unknown) => {
          const e = document.createElement("p");
          e.textContent = err instanceof Error ? err.message : String(err);
          box.appendChild(e);
          reload();
        });
      });
      return b;
    };
    box.append(mk(BTN_YES, "yes"), mk(BTN_NO, "no"));
    host.appendChild(box);
  }
}

/** Wire the main window: read at start and whenever Devices & sync refreshed (a pairing just completed). */
export function initSameDeviceQuestions(syncOp: (op: string, args: Record<string, unknown>) => Promise<unknown>): () => void {
  const host = document.getElementById("same-device-questions");
  const reload = (): void => {
    if (host === null) return;
    void syncOp("list_same_device_questions", {}).then(
      (r) => renderQuestions(host, (r as { questions?: SameDeviceQuestion[] }).questions ?? [], answer, reload),
      (err) => console.warn("[tide] same-device questions unavailable:", err),
    );
  };
  const answer = async (q: SameDeviceQuestion, a: "yes" | "no"): Promise<void> => {
    await syncOp("answer_same_device_question", { old_device_id: q.old_device_id, new_device_id: q.new_device_id, answer: a });
  };
  reload();
  document.addEventListener("tide:devices-changed", reload);
  return reload;
}
