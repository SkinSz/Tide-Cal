// Builds dist/sidecar.mjs (npm run sidecar:build). Same bundle options as
// before; additionally compiles the build identity (scripts/build_info.mjs)
// into the bundle. `--outfile=<path>` overrides the output.
//
// Debug seams (design-A1 section 11): a RELEASE build (default) defines __TIDE_DEBUG_SEAMS__ = false, aliases the
// debug module to an empty stand-in and minifies syntax so the dead branch is removed (without minifySyntax the op name
// survives). `--debug-seams` builds the real module with the flag true, but ONLY into dist/stepb/ (it can never
// overwrite dist/sidecar.mjs or src-tauri/resources/sidecar.mjs).
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readBuildInfo } from "./build_info.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = process.argv.slice(2).find((a) => a.startsWith("--outfile="));
const outfile = arg ? arg.slice("--outfile=".length) : join(root, "dist", "sidecar.mjs");
const debugSeams = process.argv.slice(2).includes("--debug-seams");
if (debugSeams) {
  const stepb = resolve(root, "dist", "stepb");
  const rel = relative(stepb, resolve(outfile));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    console.error(`build_sidecar: --debug-seams may only write under ${stepb}${sep} (got ${outfile})`);
    process.exit(2);
  }
}
const info = readBuildInfo(root);
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

await build({
  entryPoints: [join(root, "src/persistence/bridges/sidecar_server.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["better-sqlite3"],
  outfile,
  logLevel: "info",
  ...(debugSeams
    ? {}
    : {
        minifySyntax: true,
        plugins: [
          {
            name: "no-debug-seams",
            setup(b) {
              b.onResolve({ filter: /debug_seams\.ts$/ }, () => ({ path: join(root, "src/persistence/bridges/no_seams.ts") }));
            },
          },
        ],
      }),
  define: {
    __TIDE_DEBUG_SEAMS__: debugSeams ? "true" : "false",
    __TIDE_BUILD_COMMIT__: JSON.stringify(info.commit),
    __TIDE_BUILD_DIRTY__: JSON.stringify(info.dirty),
    __TIDE_BUILD_LABEL__: JSON.stringify(info.label),
    __TIDE_VERSION__: JSON.stringify(version),
  },
});
