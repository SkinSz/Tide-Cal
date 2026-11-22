// Test helper: run an engine session against a SCRIPTED peer that ends its
// stream while changes are still outstanding. The engine now reports that as
// SessionIncompleteError (DC-08 Appendix C.6: end of stream before the
// requested changes arrived is never a success). These older scenario tests
// assert on what the engine did with the scripted traffic, so they read the
// session's stats from the error.
import { SessionIncompleteError, type SessionStats, type SyncTransport } from "../src/sync/sync_engine.ts";

export async function runScripted(
  engine: { runSession(t: SyncTransport): Promise<SessionStats> },
  transport: SyncTransport,
): Promise<SessionStats> {
  try {
    return await engine.runSession(transport);
  } catch (e) {
    if (e instanceof SessionIncompleteError) return e.stats;
    throw e;
  }
}
