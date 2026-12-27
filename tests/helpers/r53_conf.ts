// Conflict reading helpers for the r5.3 tests (thin wrappers over the A1 rig). Not a test file.
import { conflictFor, keepVersionOf, keepMine, listConflicts, openRecords } from "./a1_real.ts";
import type { RealSidecar } from "../real_sidecar.ts";
export { conflictFor, keepVersionOf, keepMine, listConflicts, openRecords };
export const noOpenConflictsOf = (d: RealSidecar): number => openRecords(d).length;
