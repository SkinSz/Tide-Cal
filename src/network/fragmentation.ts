// Tide DC-08 Appendix C.2/C.3 (TD-064): fragment layer below the sync
// message boundary.
//
// One Noise transport message carries at most 65,519 bytes of plaintext
// (65,535 ciphertext bytes minus the 16-byte ChaChaPoly tag). A sync message
// up to that size travels WHOLE (its JSON starts with "{"); a larger one, up
// to MAX_MESSAGE_BYTES, travels as fragments with a 16-byte header. This file
// is pure byte logic (no crypto, no I/O): the session transport encrypts each
// payload produced here as one Noise message, and feeds every decrypted
// payload into a Reassembler.

/** Largest plaintext one Noise transport message carries (65,535 − 16). */
export const NOISE_MAX_PLAINTEXT = 65_519;
/** Fragment header size (C.2). */
export const FRAGMENT_HEADER_BYTES = 16;
/** Data bytes in every non-last fragment (C.2). */
export const FRAGMENT_DATA_BYTES = NOISE_MAX_PLAINTEXT - FRAGMENT_HEADER_BYTES; // 65,503
/** Reassembly cap: plaintext bytes per sync message (C.3). */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024; // 8,388,608

/** First payload byte of a whole message: "{". */
export const KIND_WHOLE = 0x7b;
/** First payload byte of a fragment. */
export const KIND_FRAGMENT = 0x01;
const FLAG_LAST = 0x01;

/** A C.3 violation or a refused oversize send. Always terminal for the session. */
export class FragmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FragmentError";
  }
}

/** Fragment header fields (C.2). */
export interface FragmentHeader {
  flags: number;
  reserved: number;
  messageId: number;
  index: number;
  totalLength: number;
}

/** Build one fragment payload. Exported for tests that craft violations. */
export function buildFragment(h: FragmentHeader, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(FRAGMENT_HEADER_BYTES + data.length);
  const view = new DataView(out.buffer);
  out[0] = KIND_FRAGMENT;
  out[1] = h.flags;
  view.setUint16(2, h.reserved);
  view.setUint32(4, h.messageId);
  view.setUint32(8, h.index);
  view.setUint32(12, h.totalLength);
  out.set(data, FRAGMENT_HEADER_BYTES);
  return out;
}

/**
 * Sender side: turns one serialized sync message into the payloads to
 * encrypt, one Noise message each. Holds the per-direction message_id.
 */
export class Fragmenter {
  private lastMessageId = 0;

  /**
   * One payload (the message itself) when it fits one Noise message;
   * otherwise ceil(L / 65,503) fragments. Throws FragmentError, before
   * anything is produced, for a message over MAX_MESSAGE_BYTES (C.3).
   */
  split(plaintext: Uint8Array): Uint8Array[] {
    const total = plaintext.length;
    if (total > MAX_MESSAGE_BYTES) {
      throw new FragmentError(
        `message too large to send (${total} bytes, limit ${MAX_MESSAGE_BYTES})`,
      );
    }
    if (total <= NOISE_MAX_PLAINTEXT) return [plaintext];
    const messageId = ++this.lastMessageId;
    const out: Uint8Array[] = [];
    for (let off = 0, index = 0; off < total; off += FRAGMENT_DATA_BYTES, index++) {
      const end = Math.min(off + FRAGMENT_DATA_BYTES, total);
      out.push(
        buildFragment(
          { flags: end === total ? FLAG_LAST : 0, reserved: 0, messageId, index, totalLength: total },
          plaintext.subarray(off, end),
        ),
      );
    }
    return out;
  }
}

/**
 * Receiver side (C.3). State lives here, on the session, not in one
 * receive() call: the engine may abandon a pending receive and start a new
 * one (TD-019 F4); whichever call feeds the LAST fragment gets the message.
 */
