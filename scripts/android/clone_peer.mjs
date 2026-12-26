// Host-side peer for check_backup.sh case (c) (TD-149 WP 5): the desktop core (dist bundle) as a real peer.
// Usage: node clone_peer.mjs <sidecar.mjs> <data dir> <info.json> [control.sock]
// Tells the core it has Wi-Fi at 10.0.2.2 (the emulator's name for this host), offers a pairing code, writes
// {qr, device_id, instance_name, port, key_file} to info.json, then stays up until stdin closes or SIGTERM.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [bundle, dir, info, sock] = process.argv.slice(2);
mkdirSync(dir, { recursive: true });
const env = { ...process.env, TIDE_DB_PATH: join(dir, "tide.db"), TIDE_DATA_DIR: dir, TIDE_SYNC_PORT: "0", TIDE_NOTIFY_FILE: join(dir, "notify.txt") };
delete env.VITEST;
const p = spawn(process.execPath, [bundle], { cwd: dir, env, stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map(); let id = 1, buf = "";
p.stdout.setEncoding("utf8");
p.stdout.on("data", (c) => {
  buf += c; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    try { const m = JSON.parse(l); const r = pending.get(m.id); if (r) { pending.delete(m.id); m.ok === false ? r.reject(new Error(m.error)) : r.resolve(m.result); } } catch {}
  }
});
const rpc = (op, args = {}) => new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); p.stdin.write(JSON.stringify({ id: id++, op, args }) + "\n"); });
const stop = () => { p.stdin.end(); setTimeout(() => process.exit(0), 3000).unref(); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
p.on("exit", (c) => process.exit(c ?? 1));

await rpc("network_state", { wifi: true, ipv4: "10.0.2.2" });
let di;
for (let t = 0; t < 100; t++) { di = await rpc("device_info"); if (di.listening_port > 0) break; await new Promise((r) => setTimeout(r, 100)); }
const offer = await rpc("pairing_offer", {});
// WP 8: with a control socket, a counting proxy sits in front of the core's sync port. The phone is pointed at proxy_port, so
// "inbound connections" is exact (every connection attempt counts, however short). Control op "__inbound" reads the count, "__proxy_stop" closes the proxy (the address the phone knows goes dead).
let inbound = 0, proxyPort = 0, proxy = null;
const live = new Set();
if (sock) {
  const { createServer: mk, connect } = await import("node:net");
  proxy = mk((c) => {
    inbound++;
    const u = connect({ host: "127.0.0.1", port: di.listening_port });
    live.add(c).add(u);
    c.pipe(u); u.pipe(c);
    const end = () => { c.destroy(); u.destroy(); live.delete(c); live.delete(u); };
    c.on("error", end); u.on("error", end); c.on("close", end); u.on("close", end);
  }).listen(0, "0.0.0.0");
  await new Promise((r) => proxy.once("listening", r));
  proxyPort = proxy.address().port;
}
writeFileSync(info, JSON.stringify({ qr: offer.qr_text, device_id: di.device_id, instance_name: di.instance_name, port: di.listening_port, proxy_port: proxyPort, key_file: join(dir, "device_identity.key") }));

// WP 8 (check_sync.sh): optional control socket. One JSON line {op, args} in, one line {ok, result|error} out (any core op).
if (sock) {
  const { createServer } = await import("node:net");
  createServer((c) => {
    let b = "";
    c.on("data", async (d) => {
      b += d; let i;
      while ((i = b.indexOf("\n")) >= 0) {
        const line = b.slice(0, i); b = b.slice(i + 1);
        try { const m = JSON.parse(line); c.write(JSON.stringify({ ok: true, result: m.op === "__inbound" ? { count: inbound } : m.op === "__proxy_stop" ? (proxy.close(), live.forEach((x) => x.destroy()), {}) : await rpc(m.op, m.args ?? {}) }) + "\n"); }
        catch (e) { c.write(JSON.stringify({ ok: false, error: String(e.message ?? e) }) + "\n"); }
      }
    });
  }).listen(sock);
}
