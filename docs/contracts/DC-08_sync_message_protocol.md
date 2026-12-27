# TIDE DESIGN CONTRACT DC-08
# Synchronization Message Protocol
Status: APPROVED by project owner (2026-08-25); AMENDED v2 by project
        owner (2026-09-02) — see Appendix A (session-end barrier,
        CHANGES_ACK semantics). Amendment supersedes §3.4 rule 3 and
        §5.4 where they conflict.
AMENDED v4 (2026-11-27, owner-approved design A1): §3.5 CONFLICT_RECORDS is
        withdrawn; see the end of this file.
AMENDED v3 by project owner (2026-11-14, via DC-27 Appendix B). See
        Appendix B (additive "applied_upto" on the full-state carriers);
        supersedes the §3.6 clock rule for producers with a held cutoff.
AMENDED by project owner (2026-11-27, via DC-27 §4.16). See Appendix E
        (restore detection; paused device behaviour).
AMENDED by project owner (2026-11-29, design B sync robustness). See
        C.3/C.3.1 (frame limit, input bound), C.8 (tag "tide-sync/4"),
        C.11 (record limits and stubs), Appendix D (relay of set-aside
        originals, "storage_limit" and "runaway" outcomes) and Appendix F
        (normative numbers of batch B).
Depends on: Architecture Spec v0.3 §20, §21, §22, §23, §24, §30, §31;
            DC-01; DC-02; DC-03; DC-04; DC-05; DC-06; DC-07
Unblocks: sync engine implementation, revocation propagation (#8),
          full-state synchronization algorithm (#7) — as its carrier
Resolves: deferred decision #11 from Spec §30
          (exact synchronization message protocol)

==================================================
1. PURPOSE
==================================================

Defines the exact message protocol devices exchange during
synchronization: envelope format, message catalog, canonical session
flow, receive-side validation pipeline, and backpressure bounds.

Frozen constraints this contract implements:

  - Spec [15]/§24: JSON wire format. Every message is one JSON object.
  - Spec §20/INVARIANT 6: every message flows EXCLUSIVELY inside a
    completed DC-05 Noise_XX session between mutually trusted peers.
    There is no plaintext mode and no fallback.
  - INVARIANT 11: no central coordinator; both sides are symmetric
    pull-driven peers.
  - INVARIANT 14: safe under offline, delayed, duplicated, reordered
    delivery.

Core principle inherited unchanged from the whole contract series:
this protocol moves DATA only. It never decides trust (DC-05), never
resolves conflicts (deferred #12), never picks LWW winners ([21]),
and never carries identity claims beyond what the Noise handshake
already proved.

==================================================
2. PROTOCOL PRINCIPLES
==================================================

2.1  VERSIONED ENVELOPE

     Every message is exactly one JSON object:

         { "v": 1, "type": "<message_type>", ... type-specific fields }

     - "v" is the protocol version, integer, currently 1.
     - "type" is a string from the catalog in section 3.
     - No framing beyond "one JSON object per Noise transport
       message-stream boundary". Length-prefixing, chunking of large
       objects at the byte level, and similar concerns are transport
       IMPLEMENTATION DETAILS (section 9); they are not part of this
       contract and must be invisible to message semantics.

2.2  FORWARD COMPATIBILITY

     A receiver that encounters an unknown "type" MUST:
       a) log it (debug level),
       b) ignore the message entirely,
       c) continue the session normally.
     Unknown fields within known types are likewise ignored. This is
     what makes vN+1 rollout non-breaking for v1 receivers.

2.3  NO TRUST OR IDENTITY CLAIMS IN MESSAGES

     Device identity comes from the Noise static key verified during
     the DC-05 handshake (§6.1 V1-V4). NO message field may assert,
     override, or re-state who the sender is in any way that receiver
     logic trusts:

       - The receiver attributes every incoming message to
         peer_id = the authenticated Noise remote static key's
         device_id (DC-05 §2.2). Any device_id appearing inside a
         message body is DATA ABOUT THIRD PARTIES (producers,
         revoked devices), never a claim about the sender.
       - A message claiming to originate from a different device than
         the Noise peer is not an error to detect — the notion is
         meaningless; sender identity IS the Noise peer, period.

2.4  IDEMPOTENT PROCESSING EVERYWHERE

     Replays are always safe (INVARIANT 14):

       - Change records dedupe by change_id (DC-01 §4.2, DC-02 §7.1).
       - HELLO advertisement is a monotonic max-merge (DC-02 §4.2);
         receiving it twice changes nothing.
       - CHANGES_ACK applies element-wise max to lastKnownClock
         (DC-06 §2.1); duplicates are no-ops.
       - REVOCATION_RECORDS verify-and-store-once.
       - FULL_STATE_SNAPSHOT application sets applied_upto := sender
         clock by dominated merge (DC-02 §4.3 / DC-06 §3.4);
         re-applying the same snapshot converges identically.

     No message in this protocol has a side effect that is not
     idempotent under repetition.

==================================================
3. MESSAGE CATALOG
==================================================

All examples show wire JSON verbatim. Fields marked OPTIONAL may be
absent; all others are REQUIRED unless stated. Receivers MUST reject
(= quarantine/log per section 5) messages missing required fields or
carrying wrongly typed values — never guess.

--------------------------------------------------
3.1  HELLO
--------------------------------------------------

Sent by BOTH sides immediately after the session opens (post-
handshake, post-canSynchronize=ALLOW on both ends). Carries the
sender's current device_clock advertisement (DC-02 §2.1).

    {
      "v": 1,
      "type": "HELLO",
      "device_clock": { "d-phone": 200, "d-desktop": 9 }
    }

Rules:
  - Exactly one HELLO per side per session; a second HELLO on the
    same session is treated as malformed (logged, ignored).
  - The map keys are producer device_ids; values are integers >= 0.
  - On receipt, merge element-wise into local knowledge state per
    DC-02 §4.2 AND update lastKnownClock(peer) := element-wise max
    with the advertised clock (DC-06 §2.1 — advertisements come only
    from the peer itself over DC-05 transport).
  - The advertised clock feeds neededRanges computation (DC-02 §5)
    against our applied_upto/pending state.
  - hlc-style wall-clock data is deliberately ABSENT: cross-device
    clock synchronization is never required (Spec [21]; hlc is
    presentation-only).

--------------------------------------------------
3.2  CHANGES_REQUEST
--------------------------------------------------

Sent when we need ranges from the peer, computed via DC-02 §5
neededRanges(peerAdvertisedClock) against OUR knowledge state.

    {
      "v": 1,
      "type": "CHANGES_REQUEST",
      "ranges": [
        { "device_id": "d-phone",   "lo": 185, "hi": 200 },
        { "device_id": "d-desktop", "lo": 8,   "hi": 8 }
      ]
    }

Rules:
  - lo..hi are inclusive integer local_seq bounds of the PRODUCING
    device named by device_id. device_id here identifies a third-party
    producer whose changes the peer may hold (possibly as relay) —
    see §2.3; it is never a sender claim.
  - An empty "ranges" array is valid and means "nothing incremental
    needed"; it still elicits piggyback records (REVOCATION_RECORDS)
    if the sender has any pending.
  - A request for ranges of a device the RECEIVER has never heard of
    is answered with whatever matching records exist (likely none) —
    never an error.
  - Requests are bounded by section 6 limits.

--------------------------------------------------
3.3  CHANGES_BATCH
--------------------------------------------------

The answer to a CHANGES_REQUEST: an array of change records in exact
DC-01 shape, verbatim (relays NEVER rewrite them — DC-02 §6).

    {
      "v": 1,
      "type": "CHANGES_BATCH",
      "changes": [
        {
          "change_id": "d-phone:185",
          "device_id": "d-phone",
          "local_seq": 185,
          "entity_id": "e-a1b2...",
          "entity_type": "event",
          "field_path": "title",
          "operation": "set",
          "payload": { "value": "Dentist" },
          "hlc_timestamp": 1724600000123,
          "causality_clock": { "d-phone": 185, "d-desktop": 72 },
          "schema_version": 1
        },
        { "...": "... up to batch limit ..." }
      ],
      "remaining_ranges": [
        { "device_id": "d-phone", "lo": 193, "hi": 200 }
      ]
    }

Rules:
  - "remaining_ranges" is OPTIONAL. Present when the sender knows the
    requested span exceeds one batch limit (§6.1): it lists the
    sub-ranges NOT covered by this batch, so the receiver can issue
    precise continuation requests without recomputing blind.
  - Batching is SENDER-CHUNKED (the sender decides how to split),
    RECEIVER-DRIVEN CONTINUED (further chunks flow only in response
    to further CHANGES_REQUESTs). The receiver must never assume a
    single batch completes a range; it keeps issuing requests until
    neededRanges against the peer's clock is empty (or remaining_ranges
    tells it what is left).
  - Records inside one batch MAY arrive unordered relative to
    local_seq; ordering/gap handling is the receiver pipeline's job
    (section 5, steps 3-4), never the sender's obligation.
  - A batch answering a request may contain FEWER records than asked
    (records already compacted away, DC-06 §3) — absence of a record
    within a compacted region is legitimate, not an error. Absence
    INSIDE uncompacted history simply leaves the gap; the next
    anti-entropy round re-reports it (DC-02 §7.3).

--------------------------------------------------
3.4  CHANGES_ACK
--------------------------------------------------

Sent after applying (or buffering) a received batch. Confirms,
PER PRODUCER, the contiguous applied frontier reached. The
ACK feeds lastKnownClock on BOTH sides per DC-06 §2.1: the receiver
of an ACK learns what its peer has applied — learned exclusively
from peer-originated messages over DC-05 transport, never inferred.

    {
      "v": 1,
      "type": "CHANGES_ACK",
      "applied_upto": { "d-phone": 192, "d-desktop": 8 }
    }

