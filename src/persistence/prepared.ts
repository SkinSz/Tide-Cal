import type Database from "better-sqlite3";

// Statements are compiled once per connection: compiling per call dominated the apply path and the start-up
// materialisation pass (profile at 200,000 events: about half of the start-up time).
const prepared = new WeakMap<Database.Database, Map<string, Database.Statement>>();
export function prep(db: Database.Database, sql: string): Database.Statement {
  let m = prepared.get(db);
  if (m === undefined) prepared.set(db, (m = new Map()));
  let st = m.get(sql);
  if (st === undefined) m.set(sql, (st = db.prepare(sql)));
  return st;
}
