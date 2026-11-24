// Real separate process for TD-058 tests: listens with a given identity and
// exits the instant a Noise handshake completes (a peer whose backend dies
// right after the handshake, before the first sync message).
import { serveSync } from "../../src/network/sync_runtime.ts";
// CP_PORT is the port of a peer that has just exited (the crash peer deliberately takes over its address);
// serveSync rejects with EADDRINUSE if that port was lost, so this process dies loudly (no silent wrong peer).
const port = Number(process.env.CP_PORT);
const seed = new Uint8Array(Buffer.from(process.env.CP_SEED!, "hex"));
// The process dies right after the handshake; its socket is closed cleanly by
// the OS-level shutdown (FIN), exactly what a refusal looks like on the wire.
await serveSync(seed, port, (sess) => {
  sess.refuse();
  // CP_STAY=1: keep serving (refuse every connection), e.g. one peer on two addresses.
  if (process.env.CP_STAY !== "1") setTimeout(() => process.exit(0), 100);
});
process.stdout.write("ready\n");