Rules:
  - Values are per-producer contiguous frontiers (applied_upto
    semantics, DC-02 §2.2): ALL changes 1..value from that producer
    are applied contiguously. Buffered-but-unapplied records are NOT
    counted (they will appear once gaps fill).
  - Receiver merges into lastKnownClock(peer) by element-wise max
    (monotonic; DC-06 §2.1/§2.2). This is what eventually unlocks
    compaction (DC-06 §5) on both sides.
  - ACK covers only records from THIS session's batches. It is sent
    after each batch is fully processed, not coalesced across sessions.

--------------------------------------------------
3.5  CONFLICT_RECORDS — WITHDRAWN (2026-11-27)
--------------------------------------------------

There is no conflict-record message. A conflict is derived on every device
from the stored changes (DC-03 3.8); a resolution reaches other devices as
the resolution change itself in a normal CHANGES_BATCH (DC-03 4.2, 4.4;
DC-14 6.3). A receiver that gets a message of type CONFLICT_RECORDS treats
it as an unknown type (§5, TR-5): logged and ignored.

--------------------------------------------------
3.6  FULL_STATE_OFFER / FULL_STATE_ACCEPT / FULL_STATE_SNAPSHOT
--------------------------------------------------

Semantic handshake for full-state resynchronization per DC-06 §3.4.
WHEN to offer is deferred decision #7 (staleness thresholds); this
protocol only carries the exchange.

