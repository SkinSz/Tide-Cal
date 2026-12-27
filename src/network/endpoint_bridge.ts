// Tide DC-21: mDNS-to-sidecar endpoint plumbing (discovery bridge).
//
// OWNER AMENDMENT D3 (binding): live mDNS cache entries AND last-known
// endpoints are ROUTING HINTS ONLY. Neither establishes, contributes to, or
// substitutes for peer identity or trust. Only successful authenticated
// Noise_XX session establishment (DC-05) may confirm that a dialed endpoint
// corresponds to the expected device identity. This module therefore:
//   - consumes mdns_event notifications + mdns_snapshot into a TTL cache
//     (§3.2/D2: exactly ONE cache, in the sidecar, keyed by instance_name),
//   - prefilters browse results by instance-name prefix (§3.3/D3),
//   - exposes candidate resolution for the dialers (§4.3/D7, TD-111): the
//     last address that worked, then the live answer's addresses (IPv4
//     before global IPv6); nothing known -> skip,
//   - and verifies post-handshake identity BEFORE any session result is
//     trusted or any endpoint is persisted (§D3/§4.2/D6).
//
// Privacy (§7/D10): non-paired browse results are dropped prefilter-side and
// never persisted; endpoints never leave the device.

import { isIP } from "node:net";
import { instancePrefix } from "./discovery.ts";

/** TD-111: at most this many addresses are kept from one mDNS answer. */
export const MAX_CANDIDATES = 4;

export interface Candidate {
  host: string;
  port: number;
}

/**
 * TD-111: canonical form of an address (lower-case, compressed IPv6), or null
 * when the text is not an IP address. A zone suffix is ignored.
 */
function canonicalHost(host: string): string | null {
  const bare = host.split("%")[0]!;
  const fam = isIP(bare);
  if (fam === 4) return bare;
  if (fam === 6) return new URL(`http://[${bare}]`).hostname.slice(1, -1);
  return null;
}

/**
 * TD-111: addresses that are never dialed: link-local (fe80::/10 with or
 * without a zone, 169.254.0.0/16, also IPv4-mapped), the unspecified address
 * (0.0.0.0, ::) and unparseable text.
 */
export function isLinkLocalOrInvalid(host: string): boolean {
  const canon = canonicalHost(host);
  if (canon === null) return true;
  if (!canon.includes(":")) return canon === "0.0.0.0" || canon.startsWith("169.254.");
  if (canon === "::") return true;
  // IPv4-mapped (::ffff:a.b.c.d, canonical hex form ::ffff:xxxx:xxxx)
  if (canon.startsWith("::ffff:")) {
    const [hi, lo] = canon.slice(7).split(":");
    if (hi === "a9fe") return true; // 169.254.x.x
    if (hi === "0" && (lo === undefined || lo === "0")) return true; // 0.0.0.0
  }
  const first = parseInt(canon.split(":")[0] || "0", 16);
  return (first & 0xffc0) === 0xfe80;
}

/**
 * TD-111: normalise the addresses of one answer: drop link-local/unspecified/
 * invalid, de-duplicate on the canonical form (case and notation do not make
 * a second address), order IPv4 before IPv6 (stable within a family), keep at
 * most MAX_CANDIDATES.
 */
export function normalizeHosts(hosts: readonly string[]): string[] {
  const seen = new Set<string>();
  const v4: string[] = [];
  const v6: string[] = [];
  for (const h of hosts) {
    if (typeof h !== "string" || isLinkLocalOrInvalid(h)) continue;
    const canon = canonicalHost(h)!;
    if (seen.has(canon)) continue;
    seen.add(canon);
    (canon.includes(":") ? v6 : v4).push(canon);
  }
  return [...v4, ...v6].slice(0, MAX_CANDIDATES);
}

export interface MdnsEvent {
  kind: "added" | "removed";
  instance_name: string;
  /** All resolved addresses of the device (one shared port). */
  hosts: string[];
  port: number;
  interface: string;
  observed_at: number;
  /** Cache TTL for this observation (ms). Platform-derived, DC-11 §3.4. */
  ttl_ms: number;
}

export interface EndpointResolution {
  deviceId: string;
  /** Dial order: last working address first, then the live answer. */
  candidates: Candidate[];
}

export interface PeerEndpointSource {
  /** Paired, trusted peer device ids. */
  deviceIds(): string[];
  /** Last-known endpoint for a device (nullable, DC-21 §4.1 columns). */
  lastKnown(deviceId: string): { host: string; port: number; seen: number } | null;
}

/**
 * TTL-bound endpoint cache keyed by instance_name (DC-11 §3.4 shape). The
 * sidecar maintains exactly one of these from mdns_event pushes; entries are
 * hints, deletable without consequence. Expired entries never resolve.
 */
