// Android loader for Tide's unmodified sidecar.mjs (TD-149 WP 0 step 4). Started by node::Start as argv[1].
// Descriptors and paths come in the environment (set by CoreService with android.system.Os.setenv).
import fs from "node:fs";
import net from "node:net";

const env = process.env;
const fdIn = Number(env.TIDE_FD_IN), fdOut = Number(env.TIDE_FD_OUT), fdErr = Number(env.TIDE_FD_ERR);

// (i) stdin: socket on the input pipe. Output and stderr: blocking descriptors written with writeSync only.
const stdin = new net.Socket({ fd: fdIn, readable: true, writable: false });
function writeAll(fd, data) {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(fd, buf, off, buf.length - off); }
    catch (e) { if (e.code === "EAGAIN") continue; throw e; }
  }
}
function syncWritable(fd) {
  return {
    fd, isTTY: false, writable: true,
    write(chunk, encOrCb, cb) {
      const done = typeof encOrCb === "function" ? encOrCb : cb;
      writeAll(fd, chunk);
      if (done) process.nextTick(done, null);
      return true;
    },
    // console.error() asks for listenerCount first; without it the call throws and Node swallows the error, so every
    // console.* line of the core was silently lost (found by WP 4 while checking the network_state log line).
    end() {}, on() { return this; }, once() { return this; }, off() { return this; }, listenerCount() { return 0; },
    removeListener() { return this; }, emit() { return false; }, cork() {}, uncork() {},
  };
}
Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
Object.defineProperty(process, "stdout", { value: syncWritable(fdOut), configurable: true });
Object.defineProperty(process, "stderr", { value: syncWritable(fdErr), configurable: true });

// (ii) entry guard of sidecar_server.ts needs argv[1] to match /sidecar\.(mjs|ts|cjs)$/, and VITEST unset.
process.argv[1] = env.TIDE_SIDECAR_PATH;
delete process.env.VITEST;

// (iii) non-returning process.exit. Order is fixed so that nothing depends on a race:
//   1. the exit code goes to TIDE_EXIT_FILE (written and fsynced): the main process reads it to decide on unbinding;
//   2. the core_exit line goes to the blocking output descriptor;
//   3. this thread blocks (no JavaScript runs any more). CoreService forwards the line to the shell and then ends
//      the :core process itself; if it does not within 5 s, reallyExit(code) (Node's native Exit) ends it.
// 'exit' event handlers are intentionally not run.
process.exit = function exit(code) {
  const c = Number.isInteger(code) ? code : Number.isInteger(process.exitCode) ? process.exitCode : 0;
  try {
    if (env.TIDE_EXIT_FILE) {
      const f = fs.openSync(env.TIDE_EXIT_FILE, "w");
      fs.writeSync(f, String(c));
      fs.fsyncSync(f);
      fs.closeSync(f);
    }
  } catch {}
  try { writeAll(fdOut, JSON.stringify({ notice: "core_exit", code: c }) + "\n"); } catch {}
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  process.reallyExit(c);
  for (;;) {} // not reached
};

// (iv) time zone of the phone.
if (env.TIDE_TZ) process.env.TZ = env.TIDE_TZ;

// (v) native addon for database.ts (TIDE_SQLITE_BINDING=1).
const m = { exports: {} };
process.dlopen(m, env.TIDE_SQLITE_LIB);
globalThis.__tideSqliteBinding = m.exports;

// Debug builds only (CoreService sets this env only when BuildConfig.DEBUG): end at once with this code, for tests.
if (env.TIDE_DEBUG_EXIT) {
  process.stderr.write("debug-exit stderr line 1\ndebug-exit stderr last line\n"); // lets a test check that stderr survives the exit
  process.exit(Number(env.TIDE_DEBUG_EXIT));
}

// (vi) the real bundle.
await import(new URL("file://" + env.TIDE_SIDECAR_PATH).href);