FULL_STATE_OFFER (potential sender -> potential receiver):

    {
      "v": 1,
      "type": "FULL_STATE_OFFER",
      "snapshot_clock": { "d-phone": 200, "d-desktop": 12 },
      "snapshot_size_hint_bytes": 482113
    }

  - snapshot_clock summarizes what the offered snapshot would contain
    (the offerer's current device_clock at snapshot time).

FULL_STATE_ACCEPT (receiver accepts; the trigger thresholds live in
#7, not here):

    {
      "v": 1,
      "type": "FULL_STATE_ACCEPT",
      "offer_snapshot_clock_digest": "<opaque echo/hint, informational>"
    }

FULL_STATE_SNAPSHOT (sender streams current state):

    {
      "v": 1,
      "type": "FULL_STATE_SNAPSHOT",
      "snapshot_clock": { "d-phone": 200, "d-desktop": 12 },
      "entities": [ { "...": "full current entity state incl. collections,
                             tombstone markers, member presence..." } ]
    }

Rules:
  - Snapshot content = CURRENT semantic state (Spec §11: including
    absence of deleted entities), NOT a replay of history.
  - On applying a snapshot, the receiver performs exactly the DC-06
    §3.4 clock exchange: applied_upto := dominated-merge with
    snapshot_clock (DC-02 §4.2/§4.3); subsequent HELLOs re-advertise
    the new device_clock, feeding every peer's lastKnownClock.
  - The snapshot REPLACES incremental state reconstruction but does
    NOT bypass validation: entities are converted to conforming
    records/state through the same structural checks (§5 step 2);
    invalid entries quarantine individually without failing the rest.
  - A snapshot does not auto-delete locally-resolved conflicts or
    quarantined diagnostics; conflict records survive full-state
    resync (DC-06 §1: compaction/resync never erases unresolved
    state).
  - Declining an OFFER (no ACCEPT) is silent; the session continues
    incrementally or closes. No NACK exists in v1.

--------------------------------------------------
3.7  REVOCATION_RECORDS
--------------------------------------------------
WITHDRAWN (DC-27 v4, project owner 2026-12-10): REVOCATION_RECORDS and
REVOCATIONS_ACK are no longer sent, handled or acknowledged. Unpairing is a
local fact and nothing travels. A session ends "revoked during session" only
when the user unpairs the current peer on this device (the engine notices at
its next message boundary and the session ends with the reason "removed").
The text below is history. Older builds are not handled (owner decision
2026-12-10: preview releases; to be reconsidered after v0.2).

Signed trust-revocation records per DC-05 §7, propagated through the
mesh (deferred #8 propagation strategy rides THIS message type).

    {
      "v": 1,
      "type": "REVOCATION_RECORDS",
      "revocations": [
        {
          "record": {
            "v": 1,
            "revoked_device_id": "d-tablet",
            "revoked_by_device_id": "d-desktop",
            "revoked_at_hlc": 1724600030000,
            "reason": "sold"
          },
          "signature": "<base64 Ed25519 detached signature>"
        }
      ]
    }

Rules:
  - Acceptance follows DC-05 §7.2 exactly: verify signature under the
    stored public key of revoked_by_device_id (which must be locally
    trusted). Forged/invalid records are dropped and logged; they are
    NOT quarantined as data (they are security events, logged as such).
  - IMMEDIATE ENFORCEMENT (mid-session rule): the moment a VALID
    revocation naming the CURRENT session peer is processed, the
    receiver stops exchanging further sync messages with that peer
    immediately — finish or abort the in-flight message, send no new
    requests/batches/ACKs, close the session cleanly. canSynchronize
    will return DENY_REVOKED on any future attempt (DC-05 §7.3/TR-11).
  - Revocations for OTHER (non-peer) devices are stored and forwarded
    opportunistically on later sessions (mesh propagation, #8).

--------------------------------------------------
3.8  PING / PONG
--------------------------------------------------

Optional keepalive. Timing, intervals, and timeouts are deliberately
UNSPECIFIED here (implementation/transport concern; also touched by
deferred #14 batching parameters).

    { "v": 1, "type": "PING", "nonce": 1724600040123 }
    { "v": 1, "type": "PONG", "nonce": 1724600040123 }

  - PONG echoes PING's nonce. Both are semantically inert; loss is
    harmless. They carry no state and must never gate correctness.

==================================================
4. SESSION FLOW (CANONICAL ANTI-ENTROPY EXCHANGE)
==================================================

Both sides run the SAME role. Each independently pulls what IT needs;
there is no coordinator, no master, no push authority (INVARIANT 11).
Trigger points (Spec §22: startup, foregrounding, network change,
discovery, local modification, manual) decide WHEN a session opens —
they belong to the background-process contract (#13/#14), not here.

Canonical sequence (A and B are symmetric; diagram shows one
direction plus the mirrored one):

    A                                          B
    |-- Noise_XX handshake (DC-05 §4/§6) ---->|
    |<-- complete, canSynchronize=ALLOW both -|
    |                                         |
    |-- HELLO(device_clock_A) --------------->|
    |<----------------------------- HELLO(device_clock_B)
    |                                         |
    | neededRanges(B_clock vs A state)        | neededRanges(A_clock vs B state)
    |                                         |
    |-- CHANGES_REQUEST(ranges_A_needs) ----->|
    |<-- CHANGES_BATCH(es) -------------------|
    |    apply: DC-02 gating + DC-03 detect   |
    |           + DC-04 collection/validation |
    |    quarantine invalid, buffer gapped    |
    |-- CHANGES_ACK(applied_upto) ----------->|  (feeds lastKnownClock(A))
    |                                         |
    |<-- CHANGES_REQUEST(ranges_B_needs) -----|
    |-- CHANGES_BATCH(es) ------------------->|
    |<-- CHANGES_ACK -------------------------|
    |                                         |
    |<-- REVOCATION_RECORDS (piggyback) ------|   (either direction,
    |                                         |    any order)
    |                                         |
    |   [optional FULL_STATE_OFFER/ACCEPT/SNAPSHOT per #7 thresholds]
    |   [optional PING/PONG keepalive]
    |                                         |
    |-- close --------------------------------|
    |   post-sync compaction sweep (DC-06 §5.2)

Properties:
  - SYMMETRY: steps between HELLOs execute concurrently in both
    directions; A pulling from B and B pulling from A are independent
    exchanges multiplexed over one session. Neither waits for the
    other's pull to start its own.
  - CONVERGENCE: each completed round strictly reduces the union of
    missing ranges (DC-02 §5); repeated opportunistic sessions reach
    eventual consistency (Spec §19 model).
  - A session may end at ANY point (crash, network loss, revocation).
    All state effects committed so far remain valid (idempotency,
    §2.4); the next session resumes purely from clock arithmetic —
    there is no session-level resume token, none is needed.

==================================================
5. RECEIVE-SIDE VALIDATION PIPELINE (ORDERED)
==================================================

Every inbound message passes these stages IN ORDER. Stages are
non-throwing: no input at any stage crashes the session.

  Stage 1 — ENVELOPE SCHEMA CHECK.
    Parse as JSON. Must be one object with integer "v" == 1 and
    string "type" in catalog. Unknown type -> log + IGNORE (§2.2),
    session continues. Wrong "v": if v > 1 (future), ignore message
    and log; if unparseable or v < 1, log + close session (fail
    closed on version mismatch — same posture as DC-05 §6.3).
    Missing/mistyped required fields on KNOWN types -> treat the
    whole message as malformed: log + drop it; continue session.

  Stage 2 — RECORD STRUCTURAL VALIDATION (per change record).
    Each entry of changes[] is validated independently against DC-01
    §2 structure and DC-04 §4.2 collection rules (operation set,
    member_id match/UUID form, forbidden whole-collection forms).
    Invalid records -> QUARANTINE durably per DC-04 §4.3 (reason code,
    received_at_hlc, sender_device_id = Noise peer, raw_record
    verbatim, except a record over the size limit, which is stored as
    its stub, C.11) WITHOUT breaking the session or the batch. Valid ones
    proceed. One bad record NEVER poisons a batch.

  Stage 3 — DEDUPE vs APPLIED/PENDING (DC-02 §7.1).
    seq <= applied_upto[producer] or (producer,seq) in pending ->
    duplicate: drop silently; still merge clocks (Stage-5 note).

  Stage 4 — CAUSAL ORDERING / GAP HANDLING (DC-02 §7.2/§4.4).
    seq == applied_upto+1 -> apply now, drain consecutive pending.
    Otherwise buffer in pending (bounded, §6.3).

  Stage 5 — DETECTION (DC-03 §3 / DC-04 §3) runs before mutation of
    the target value; conflicts become Conflict Records; concurrent
    pairs never overwrite (INVARIANT 7). Clock merges from BOTH
    applied and duplicate/dropped records follow DC-02 §4.2
    regardless of application outcome.

  Stage 6 — ACK ONLY WHAT WAS APPLIED OR BUFFERED-AND-COUNTABLE.
    CHANGES_ACK reports per-producer contiguous applied_upto reached
    this batch. Quarantined records do NOT advance applied_upto (they
    were not applied); they surface as observable quarantine counts
    (DC-04 §4.3c). If a quarantine creates a permanent hole in a
    producer's sequence, applied_upto stops below it and the next
    anti-entropy round will re-request — the sender re-sends, the
    record re-quarantines deterministically. This is intentional:
    ACKing unapplied data would let compaction destroy the only copy
    of a record the receiver refuses (violating INVARIANT 8 safety).

PARTIAL-BATCH APPLICATION SEMANTICS (normative summary):
    Within one CHANGES_BATCH, each record is processed through
    Stages 2-5 independently. Commit effects per record (SQLite
    transaction per record or per validated prefix — implementation
    choice, DC-07-compatible). Outcome classes per record:
      applied | buffered(pending) | duplicate-dropped |
      quarantined | superseded(dominated/tombstoned, DC-04 §5.2).
    The batch as a whole has NO atomicity requirement and NO
    all-or-nothing behavior. Malformed MESSAGES (Stage 1) are dropped
    wholesale because nothing in them was ever structured enough to
    apply; malformed RECORDS never take their siblings down.

==================================================
6. BACKPRESSURE AND BOUNDS
==================================================

6.1  BATCH LIMITS. A CHANGES_BATCH carries at most approximately
     256 change records or ~1 MiB of serialized JSON, whichever the
     sender hits first (exact constants are tuning parameters,
     deferred #14; the LIMITS themselves are normative). Senders MUST
     chunk; receivers MAY reject-as-malformed (log + drop batch,
     continue session) a grossly oversized batch.

6.2  RECEIVER THROTTLING. A receiver whose pending_changes table is
     near its configured bound MAY slow down by requesting smaller
     ranges per CHANGES_REQUEST (it controls the pump entirely —
     this is why continuation is receiver-driven, §3.3). There is no
     explicit negative-flow-control message in v1; throttling is
     expressed solely by asking for less.

6.3  NO UNBOUNDED BUFFERING. Pending buffers, quarantine, and
     batch-construction all STREAM FROM SQLITE (DC-07 tables are the
     only staging area). No implementation may accumulate a full
     sync payload in memory beyond one batch limit. Full-state
     snapshots likewise stream entity-by-entity under the same cap
     per message, using multiple FULL_STATE_SNAPSHOT messages with
     identical snapshot_clock until complete.

==================================================
7. WHAT THE PROTOCOL DELIBERATELY DOES NOT DO
==================================================

  - NO LWW anywhere. hlc_timestamp never selects winners ([21],
    DC-01 §4.4); no message field could even express a winner claim.
  - NO AUTOMATIC CONFLICT RESOLUTION. Conflicts travel as metadata;
    resolution is human (deferred #12) and propagates as an outcome
    record, never as a fresh overwrite decision.
  - NO DELETION OF DATA ON MALFORMED INPUT. Bad input quarantines;
    it never deletes local or remote state ("delete then resync" is
    forbidden forever).
  - NO TRUST DECISIONS. Trust lives in DC-05's store and gate; this
    protocol neither grants nor revokes trust except by RELAYING
    signed DC-05 §7 revocation records, which are verified against
    the pre-existing trust store.
  - NO CROSS-DEVICE CLOCK SYNCHRONIZATION REQUIREMENTS. Nothing in
    any message assumes synchronized wall clocks; hlc values are
    presentation/ordering aids only.
  - NO SERVER RELAY / COORDINATOR. Purely peer-to-peer mesh
    (INVARIANT 11); relaying is ordinary peer forwarding of verbatim
    records (DC-02 §6), not a service.
  - NO PUSH AUTHORITY. A peer can never make us apply anything; it
    can only answer our pulls. All application is locally gated.

==================================================
8. TESTABLE REQUIREMENTS
==================================================

TR-1  TWO-DEVICE CONVERGENCE: simulated devices A and B, both empty,
      random independent edit workloads, then one full anti-entropy
      session -> final SQLite semantic state (entities, collections,
      tombstones, conflict-record SET) byte-identical on both.

TR-2  THREE-DEVICE RELAY CONVERGENCE: topology P<->D<->T with NO
      direct P-T link (Spec §21); edits on all three converge
      identically everywhere via relaying alone; relayed records
      remain byte-identical end-to-end (DC-02 TR-4).

TR-3  DUPLICATE/REORDER/DELAY SAFETY: property test, >=500 randomized
      schedules (random duplication, permutation, artificial delays
      of messages across >=2 producers): final state and conflict
      set invariant to schedule (INVARIANT 14); zero crashes.

TR-4  PARTIAL-BATCH POISONING IMPOSSIBLE: a batch containing one
      structurally invalid record yields: exactly one quarantine
      entry (correct reason, verbatim raw_record), all valid siblings
      applied normally, session intact, ACK reflects only applied
      frontiers.

TR-5  UNKNOWN TYPE GRACE: injecting {"v":1,"type":"HOLOGRAM",...}
      mid-session logs and ignores it; session proceeds to normal
      completion; no error surfaces.

TR-6  HELLO FEEDS lastKnownClock: after a session, receiver's
      lastKnownClock(peer) equals element-wise max(previous, peer's
      advertised HELLO clock + peer's ACKs) exactly — no other input
      path can move it (DC-06 §2.1 exclusivity asserted negatively).

TR-7  MID-SESSION REVOCATION CUTOFF (v4: fires only on a local unpair of
      the current peer; no record is delivered): a valid
      REVOCATION_RECORDS naming the current peer stops all further
      exchange with that peer immediately (no subsequent
      requests/batches/ACKs observed on the wire); future sessions
      get DENY_REVOKED.

TR-8  (withdrawn 2026-11-27, replaced by DC-03 3.8 and DC-14 TR-4)
      CONFLICT CONVERGENCE FROM CHANGES: A and B produce a genuine scalar
      conflict; when C later receives both changes (directly or through
      either), C's open conflict has the same entity and the same
      participants as A's and B's, derived from the stored changes alone
      (no conflict message exists), in every arrival order.

TR-9  BATCH LIMIT + CONTINUATION: generating >256-change requests,
      sender chunks at the limit with remaining_ranges accurate;
      receiver drives continuation via repeated CHANGES_REQUESTs;
      final applied state identical to single-batch hypothetical;
      no batch ever exceeds the limit.

TR-10 NO PLAINTEXT OUTSIDE NOISE (static check): grep/lint/architecture
      test proves every serialization/send call site for sync
      messages sits downstream of the established Noise transport
      writer; no code path writes message bytes to a socket or log
      outside it (log output excludes message bodies by construction).

TR-11 VERSION MISMATCH FAILS CLOSED: a session where either side
      sends v != 1 on a known-type message (future v) gets those
      messages ignored with the session degrading gracefully; an
      UNPARSEABLE or lower-version envelope closes the session; no
      downgrade to any plaintext or legacy mode exists (extends
      DC-05 TR-8 to the message layer).

TR-12 IDEMPOTENT REPLAY: redelivering any captured legal message k>=1
      times, in any interleaving, leaves state identical to single
      delivery (covers HELLO, ACK,
      REVOCATION_RECORDS, FULL_STATE_SNAPSHOT).

TR-13 SNAPSHOT CLOCK EXCHANGE: after FULL_STATE_SNAPSHOT application,
      receiver applied_upto dominates snapshot_clock (DC-06 §3.4)
      and the next session's HELLO advertises accordingly; peers'
      lastKnownClock updates unlock compaction exactly per DC-06 §5.

==================================================
9. OUT OF SCOPE
==================================================

- Transport framing BELOW the JSON-object boundary (length-prefixes,
  Noise stream chunking, multiplexing details) -> implementation
  detail; only the "one JSON object per message" semantic boundary
  is contractual here.
- mDNS discovery mechanics -> network-layer contract (separate).
- Trigger scheduling: WHEN sessions open, intervals, debounce ->
  background-process contract (deferred #13/#14).
- Full-state threshold values and staleness policy deciding when to
  OFFER -> deferred decision #7 (this contract carries the handshake).
- UI presentation of conflicts -> deferred decision #12.
- Exact batching constants (256 records / 1 MiB) as tuned production
  values -> deferred decision #14 (limits' existence is normative
  here; values are tunable).
- Revocation propagation STRATEGY (who forwards what when) ->
  deferred decision #8; this contract provides the carrier message.

==================================================
10. OPEN ITEMS OWNED ELSEWHERE
==================================================

- When FULL_STATE_OFFER is emitted                    -> deferred #7
- How often sessions trigger and how pushes debounce  -> deferred #13/#14
- How revocations route through the mesh optimally    -> deferred #8
- Quarantine review UX                                -> future UI work
- Rekey cadence inside long-lived sessions            -> implementation,
  constrained by snow standard mechanisms (DC-05 §6.2)

==================================================
APPENDIX A — AMENDMENT v2: SESSION-END BARRIER
==================================================
Status: APPROVED by project owner (2026-09-02). Authored per
TD-017 (independent adversarial review F2): the c088023 implementation
repurposed CHANGES_ACK as a one-shot bidirectional session
terminator without amending this contract. This appendix
formalizes that behavior as normative. Where this appendix
conflicts with §3.4 rule 3 or §5.4, THIS APPENDIX WINS.

A.1  MOTIVATION

Per-batch ACKs (§3.4 rule 3 as originally written) interact badly
with the DC-08 root-cause fix of 2026-08-31: a responder that
finishes its own pull and tears down the shared session inside
the initiator's HELLO/pull setup window strands the initiator
mid-protocol. The session-end barrier joins the two engine runs'
lifetimes so neither side can dismantle the session while the
other still owes it traffic. Real-network experience (stall
root-cause doc 2026-08-31) showed the barrier is REQUIRED for
liveness; per-batch ACKs are not required for correctness (the
applied_upto frontier in ONE ACK carries the same information a
sequence of per-batch ACKs would, and max-merge is order-free
per INVARIANT 14).

A.2  CHANGES_ACK — AMENDED SEMANTICS (supersedes §3.4 rule 3)

  1. ONE ACK PER SESSION, JOINT TERMINATOR. Each side sends
     exactly ONE CHANGES_ACK per session, immediately after its
     own pull completes (before serving the peer's pull). The
     message content is UNCHANGED from §3.4: per-producer
     contiguous applied_upto frontiers.

  2. BARRIER MODE. After sending its own ACK, a side enters the
     barrier serve phase: it keeps serving the peer's pull
     (CHANGES_REQUEST / CHANGES_BATCH / FULL_STATE_OFFER /
     FULL_STATE_SNAPSHOT / REVOCATION_RECORDS)
     until it receives the peer's CHANGES_ACK — the JOINT
     TERMINATOR — or a clean EOF.

  3. BOUNDED POST-ACK DRAIN (TD-020). On receiving the peer's
     CHANGES_ACK the side does NOT exit immediately: it drains
     remaining in-flight sibling messages (REVOCATIONS_ACK, late
     batches) behind the terminator using a bounded poll loop
     (poll-count bound, NOT a time value; no timeout semantics
     changed). This prevents sibling-ack stranding (TRP-1/TRP-4b
     regression class). The drain's poll count is a tunable
     implementation constant (same class as §9 batching constants).
     The drain also keeps waiting, bounded by the 15 s idle limit,
     while a revocation answer (REVOCATIONS_ACK) is still due from
     the peer, so a revocation sent just before the terminator is
     not stranded.

  4. BARRIER-MODE APPLICATIONS ARE ACKED. Records the barrier
     serves to the PEER (batches the peer applies during the
     barrier phase) are covered by the PEER's own ACK — which the
     peer sends after its pull completes, i.e. potentially BEFORE
     this side's barrier applications reach it. Therefore: the
     peer's compaction knowledge for barrier-phase applications
     advances at the NEXT session's ACK, not this session's. This
     is accepted as the amendment's deliberate trade (bounded
     compaction unlock delay ≤ one session interval) in exchange
     for the liveness guarantee of A.2.2.

  5. TERMINATOR IDEMPOTENCE (INVARIANT 14). Receiving more than
     one CHANGES_ACK in a session is legal: the first in barrier
     mode triggers the drain; later ones are max-merged into
     lastKnownClock and otherwise ignored. Duplicated/reordered
     ACKs cannot double-apply or corrupt state.

A.3  STASH INTERACTION (normative clarification)

The engine's session-level message stash (traffic parked by the
DC-09 offer-exchange helpers) MUST be consulted by the barrier
serve loop and MUST be cleared at session start (TD-019 F3 root;
Pkg7 finding 1). A stashed CHANGES_ACK is a valid terminator.

A.4  WHAT DOES NOT CHANGE

  - ACK payload semantics (per-producer contiguous frontier) —
    §3.4 rules 1-2 unchanged.
  - lastKnownClock max-merge — §3.4 unchanged.
  - INVARIANT 14 (duplicated/reordered comms safe) — holds per
    A.2.5.
  - The §5.4 canonical flow diagram gains the barrier phase, but
    the message sequence within each direction is unchanged:
    HELLO → (push pull serve) → ACK → serve-until-peer-ACK.

A.5  AMENDMENT RATIONALE (process record)

Deviation discovered by independent adversarial review (TD-017,
2026-09-01). Owner decision 2026-09-02: AMEND THE CONTRACT, do
NOT rework the code to per-batch ACKs — rework would re-introduce
the responder-teardown race the barrier exists to prevent, for
zero functional gain in the homogeneous fleet. Barrier semantics
verified by: pkg5b/pkg7 test waves, three-device real-TCP harness
(7/7), full suite 705/705 (commit bc1a3de).

==================================================
APPENDIX B — AMENDMENT v3: DECLARED APPLIED FRONTIER
==================================================
Status: APPROVED by project owner (2026-11-14), via DC-27 Appendix B
option a). Rationale and evidence: DC-27 Appendix B (TD-041).

B.1  WIRE (additive, §2.2). FULL_STATE_OFFER and FULL_STATE_SNAPSHOT
     gain the field "applied_upto": the sender's per-producer
     contiguous applied frontier, same shape as CHANGES_ACK (§3.4),
     captured together with snapshot_clock:

         {
           "v": 1,
           "type": "FULL_STATE_SNAPSHOT",
           "snapshot_clock": { "d-phone": 200, "d-desktop": 12 },
           "applied_upto":   { "d-phone": 198, "d-desktop": 12 },
           "entities": [ ... ]
         }

     Every message of one snapshot stream carries the same value. A
     sender always includes it. It is read from the applied frontier,
     never from device_clock (snapshot_clock may cite causal context
     that the sender never applied).
B.2  RECEIVER. A receiver that holds a revocation cutoff (DC-05
     Appendix A.2) evaluates the field per DC-09 Appendix A: it may
     decline the offer (silent, as in §3.6) or not apply the snapshot.
     A receiver that holds no cutoff ignores the field; older
     receivers ignore it as an unknown field (§2.2).
B.3  CLOCK RULE. The §3.6 rule "applied_upto := dominated-merge with
     snapshot_clock" is unchanged except for a producer with a held
     cutoff C: from a snapshot, its applied_upto never rises above C
     nor above the sender's declared applied_upto for that producer
     (0 when missing) (DC-09 Appendix A.3).
B.4  OLDER SENDERS. A message without the field is valid. A receiver
     that holds a cutoff treats it as tainted (DC-27 Appendix B.4).

==================================================
APPENDIX C — AMENDMENT v4: MESSAGE SIZE, FRAGMENTATION, FAILURE SIGNALLING
==================================================
Status: APPROVED by project owner (2026-11-15). Drafted 2026-11-15
        (TD-064), revised after the owner decisions below and after the
        TD-064 blind review (session-end drain, memory bounds).
Owner decisions this appendix implements (binding input, 2026-11-15):
  - Fragmentation at the transport level, below every message type
    (snapshots included), with a reassembly cap of about 8 MiB per
    message.
  - Batches sized by bytes: about 1 MiB per CHANGES_BATCH, fragmented
    routinely; the 256-record count cap stays as a second bound.
  - Failures visible on BOTH peers: an engine or transport failure ends
    the connection with a reset; deliberate refusals keep the clean FIN.
    "Clean FIN after HELLO before the peer's CHANGES_ACK" stays a valid
    session end (Appendix A.2.2 unchanged).
  - No backwards compatibility (early alpha): no capability field, no
    compatibility matrix. Mismatched builds refuse each other at the
    handshake (C.8: Noise prologue "tide-sync/3" at that time, "tide-sync/4"
    since 2026-11-29, DC-05 §4, approved 2026-11-15).
  - Not in this change: a length bound on text fields (done later by
    batch B, C.11), a pull throttle for older peers, and the duplicate
    traffic of C.5.3 (separate technical-debt entry).
Evidence: TD-064 (docs/technical-debt.md), tests/td064_batch_size.test.ts,
          harness scenario large_backlog.

C.0  WHY THIS LIVES IN DC-08 (NOT DC-05)

     DC-05 §10 sends "sync message framing/envelope" to deferred decision
     #11, which is this contract. DC-08 §2.1 and §9 hold the current
     "no framing below the JSON object" statement and §6 holds the batch
     limits, so the change is made here. DC-05 §6.2/§6.3 (cipher,
     fail-closed rules) are unchanged and apply to every fragment.

C.1  WHAT THIS SUPERSEDES

     a) §2.1, third bullet ("No framing beyond one JSON object per Noise
        transport message ... implementation details"): REPLACED by C.2.
        One sync message is still one JSON object. It is carried either
        whole in one Noise transport message or in fragments (C.2).
     b) §9, first bullet (transport framing out of scope): REMOVED for
        the fragment layer. The 4-byte length prefix of the TCP carrier
        stays an implementation detail.
     c) §6.1 constants ("~256 records or ~1 MiB"): made exact by C.4 for
        CHANGES_BATCH. The normative rule "senders MUST chunk" stays.
     d) §6.3 "no implementation may accumulate a full sync payload in
        memory beyond one batch limit": NOT met by the current
        implementation and NOT changed by this appendix; C.3.1 states the
        real bounds. The reassembly buffer itself holds at most one
        message up to the cap (C.3) per inbound direction.
     e) TR-11 is extended by C.6 (failure signalling).

     Noise fact this appendix rests on: one Noise transport message
     carries at most 65,535 bytes of ciphertext, which is 65,519 bytes of
     plaintext plus the 16-byte ChaChaPoly tag (Noise spec §3). Before
     this appendix one sync message was exactly one Noise message
     (src/network/noise_transport.ts send(): one EncryptWithAd call), so
     any message over 65,519 bytes failed with "encrypt failed".

C.2  FRAGMENT WIRE FORMAT

     Scope: the sync-session transport (NoiseSessionTransport, both TCP
     roles and the in-memory loopback pair). NOT changed: the pairing
     ceremony's JSON channel (sync_runtime.ts makeJsonChannel; it never
     fragments, and its proof-frame cap, DC-05 Appendix B, stays) and the
     test-only wrapWithEncryption primitive.

     There is no negotiation. Every peer that implements this appendix
     can reassemble; peers that do not are not supported (owner decision,
     no backwards compatibility; see C.8 for how mismatched builds fail).

     The first byte of every decrypted Noise transport payload decides
     its kind:

       0x7B ("{")  WHOLE MESSAGE: the payload is one complete JSON
                   object, exactly as before this appendix.
       0x01        FRAGMENT: 16-byte header followed by data (below).
       anything    PROTOCOL VIOLATION → fail closed (C.3, C.6).
       else

     A sync message whose UTF-8 JSON is at most 65,519 bytes MUST be sent
     whole. A larger message up to the cap (C.3) MUST be fragmented.

     Fragment header (all integers unsigned, big-endian):

       offset size  field            rule
       0      1     kind             0x01
       1      1     flags            bit 0 = LAST; bits 1-7 MUST be 0
       2      2     reserved         MUST be 0
       4      4     message_id       per direction per session: 1 for the
                                     first fragmented message, +1 for
                                     each further one
       8      4     fragment_index   0 for the first fragment, +1 each
       12     4     total_length     full reassembled length in bytes;
                                     identical in every fragment of the
                                     message; > 65,519 and <= the cap
       16     n     data             n = 65,503 (= 65,519 - 16) for every
                                     fragment except the last; the last
                                     carries the rest (1..65,503 bytes)

     So a message of L bytes travels as ceil(L / 65,503) fragments, and
     the receiver can check every field exactly.

     Ordering: the fragments of one message are sent back to back. No
     other Noise message (whole or fragment) of the same direction may
     be sent between the first and the LAST fragment. The sender
     guarantees this by encrypting and queueing all fragments of one
     message in one uninterrupted step (no await between them). Delivery
     order is already enforced by the Noise nonce: a reordered, dropped
     or replayed frame fails the AEAD check (DC-05 §6.3). message_id and
     fragment_index are strict consistency checks, not a security
     mechanism.

     Reassembled payload: the concatenated data MUST be exactly
     total_length bytes, MUST start with "{", and is then handled exactly
     like a whole message (§5 stage 1 onward). Fragments are never
     passed to the engine one by one.

     Reassembly state belongs to the session transport, not to one
     receive() call: the engine may abandon a pending receive and start
     a new one (TD-019 F4), and the call that receives the LAST fragment
     returns the message.

C.3  REASSEMBLY CAP AND RECEIVER RULES

     Cap: MAX_MESSAGE_BYTES = 8,388,608 (8 MiB) of plaintext per message,
     a transport constant, the same on every peer. It is independent of
     the TCP carrier's per-frame limit, which applies to one Noise frame.
     AMENDED 2026-11-29 (batch B): after authentication the carrier
     limit is 65,535 bytes (one Noise frame, the Noise maximum), no
     longer 4 MiB; a frame header announcing more closes the connection
     at the header, before anything is buffered (the pre-authentication
     limit of 4 KiB, DC-05 §4, is unchanged).

     Sender: a message larger than the cap is NEVER sent. The sender
     fails the session (C.6) before encrypting anything, with the local
     error "<role>: message too large to send (<n> bytes, limit
     8388608)".

     Receiver, enforced in the session transport's receive path BEFORE
     any data is buffered:
       - first fragment: total_length > cap → violation, nothing
         buffered;
       - every fragment: data may not run past total_length.
     At most ONE message is in reassembly per direction per session: the
     reassembly buffer is at most one cap (8 MiB) per inbound direction.

C.3.1 MEMORY BOUNDS (REWRITTEN 2026-11-29, batch B, owner approved)

     The reassembly buffer is not the only buffer. As implemented:
       - outbound: the engine's send() only queues encrypted frames; the
         carrier pump writes them one at a time. One CHANGES_REQUEST
         answer is queued whole, so the outbound queue holds up to every
         record the peer asked for in one request (in the worst case the
         whole database, about 1.07x its JSON size with fragment headers
         and tags), plus the duplicate answers of C.5.3. Bound: the data
         requested, which the storage bounds of Appendix F limit; there
         is no separate outbound queue bound.
       - inbound: at most 2 unread frames and 8 MiB per connection wait
         for the session. The TCP framing adapter is pull-based: it
         cuts a frame out of its raw buffer only when the session reads
         one, and it PAUSES the socket while a complete frame waits and
         the session queue is full; the receive path resumes it when no
         complete frame is buffered. A post-authentication frame header
         above 65,535 bytes closes the connection (C.3). Once the local
         session has finished or is refused, all further input is read
         and discarded (the socket is resumed and further bytes are
         dropped), starting at the beginning of the session's end
         handling, so a peer that is still draining its own queue after
         this side's engine finished is never stalled; nothing arriving
         after the engine finished is used (Appendix A; later frames
         are C.5.3 duplicates). The engine never waits on a write (send()
         only queues), so no wait cycle exists. Detection of FIN or error
         does not depend on discard mode.
       - sessions: the number of inbound sessions past the trust gate
         and of sockets per state is bounded (DC-05 B.17).
     The per-connection inbound bound is therefore 2 x 65,535 bytes in
     the session queue plus the framing buffer plus one message in
     reassembly (8 MiB, C.3), independent of what the peer sends.
     Replaced text: the earlier version stated that the socket never
     pauses and that the inbound bound was "what the peer sends before
     this side reads it"; that was TD-068 and is withdrawn.

     Every case below is a PROTOCOL VIOLATION. The reassembly buffer is
     discarded, nothing from the partial message reaches the engine, the
     transport is dead (DC-05 §6.3), and the session fails per C.6
     (connection reset):
       - overflow: total_length > cap, or data beyond total_length;
       - total_length <= 65,519 (a small message must be sent whole);
       - wrong message_id (not previous + 1), wrong fragment_index (not
         previous + 1, or not 0 on a new message), total_length changed
         between fragments, reserved or unknown flag bits set;
       - interleaving: a whole message ("{") arriving while a message is
         incomplete;
       - truncation: LAST set before total_length bytes arrived, or
         total_length bytes arrived without LAST, or a non-last fragment
         with data length other than 65,503;
       - first payload byte neither 0x7B nor 0x01;
       - reassembled bytes not valid JSON or not a SyncMessage object.
     Connection drop in the middle of a message:
       - a clean FIN (EOF) while a message is incomplete is a FAILURE,
         never a clean end;
       - a reset or carrier error is a failure as before (TD-018 path).

     Idle bound: each Noise frame received (whole or fragment) counts as
     peer activity for the existing per-message idle bound
     (SYNC_IDLE_TIMEOUT_MS, 15 s). The engine's idle wait re-arms when
     the transport reports frames received since the wait began, so the
     bound measures silence on the connection, not the time a large
     message takes. The value is not changed and no new timeout is added.
     Transports without frame counting (test doubles) keep the plain
     per-message bound.

C.4  BYTE-BASED BATCH SIZING (CHANGES_BATCH)

     BATCH_TARGET_BYTES = 1,048,576 (1 MiB, UTF-8 bytes of the COMPLETE
     serialized CHANGES_BATCH message, envelope included), with the
     record count cap of 256 as a second bound.

     Rule (greedy, in the existing order): add records while the
     serialized message stays <= BATCH_TARGET_BYTES AND the record count
     stays <= 256. The size is the exact byte length of the message that
     will be sent (envelope + each record's JSON + separators), not an
     estimate. A record whose own one-record message is over
     BATCH_TARGET_BYTES is sent ALONE; if that message is over the cap
     (C.3), the session fails (C.3 sender rule, C.6). One change record
     is never split across messages; only the transport fragments it.

     Why about 1 MiB and not "fits one Noise message" (owner decision):
     the pulling side applies one CHANGES_BATCH per CHANGES_REQUEST and
     requests the rest again (sync_engine.ts pull loop), while the
     serving side sends every batch for one request (C.5.3). Small
     batches multiply that duplicate traffic. Routine traffic also keeps
     the fragment path exercised. A 1 MiB batch is 17 fragments.

     Applies to every CHANGES_BATCH build site (the barrier serve loop,
     the post-ACK drain, and the interleaved request inside the pull).

C.5  WHAT IS NOT BYTE-SIZED (DEFERRED)

     C.5.1 FULL_STATE_SNAPSHOT: DEFERRED. Snapshot streams stay sized by
           count (src/sync/full_state.ts buildSnapshot). Fragmentation
           carries them unchanged: a count-sized snapshot message up to
           the cap travels in fragments. A snapshot message over the cap
           fails the session loudly with a reset on both sides (C.6);
           the receiver's staged stream is discarded like any other
           interrupted stream (DC-09 §5.1: nothing commits before
           final). Reason for the deferral: the snapshot receive/apply
           path is being redesigned separately (TD-052, TD-063); byte-
           splitting the snapshot stream belongs to that work. The DC-09
           §5.1 atomic staging and Appendix A/B rules are unchanged:
           fragmentation is below the message boundary, so the snapshot
           layer never sees a fragment.
     C.5.2 REVOCATION_RECORDS: not split; covered by fragmentation like
           every other message.
     C.5.3 Duplicate batch traffic (pre-existing §3.3 deviation): the
           serving side sends ALL batches for one CHANGES_REQUEST without
           remaining_ranges, while the pulling side takes one batch per
           request and re-requests the rest. NOT changed here; tracked as
           a separate technical-debt entry.

C.6  FAILURE SIGNALLING ON BOTH PEERS

     Two ways a session can end, and they must not be confused:

       DELIBERATE END (clean FIN):
         - a refusal before the engine starts (canSynchronize DENY_*,
           DC-27 V8; an identity mismatch on a dialed endpoint, DC-21 D3);
         - the mid-session revocation stop (§3.7 "close the session
           cleanly");
         - the normal end after the CHANGES_ACK barrier (Appendix A);
         - the peer closed before its HELLO (PeerClosedBeforeHelloError):
           nothing failed on this side, the peer ended the session.
       FAILURE (TCP reset):
         - any other error that makes the engine session throw on this
           side: "message too large to send", a C.3 violation, decrypt
           failure, carrier failure, idle timeout, protocol violation,
           local database error.
         The failing side MUST close with a reset (Node:
         socket.resetAndDestroy()), not with end() / destroy(). A reset
         that throws falls back to destroy(); it never replaces the
         session's own error.

     Closing drain (TD-064 blind review): send() only queues frames, so a
     FIN is sent only after every queued frame has been handed to the
     kernel. The wait is bounded by the existing idle value
     (SYNC_IDLE_TIMEOUT_MS), re-armed while frames keep leaving; no new
     value is added. Outcomes:
       - queue drained → FIN, session OK;
       - the peer closed cleanly (FIN) before the queue drained → the
         remaining frames are dropped, session OK: the peer ended the
         session after its CHANGES_ACK or by EOF (Appendix A.2.2), so
         what it did not read are answers it no longer wanted;
       - the carrier failed (reset/socket error) or the drain stalled for
         the idle bound → session FAILED, reset.
     A carrier write failure at any point kills the session transport
     (the next send throws, a pending receive fails), so the session
     ends with a reset instead of reporting success.
     Local bookkeeping after the engine run (the dialed endpoint, DC-21
     D6; the data-changed notice, DC-26 §3.1) runs BEFORE the connection
     closes, so a local error there still resets and both peers report
     the session as failed.

     OBSERVED 2026-11-15 (temporary probe over real TCP + Noise_XX):
       - end() and destroy() → the peer's receive() resolves null (clean
         EOF);
       - resetAndDestroy()  → the peer's receive() rejects "decryption
         failed" (the TD-018 sentinel path), i.e. the peer reports the
         session as FAILED.

     Receiver interpretation (unchanged):
       - reset / carrier error → FAILED (TD-018);
       - FIN before the peer's HELLO → refused (PeerClosedBeforeHelloError);
       - end of the stream after HELLO: NOT a failure and NOT a success.
         What it means for the pull is decided by Appendix D (the pull is
         COMPLETE only when every number it needed was received; a clean
         end or an acknowledgement is never evidence). The ending of the
         stream says nothing about what the OTHER side received; the
         serving side learns that only from the receiver's final
         CHANGES_ACK (Appendix D, S1-S4).
     Whatever is already applied stays applied (§5: no batch atomicity;
     INVARIANT 14); an incomplete pull only means the session did not
     complete.
     The user-facing error text follows existing rules (no internal
     jargon in user-visible strings).

C.7  INTERACTION WITH SNAPSHOTS

     FULL_STATE_OFFER/ACCEPT are small and always whole. FULL_STATE_
     SNAPSHOT messages keep their count sizing (C.5.1) and are
     fragmented when over 65,519 bytes. A snapshot message over the cap
     fails the session on both sides (C.6).

C.8  MISMATCHED BUILDS (NO BACKWARDS COMPATIBILITY)

     Older builds are not supported (owner decision). Without a version
     signal a mismatched pair could still look successful on one side
     (INFERRED from source: an older peer fails on a fragment or on its
     own oversize batch and closes with FIN). Therefore (APPROVED
     2026-11-15, owner decision C.10 item 1, option a): the Noise
     prologue is "tide-sync/3" (DC-05 §4 as amended; the tag is
     "tide-sync/4" since 2026-11-29, batch B, and every "tide-sync/3" in
     this appendix reads "tide-sync/4" for current builds). Builds with a
     different prologue fail the XX handshake (the transcripts differ, so
     the second handshake message fails to decrypt), before any sync or
     pairing message, and both sides report the failure. This also
     separates pairing between mismatched builds.

     Version signal. The first handshake message carries the tag
     "tide-sync/4" (was "tide-sync/3") as its (plaintext) payload. "Incompatible version" is
     reported ONLY on positive evidence of a version mismatch, which is
     exactly one of:
       (a) A responder that receives a well-formed first message whose
           payload is empty (a build that predates the tag sends exactly
           32 bytes) or names another "tide-sync/" version sends ONE
           plaintext refusal frame ("TIDE-REFUSED-VERSION " followed by
           its own tag), logs "incompatible version" and closes. A dialer
           that receives that frame reports the incompatible version and
           logs it.
       (b) A dialer receives a complete, well-formed message 2 (exactly
           96 bytes, the size of an XX message 2 with an empty payload)
           that fails Noise authentication. In XX this means the two sides
           computed a different handshake hash, which is what a different
           prologue causes (a build without the tag). Other causes are
           possible but unlikely: another application that uses the same
           Noise protocol name with a different prologue, or an active
           attacker; neither is a Tide device that can sync with this one.
     Everything else is a GENERIC handshake failure, reported in plain
     wording that never suggests updating ("Could not connect to the other
     device (the connection was closed during setup)." or "... (it did not
     answer as expected)."): a close or reset before or during message 2,
     a frame of any other length, garbage, an oversize header, a service
     that is not Tide, a peer that was killed. A responder logs
     "incompatible version" only for (a); it stays silent for anything
     else. Both outcomes are visible to the user and neither side reports
     success. A build that predates the tag sees only a closed connection
     (its own error text is unchanged).

C.9  TESTABLE REQUIREMENTS (ACCEPTANCE)

     tests/td064_batch_size.test.ts:
       T1 limit: over the real Noise transport (loopback pair) a
          65,519-byte message travels whole (one frame); a 65,520-byte
          message travels as 2 fragments and arrives intact; an
          8 MiB-byte message round-trips; 8 MiB + 1 is refused by the
          sender ("message too large to send") and the transport is dead.
       T2 repro: a 1,202-event backlog with realistic payloads over real
          TCP + Noise: every CHANGES_BATCH <= BATCH_TARGET_BYTES (or a
          single record) and <= 256 records; at least one batch is over
          65,519 bytes (fragment path used); both outcomes ok; 1,202
          events on the fresh peer.
       T3 failure reporting:
          (a) an 80 KB record between two peers over real TCP: both
              outcomes ok, the record arrives;
          (b) 300 ordinary events, then one record whose message is
              over the 8 MiB cap (written with createEvent; no text-field
              bound exists yet): the serving side fails (ok:false) and
              closes with a reset, not a FIN; the dialer's pull is
              INCOMPLETE (interrupted), never complete (Appendix D, O2);
          (c) a deliberate refusal (the listener does not trust the
              dialer): both sides close with FIN, never a reset.
       T4 snapshot: a count-sized snapshot stream (300 events + 600
          tombstones), messages over 65,519 bytes, sent over a real
          Noise pair: every message arrives intact through fragmentation.
     tests/td064_fragmentation.test.ts (fragment codec, no ciphertext
     needed):
       TR-C1 every C.3 violation (overflow, small message fragmented,
             bad message_id, bad fragment_index, changed total_length,
             reserved/flag bits, whole message inside a fragmented one,
             LAST early, LAST missing, short non-last fragment, unknown
             first byte) is rejected with nothing delivered;
       TR-C2 a clean FIN in the middle of a message fails the receive
             (real TCP + Noise); a violation on the wire kills the
             transport;
       TR-C3 idle bound over real TCP + Noise (the transport's own
             receivedFrames()): a HELLO trickled in fragments over about
             2.7 idle windows gets past HELLO; the same delay without
             frames times out in HELLO;
       TR-C4 is in tests/td064_session_end.test.ts (below);
       TR-C5 byte splitter: no batch over BATCH_TARGET_BYTES except a
             one-record batch; never more than 256 records; no record
             lost, duplicated or reordered; sizes are exact.
     tests/td064_session_end.test.ts (C.6, real TCP + Noise):
       TR-C4 a) 20 x 1 MiB messages queued, then done(): all 20 arrive,
                then a clean EOF (reader delay 0 and 20 ms);
             b) finish() resolves only after the queue drained;
             c) 6,000-event backlog over a throttled link (~4 MB/s): both
                peers ok, both close with finish (FIN), 6,000/6,000;
             d) the peer resets while the serving side's queue is full:
                the serving side reports FAILED and resets;
             e) an abandoned receive() in the middle of a message: the
                next receive() gets the whole message;
             f) a reset in the middle of a fragmented message fails the
                receive;
             g) a failing DIALER (its record over the cap) resets; the
                listener's pull is INCOMPLETE (interrupted), never complete
                (Appendix D, O2);
             h) a reassembly violation from the peer: the listener fails
                with the violation and resets; the peer sees a failure;
             i) an idle timeout: the listener resets; the peer sees a
                failure.
     Harness large_backlog (1,500 events, built bundle, 3 devices) —
       PASS (all three devices converge).
     Full gate: npx tsc --noEmit; full vitest; the three-device harness
       (all scenarios); cd src-tauri && cargo test; cargo check (Linux
       and x86_64-pc-windows-gnu). The change is TypeScript-only.

