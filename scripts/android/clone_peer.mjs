// Host-side peer for check_backup.sh case (c) (TD-149 WP 5): the desktop core (dist bundle) as a real peer.
// Usage: node clone_peer.mjs <sidecar.mjs> <data dir> <info.json>
// Tells the core it has Wi-Fi at 10.0.2.2 (the emulator's name for this host), offers a pairing code, writes
// {qr, device_id, instance_name, port, key_file} to info.json, then stays up until stdin closes or SIGTERM.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [bundle, dir, info] = process.argv.slice(2);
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
writeFileSync(info, JSON.stringify({ qr: offer.qr_text, device_id: di.device_id, instance_name: di.instance_name, port: di.listening_port, key_file: join(dir, "device_identity.key") }));