export class Reassembler {
  private lastMessageId = 0;
  private partial:
    | { messageId: number; totalLength: number; nextIndex: number; buf: Uint8Array; filled: number }
    | null = null;

  /** True while a fragmented message is incomplete. */
  get incomplete(): boolean {
    return this.partial !== null;
  }

  /**
   * Feed one decrypted payload. Returns the complete message bytes, or null
   * when more fragments are needed. Throws FragmentError on any violation;
   * the partial buffer is dropped and nothing is delivered.
   */
  accept(payload: Uint8Array): Uint8Array | null {
    try {
      return this.acceptInner(payload);
    } catch (err) {
      this.partial = null;
      throw err;
    }
  }

  private acceptInner(payload: Uint8Array): Uint8Array | null {
    const kind = payload.length > 0 ? payload[0] : -1;
    if (kind === KIND_WHOLE) {
      if (this.partial !== null) {
        throw new FragmentError("whole message inside an incomplete fragmented message");
      }
      return payload;
    }
    if (kind !== KIND_FRAGMENT) {
      throw new FragmentError("decrypted frame has an unknown kind");
    }
    if (payload.length < FRAGMENT_HEADER_BYTES) {
      throw new FragmentError("fragment shorter than its header");
    }
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const flags = payload[1]!;
    const reserved = view.getUint16(2);
    const messageId = view.getUint32(4);
    const index = view.getUint32(8);
    const totalLength = view.getUint32(12);
    const data = payload.subarray(FRAGMENT_HEADER_BYTES);
    const last = (flags & FLAG_LAST) !== 0;

    if ((flags & ~FLAG_LAST) !== 0 || reserved !== 0) {
      throw new FragmentError("fragment has reserved bits set");
    }

    let p = this.partial;
    if (p === null) {
      // First fragment of a new message: check everything BEFORE buffering.
      if (index !== 0) throw new FragmentError(`fragment index ${index} where 0 was expected`);
      if (messageId !== this.lastMessageId + 1) {
        throw new FragmentError(`fragment message id ${messageId} where ${this.lastMessageId + 1} was expected`);
      }
      if (totalLength > MAX_MESSAGE_BYTES) {
        throw new FragmentError(`fragmented message too large (${totalLength} bytes, limit ${MAX_MESSAGE_BYTES})`);
      }
      if (totalLength <= NOISE_MAX_PLAINTEXT) {
        throw new FragmentError(`fragmented message of ${totalLength} bytes must be sent whole`);
      }
      p = { messageId, totalLength, nextIndex: 0, buf: new Uint8Array(totalLength), filled: 0 };
    } else {
      if (messageId !== p.messageId) {
        throw new FragmentError(`fragment of message ${messageId} inside message ${p.messageId}`);
      }
      if (index !== p.nextIndex) {
        throw new FragmentError(`fragment index ${index} where ${p.nextIndex} was expected`);
      }
      if (totalLength !== p.totalLength) {
        throw new FragmentError("fragment total length changed inside a message");
      }
    }

    if (p.filled + data.length > p.totalLength) {
      throw new FragmentError("fragment data runs past the message length");
    }
    const remaining = p.totalLength - p.filled;
    if (last) {
      if (data.length !== remaining || data.length === 0) {
        throw new FragmentError("last fragment does not complete the message");
      }
    } else if (data.length !== FRAGMENT_DATA_BYTES) {
      throw new FragmentError(`non-last fragment carries ${data.length} bytes, not ${FRAGMENT_DATA_BYTES}`);
    } else if (data.length === remaining) {
      throw new FragmentError("message complete without its last fragment");
    }

    p.buf.set(data, p.filled);
    p.filled += data.length;
    p.nextIndex++;
    if (!last) {
      this.partial = p;
      return null;
    }
    this.partial = null;
    this.lastMessageId = p.messageId;
    if (p.buf[0] !== KIND_WHOLE) {
      throw new FragmentError("reassembled message does not start with \"{\"");
    }
    return p.buf;
  }
}