C.10 OWNER DECISIONS (2026-11-15)

     1. Protocol version bump for mismatched builds: APPROVED, option (a)
        Noise prologue "tide-sync/3" (C.8, DC-05 §4; HISTORICAL: the tag
        is "tide-sync/4" since 2026-11-29). Rejected: (b)
        HELLO "v": 2 (one side could still see a valid FIN after HELLO),
        (c) none.
     2. Idle bound counts received fragments as activity (C.3): KEEP.

C.11 RECORD LIMITS AND STUBS (AMENDMENT 2026-11-29, batch B, owner approved;
     designed as "C.9" in design B, numbered C.11 here because C.9 and
     C.10 exist)

     The limits are DC-01 3.5 (id format, field limits, MAX_RECORD_BYTES =
     131,072 bytes of wire JSON, confirmed by the owner 2026-12-03 after
     measurement, design B test 25). Receiver rules, in this order for every record of
     a CHANGES_BATCH (and of a relayed original):
       1. A record whose origin, or whose delivering peer's storage, is
          over a bound or marked (Appendix F) is dropped before any
          other step: nothing stored, nothing set aside, no skip row,
          the misbehaviour ladder (DC-16) is not fed.
       2. A record over MAX_RECORD_BYTES is NEVER stored whole (a record
          nested deeper than 64 levels is not measured and counts as over
          the limit). It is replaced by a STUB
              { "tide_stub": "too_large", "size": <bytes>,
                "change_id"?, "device_id"?, "local_seq"? }
          (identity fields only when well formed, DC-01 3.5 a; otherwise
          "size" alone). A stub is recognised first, is invalid in the
          ordinary way (reason "record_too_large"), is quarantined and
          counts as an invalid record (DC-16 2.1); when its identity is
          well formed the number is resolved as skipped. A stub received
          from a relay is treated exactly as it came and is forwarded as
          it is.
       3. A record inside the byte limit with a field over its limit
          ("field_too_long") or a malformed device_id or clock key
          ("bad_id") is invalid in the ordinary way and is stored
          verbatim in quarantine (at most 128 KiB, charged to its origin
          or to the delivering peer's unattributed bucket); the sender's
          other records keep applying.
     A record that is set aside this way is the stored original of that
     change for relaying (Appendix D C1, DC-04 4.3e); the user-visible
     result is a quiet entry in the Sync errors list (D.7).
     A sender never sends a stub of its own record: an own record over the
     limit is refused at creation (DC-01 3.5 e).

==================================================
APPENDIX D — AMENDMENT v5: WHEN A SYNC COUNTS AS COMPLETE
==================================================

Status: APPROVED by the project owner 2026-11-20 (proposal "when a sync
counts as complete", with additions A1-A5); implemented with TD-064,
TD-065, TD-106. This appendix REPLACES the completion parts of Appendix
C.6 (the "completion condition" of the pulling side) and changes the
message flow of §3.3/§4 as described below. It is wire-incompatible
with every earlier build (D.3 M5).

D.1  THE RULE

     A sync is complete only when the receiver has every change the
     serving side announced for this session. A clean connection close,
     with or without an acknowledgement, is never proof. Incomplete is
     not failed: the user sees honest progress, never "OK"; the next sync
     resumes from the read position.

D.2  DEFINITIONS

     C1  ANNOUNCEMENT. HELLO carries, besides device_clock (knowledge,
         DC-02, unchanged), "servable_upto": per origin device, the
         highest sequence number the sender can actually SERVE.
         AMENDED 2026-11-29 (batch B, owner decision TD-118 (a)):
         servable_upto is the end of the first unbroken run of numbers
         the sender stores either as an applied change or as the
         ORIGINAL of a change it set aside (quarantined, skipped by the
         user, or a stub). A run that starts above 1 is announced (from
         its floor) only when its first number is an applied change; a
         set-aside number may extend a run or start one at 1, never
         start one above 1. The sender's own origin is announced from
         applied changes only (a set-aside record claiming the sender's
         own origin is never announced or served). The run starts at 1
         for a history that was never compacted; a compacted history
         (DC-06 sweep, dormant) is announced from its floor, so that the
         request shows what is gone (D.3 M3). A change that is held or
         buffered (not yet applied, never stored as an original) is not
         stored and keeps blocking the announcement past it. Numbers a
         device only heard about (TD-072) are not announced.
         Documented limit: a forged set-aside number placed next to a
         real run extends the announcement by one, exactly as a forged
         device_clock claim can (technical-debt TD-134).
     C2  SESSION TARGET. When a pull starts, the receiver fixes per origin
         target = the peer's servable_upto, lowered to the cutoff of a
         removed device (DC-27). The target never moves in the session;
         changes created after the HELLO are for the next sync.
     C3  NEEDED. Per origin, the numbers above the receiver's read
         position (applied_upto) up to the target, minus numbers already
         resolved here (skipped). "needed" of a pull = their count at the
         start of the pull (own origin excluded).
     C4  HAVE. A needed number counts as received only when it is APPLIED
         or resolved (skipped, quarantined, counted done because its
         target is gone). A change held for a missing prerequisite, or
         buffered behind one, is NOT received: it is requested again at
         the next sync, and after three sessions the existing "waiting on
         a change from device X" notice appears (unchanged).

D.3  MESSAGES

     M1  CHANGES_REQUEST { request_id, ranges }: request_id is chosen by
         the receiver (1, 2, ... in the session).
     M2  CHANGES_BATCH { request_id, changes }: zero or more per request,
         byte-sized (Appendix C.4). The records sent for a range are the
         applied changes plus, for numbers with no applied change, the
         stored original of the set-aside change (AMENDED 2026-11-29,
         batch B; an applied change wins; the receiver validates every
         record again and may set it aside itself). Then exactly one
         CHANGES_END { request_id, ranges: [{ device_id, lo, hi,
         served_upto, count }] }: per requested range the highest
         sequence number actually sent and the number of records sent.
         The receiver reads every batch of a request up to its
         CHANGES_END before it sends the next request. A request with no
         match is answered by CHANGES_END alone (no empty batch).
         Violations (wrong request_id, an asked range not answered, a
         count above the range size, records received differing from the
         counts) are protocol violations and fail the session.
     M3  A range is NOT servable when count is below the size of the
         range (hi - lo + 1). This is checked on the count, so a gap in
         the MIDDLE of a range shows as well as a short tail. The
         difference is reported (outcome not_servable) and is not
         requested again in the session. Records of set-aside originals
         count as sent (AMENDED 2026-11-29), so served_upto and count
         show a complete range.
     M4  FINAL ACK. CHANGES_ACK { applied_upto, complete }: complete is
         true only when the sender's own pull is COMPLETE (D.4 O1). It
         lets the serving side learn whether the other device got
         everything.
     M5  VERSION. These are wire changes; the Noise prologue moves to
         "tide-sync/3" (DC-05 §4; now "tide-sync/4" since 2026-11-29). This is the single tag step of the
         TD-064 batch: the intermediate tag "tide-sync/2" existed only on
         the unreleased fix branch (Appendix C.8 text of that branch) and
         was never part of a release. Builds of other tags refuse each
         other with the "incompatible version" message (C.8).

D.4  OUTCOME OF A PULL (per direction, decided by the receiver)

     O1  COMPLETE: every needed number of the session target is HAVE.
     O2  INCOMPLETE: the connection ended (clean end, reset, carrier
         error) or numbers are held while needed numbers remain.
         Progress = received of needed. Never shown as OK. reason
         "interrupted" or "held". A bound on rounds or time may only end
         a session INCOMPLETE; it is never a completion criterion.
         The idle bound (SYNC_IDLE_TIMEOUT_MS, value unchanged) is such a
         bound: once both HELLOs were exchanged, a peer that goes silent
         ends the pull INCOMPLETE ("interrupted"), resolved and never
         complete; no final ACK follows (S3).
     O3  INCOMPLETE (not servable): CHANGES_END shows the peer cannot
         send numbers it announced (M3). reason "not_servable", with the
         count. A defect signal (TD-072 family), never a silent success.
     O3a INCOMPLETE (not accepted), added 2026-12-08 (TD-119): reason
         "not_accepted". The peer served the numbers, nothing is held for
         a prerequisite, and this side dropped them on arrival (DC-16
         throttle or block). Shown with its message, like held.
     O3b INCOMPLETE (storage limit), AMENDED 2026-11-29 (batch B):
         reason "storage_limit". An origin (or, while the global mark is
         set, every foreign origin) is excluded from the pull because its
         stored volume is at its per-origin allowance or the global
         ceiling (Appendix F) and the peer announced more numbers than
         are stored here. The refused origin is not requested again and
         nothing is stored or set aside for it. Never "held", never a
         failure.
     O3c INCOMPLETE (runaway), AMENDED 2026-11-29 (batch B): reason
         "runaway". The origin carries the sticky runaway mark (DC-16
         2.6, Appendix F rule F.6); it is not requested again, nothing
         more is accepted from it, what is already stored stays.
         Priority when several apply: interrupted, not_servable, runaway,
         storage_limit, held.
     O4  FAILED: the session could not run (refused, incompatible
         version, transport error or idle bound before the HELLO exchange is
         complete, protocol violation). Rejected as before.
     Held changes are retried inside the session: after each batch is
     applied, the changes held so far in the session (their entity or a
     change they depend on had not arrived) are tried again, in rounds,
     while a round applies at least one; the first round without progress
     stops. No request is sent for this. What is still held at the end
     stays missing (C4).
     A further request in the same session is sent only after a round
     that made progress, never after an answer with unservable numbers
     (M3), and never for a change that is still held when nothing was
     applied after it was held (A4): a retry cannot help there. The
     number of requests of a session is reported (requestsSent).

D.5  WHAT THE SERVING SIDE REPORTS

     S1  It learns the outcome of the other side's pull only from that
         side's final CHANGES_ACK (complete).
     S2  complete = true: "the other device received everything".
     S3  No final ACK (the connection ended) or complete = false: "the
         other device may not have received everything", never success.
     S4  Each side shows its own pull outcome (O1-O3) and what it knows
         of the other's (S2/S3). Both sides record it per device
         (last_sync) whether they dialed or were dialed.

D.6  RESUME

     R1  The next sync recomputes everything from the read position and a
         fresh announcement (C1-C3). There is no resume token.
     R2  Progress is per sync ("2,560 of 3,001 changes, continuing on
         next sync"); the next sync shows its own count. A cumulative
         count is not kept.
     A4  An INTERRUPTED automatic sync is continued once, at once, while
         the connection is still possible; never for held or unservable
         changes.

D.7  UI (minimal, A1/A2)

     One line per device in the paired-devices view ("Last sync 14:02:
     complete", "... 2,560 of 3,001 changes, continuing on next sync",
     "... Waiting on a change from device X", "... Device X couldn't send
     N changes: ...", "Last sync failed: <reason>"), a log line per
     session, and the per-device results of a manual Sync now (including
     "No address known for device X yet. Searching the network; try
     again in a moment.") in the Devices & Sync log.

     AMENDED 2026-11-29 (batch B, owner approved texts). The sync is
     INCOMPLETE while one of these holds; what is already stored stays;
     nothing is deleted on good devices. Three conditions, one line each,
     on the device row and in the sync log (reasons "runaway" and
     "storage_limit" show their message like held / not servable):
       - Runaway: "<Device> produced far more changes than a person could
         (over 100,000 within a day by its own clock), so this device
         stopped accepting changes from it. What it already sent is kept.
         To use that device again: on that device choose Start fresh,
         then pair it again; it comes back as a new device."
       - Over its allowance: "<Device> has sent more data than this
         device accepts from one device (288 MB). New changes from it are
         not stored; what is already stored stays. To use that device
         again: on that device choose Start fresh, then pair it again; it
         comes back as a new device." (288 MB is confirmed by the owner
         2026-12-03 after measurement, design B test 25.)
       - Overall ceiling: "This device holds the most data it accepts
         from other devices (2.25 GB). New changes from other devices are
         not stored." (Confirmed, same.)
     A change from another device that was refused for size or text length
     is shown quietly: a badge and an entry in the Sync errors list:
       "A change from <device> was too big (210 KB; the most Tide accepts
       is 128 KB) and was set aside. Nothing from it was applied. The rest
       of that device's changes are unaffected."
       "A change from <device> has a <title> longer than 500 characters
       (or notes longer than 5,000) and was set aside. Nothing from it was
       applied."
     AMENDMENT 2026-12-06 (batch B, design r5.3; owner decision A = 1):
     an entry about a refused change closes by itself when the problem it
     describes is repaired. The rule is a pure function of stored state,
     evaluated at session start next to the other quarantine
     reconciliation, and it applies ONLY to unresolved quarantine rows
     whose reason is "invalid_change_record:*" (the refused creating or
     edit record itself). It is FIELD-SCOPED: a row about an appointment
     (entity_type "event"; field_path "title", "description", "schedule"
     or "event") is closed only by a stored VALID whole-appointment record
     of the same entity_id whose clock covers the row's origin and number
     (DC-01 3.5 f); a row about a series creating record (field_path
     "recurrence_rule") only by a stored valid series creating form of the
     same series. A row about any other field (a refused reminder, a
     refused date title) is never closed by an appointment record, and a
     row for which entity and field cannot be read from the stored
     original (a stub, C.11) is not closed; the user can remove it. Rows with reason
     "depends_on_quarantined_change" are never closed by this rule; they
     close when their retry applies them (DC-04 4.3 f). The closed row is
     marked resolved with the reason "replaced_by_newer_version"; it is
     never deleted, and the stored original keeps being relayed (the
     servable run of its origin is unchanged). A resolved row whose change
     is not in the change history and whose reason is
     "invalid_change_record:*" or "depends_on_quarantined_change" is never
     pruned by retention (DC-07 H.2). Limit, accepted: a paired device can
     write a whole-appointment record whose clock claims to cover the row
     and thereby hide the entry; the entry is informational, the refused
     original stays quarantined and relayed. No new wording is added: the
     entry disappears, no sentence mentions the repair. A note shortened
     BEFORE the update shows nothing and repairs nothing automatically
     (owner decision B = 1; DC-01 3.5 f6).
     There is no "Accept more" button; recovery is Start fresh of the
     broken device (DC-27 4.16). A device behind a relay now receives an
     origin's later changes even when the relay set one change aside, and
     may show an appointment the relay does not show (the relay's Sync
     errors list names the change).
     A dialer reset because the other side is at its session cap
     (DC-05 B.17) reads "The connection was interrupted." and is retried;
     it is never shown as a refusal.

D.8  TESTS

     tests/td064_completion_rule.test.ts (real built sidecars, real TCP +
     Noise): T1 clean end after batch 9/10/11 -> INCOMPLETE with the
     counts of batches 1..k (derived from the sender's real batch
     boundaries), never OK, the serving side says "may not have received
     everything"; T2 the next sync completes the rest; T3 repeated cuts;
     T4 clean sync of 3,001 events sends every record once; T5 a server
     that cannot serve what it announced (newest three, and three in the
     middle of the range): INCOMPLETE not_servable, one request; T6 held
     change: INCOMPLETE with the waiting reason, one request; T7 clean
     sync both ways: COMPLETE on both, each reports the other complete;
     T8 previous build vs new build: refused (version tag).
     tests/td064_sync_lines.test.ts: the lines of A2 and of a manual Sync
     now, and the shell event "tide://sync-results".

==================================================
AMENDMENT 2026-11-27 (owner-approved design A1): NO CONFLICT_RECORDS MESSAGE
==================================================

Changed: 3.5 (withdrawn: a conflict is derived from stored changes and a
resolution is an ordinary change); 2.4 and the CHANGES_REQUEST rule (piggyback wording), the §4
exchange diagram, the joint-terminator list and TR-8 were rewritten in
place to match. The wire carries no conflict status.

==================================================
APPENDIX E — AMENDMENT 2026-11-27 (owner-approved design A2): RESTORE DETECTION
==================================================

E.1  Restore detection (local, no wire change). After receiving HELLO
     and before any merge, if
       max(peer.device_clock[self], peer.servable_upto[self])
         > MAX(local_seq of own rows)
     the session ends without a pull and sync stays paused until the
     user starts the device fresh (DC-27 §4.16). The comparison uses the
     device's own rows in `changes`, not its own advertised clock
     (which is raised by merging and seeding).
E.2  A paused device makes no outgoing connection (scheduler, "Sync now"
     and dial candidates all skip). It answers an incoming one by
     completing the handshake, sending its HELLO and closing: the peer
     treats it as an interrupted session, never as a refusal (DC-05
     B.1b counts only closes before HELLO). Sessions already running
     when the warning is raised are ended abruptly, not drained.
E.3  Detection is best effort. The cases it cannot detect are listed in
     DC-27 §4.16 k.

==================================================
APPENDIX F — AMENDMENT 2026-11-29 (owner-approved design B): NORMATIVE NUMBERS AND RULES OF BATCH B
==================================================

The storage numbers (record limit, per-origin allowance, global ceiling) are
confirmed by the owner 2026-12-03 after measurement (design B test 25:
counted bytes per change on a real 6,000-change fixture and a 3,001-event
import, with a realistic clock of 5-10 keys including retired identities;
measured about 680 B per change at 5 clock keys and about 1,050 B at 10).
The runaway threshold (F.6) stays provisional.

F.1  Transport: unauthenticated connections 16 / active inbound sessions 16
     / finished-and-waiting 32 / listener ceiling 64 (DC-05 B.17); at most
     2 unread frames and 8 MiB per connection, socket paused while full
     (C.3.1); post-authentication frame 65,535 bytes (C.3); Noise
     prologue "tide-sync/4".
F.2  Record: MAX_RECORD_BYTES 131,072 (128 KiB; confirmed); field limits
     and id format DC-01 3.5; stub C.11.
F.3  Storage counts (DC-07 amendment G): counted bytes per origin over the
     whole lifetime of that origin on this device, including pending and
     set-aside rows. Per-origin allowance 288 MiB (confirmed; rule: 1.5 x
     182,500 changes x measured counted bytes per change, rounded up to a
     multiple of 16 MiB; range 128-288 MiB). Global ceiling 2.25 GiB over
     non-own origins (confirmed; 8 x the allowance: expected 6 devices
     plus a margin of 2). Unattributed bucket 1 MiB per delivering peer
     (records without a usable origin; no mark). The own origin is never
     marked.
F.4  Refusal gate (before any stub or validation step): a record is dropped
     (nothing stored, nothing set aside, no skip row, ladder not fed) when
     its origin has a sticky mark, the global mark is set, its origin's
     count plus its charge would pass the allowance (the origin's "budget"
     mark is set), the global total plus its charge would pass the ceiling
     (the global mark is set), or the delivering peer's unattributed
     bucket would pass 1 MiB. A duplicate is not charged. Overshoot is at
     most one record per concurrent session.
F.5  Marks: a "budget" mark clears at the next session start only when the
     origin's count is at most 90 percent of its allowance (after a sweep,
     DC-06 4.4); a "runaway" mark never clears. The pull target excludes
     every marked origin and, while the global mark is set, every foreign
     origin; the outcome is O3b / O3c.
F.6  Runaway rule (DC-16 2.6): an origin O is marked when it has produced
     more than 100,000 changes within 24 hours of its own clock
     (provisional, confirmed after measurement, design B tests 55-56; the
     worst tested legitimate same-day cycle, import, delete and re-import
     of 3,001 events with 5 alarms and a repeat rule each, is about
     48,000 changes). The rule is evaluated when a number s of O is
     RESOLVED on this device (stored in order, including the drain of
     buffered numbers; set aside; or turned into a stub), never when it is
     merely buffered. Let h be the hlc of number s and h0 the hlc of
     number s - 100,000 (lookup in the changes and in the set-aside
     originals by origin and number; if s - 100,000 is absent, the nearest
     lower number within 16 positions; if none, no trip). Let d = h - h0.
     The rule trips ONLY when 0 <= d < 86,400,000 ms; a negative d (a
     backward clock jump of the origin) is skipped with a log line and
     never trips. The mark keeps the LOWEST satisfying number as its trip
     number; that number is STORED and every number above it is refused
     (gate test local_seq > trip_seq); pending rows of O above it are
     deleted. The rule looks only at O's own numbers and clock, never at
     the delivering peer: a relay is never marked for O's burst. The
     start-up audit (log only) runs the same rule over the stored history
     and marks nothing.
F.7  Resulting divergence (documented): a device that has not yet resolved
     O's stream up to the trip number still accepts until it does; a
     missing lookup record can shift the trip by up to 16 numbers; a device
     that cannot evaluate relies on the allowance; a forger can evade the
     rule with forged hlc values or provoke a mark on an honest device's
     name (technical-debt TD-134).