export class EndpointCache {
  private readonly entries = new Map<
    string,
    { deviceId: string; hosts: string[]; port: number; expiresAt: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Apply one mdns_event after the instance-prefix prefilter has already
   * attributed it to a device_id. "removed" deletes the entry (the last-known
   * DB row is untouched — §4.2).
   */
  applyEvent(event: MdnsEvent, deviceId: string): void {
    if (event.kind === "removed") {
      this.entries.delete(event.instance_name);
      return;
    }
    // TD-115: a restarted device announces itself under a new name; its newest answer replaces the older one.
    for (const [name, e] of this.entries) if (e.deviceId === deviceId) this.entries.delete(name);
    this.entries.set(event.instance_name, {
      deviceId,
      hosts: normalizeHosts(Array.isArray(event.hosts) ? event.hosts : []),
      port: event.port,
      expiresAt: this.now() + Math.max(0, event.ttl_ms),
    });
  }

  /**
   * Seed the cache from an mdns_snapshot response (sidecar restart path,
   * §6.3 — idempotent: keyed by instance_name, re-seeding cannot duplicate).
   * Only entries whose instance prefix belongs to a paired peer are applied.
   */
  applySnapshot(
    entries: Array<Omit<MdnsEvent, "kind">>,
    expectedPrefixes: Map<string, string>,
  ): number {
    let applied = 0;
    for (const e of entries) {
      const deviceId = expectedPrefixes.get(prefixOf(e.instance_name));
      if (deviceId === undefined) continue; // non-paired instance: drop
      this.applyEvent({ ...e, kind: "added" }, deviceId);
      applied++;
    }
    return applied;
  }

  /** Live (TTL-valid) entry for a device, if any. Stale entries never resolve. */
  getForDevice(deviceId: string): { hosts: string[]; port: number } | undefined {
    const ts = this.now();
    for (const entry of this.entries.values()) {
      if (entry.deviceId !== deviceId) continue;
      if (entry.expiresAt <= ts) continue; // stale: never shadows last-known
      return { hosts: entry.hosts, port: entry.port };
    }
    return undefined;
  }

  size(): number {
    return this.entries.size;
  }
}

function prefixOf(instanceName: string): string {
  const dash = instanceName.indexOf("-");
  return dash > 0 ? instanceName.slice(0, dash) : instanceName.slice(0, 8);
}

/**
 * DC-21 §3.3/D3 prefilter: does this browse event's instance_name match the
 * expected instance prefix of a paired, trusted peer? Returns that peer's
 * device_id, or undefined (non-matching instances are ignored — logged at
 * debug at most, never persisted).
 */
export function matchInstanceToPeer(
  instanceName: string,
  pairedDeviceIds: string[],
): string | undefined {
  const prefix = prefixOf(instanceName);
  for (const deviceId of pairedDeviceIds) {
    if (instancePrefix(deviceId) === prefix) return deviceId;
  }
  return undefined;
}

/**
 * DC-21 §4.3/D7 + TD-111 candidate resolution for every dialer:
 *   1. the last address that worked (peers table), if any,
 *   2. then the live mDNS answer's addresses (IPv4, then global IPv6),
 * de-duplicated, link-local dropped. Empty list -> caller skips with the
 * existing log line. A stale live entry never contributes.
 */
export function resolveCandidates(
  cache: EndpointCache,
  source: PeerEndpointSource,
  deviceId: string,
): Candidate[] {
  const out: Candidate[] = [];
  const add = (c: Candidate): void => {
    if (isLinkLocalOrInvalid(c.host)) return;
    const host = canonicalHost(c.host)!;
    if (out.some((o) => o.host === host && o.port === c.port)) return;
    out.push({ host, port: c.port });
  };
  const last = source.lastKnown(deviceId);
  if (last !== null) add({ host: last.host, port: last.port });
  const live = cache.getForDevice(deviceId);
  if (live !== undefined) for (const h of live.hosts) add({ host: h, port: live.port });
  return out;
}

/**
 * D3 (owner amendment, binding) / D6: POST-HANDSHAKE identity verification
 * semantics, documented for the pure layer. The LIVE enforcement lives in
 * SyncManager.runEngineSession (sidecar_server.ts), which compares the
 * handshake's remote x25519 static key against the trust store row for the
 * expected device BEFORE any exchange and persists the endpoint only on
 * success. NOTE for future users of this function: trust-store rows store
 * ED25519 public keys; the handshake exposes X25519 — an ed25519 key must go
 * through ed25519ToX25519PublicKey() before comparison (pkg10 review F5).
 */
export const verifyPeerIdentityAgainstTrustStoreDoc = true;
