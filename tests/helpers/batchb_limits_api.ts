// The ONE place where the tests import the module batch B adds (design B 2.2.2): src/sync/record_limits.ts.
// Fixed API (the builder must implement exactly this):
//   export const MAX_RECORD_BYTES: number                    // 131072 by default (a release build: constant)
//   export function recordBytes(record: unknown): number     // DC-01 3.5 d
//   export function isDeviceId(s: unknown): boolean          // ^d-[0-9a-f]{64}$
//   export function checkRecordLimits(record: unknown): { kind: "record_too_large" | "field_too_long" | "bad_id"; field: string; limit: number; actual: number } | null
// plus, in src/sync/change_record.ts: validateChangeRecord throws ChangeRecordError with code "record_too_large"
// (a stub), "field_too_long", "bad_id"; a stub is { tide_stub: "too_large", size, change_id?, device_id?, local_seq? }.
// Until the module exists every test that calls this file fails (red), tsc reports exactly one error: this import.
import * as mod from "../../src/sync/record_limits.ts";

export interface Violation { kind: "record_too_large" | "field_too_long" | "bad_id"; field: string; limit: number; actual: number }
export const MAX_RECORD_BYTES: number = (mod as any).MAX_RECORD_BYTES;
export const recordBytes = (r: unknown): number => (mod as any).recordBytes(r);
export const isDeviceId = (s: unknown): boolean => (mod as any).isDeviceId(s);
export const checkRecordLimits = (r: unknown): Violation | null => (mod as any).checkRecordLimits(r);
