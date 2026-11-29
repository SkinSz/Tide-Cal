// A2 (design r3 1.5, N2 option 1): "Is this the same laptop starting fresh?"
//
// A question is OPEN for a pair (old entry, new entry) when both are still trusted with no valid revocation record,
// both announced the same name, and the new one was paired later. It is derived from the peers table, so a pending
// question survives a restart by itself. Only the answer "No, keep both" has to be remembered (a file in the data
// folder): "Yes" revokes the old entry, which closes the question by itself. Never asked for an entry that was
// already unpaired (it has a revocation record, so a later "yes, same laptop" can never undo that decision).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { isKnownRevoked } from "../security/revocation_store.ts";
import { writeFileAtomic } from "./restore_state.ts";

export const ANSWERS_FILE = "same_device_answers.json";

export interface SameDeviceQuestion {
  old_device_id: string;
  new_device_id: string;
  /** The name both announced (untrusted text: textContent only). */
  name: string;
}

export const NOT_OPEN_TEXT = "That question is no longer open.";

const key = (o: string, n: string): string => `${o}|${n}`;

/** The "No, keep both" answers; in memory only when there is no data folder. */
export class AnswerStore {
  private readonly answered = new Set<string>();
  constructor(private readonly dataDir: string | undefined) {
    if (dataDir === undefined) return;
    try {
      const p = join(dataDir, ANSWERS_FILE);
      if (existsSync(p)) {
        const list = JSON.parse(readFileSync(p, "utf8")) as unknown;
        if (Array.isArray(list)) for (const k of list) if (typeof k === "string") this.answered.add(k);
      }
    } catch {
      /* unreadable = nothing answered: the question is asked again, which is harmless */
    }
  }
  has(o: string, n: string): boolean {
    return this.answered.has(key(o, n));
  }
  addNo(o: string, n: string): void {
    this.answered.add(key(o, n));
    if (this.dataDir !== undefined) writeFileAtomic(join(this.dataDir, ANSWERS_FILE), JSON.stringify([...this.answered]));
  }
}

export function openQuestions(db: Database.Database, answers: AnswerStore): SameDeviceQuestion[] {
  const rows = db
    .prepare(
      `SELECT o.device_id AS old_device_id, n.device_id AS new_device_id, n.announced_name AS name
         FROM peers o JOIN peers n
           ON o.announced_name = n.announced_name AND o.device_id <> n.device_id
        WHERE o.status = 'trusted' AND n.status = 'trusted'
          AND o.announced_name IS NOT NULL AND o.announced_name <> ''
          AND (o.paired_at < n.paired_at OR (o.paired_at = n.paired_at AND o.device_id < n.device_id))
        ORDER BY n.paired_at, o.paired_at, o.device_id`,
    )
    .all() as SameDeviceQuestion[];
  return rows.filter(
    (q) => !isKnownRevoked(db, q.old_device_id) && !isKnownRevoked(db, q.new_device_id) && !answers.has(q.old_device_id, q.new_device_id),
  );
}
