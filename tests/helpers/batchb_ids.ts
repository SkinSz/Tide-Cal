// Batch B (design B 2.2.2 and section 5, "testDeviceId"): fixture device ids in the REAL id format
// "d-" + 64 lowercase hex (DC-01 3.5 a, DC-05 2.2). Test files that used short fixture ids ("d-A", "d-p") and reach
// validateChangeRecord or the apply path move to this helper. Written by the batch B test author.
import { createHash } from "node:crypto";

export function testDeviceId(name: string): string {
  return "d-" + createHash("sha256").update(`tide-test-device|${name}`).digest("hex");
}
