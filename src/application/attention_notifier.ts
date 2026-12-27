// Desktop notification when NEW conflicts or sync errors need the user
// (owner decision 2026-11-23, "1ab"). The toolbar hides the Conflicts and
// Sync errors buttons at zero, so a rise must also reach a user who is not
// looking at the window (Tide keeps running in the tray).
//
// Rules (owner defaults, 2026-11-23):
//   - Checked after every sync session that applied or set aside anything,
//     after the user resolves a conflict or sync error, and once a minute.
//   - Notify when a count RISES above the last count we knew about. Items
//     that already existed at startup are the baseline: no notification for
//     them (the toolbar shows them).
//   - At most one notification per kind per MIN_GAP_MS. A rise during the
//     pause is not lost: the baseline only moves when we notify (or when the
//     count falls), so the next check after the pause still sees it.
//   - Off switch: Options > General (general.notify_attention, default on).
//   - Known blind spot (review r2 N4, accepted): we compare totals, so if one
//     sync session resolves one item remotely and brings one new one, or a
//     rate-held rise is cancelled out by the user resolving others, the total
//     is unchanged and no notice is sent. The toolbar still shows the item.
//   - Counts and a pointer only. Never titles or device names: notification
//     text can be logged by the desktop, and calendar content must not leak.

export interface AttentionCounts {
  conflicts: number;
  syncErrors: number;
}

export interface AttentionDeps {
  read: () => AttentionCounts;
  deliver: (summary: string, body: string) => void;
  now: () => number;
  enabled: () => boolean;
  /** TD-010: whether anything is open; called at start and on each change, also while notifications are switched off. */
  onOpenChange?: (open: boolean) => void;
}

export const MIN_GAP_MS = 15 * 60_000;

type Kind = keyof AttentionCounts;

export function attentionMessage(kind: Kind, count: number): { summary: string; body: string } {
  const s = count === 1 ? "" : "s";
  if (kind === "conflicts") {
    return {
      summary: "Tide: appointments need a decision",
      body:
        `${count} appointment${s} changed on two devices at the same time. ` +
        "Open Tide to choose which version to keep.",
    };
  }
  return {
    summary: "Tide: some changes couldn't be applied",
    body:
      `${count} change${s} from your other devices couldn't be applied. ` +
      "Open Tide and review them under Sync errors.",
  };
}

export class AttentionNotifier {
  private known: AttentionCounts | null = null;
  // Assumed closed until told otherwise: no startup line when nothing is open (raw-stdio clients read line 1 as a reply).
  private open = false;
  private lastSent: Record<Kind, number> = { conflicts: -Infinity, syncErrors: -Infinity };

  constructor(private readonly deps: AttentionDeps) {}

  /**
   * Startup: take the current counts as the baseline (no notification).
   * If they can't be read, start from zero (review r1 M3-C): notifying about
   * an item that already existed beats silently swallowing a new one.
   */
  prime(): void {
    this.known = this.safeRead() ?? { conflicts: 0, syncErrors: 0 };
  }

  /** After a sync session: notify for each kind whose count rose. */
  check(): void {
    const cur = this.safeRead();
    if (cur === null) return;
    if (this.known === null) {
      this.known = cur; // first successful read is the baseline
      return;
    }
    for (const kind of ["conflicts", "syncErrors"] as const) {
      const before = this.known[kind];
      const now = cur[kind];
      if (now < before) {
        this.known[kind] = now; // resolved items lower the baseline
        continue;
      }
      if (now === before) continue;
      if (!this.deps.enabled()) {
        this.known[kind] = now; // switched off: absorb silently
        continue;
      }
      if (this.deps.now() - this.lastSent[kind] < MIN_GAP_MS) continue; // keep the rise pending
      const { summary, body } = attentionMessage(kind, now);
      try {
        this.deps.deliver(summary, body);
      } catch {
        /* best effort: a notification must never break a sync */
      }
      this.lastSent[kind] = this.deps.now();
      this.known[kind] = now;
    }
  }

  private safeRead(): AttentionCounts | null {
    let cur: AttentionCounts;
    try {
      cur = this.deps.read();
    } catch {
      return null;
    }
    const open = cur.conflicts > 0 || cur.syncErrors > 0;
    if (open !== this.open) {
      this.open = open;
      this.deps.onOpenChange?.(open);
    }
    return cur;
  }
}
