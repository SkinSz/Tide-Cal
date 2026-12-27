# TD-149 — Android port: building plan

Status: PLAN, revision 5 (research 2026-12-17; revised 2026-12-18 after two independent reads of the plan from the builder's side; owner decisions of section 8.2 applied; WP 0 spike run 2026-12-19/20, results in section 8.4). The WP 0 spike is built (branch `spike/android-node`, not to be merged). Built on their own branches, with the date 2026-12-26: WP 6 (phone screens and pairing UI), WP 7 (reminders), WP 8 (discovery and background sync) and WP 10 (release engineering); see the "Built" line of each package. Register entry: [TD-149](technical-debt.md).
Audience: a builder who knows Rust, Tauri 2, TypeScript and Android, but not this project's history.
Authority: this plan changes no contract by itself. Section 4.4 lists the contract amendments each work package needs; none may be implemented before its amendment is approved (see `CLAUDE.md`, "Authority").

Evidence labels used throughout:

- **OBSERVED**: read in this repository (file:line) or seen in a tool run.
- **PROVEN**: an experiment (command and exit code given) or a primary source (URL, date read).
- **INFERRED**: follows from observed facts, not tested.
- **HYPOTHESIS**: plausible, must be tested; work package 0 tests the ones that matter most.

Size scale (no calendar estimates where they cannot be justified): **S** = at most 3 files, no new subsystem; **M** = one new subsystem or 4 to 10 files; **L** = a new subsystem across Rust, Kotlin and TypeScript, or an open-ended device test loop. Calendar time fixed by someone else is given in days and cited.

What changed in revision 5: WP 0 was run on the owner's phone and on the 16 KB emulator; P1 to P10 passed (section 8.4). The loading decision of P1 is `useLegacyPackaging = true`. Items that WP 0 settled moved from section 8.3 to section 8.4; new findings for WP 3, WP 6, WP 7 and WP 8 are listed there.

What changed in revision 4 (owner decisions, section 8.2): pairing by typed code **and** QR code in version 1 (new WP 13; replaced 2026-12-25 by QR first plus paste or QR picture, see section 8.2 item 1); distribution only as a signed APK on the GitHub releases page, with no Google Play account and no developer-verification account (section 7 rewritten, accepted risk stated); the project's own signing key with two offline backups; minimum Android version 12 (API 31); the device matrix and the older-version items were adjusted; Play-only steps were removed.

What changed in revision 3: the lifetime of the core process follows Android's binding rules (no self-timer, no restart loop on fatal exit codes); the SQLite module is loaded by the loader, not by path; background sync no longer closes the core's input; the core starts in a no-Wi-Fi state; the reminder hand-over uses one file per delivered key; the channel uses two separate descriptors; the key-unreadable exit code gets its own supervisor handling; the signing text matches Google's three-key description.

What changed in revision 2: the Node core now runs in its own private Android process (section 3.4, 3.5); version 1 packages, commands and acceptance tests were corrected against the code and the primary sources (section 5); the signing-key question was rechecked (section 7.5).

---

## 1. Goal, version 1 contents, and what is left out

### 1.1 Goal

A phone can be one more equal peer of a person's Tide devices: same appointment data, same conflict handling, same sync protocol, same reminders, using the **same TypeScript domain core** that runs on Windows and Linux. No server, no account.

### 1.2 Version 1 on Android contains

| Item | Why it is in |
|---|---|
| Month and week views, create / edit / delete, repeating appointments, whole-day events, existing conflict screens | It is the product; the core already does it. |
| Phone layout of every existing screen (section 4.3) | The current UI has fixed desktop widths and no breakpoints. |
| Sync with the user's other devices on the same Wi-Fi: discovery, pairing by **QR code or pasted code**, unpair, start fresh, restore detection | Core of the product (DC-05, DC-08..11, DC-27). The pairing screen always shows the QR code first, with one switch "Use a pairing code instead" (replaces it with the text and the paste box; owner 2026-12-26); the accepting side pastes the code or loads a QR picture; the phone scans with its camera (WP 13). Amendment 2026-12-25, owner. |
| Reminders as Android notifications, delivered on time with the app closed (exact alarm, section 6.2) | A calendar without reliable reminders is not usable. |
| Best-effort background sync about every hour while on Wi-Fi (periodic work), plus sync when the app opens and while it is visible | Keeps reminders for appointments made on another device from going stale. |
| Open and share `.ics` files | Requested; the import and export code already exists (DC-18, DC-23). |
| Light / Dark chosen manually (no "follow system" default), text size follows the system font scale, back button behaves like Android apps | Product rules and Android conventions. |
| Distribution as a signed APK on the GitHub releases page; updates by installing a newer APK over the old one | Decided: no store (section 7). |
| Minimum Android version 12 (API 31) | Decided (section 8.2). |

### 1.3 Version 1 leaves out (with reasons)

| Left out | Reason |
|---|---|
| Always-on background service with a permanent notification | Decided (section 8.2): drains battery and shows a permanent notification; a foreground service also needs a declared type (section 6.1). Revisit after v1 field data. |
| Android Keystore wrapping of the identity key | Desktop does not do it either (key file with mode 0600, `src/network/sync_runtime.ts:60-69`); adding a Keystore key adds a new way to lose the identity inside the restore-detection flow. Version 1.1 (WP 14). |
| Tablets, foldables, Wear OS, Android TV, widgets, Android Auto | Phone only. The generated manifest declares Android TV support (`LEANBACK_LAUNCHER`); remove it. |
| 32-bit ABIs (armv7, x86) | 32-bit adds build, test and size cost (a second libnode build) for a small share of devices that run Android 12 or newer. Ship `arm64-v8a`; build `x86_64` only for the emulator. INFERRED decision; revisit if users report 32-bit phones. |
| Sync over mobile data or the internet | Same-network sync is the project's threat model (DC-05); there is no relay. The app must not burn battery dialling LAN addresses on mobile data (section 6.3). |
| F-Droid main repository | Not eligible with the current licence (section 7.4). |
| Target API 37 | Needs the new local-network permission flow (WP 14). No store forces a target level now; target 36 is the generated default. Android raises the lowest target level it still installs only slowly (INFERRED; not read), so this can wait, but not forever. |
| Google Play, F-Droid, any store | Decided (section 8.2); the signed APK on the releases page is the only channel. |

---

## 2. Before you start: checklist with exact commands

Host: Fedora 44 based, x86_64. State found on the research machine (OBSERVED): `java -version` shows OpenJDK 25.0.4.1; only `java-25-openjdk-headless` is installed, so there is **no `javac`**; an empty leftover folder `/usr/lib/jvm/java-21-openjdk` exists and contains nothing (ignore it); rustup has only `x86_64-unknown-linux-gnu` and `x86_64-pc-windows-gnu`; no `adb`, no Android SDK, no `clang`; `/dev/kvm` exists with mode 666; `podman` 5.8.9 is installed.

Every command below is marked **checked** (run on the research machine, or its source read) or **untested** (with a check the builder runs right after).

### 2.1 Why JDK 21 and not the installed 25

`tauri android init` (Tauri CLI 2.11.4) generates Android Gradle Plugin 8.11.0, Gradle 8.14.3, Kotlin 1.9.25, `compileSdk = 36`, `targetSdk = 36`, `minSdk = 24` (OBSERVED in `gen/android`, experiment E8; WP 1 sets it to 31). Gradle 8.14 runs on Java 24 at most (PROVEN: https://docs.gradle.org/current/userguide/compatibility.html, read 2026-12-17). JDK 25 is therefore not usable with the generated wrapper; install JDK 21 (a full JDK).

### 2.2 Commands

```bash
# 1. JDK 21. Fedora 44 has no java-21 package (checked: dnf repoquery 'java-21*' offers no
#    java-21 package; only versions 25, 26 and 27 are offered).
#    The Adoptium repository package IS in the Fedora repositories and carries temurin-21-jdk.
sudo dnf install adoptium-temurin-java-repository
sudo dnf install --enablerepo=adoptium-temurin-java-repository temurin-21-jdk   # accepts the repository GPG key on first use
export JAVA_HOME=/usr/lib/jvm/java-21-temurin-jdk                                # add to the shell profile
$JAVA_HOME/bin/javac -version                                                    # expect: javac 21.x
```

Status of step 1: **checked as far as possible without installing.** `dnf repoquery --enablerepo=adoptium-temurin-java-repository 'temurin-21*'` (exit 0, read-only, cache in a scratch folder) lists `temurin-21-jdk` 21.0.13.1.0.2 and the file list of that package contains `/usr/lib/jvm/java-21-temurin-jdk/bin` (E11). `https://packages.adoptium.net/artifactory/rpm/fedora/44/x86_64/repodata/repomd.xml` answers HTTP 200 (E12). The install itself was not run (E11).

```bash
# 2. Desktop baseline BEFORE any change (also needed by every work package)
mkdir -p src-tauri/resources/runtime-node && touch src-tauri/resources/runtime-node/node.exe
#    The file is gitignored (.gitignore line 23); without it `cargo check` fails on a clean checkout
#    with "resource path `resources/runtime-node/node.exe` doesn't exist" (exit 101, checked).
#    The empty file is a placeholder: NEVER ship a package built with it.
npm ci && npm test                                  # needs port 47471 free: ask the owner to close Tide; never kill it
npx tsc --noEmit
cd src-tauri && cargo check && cargo check --target x86_64-pc-windows-gnu && cd ..
#    Record the three exit codes and the vitest pass count: they are the "stay green" baseline.

# 3. Rust targets (arm64 for phones, x86_64 for the emulator)
rustup target add aarch64-linux-android x86_64-linux-android

# 4. Android command-line tools (no account), about 172 MB. Checked: URL form read from Google's page, zip unpacked in E10.
mkdir -p ~/Android/Sdk/cmdline-tools && cd /tmp
curl -LO https://dl.google.com/android/repository/commandlinetools-linux_latest.zip
unzip -q commandlinetools-linux_latest.zip -d ~/Android/Sdk/cmdline-tools
mv ~/Android/Sdk/cmdline-tools/cmdline-tools ~/Android/Sdk/cmdline-tools/latest
export ANDROID_HOME=$HOME/Android/Sdk
export PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH

# 5. SDK packages (names seen in `sdkmanager --list` on 2026-12-17; install of 4 of them ran in E10)
yes | sdkmanager --licenses
sdkmanager "platform-tools" "platforms;android-36" "build-tools;36.0.0" "ndk;28.2.13676358" "emulator"
sdkmanager "ndk;27.3.13750724"                                        # for the Node library build (WP 0), listed, not installed in E10
sdkmanager "system-images;android-35;google_apis_ps16k;x86_64"       # 16 KB page-size emulator image, listed, not installed
export NDK_HOME=$ANDROID_HOME/ndk/28.2.13676358

# 6. Compiler on the PATH for the C parts of Rust crates (rusqlite "bundled" compiles C).
#    The `cc` crate (1.4.4, read in the cargo registry) looks for aarch64-linux-android<API>-clang on PATH.
export NDK_BIN=$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin
export PATH=$NDK_BIN:$PATH
export CC_aarch64_linux_android=$NDK_BIN/aarch64-linux-android26-clang AR_aarch64_linux_android=$NDK_BIN/llvm-ar
export CC_x86_64_linux_android=$NDK_BIN/x86_64-linux-android26-clang   AR_x86_64_linux_android=$NDK_BIN/llvm-ar
#    Check (untested): `aarch64-linux-android26-clang --version` prints a clang version.

# 7. Emulator (untested; check each line)
ls -l /dev/kvm                                                           # expect crw-rw-rw- (or you are in group kvm)
avdmanager create avd -n tide16k -k "system-images;android-35;google_apis_ps16k;x86_64"
sdkmanager "system-images;android-31;google_apis;x86_64"           # Android 12, the minimum version; listed, not installed
avdmanager create avd -n tide12 -k "system-images;android-31;google_apis;x86_64"
emulator -avd tide16k -no-snapshot &                                    # then: adb shell getconf PAGE_SIZE  -> 16384

# 8. Project tools
npx tauri -V                                                             # expect tauri-cli 2.11.x
```

Notes:

- NDK r28 and newer compile 16 KB aligned by default (PROVEN: https://developer.android.com/guide/practices/page-sizes, read 2026-12-17). Pin r28c (28.2.13676358) for the Tauri build. The Node library build uses r27.3 on a fixed toolchain first (WP 0 step 1) because that is the combination its recipe is tested on.
- `tauri android init` installs missing Rust targets itself (OBSERVED, E8); step 3 is for people who build without the CLI.
- Tauri's prerequisites page (https://v2.tauri.app/start/prerequisites/, read 2026-12-17) sets `JAVA_HOME`, `ANDROID_HOME`, `NDK_HOME` the same way.
- The Node library is built inside an Ubuntu 24.04 container with `podman` (installed on the research machine): `podman run --rm -it -v "$PWD":/work:z ubuntu:24.04 bash` (untested; check: the container prints `Ubuntu 24.04`).
- If `adb devices` shows the phone as `no permissions`, a udev rule is missing (untested remedy; check the phone's USB debugging dialog first). Use the SDK's `adb`, not a distribution `android-tools` package, so that client and server versions match.

### 2.3 Disk space (OBSERVED sizes, E10)

| Part | Size |
|---|---|
| Command-line tools zip | 172 MB |
| SDK (platform 36, build-tools 36, platform-tools, NDK r28c) | 2.7 GB (NDK alone 2.1 GB) |
| NDK r27.3 (second NDK) | about 2 GB (INFERRED from r28) |
| Rust: minimal toolchain plus four Android targets | 1.1 GB |
| Cargo registry after one build | 0.3 GB |
| `cargo check` target dir for `aarch64-linux-android`, debug | 1.8 GB |
| Node source tree and a Node library build per ABI | not measured; plan on 15 GB |
| Gradle distribution and caches, emulator image, AVD | not measured; plan on 6 to 8 GB more |

Plan for 40 GB free for everything. The research machine's scratch space is RAM-backed (7 GB), which is why a Gradle build was **not** run there (section 8.3).

### 2.4 Hardware

- **A real Android phone is needed**, arm64, Android 14 or newer. WP 0 pass criteria include real-device checks: Doze, reboot, battery restrictions, real Wi-Fi multicast and a 16 KB device (Pixel 8 or newer can boot in 16 KB mode from developer options, per the page-sizes document). A second phone from a maker known for aggressive app killing is needed before WP 12 (section 6.2). A phone with a working camera is needed for WP 13 (the QR scan); emulators cannot scan a desktop screen.
- Emulators cannot prove: Wi-Fi multicast to a physical LAN peer, maker battery killers, exact-alarm behaviour on a locked device, flash write speed.
- A USB cable and `adb` wireless debugging are enough; no rooted device.

### 2.5 Accounts, money, registrations

**None are needed.** Decided (section 8.2): no Google Play account, no developer-verification account (not even the free limited one), no store.

| Item | Cost | Needed for | Note |
|---|---|---|---|
| The project's own signing key (a Java keystore file) | free | Signing every APK | Generated once with `keytool`; **two offline backups** and a protected passphrase (section 7.5). Not an account. |
| GitHub releases page | free (already used for the desktop installers) | Publishing the signed APK with a SHA-256 next to it | Section 7. |

No purchase is needed. Android SDK, NDK, Gradle, Kotlin, Tauri and Rust are free and need no sign-up. The accepted risk of having no verified developer registration is stated in section 7.3.

---

## 3. Decision on the core: how the Node core runs on Android

### 3.1 What the core really uses of Node (OBSERVED)

`npm run sidecar:build` produces `dist/sidecar.mjs`, 574,641 bytes, from `src/persistence/bridges/sidecar_server.ts` (E2, exit 0). Node built-ins imported by the bundle:

| Module | Used for | Where (examples) |
|---|---|---|
| `node:net` | TCP listener and outgoing connections for sync; `isIP` | `src/network/sync_runtime.ts:10,404,467,485`; `src/network/endpoint_bridge.ts:20` |
| `node:fs` | key file, restore marker, sent mark, answers file, `fsync` of files and directories | `src/network/sync_runtime.ts:11,60-70`; `src/persistence/restore_state.ts:9-60`; `src/persistence/identity_switch.ts:8-9` |
| `node:path`, `node:os` | joins; `networkInterfaces()` for the pairing address hint | `src/network/sync_runtime.ts:12-13,659-664` |
| `node:crypto` | `createHash`, `createHmac`, `randomBytes`, `randomUUID`, `timingSafeEqual` | `src/security/pairing.ts:6`, `src/security/identity.ts:5`, `src/persistence/database.ts:4` and others |
| `node:readline` + `process.stdin/stdout` | the NDJSON channel to the shell | `src/persistence/bridges/sidecar_server.ts:25,2666,2686` |
| `node:child_process` | desktop notification tools | `src/application/notification_delivery.ts:23,191` |
| `node:module` (`createRequire`) | loads `noise-c.wasm` | `src/network/noise_transport.ts:25,155` |
| `process.env`, `process.argv`, `process.exit`, `process.platform` | configuration, exit codes, platform checks | `sidecar_server.ts:2430-2476,2767`; `src/persistence/restore_state.ts:51` |
| Timers | scheduler debounce/sweep, reminder tick (30 s), attention check (60 s), connect/idle timeouts | `src/application/scheduler_runtime.ts:121-263`; `sidecar_server.ts:2525,2714` |
| `Buffer`, `TextEncoder/Decoder`, `WebAssembly`, `Intl.DateTimeFormat` | wire framing; Noise; time-zone arithmetic (6 sites) | `src/network/noise_transport.ts:171-173`; `src/interop/ics_import.ts:383,397,470`; `ics_export.ts:160,199,325`; `ics_shared.ts:7`; `event_core.ts:114` |
| `worker_threads` | **not used** | grep over `src/` found none |
| `better-sqlite3` 12.11.1 (native) | `new Database`, `pragma` (WAL, `synchronous = FULL`, `foreign_keys`, `wal_checkpoint(TRUNCATE)`), `prepare`, `.get/.all/.run/.iterate`, `transaction`, `exec` | `src/persistence/database.ts:34-39` and about 400 call sites in 24 files |

The Rust shell already links SQLite itself: `rusqlite 0.32` with `bundled` (`src-tauri/Cargo.toml:18`), used to read the paired-device list read-only (`src-tauri/src/lib.rs:213-222`).

Two facts about how the bundle starts matter for Android:

- **Entry guard (OBSERVED, `sidecar_server.ts:2773-2776`):** `main()` runs only when `process.argv[1]` matches `/sidecar\.(mjs|ts|cjs)$/` and `VITEST` is unset. A loader file with another name that merely `import`s the bundle starts nothing and exits 0 silently (PROVEN by the independent reader: imported from `android_loader.mjs`, no output, no database; with `process.argv[1]` set to the sidecar path, `ping` was answered).
- **`process.exit` never returns (OBSERVED, `sidecar_server.ts:2433,2448,2459,2475,2685,2767`):** the code after those calls assumes the process is gone. An override that only reports the exit and returns lets the core carry on: PROVEN by the independent reader (a damaged `fresh_start.intent` was reported with code 77, then the core created a new identity key and a new database and answered requests).

Measured on this repository, for an import of 1,000 events (157,952 bytes of `.ics`), experiment E6:

- **20,200 statement executions** and **1,202 transactions** (stmt.get 10,404; stmt.run 7,209; stmt.all 2,611; db.exec 2,403; prepares 9,621).
- Real disk with `synchronous = FULL`: 7,575 ms for the apply step (parse 19 ms, plan 5 ms); 5,000 events took 36,441 ms. RAM disk: 750 ms. So import time is **dominated by commits (one fsync per event, about 7.5 ms here), not by JavaScript.** Phone flash will differ; WP 0 measures it. A design that turns each SQL call into an asynchronous round trip (option b) multiplies the cost by about 20 round trips per event.

### 3.2 Comparison

Criteria: **One core** (same code, so sync behaves identically and the existing tests still count); **Sync SQLite**; **Background** (works with the web view gone); size; store rules; effort; risk.

| | (a) Node as a library, running in its own private process (nodejs-mobile family build) | (b) Core inside the web view, SQLite/TCP via Tauri commands | (c) Core bundled for an embedded JS engine in Rust (QuickJS) | (d) Node executable shipped as `lib*.so`, started as a process | (e) Rewrite in Rust or Kotlin |
|---|---|---|---|---|---|
| One core | Yes: the same `sidecar.mjs`, V8 engine like desktop | Same source, different runtime and storage | Same source, **different engine and host layer**; tests on Node do not prove it | Yes, as (a) | No: two implementations of conflict and sync logic |
| Existing tests count | Almost fully (same engine family); add on-device runs | Partly | Only with a new parity harness | As (a) | Lost; 232 files in `tests/` would need porting |
| Sync SQLite | Yes: better-sqlite3 cross-built | **No**: command round trips are asynchronous; the core needs synchronous `transaction()` (measured 20,200 calls per 1,000 events) | Yes if Rust supplies a better-sqlite3 look-alike over rusqlite (compiles for Android, PROVEN E9) | Yes, as (a) | n/a |
| Background (web view gone) | Yes: a bound service in its own process; no UI needed | **No**: the web view is not running; an OPFS database is unreadable for Kotlin/Rust | Yes, in the Rust process | Yes, separate process; child processes of apps are subject to the Android 12+ "phantom process" limit (INFERRED, secondary sources) | Yes |
| Size | libnode 57 MB zip for 3 ABIs (Node 18) or 90 MB (Node 24 fork); arm64 only is a fraction; full ICU data adds to it; plus `libbetter_sqlite3.so` | Smallest | About +1 to 2 MB engine; plus Rust code | As (a), plus an executable that must be extracted | Small |
| Install rules (no store) | Code is inside the APK: allowed | Allowed | Allowed | Allowed if inside the APK; Android 10 (a platform rule, not a store rule) says apps "should load only the binary code that's embedded within an app's APK file" and cannot `execve` files in the app home directory (PROVEN: Android 10 behaviour changes) | Allowed |
| Effort | M-L: own libnode build and JNI loader; a bound service and a socket channel | L: shim layer for fs/net/crypto/SQLite; not recommended | L: host bindings for `fs`, `net`, `crypto`, `Buffer`, timers, `Intl`, Noise, SQLite; changes the frozen Noise decision | M-L: same Node build as (a) plus exec rules | XL |
| Main risk | Upstream is stale (below); Node is not an Android-supported platform; time-zone data must be built in | Breaks the synchronous model | Behaviour differences between engines; no `WebAssembly`, no `Intl`; a project, not a spike | Exec policy, phantom process killer, 16 KB alignment of an executable | Behavioural drift between platforms |

### 3.3 Evidence

**(a) nodejs-mobile.**

- Upstream `nodejs-mobile/nodejs-mobile`: latest release **v18.20.4, published 2024-10-07** (Android zip 57.3 MB; ABIs armeabi-v7a, arm64-v8a, x86_64). Node 18 reached its end of life in April 2025 (general Node release policy; not re-read). Repository not archived, last push 2026-04-30 (https://api.github.com/repos/nodejs-mobile/nodejs-mobile, read 2026-12-17).
- 16 KB page size: PR #154 merged **2025-11-13**; the release PR #155 has been **open since 2025-11-17**; issue #161 (2026-07-26) has no maintainer reply (https://github.com/nodejs-mobile/nodejs-mobile/pull/154, `/issues/161`, read 2026-12-17). So **no published upstream release is 16 KB aligned**.
- **No time-zone data in the upstream Android build (PROVEN, read 2026-12-18):** `android_configure.py` on the main branch runs `./configure --dest-cpu=... --dest-os=android --openssl-no-asm --with-intl=none --cross-compiling --shared` ("nodejs-mobile patch: added --with-intl=none and --shared"; https://raw.githubusercontent.com/nodejs-mobile/nodejs-mobile/main/android_configure.py). With `--with-intl=none` there is no `Intl`, and the six `Intl.DateTimeFormat` sites of section 3.1 fail. Our build must use full ICU (WP 0 step 1 and pass criterion P9).
- **Node itself does not support Android (PROVEN, read 2026-12-18):** Node's `BUILDING.md` says "Android is not a supported platform", "Patches to improve the Android build are welcome" and "There is no testing on Android in the current continuous integration environment" (https://raw.githubusercontent.com/nodejs/node/main/BUILDING.md). The official `android-configure` does not pass `--shared` (see the line above for the mobile patch), so an official build alone does not give a `libnode.so`. We carry patches and every Node security update ourselves.
- Community forks publish newer Node: `RockinChaos/nodejs-mobile` 24.22.3 (2026-11-12; the independent reader saw 24.24.0 and 26.15.0 dated 2026-12-10), `lakutata/libnode`, and `fogtape/nodejs-mobile`. The fogtape `recipe` branch pins the official tag `v24.22.1` at commit `ce7aaf1cee78b8cf0ce17364260535c418d3ed26`, `prepare.sh` clones upstream at the pin, applies a labelled patch series, overlays `mobile-src/` and checks that the result hashes to `expected-tree.txt`; it builds `libnode.so` plus headers for `arm64-v8a`, `armeabi-v7a`, `x86_64` and states 16 KB page support with a real-device smoke test; patches are offered under the Node (MIT) terms (https://github.com/fogtape/nodejs-mobile, read 2026-12-18). Its `docs/BUILDING.md` on the `recipe` branch (read 2026-12-18) says: "Install Android NDK **r27d** (`27.3.13750724`) via the SDK Manager", "Build Android on Linux (CI uses `ubuntu-24.04`)", Python 3.13 (3.12 also works), `gcc-multilib g++-multilib`, and "Full bundles **complete ICU data**; lite bundles the reviewed danmu ICU profile". We use the **full** bundle recipe. Single-maintainer and unreviewed: **its binaries are not acceptable as a supply source for a crypto and sync application; its recipe is acceptable as the starting point of our own build.**
- better-sqlite3 for Android: `digidem/better-sqlite3-nodejs-mobile` publishes prebuilds for better-sqlite3 13 and later (N-API) against the Node 24 mobile line with NDK 27.2; "versions 12 and earlier need nodejs-mobile v18" (https://github.com/digidem/better-sqlite3-nodejs-mobile, read 2026-12-17; no 16 KB mention). This repository pins `^12.11.1`; npm shows 13.2.0 current. Upgrading better-sqlite3 to 13 is a change that touches desktop too and needs its own review; WP 0 first tries cross-building 12.11.1 against Node 24 headers and reports the result.
- **Which Node:** desktop installers ship Node 26.11.1 (reader's observation) and the developer machine runs 26.7; the Android library follows the Node 24 line because that is what the recipe pins. The core was never run on Node 24. WP 0 step 2 runs the whole vitest suite under Node 24 first.
- The Node runtime is a singleton per process: "only the first `nodejs.start()` command will make any effect" (https://github.com/nodejs-mobile/nodejs-mobile-react-native, read 2026-12-17). Consequence: a restart means a new process. This is the reason for the private process of section 3.4.
- `noise-c.wasm` 0.4.0 (npm, last release 2018-10-07, 159 KB) runs under V8, so it works unchanged in (a) and (d).

**(b) Core in the web view.** Rejected on the measured SQL volume and because the web view is not a background runtime. A variant with SQLite compiled to WebAssembly in a Worker keeps synchronous calls, but the database then lives inside the web view's storage, unreadable by the Kotlin alarm code, and dies with the web view. INFERRED, not tested.

**(c) QuickJS in Rust.** Experiments (scratch folders `android/probe`, `android/qjs-dl`):

- QuickJS-ng 0.18.0 (release 2026-11-01) has **no `WebAssembly`, no `Intl`, no `TextEncoder`, no `process`, no `Buffer`** (E3: `qjs -e 'console.log(typeof WebAssembly, typeof process, typeof require, typeof TextEncoder, typeof setTimeout, typeof BigInt, typeof crypto, typeof structuredClone, typeof Intl)'` printed `undefined undefined undefined undefined undefined function undefined undefined undefined`, exit 0). So `noise-c.wasm` cannot load and the six time-zone sites need a host replacement.
- The whole core bundle loads in QuickJS once `Buffer`, `process` and `TextEncoder` are provided and `node:*` is stubbed (E4; two earlier attempts exited 1). Loading is not running. There is no `node:net`, `fs`, `crypto` or timers there: the host layer would have to supply all of them. That is a **project**, not a spike.
- JavaScript speed: parsing 1,000 events took 158 to 171 ms in QuickJS against 16 to 23 ms in Node (E5).
- Noise can be Rust: `snow` 0.10.3 completed a full `Noise_XX_25519_ChaChaPoly_SHA256` handshake with prologue `tide-sync/4` against the repository's own `noise-c.wasm` initiator (E7). `rusqlite 0.32.1` bundled and `mdns-sd 0.21.0` compile for `aarch64-linux-android` (E9). The frozen decision names `noise-c`, so (c) needs an owner-approved spec amendment first.
- V8 embedded in Rust is not an option: `v8` 158.1.0 (2026-12-08) publishes no Android prebuilt libraries (https://github.com/denoland/rusty_v8, read 2026-12-17). Hermes has no maintained Rust embedding that was found (INFERRED).

**(d) Executable as `lib*.so`.** Tauri issue #9774 (open since 2024-05-14) says sidecars are "simply not supported on mobile"; a 2025-06 comment describes renaming the binary to `lib{name}.so`, placing it in `jniLibs/<abi>/` and launching it with `ProcessBuilder` from `nativeLibraryDir`, "very hacky" (https://github.com/tauri-apps/tauri/issues/9774, read 2026-12-17). With the private-process design of (a), (d) gains nothing but exec risks; it stays a fallback only for the case that embedding `libnode` fails while the same Node build works as an executable.

**(e) Rewrite.** Rejected: it forfeits "one core", the 232 test files and the protocol-compatibility guarantee.

### 3.4 Recommendation

**Recommended: (a), Node as a library built by us from the official Node source plus a reviewed patch set, running the unchanged `sidecar.mjs` inside a private, non-exported Android service in its own process (`android:process=":core"`), with a cross-built better-sqlite3 shipped as a native library of the app.**

How it fits together:

- **`CoreService`** (Kotlin, `exported="false"`, no intent filter, `android:process=":core"`; PROVEN as a mechanism: "If the name assigned to this attribute begins with a colon (`:`), a new process, private to the application, is created when it's needed and the service runs in that process", https://developer.android.com/guide/topics/manifest/service-element, read 2026-12-18) is the **only owner of Node and of the database file**. Nothing else may start Node.
- The activity side (Tauri shell in the main process) and the background job **bind** to the service. The service starts Node on its own thread once per process lifetime, with a loader script.
- **Channel:** inside the `:core` process the service creates three unidirectional pipes (JNI `pipe()`) before starting Node and passes the descriptor numbers to the loader in the environment: **input** (service to Node; the loader wraps it as a `net.Socket({ fd, readable: true })` and makes it `process.stdin`), **output** (Node to service; a **blocking** descriptor written only with `fs.writeSync` through a small writable object installed as `process.stdout`), and **stderr** (same blocking style, kept by the service as a tail and written to a log file). Separate descriptors for the two directions matter: a `net.Socket` writes asynchronously and puts its descriptor in non-blocking mode, so a direct `fs.writeSync` on the same descriptor can fail with EAGAIN or land in the middle of a queued half line (INFERRED from libuv behaviour; WP 0 tests it). With a blocking output every line, `core_exit` included, is complete before the process ends. `sidecar_server.ts` needs no change. No file path and no abstract socket name exists, so no other app can connect (PROVEN by WP 0: libnode accepts an inherited descriptor, P2, section 8.4).
- **Clients:** the main process obtains a socket-pair descriptor through `ICore.openChannel()` (a `ParcelFileDescriptor`, which avoids the 1 MB Binder limit; an 8 MiB `.ics` text must pass); Kotlin calls `detachFd()` and gives the number to the Rust shell, which owns it from then on (WP 2) and speaks the existing NDJSON protocol over it. The service itself has an **internal client** for background jobs (WP 3) whose request ids start at 10^12. Routing, done by the service: a response line goes to the internal client when its `id` is at least 10^12, otherwise to the external channel; notices go to both; a response with `"id": null` (the core's answer to an unreadable request line, `sidecar_server.ts:2296-2301`) goes to the external channel when one is open and is otherwise only logged, because the service writes the internal client's lines itself and they are always valid. Only one external channel exists at a time.
- **Lifetime (follows Android's rules):** a service that is only bound lives exactly as long as some client is bound; "When the last client unbinds from the service, the system destroys the service, unless the service was started using `startService()`" (https://developer.android.com/develop/background-work/services/bound-services, read 2026-12-18). Starting it with `startService()` from a background job is not available (Android blocks background starts; INFERRED from the Android 8 background rules, not read). So there is **no self-stop timer**: the UI binds while it is visible; the background worker stays bound until `headlessSync` returns. When the last client unbinds, `CoreService.onDestroy` closes the core's input, waits a short grace for the core to exit (it closes its database and ends by itself; `sidecar_server.ts:2758-2768`), then ends the `:core` process. `HeadlessSync` never closes the core's input itself, because the same input serves the open UI (the close handler ends the core with `process.exit(0)`).
- **Restart (follows Android's rules):** while a binding exists Android recreates a dead `:core` by itself: "this binding to the service will remain active, and you will receive a call to `onServiceConnected` when the Service is next running" (`ServiceConnection.onServiceDisconnected`, https://developer.android.com/reference/android/content/ServiceConnection, read 2026-12-18). That would bypass the supervisor's limit of 3 restarts in 10 minutes (`lib.rs:2082-2083`) and loop on the exit codes desktop deliberately never restarts: 76, 77, 78 (`identity_switch.ts:18-22`; `supervisor.rs` `switch_cause`) and the new 79 (WP 4). Rule: on `core_exit` with 76, 77, 78 or 79, or when the restart limit is used up, the plugin **unbinds** and shows the supervisor's plain message. After any other death it waits for `onServiceConnected`, calls `openChannel()` again and counts the restart against the supervisor's limit. Also `onBindingDied` (for example after an app update): unbind and bind again. There is no "restart the app" step.

Why not the app process: see section 3.5.

**Fallbacks, in this order.** If WP 0 fails for a reason that concerns only embedding the library (for example `libnode.so` does not load or `process.exit` cannot be controlled), try (d) with the same Node build as one more bounded repair. If the Node build itself fails (time-zone data, 16 KB, better-sqlite3), **stop and report**. Option (c) is a separate project with its own sizing, spec amendment (Noise) and owner approval; it is not a spike step and not started without that approval.

The decision is binding only after WP 0 passes. DC-17 section 7A already calls this "unproven territory" and names a Rust-side database layer as the fallback, which matches (c).

### 3.5 Why a private process and not the app process

Both designs were compared for this revision.

| | Node in the app process (thread) | Node in `:core` (recommended) |
|---|---|---|
| Core exit, freeze or Start fresh | Ends the user interface too (Node's `process.exit` ends the process; the singleton rule means no in-process restart) | Ends only `:core`; the UI stays and rebinds |
| Supervisor kill-and-restart (`supervisor.rs`) | Cannot work: the core cannot be killed alone | Works: kill `:core`, bind again |
| Background job that has finished | A job that "exits" would kill an app the user has just opened; two owners of the database could overlap during a relaunch | The service has one lifecycle; the UI and the job share one core instance |
| Database ownership | Main process | Exactly one process (the Rust shell may still read the database read-only, `lib.rs:213-222`; SQLite WAL allows it) |
| Memory | One ART runtime | A second process costs memory for its own runtime (not measured; WP 0 records both resident sizes) |
| Moving parts | Fewer | Bound service, socket-pair channel, id routing for the internal client |
| Crash isolation | A Node out-of-memory kills the app | Kills `:core` only |

The extra moving parts are small and testable (WP 0 criterion P10); the lifecycle problems of the in-process design are not fixable by testing. Accepted cost: a second process. Items to check, not assumed: the generated `Application` class must not initialise Tauri or a WebView in `:core` (Tauri's library is loaded by the activity; WP 1 confirms with `adb shell ps -A | grep :core` and logcat).

---

## 4. What changes per area

"Today" is OBSERVED (file:line). "Amend" lists the contract that must be amended before the package that changes it is built.

### 4.1 Rust shell (`src-tauri/src`)

| What | Today | On Android | Amend |
|---|---|---|---|
| Tray icon, menu, "attention dot" | `tauri::menu`, `tauri::tray` imported `lib.rs:105-106`; `build_tray` `1740-1796`; `set_tray_attention` `1797-1823` (`tray_by_id`); called `1959`; Cargo feature `tray-icon` `Cargo.toml:27` | No tray. The `cargo check --target aarch64-linux-android` run failed with exactly these errors: unresolved `tauri::menu`/`tauri::tray` (`lib.rs:105-106`), `tray_by_id` (`1798`). Gate with `#[cfg(desktop)]`; the attention state becomes an in-app badge and a notification | DC-19, DC-13 |
| Second window "Options" | `open_options_window` `lib.rs:1824-1845` (`unminimize` `1827`); command `open_options` `1849`; `frontend/menu.ts:13,76`; second Vite entry `vite.ui.config.ts:12-16`; `frontend/options.ts:311` | One activity, one window; `unminimize` does not exist on mobile (build error `lib.rs:1827`). Options becomes an in-app screen reusing `options.ts` logic | DC-20 |
| Window icon | `win.set_icon(icon)` `lib.rs:1907` | Build error on Android; gate | - |
| Close hides, quit by menu | `on_window_event` `lib.rs:2288-2297`; `quit_app` `1652-1672`; `quit_tide` `1557` | No tray to hide to; Android decides process lifetime. Back button rules in 4.3 | DC-19 |
| Spawns Node as a child process | `std::process::Command` `lib.rs:776-792`; `sidecar.rs:19,74-130`; Windows console flag `sidecar.rs:79-89`; terminate by running the `kill` program `sidecar.rs:155-165`; `SupervisorConfig.spawn: Arc<dyn Fn() -> Command>` `supervisor.rs:56`, used for the first start **and** every restart | A backend interface behind `Sidecar`; `spawn` becomes a factory returning a ready `Sidecar` (WP 2). The Android backend speaks NDJSON over the channel descriptor of section 3.4. Existing tests change mechanically (the factory wraps today's `Command`) | DC-13 (supervision), DC-17 §7A |
| Finding Node and the bundle | `resolve_node_command` `lib.rs:1682-1701`; `resolve_sidecar_path` `1703-1735` | Resources are packed in the APK, not files (INFERRED from Tauri's Android resource handling; verify in WP 1). `CoreService` extracts `sidecar.mjs`, `noise-c.wasm` and the loader to a versioned folder in the no-backup directory before the first start | DC-15 |
| Windows firewall | `ensure_firewall` `lib.rs:1302-1347`, `retry_firewall` `1349`, called `1420`; UI `frontend/devices.ts:382-392` | Compiled out already on non-Windows (`lib.rs:46-90`); nothing to do | - |
| **Data and config paths** | `profile_id()` returns `com.tide.app.dev` in debug builds (`lib.rs:429-435`); `app_db_path` takes the **parent** of the app data folder and joins `profile_id()` (`lib.rs:249-254`); `log_dir`/`config_dir` the same (`448-451`, `467`, `526`); `setup` does it again with `create_dir_all` (`1967-1972`) | On Android the parent of the app data folder is another app's private area, so the debug app would fail at start (INFERRED; not run). One helper for data, log, config and journal paths, inside the app's own no-backup folder, no parent/profile step. Skip the XDG and `LC_ALL` code (`456-535`, `1854-1880`) | DC-15, DC-07, DC-20 |
| Device name suggestion | `os_family_suggestion` `lib.rs:650-660` returns `""` for other targets | Add "Android phone" | DC-28 |
| Export and import by path | `export_ics` `lib.rs:1064-1099` (`std::fs::write`), `import_ics` `1104-1128` (`std::fs::metadata/read_to_string`); `frontend/export.ts:8-21`; `frontend/import_dialog.ts:4` | The Android dialog plugin returns **content URIs**, no folder picker (PROVEN: https://v2.tauri.app/plugin/dialog/, read 2026-12-17); `std::fs` cannot open them. Kotlin content-resolver commands; the sidecar ops `import_ics {ics_text}` and `export_ics {now_ms}` already exchange text (`sidecar_server.ts:1483-1511`) | DC-18, DC-23 |
| mDNS | `mdns-sd 0.21.0` (`Cargo.toml:25`); `discovery.rs:82`; `mdns_service.rs` | Compiles for Android (E9). Needs a `WifiManager.MulticastLock` (Kotlin) while discovering or announcing. mDNS runs in the main process while the UI exists; the headless job uses last-known addresses plus `NsdManager` events (WP 8) | DC-11 §7 |
| Build resources | `tauri.conf.json:49-56` is a **map** of resources (`resources/runtime-node/node.exe`, `../LICENSE.md`, ...); targets rpm, deb, nsis `:30-34`; window 800x600 minimum `:15-17` | Platform files are merged by JSON Merge Patch (OBSERVED: `tauri-utils` `parse.rs:185`, `json_patch::merge`), so a key is removed by setting it to `null`, not by leaving it out. `LICENSE.md` needs no change in the repository (the E9 failure came from copying only `src-tauri` into scratch). Further compile errors beyond the first four are expected after they are fixed | DC-15, DC-24 |
| Entry point | `#[cfg_attr(mobile, tauri::mobile_entry_point)]` `lib.rs:1853`; `crate-type = ["staticlib","cdylib","rlib"]` `Cargo.toml:14` | Ready | - |

### 4.2 TypeScript core (`src`)

| What | Today | On Android | Amend |
|---|---|---|---|
| Start-up | entry guard `sidecar_server.ts:2773-2776` | The loader sets `process.argv[1]` to the absolute path of `sidecar.mjs` and makes sure `VITEST` is unset before the `import` | - |
| Notifications | `notification_delivery.ts:23-24,191,224` spawn `notify-send` / `gdbus` / `dbus-send` / PowerShell | No such tools. On Android the **Kotlin alarm is the only deliverer** (section 6.2); the core's own delivery is off | DC-22 |
| Reminder runtime | `createReminderRuntime` + tick at start and every 30 s `sidecar_server.ts:2696-2715`; the delivered-once guard is a set loaded from the database table `delivered_reminders` at construction (`reminder_runtime.ts:25-35`) | With the tick on, a reminder already shown by the alarm would be shown again at the next core start as "missed". New seam: env `TIDE_REMINDER_DELIVERY=host` turns the tick and the first check off; the core only computes `reminders_upcoming` (WP 4) | DC-22 |
| Scheduler | `scheduler_runtime.ts:121-263` timers; DC-13 §3.6 says mobile "will need OS work-manager integration" | Triggers (start, change, peer seen) stay; the periodic sweep becomes WorkManager periodic work. The core starts in the no-Wi-Fi state (env `TIDE_NETWORK_INITIAL=none`) and its start-up sync with every trusted peer (`schedulerRuntime.onStartup()`, `sidecar_server.ts:2746`, runs inside `main()` before any request is read) is deferred until the first `network_state` with `wifi:true`; core timers never dial while the host says there is no Wi-Fi (new op `network_state`, WP 4) | DC-13 |
| `process.exit` | `sidecar_server.ts:2433,2448,2459,2475,2685,2767` | The loader's override writes `{"notice":"core_exit","code":n}` **synchronously** to the channel and then really ends the `:core` process with that code; it never returns. Test T-EXIT (WP 0, WP 3) | DC-13, DC-27 |
| Key file | `loadOrCreateIdentity` writes the key with a plain `writeFileSync` (`sync_runtime.ts:61-71`): no temp file, no fsync. An empty or 3-byte key file makes the core exit 1 at start and nothing repairs it (PROVEN by the independent reader) | Being killed mid-write is more likely on a phone. Write the key with the existing `writeFileAtomic` plus `fsyncDir` (`restore_state.ts:37-50`); never replace an unreadable key silently, show an error. Identity code, desktop too: blind review. Test T-KEY (WP 4) | DC-05, DC-25 |
| Pairing address hint | `localIpHint` first non-internal IPv4 `sync_runtime.ts:659-664` | Android has several interfaces (mobile data, Wi-Fi, VPN). The Wi-Fi address comes from the host through `network_state` | DC-05 |
| Noise wasm | `createRequire` + `noise-c.wasm` `noise_transport.ts:155` | Works in V8; the `.wasm` is extracted to a file path | - |
| better-sqlite3 | external, resolved from `node_modules` through `bindings` | Native module is shipped as `jniLibs/<abi>/libbetter_sqlite3.so`, so it is part of the APK's checked, aligned native code (a `.node` file placed in an extracted resource folder would be outside the 16 KB check and against the Android 10 guidance quoted above). Loading: a path given as `nativeBinding` does not work, because better-sqlite3 appends `.node` to it (`database.js:52`: `require(path.resolve(nativeBinding).replace(/(\.node)?$/, '.node'))`, so `libbetter_sqlite3.so` would be looked up as `libbetter_sqlite3.so.node`). The object form is supported (`database.js:53-55`, "addon object"). So the loader loads the module itself, `const m = { exports: {} }; process.dlopen(m, <absolute path>)`, and hands `m.exports` to the core through a seam in `database.ts` (env `TIDE_SQLITE_BINDING=1` makes `database.ts` read the object the loader stored on `globalThis`, passed as the `nativeBinding` open option). Modern builds keep native libraries inside the APK, so either set `useLegacyPackaging = true` for `jniLibs` (libraries are extracted to `nativeLibraryDir`; a path is then available, at the cost of install size; INFERRED) or pass a path inside the APK; WP 0 P1 decides which works | DC-17 §7A |
| Time zone | process zone from `TZ` / system files | Android has no `/etc/localtime`; the loader sets `process.env.TZ` from the phone's zone (PROVEN for the zone conversions by P9, section 8.4) | - |
| Debug seams and tests | `__TIDE_DEBUG_SEAMS__`, env test knobs | Keep; release build defines them false (`scripts/build_sidecar.mjs`) | - |

### 4.3 Frontend (`frontend`)

| What | Today | On Android | Amend |
|---|---|---|---|
| Small screens | No `@media` rule in `style.css` or `options.css`; fixed minimums: dialogs `style.css:267` (340 px), conflicts `:308` (640 px), devices `:579` (620 px), toolbar label `:78` (170 px); window minimum 800x600 `tauri.conf.json:15-17`; root size `clamp(12px, 0.9vw + 7px, 20px)` `:54` | Phone breakpoints; dialogs as full-screen sheets; month grid collapses to dots plus agenda list; toolbar into bottom bar or menu; root font follows system font scale (test at 200 %) | DC-20 |
| Hover and tooltips | Information in `title=` attributes: `index.html:26-70`, chips `calendar.ts:301-334,405,438-440`; 11 `:hover` rules | Touch has no hover; everything a tooltip says must be visible text or a long-press sheet. Use `@media (hover: hover)` for hover styles | - |
| Double-click to open | `calendar.ts:346` `dblclick`; chip title says "Double-click to open" `:334` | Single tap opens | - |
| Drag and drop to move | `calendar.ts:503-528,611` HTML5 `draggable` | HTML5 drag does not fire from touch in WebView (INFERRED, test). Move-by-edit (existing dialog) in v1 | - |
| Keyboard shortcuts | `main.ts:122-137`; `menu.ts:46` Escape | Harmless; add swipe left/right for previous/next; Escape equals Android back | - |
| Back button | Dialogs are `<dialog>` elements closed by buttons (`dialog.ts`, `paired_devices.ts:469`, `devices.ts:470`, `conflicts.ts:1170`) | Back closes the top dialog or drawer, then goes to the previous view, then leaves the app. Kotlin activity back handler forwards to JS | - |
| File dialogs | `plugin-dialog` `open`/`save` | Replace by share and "open with" flows | DC-18, DC-23 |
| Theme | manual Light/Dark `theme.ts`; `localStorage` cache `main.ts:18-45` | Keep manual; set status and navigation bar colours; edge-to-edge is enforced for apps targeting 35 and up (INFERRED, check in WP 6) | DC-20 |
| Accessibility | chips focusable (`calendar.ts:338`), buttons partly labelled | Touch targets of at least 48 dp, content descriptions, TalkBack pass; font scale and display size at maximum | - |
| Pairing code | `devices.ts:304-306` shows the offer text (`qr_text`, DC-05 §5.1 calls it the QR payload) in a text box; `devices.ts:320-326` accepts pasted text | The same text is also drawn as a **QR code** on every platform (built in WP 6c), shown first, with one switch "Use a pairing code instead" that replaces it with the text and the paste box (owner 2026-12-26); the accepting side has a paste box and a "Load QR image" button; on Android a "Scan QR code" button reads the code with the camera and starts the same accept call; typing by hand stays excluded (Amendment 2026-12-25, owner) | DC-05, DC-28 |
| Capabilities | `capabilities/default.json` lists `dialog:allow-*`, window `main` | Add custom plugin permissions (the camera scan needs none, WP 13) | - |

### 4.4 Contract amendments (one list)

DC-05 and the contract that owns the Devices dialog (pairing UX: QR display on all platforms, QR scan on Android, paste or QR picture on the accepting side, Amendment 2026-12-25; camera permission; key custody note), DC-11 (multicast lock, NsdManager as fallback, local-network permission), DC-13 (mobile scheduler, process supervision over a channel, `core_exit`), DC-15 (Android packaging and data layout), DC-17 §7A (record the spike outcome), DC-18 and DC-23 (content URIs, share), DC-22 (Android delivery by alarm, `reminders_upcoming`, delivered-key hand-over), DC-25 (Android custody, v1.1), DC-26 (refresh on resume), DC-27 (uninstall and new phone wording), DC-28 (device name suggestion). A short new contract, "DC-30 Android platform" (number is a suggestion; DC-29 is the phone user interface), should hold the Android-only rules (process model, permissions, manifest, backup rules, background policy) so the others stay short.

---

## 5. Work packages

Rules for every package: the section 2.2 baseline (`npm test`, `npx tsc --noEmit`, `cargo check`, `cargo check --target x86_64-pc-windows-gnu`) stays green with the same pass counts; a new frontend-to-backend op needs the three seams (sidecar case, Rust `sync_op` `ALLOWED` list, command in `generate_handler!`) in one commit; new payload fields go into the Rust input struct. A package is not done until its definition-of-done command prints the stated result. Pass thresholds below are team-chosen and are changed only with measured evidence.

Order: **WP 0 first, alone**, together with WP 11 (writing only), WP 1 (build skeleton, no Node) and the desktop half of WP 13 (QR display, no Android dependency). WP 2 to 6 follow as two or three streams after WP 0 passes.

Named safety tests (each lives in the package that introduces the risk): **T-EXIT** (WP 0, WP 3), **T-KEY** (WP 4), **T-REM** (WP 7), **T-CLONE** (WP 5).

### WP 0: Spike. The core runs in a private process on a real phone (decides section 3)

- **Purpose:** prove approach (a) on real hardware before anything else is built, or fail early and stop.
- **Files:** a throwaway Android project and scripts under `spikes/android-node/` on a spike branch (not merged); no product code changes except the tiny seams listed in step 4, which stay on the spike branch.
- **Steps:**
  1. **Build the Node library.** In an Ubuntu 24.04 container (`podman`, section 2.2) with NDK 27.3.13750724: start from the pinned official tag plus the reviewed patch series of the fogtape `recipe` branch at a fixed commit (vendored into our repository, hash-checked like its `expected-tree.txt`). Configure **with full ICU** (`--with-intl=full-icu`), `--shared`, 16 KB alignment (`-Wl,-z,max-page-size=16384`), `arm64-v8a` and `x86_64`. Record: exact commands, wall time, library sizes, ICU data size. Only after a pass on r27.3, try r28c.
  2. **Core on Node 24.** Run the full suite under Node 24 on the desktop first: `npx -p node@24 -c 'npm test'` (untested form; check: prints the vitest summaries of both projects; `npm test` runs `vitest run --project main` and then the separate `timing` project, `package.json:11`, which a bare `vitest run` would skip) and record the pass count against the Node 26 baseline. Differences are findings, not failures of WP 0, unless a test fails only on 24.
  3. **Cross-build better-sqlite3** 12.11.1 against those headers as `libbetter_sqlite3.so` and place it in `jniLibs/<abi>/`. If 12.x cannot be built against Node 24 headers, record that and try 13.x on a scratch branch (a desktop-wide change, not decided here).
  4. **Minimal Kotlin app** with `CoreService` (`android:process=":core"`, section 3.4) and a loader script `android_loader.mjs`. The loader (i) wraps the inherited descriptors as `process.stdin` (socket on the input pipe), `process.stdout` and stderr (blocking `fs.writeSync` writers), (ii) sets `process.argv[1]` to the absolute path of `sidecar.mjs` (entry guard `sidecar_server.ts:2773`) and unsets `VITEST`, (iii) installs the non-returning `process.exit` override (writes `core_exit` with `fs.writeSync` on the blocking output descriptor, then ends the `:core` process with that code; because the output descriptor is separate from the input socket, no queued line is cut in half and none is lost), (iv) sets `process.env.TZ` from the phone zone, (v) loads `libbetter_sqlite3.so` with `process.dlopen` and stores the module object for `database.ts`, (vi) `import`s the repository's real bundle built by `npm run sidecar:build`. Env: `TIDE_DB_PATH`, `TIDE_DATA_DIR` in `getNoBackupFilesDir()`, `TIDE_SQLITE_BINDING=1`, `TIDE_NETWORK_INITIAL=none`. A test activity binds and talks NDJSON through `openChannel()`.
  5. **Test client** sends only operations that exist in the repository: `ping`, `create_event`, `list_events {from_ms:null,to_ms:null}`, `list_conflicts`, `import_ics {ics_text}`, `export_ics {now_ms}`, `pairing_offer`, `pairing_accept`, `list_paired_devices`, `sync_now` (`sidecar_server.ts:1476-2070,2194`).
  6. **Remote-peer mode for the harness.** `tests/probes/three_device_harness.mjs` starts only local processes on loopback (OBSERVED: three `127.0.0.1` uses). Add, on the spike branch, a mode where the phone is one peer and the other two stay desktop processes. The desktop peers dial the phone at its **Wi-Fi address and sync port**, with phone and computer on the same Wi-Fi network. `adb forward` goes through the USB cable and does not exercise the phone's Wi-Fi; use it only as a debugging fallback.
  7. **Run on:** a physical arm64 phone (Android 14+), the x86_64 emulator, and a 16 KB device or the `google_apis_ps16k` image.
  8. **Power tests:** lock the screen and force Doze (`adb shell dumpsys deviceidle force-idle`), reboot, swipe the app away; start the core from a periodic job while the app has no activity.
- **Interface fixed here and reused by WP 2 to 4:** newline-delimited JSON exactly as today (`{"id":n,"op":...,"args":...}` and responses with the same id; notices without id), plus the notice `{"notice":"core_exit","code":<int>}`; ids of the internal client start at 10^12.
- **Pass criteria (all must hold; "bounded repair" = one pass through the documented recipe and one fix attempt per criterion):**
  - **P1 Libraries and alignment.** `libnode.so` and `libbetter_sqlite3.so` load on the phone, the emulator and a 16 KB device. Checks: `adb shell getconf PAGE_SIZE` prints `16384` on the 16 KB device; `llvm-objdump -p <lib>.so | grep LOAD` shows `align 2**14` for every LOAD of every `.so` in the APK; `zipalign -c -P 16 -v 4 <apk>` prints "Verification successful"; a database opens and one row is written and read on the 16 KB device. Also decide here how `libbetter_sqlite3.so` is loaded (`useLegacyPackaging = true` or a path inside the APK); record which one worked.
  - **P2 Start.** The unmodified `sidecar.mjs` starts through the loader, opens the database with WAL and `synchronous = FULL`, answers `ping`, creates and lists an event, and the data survives killing `:core` and binding again.
  - **P3 Sync with desktop peers.** After pairing with a desktop instance and one change on each side, within 60 seconds both sides give identical SHA-256 values of the canonical (sorted by `event_id`) JSON of `list_events {from_ms:null,to_ms:null}` plus `list_conflicts` (script `spikes/android-node/compare_state.mjs`, new). The desktop log shows the Noise session. Real transport rule: this counts only with real Noise over real TCP between the phone process and a desktop process, with the phone on the same Wi-Fi network and dialled at its Wi-Fi address (an `adb forward` run does not count).
  - **P4 Import speed.** Import of the 1,000-event `.ics` finishes without failure in at most 60 s on the phone; time and commit count recorded (desktop SSD reference: 7.6 s).
  - **P5 Cost.** Cold start from `bindService` to the first `ping` answer at most 3 s on the test phone; resident memory of `:core` at most 250 MB after the import, main process size recorded; the `arm64-v8a` AAB download size at most 100 MB (record the ICU share).
  - **P6 Background.** With the app swiped away, an exact alarm set from Kotlin only (no Node) posts a notification on time (within the Doze rule of one alarm per nine minutes, https://developer.android.com/training/monitoring-device-state/doze-standby); a periodic job binds the service, the internal client syncs with the desktop, and the process stops within 90 s.
  - **P7 Exit and restart.** T-EXIT: with a damaged `fresh_start.intent` in the data folder, the core reports the same exit code the desktop sidecar reports for the same file (record it from a desktop run first; the independent reader saw 77), **no key file and no database file is created**, and no JavaScript runs after the exit call. After `process.exit(n)` the `core_exit` notice arrives, the supervisor-side test binds again and the second start works. For exit codes 76, 77, 78 and 79 (a damaged `fresh_start.intent` gives 77) the test counts **exactly one start** over 30 seconds: the plugin unbinds instead of letting Android recreate the core in a loop.
  - **P8 Desktop untouched.** The section 2.2 baseline is unchanged on the main branch.
  - **P9 Time zones.** On the phone, `import_ics` of a fixed file and `export_ics {now_ms: <fixed>}` for events and repeating series in Europe/Berlin, America/New_York and Asia/Kolkata, across a daylight-saving change, give output byte-identical to the same operations on desktop Node (script compares SHA-256); `Intl.DateTimeFormat().resolvedOptions().timeZone` equals the phone's zone.
  - **P10 Process isolation.** `kill -9` of `:core` while the test activity is open leaves the activity alive and a new bind works; opening the activity while a background job holds the service never starts a second Node and never ends the core under the open activity when the job finishes (the job only unbinds) (`adb shell ps -A | grep -c ':core'` is at most 1 at all times in a 5-minute loop); the main process never holds a write lock on the database file.
- **Stop rule:** if P1, P2, P3, P7, P9 or P10 fails after one bounded repair, **stop and report to the project owner** with the evidence. Option (d) may then be tried once with the same Node build (section 3.4). Option (c) is a separate, separately sized project that needs the owner's approval first; it is not started from here.
- **Tests:** device and emulator runs above; results go into section 8 of this document, replacing the HYPOTHESIS labels they settle.
- **Definition of done:** a table of P1 to P10 with command output and exit status in the spike branch's notes, and this plan updated with the decision.
- **Size:** L (the Node build and the device loop dominate; build time per ABI is unmeasured).
- **Depends on:** section 2 checklist. **Parallel:** WP 1 and WP 11 may run alongside.

### WP 1: Android build skeleton

- **Purpose:** the unchanged Tide shell builds and starts on Android with a stub backend; desktop builds stay as they are.
- **Files:** `src-tauri/tauri.android.conf.json` (new), `src-tauri/tauri.conf.json` (Android keys only if needed), `src-tauri/gen/android/**` (new, committed except build outputs; the generated folder has its own `.gitignore`), `src-tauri/src/lib.rs` (cfg gates, path helper), `src-tauri/Cargo.toml`, `.github/workflows/android.yml` (build only).
- **Steps:**
  1. **Write the platform config first**, then run `npx tauri android init`: `tauri.android.conf.json` with `"bundle": {"resources": {"resources/runtime-node/node.exe": null}, "android": {"minSdkVersion": 31}}` (merge-patch semantics: `null` removes the key, section 4.1). `LICENSE.md` needs no change. Putting `minSdkVersion` in the Tauri config prevents a later regeneration from resetting it to 24. Version 31 is Android 12, the decided minimum (section 8.2). Drop the `LEANBACK` entry from the generated manifest; set `android:allowBackup="false"`.
  2. Gate with `#[cfg(desktop)]`: tray imports and functions (`lib.rs:105-106,1740-1823,1959`), `unminimize` (`1827`), `set_icon` (`1907`), the close-hides handler (`2288-2297`), options window (`1824-1851`). Expect further compile errors beyond these four; fix them as they appear.
  3. **One path helper** for data, log, config and journal paths: on Android the app's own `getNoBackupFilesDir()` with no parent/profile step (replaces the pattern at `lib.rs:249-254,448-451,467,526,1967-1972` on that target only).
  4. Make the core handle optional until WP 2 (stub returns an empty list).
  5. Confirm the Gradle task names with `./gradlew :app:tasks --all` and record them (the template creates one product flavor per ABI plus `universal`, OBSERVED in `RustPlugin.kt`: `flavorDimensions.add("abi")`).
- **Interfaces:** `cfg(desktop)` / `cfg(mobile)` gates and the path helper only.
- **Tests:** automatic: existing Rust tests unchanged; emulator: the app starts and shows the calendar UI with the stub backend and creates its folders.
- **Definition of done:** `cd src-tauri && cargo check --target aarch64-linux-android` exit 0 with the section 2.2 compiler variables set (currently exit 101: build-script resources, then 4 code errors, E9); `cargo check` and `cargo check --target x86_64-pc-windows-gnu` exit 0; `npx tauri android build --debug --target x86_64` produces an APK that starts in the `tide16k` emulator and shows the calendar; `--target aarch64` produces the phone APK.
- **Size:** M. **Depends on:** section 2. **Parallel:** with WP 0, WP 6, WP 11.

### WP 2: Core backend abstraction (Rust)

- **Purpose:** the shell talks to the core through a backend that is a child process on desktop and a channel descriptor on Android, with identical call, ping and notice semantics, and the supervisor can restart either.
- **Files:** `src-tauri/src/sidecar.rs`, `src-tauri/src/supervisor.rs`, `src-tauri/src/lib.rs`, new `src-tauri/src/core_backend.rs`; tests `supervisor_tests.rs`, `supervisor_a2_extra_tests.rs`, `supervisor_listener_tests.rs`.
- **Interface (exact):**
  ```rust
  // src-tauri/src/core_backend.rs
  pub trait CoreBackend: Send + Sync {
      fn write_line(&self, line: &str) -> Result<(), String>;      // one NDJSON line to the core
      fn is_alive(&self) -> bool;
      fn exit_code(&self) -> Option<i32>;
      fn exit_description(&self) -> Option<String>;                // used by the supervisor's crash records
      fn pid(&self) -> Option<u32>;
      fn stop(&self, grace: std::time::Duration);                  // close the write side, wait, then force
      fn stderr_tail(&self) -> Vec<String>;                        // desktop: captured stderr; Android: from the stderr channel
  }
  // supervisor.rs
  pub struct SupervisorConfig {
      pub spawn: Arc<dyn Fn(NoticeSink) -> Result<Sidecar, String> + Send + Sync>, // was: Fn() -> Command
      // other fields unchanged
  }
  ```
  `Sidecar::spawn_with_notices(Command, NoticeSink)` keeps its signature and becomes the desktop factory body; add `Sidecar::attach(backend: Box<dyn CoreBackend>, lines: Receiver<String>, notices: NoticeSink)`. The reader loop consumes `lines`. The `core_exit` notice sets `exit_code()`. The Android backend wraps a Unix stream built from a descriptor delivered by the Kotlin plugin through a native method (`Java_com_tide_app_CoreBridge_nativeAttach(fd: jint)`). **Ownership:** Kotlin calls `pfd.detachFd()` and passes the number; from then on Rust alone owns and closes it (`OwnedFd::from_raw_fd`). Keeping a bare number while a `ParcelFileDescriptor` still owns it would let Java's finalizer close it and the number be reused for another file (INFERRED). Add `jni` as a **direct**, Android-only dependency at the version in the lock file (`jni` 0.21.1 in `src-tauri/Cargo.lock`, which Tauri pulls in on Android); being a dependency of Tauri does not make it usable from our crate.
- **Steps:** extract the child-process specifics (`Child`, `ChildStdin`, `kill`, `try_wait`) behind the trait; move today's implementation into `ProcessBackend`; keep every public method of `Sidecar` and `Supervisor` unchanged (`call`, `call_until_answered`, `ping`, `shutdown_clean`, `notify_mdns_event`, `stop`, `exit_code`). Existing supervisor tests need one mechanical change (`spawn` returns a `Sidecar` instead of a `Command`).
- **Tests:** existing supervision tests pass; new tests with an in-memory backend covering call, ping, notice, `core_exit`, channel close and restart through the factory; one test that a restart waits until `is_alive()` is false before the factory runs again.
- **Definition of done:** `cd src-tauri && cargo test` exit 0 with the test count recorded before and after (existing count plus the new tests); `cargo check --target aarch64-linux-android` exit 0.
- **Size:** M. **Depends on:** WP 0 (message contract and channel design) **and WP 1** (Android gates). **Parallel:** with WP 4, WP 6.

### WP 3: Kotlin plugin `tide-android` (host services and `CoreService`)

- **Purpose:** everything the core and the shell need from Android: the core process, the channel, alarms, notifications, files, Wi-Fi.
- **Files:** `src-tauri/gen/android/app/src/main/java/com/tide/app/` (plugin classes, `CoreService.kt`, `CoreChannel.kt`, `HeadlessSync.kt`, receivers, `MainActivity.kt` changes), `src-tauri/gen/android/app/src/main/AndroidManifest.xml`, `src-tauri/gen/android/app/src/main/aidl/com/tide/app/ICore.aidl`, Rust glue `src-tauri/src/android_host.rs`.
- **Interface (Kotlin commands and payloads; Rust wrappers use the same names):**
  - `ICore` (AIDL, implemented by `CoreService`): `ParcelFileDescriptor openChannel()` (error `BUSY` while another external channel is open), `int state()` (`0` stopped, `1` starting, `2` ready, `3` syncing), `int corePid()`, `void requestStop()`, and `void headlessSync(int budgetSeconds)` for the background job (returns when the sync is done or the budget is spent; the caller then unbinds).
  - `startCore(): { ok: Boolean }`: binds the service, calls `openChannel()` and hands the descriptor to Rust (`nativeAttach`); the service extracts bundle resources once per app version into the no-backup folder and starts Node with the loader (WP 0). There is **no** app-restart command; the restart rules (fatal exit codes unbind, other deaths rebind through `onServiceConnected`, counted against the supervisor's limit) are in section 3.4.
  - `dataDir(): String`: `getNoBackupFilesDir()`.
  - `wifiState(): { connected: Boolean, ipv4: String? }`: from `ConnectivityManager` (transport Wi-Fi only); a network callback sends `network_state` to the core (WP 4) on every change.
  - `multicastLock(on: Boolean): Unit`.
  - `postNotification(channel: "reminders"|"attention", title: String, body: String, id: Int): { posted: Boolean }`.
  - `armReminderAlarm(atEpochMs: Long, token: String): Unit` / `cancelReminderAlarm(): Unit`: one exact alarm via `setExactAndAllowWhileIdle`; the receiver reads the cached fire list file (WP 7) so it works with no core.
  - `schedulePeriodicSync(minutes: Int): Unit` / `cancelPeriodicSync()`: WorkManager periodic work (minimum 15 minutes); the worker binds `CoreService` and calls `headlessSync(60)`.
  - `readUri(uri: String): String` (UTF-8, 8 MiB bound as `import_ics`), `writeUri(uri: String, text: String): Long`, `shareFile(name: String, text: String, mime: "text/calendar")`.
  - `openBatterySettings(): Unit`: `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` only (no store policy applies any more, but the direct-exemption prompt is not used in version 1: section 6.1).
  - Calls and events to JS: `window.__tideBack()` (run by the shell through `evaluateJavascript`; `true` = handled, `false` or no answer = leave the app), `tide://android-resume`, `tide://share-in` (`{ uri: String, mime: String }`).
- **Headless client (`HeadlessSync.kt`)**: used when no activity exists (background job). Inside the service it uses request ids from 10^12: waits for `ping`, sends `network_state`, feeds discovered peers (`NsdManager` events converted to `mdns_event` notifications in the format of `sidecar.rs:249`; last-known endpoints are used when discovery finds nothing), sends `sync_now`, waits for the answer within the budget, then returns from `headlessSync`; the worker unbinds. It **never** closes the core's input (the same input serves the open UI; closing it ends the core, `sidecar_server.ts:2758-2768`). The service closes the core only in `onDestroy`, when no external channel and no job remain. Id routing is in section 3.4, including `"id": null`.
- **Manifest:** `INTERNET`, `CHANGE_WIFI_MULTICAST_STATE`, `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS`, `USE_EXACT_ALARM`, **`SCHEDULE_EXACT_ALARM` with `android:maxSdkVersion="32"`** (section 6.2), `RECEIVE_BOOT_COMPLETED`, `CAMERA` (only for the QR scan, requested at the first tap on "Scan QR code", WP 13); `<service android:name=".CoreService" android:process=":core" android:exported="false"/>` with no intent filter; receivers for `BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`, `TIMEZONE_CHANGED`, `TIME_SET`; intent filters for `VIEW` and `SEND` with `text/calendar` and `.ics`; `FileProvider` (already generated).
- **Requirements from WP 2 (Rust side built 2026-12-20, `src-tauri/src/core_backend.rs`):** (1) `CoreBridge.nativeAttach(fd: Int)` is a static method (`@JvmStatic` in an `object`), returns nothing; Kotlin calls `pfd.detachFd()` and passes the number, Rust owns it from then on. (2) Rust's attached factory waits for each new descriptor, so `nativeAttach` must be called once per core start, after `onServiceConnected`, also after a restart. (3) A stderr descriptor does not reach Rust yet (`StreamBackend::stderr_tail` is empty); add a second descriptor if crash records need the core's stderr. (4) When Rust stops the channel, the service must end the frozen `:core` itself (Rust cannot kill it); single ownership of `:core` stays with `CoreService`. (5) On EOF of the shell's channel the service closes its end promptly; otherwise `shutdown_clean` waits its full 5 s. (6) Wire `attached_core_factory()` into the Android startup in `lib.rs`. (7) The first `Supervisor::start` waits for the first `nativeAttach`; Android delivers `onServiceConnected` on the main thread, so the supervisor must not be started on the main thread (Tauri `setup`) while Kotlin calls `nativeAttach` from `onServiceConnected`, or the app deadlocks: start it on a worker thread, or only after the descriptor was delivered. (8) (WP 3b decision) When Rust closes the shell channel while a background job runs (freeze, supervisor restart), the service keeps the core until the job ends (up to its 60 s budget), so the UI may wait that long for the restart; the core is never killed under a job.
- **Tests:** instrumented tests on the emulator for each command; **T-EXIT** again at service level: `kill -9` of `:core` and `process.exit` inside the core (code other than 76 to 79) both lead to a clean rebind with no second Node, and a core exit with 77 produces exactly one start and one plain error message, not a loop; an instrumented test that `openChannel()` carries an 8 MiB request without error; manual device checks in WP 12.
- **Definition of done:** after `npx tauri android build --debug --target x86_64` succeeds, `cd src-tauri/gen/android && ./gradlew :app:connectedUniversalDebugAndroidTest -PabiList=x86_64 -ParchList=x86_64 -PtargetList=x86_64` exit 0 on the emulator (the task name carries the flavor; confirm with `./gradlew :app:tasks --all` in WP 1 and use the recorded name); a debug build starts the core through `startCore` and `list_events` returns.
- **Size:** L. **Depends on:** WP 0 (pass), WP 1, WP 2. **Parallel:** WP 4, WP 6 on separate files.

### WP 4: Core platform seams (TypeScript)

- **Purpose:** the few places where the core assumes a desktop become small replaceable seams, with desktop behaviour unchanged, and the identity-file weakness is fixed on all platforms.
- **Files:** `src/network/sync_runtime.ts` (key write, address hint, dial gate), `src/persistence/identity_switch.ts` (exit code 79), `src-tauri/src/supervisor.rs` and `src-tauri/src/lib.rs` (code 79 handling and message), `src/persistence/database.ts` (`TIDE_SQLITE_BINDING`), `src/persistence/bridges/sidecar_server.ts` (new ops, reminder seam, delivered-key import), `src/application/reminder_tick.ts` and `reminder_runtime.ts` (reuse `computeDueReminders`), `src/application/notification_delivery.ts`, new `src/persistence/bridges/android_loader.mjs` (the loader of WP 0), tests.
- **Interface (new sidecar ops; add to the Rust `sync_op` `ALLOWED` list in `lib.rs:1131-1190` and to the dispatcher):**
  - `reminders_upcoming` args `{ now_ms: number, limit: number }` to `{ fires: Array<{ at_ms: number, schedule_key: string, event_id: string, ends_at_ms: number, summary: string, body: string, missed: boolean }> }`, at most `limit` (default 64), ascending, excluding keys already in `delivered_reminders`.
  - `network_state` args `{ wifi: boolean, ipv4: string | null }` to `{}`. The core stores it; with `wifi:false` it opens no outgoing connection (scheduler triggers, `sync_now` and the periodic sweep return the existing "unreachable" result without a socket); `ipv4` replaces `localIpHint` in the pairing payload.
  - Notice lines from the core: `{"notice":"core_exit","code":number}` (written by the loader), and `{"notice":"notify",...}` is **not** used on Android (the alarm is the only deliverer).
  - Env seams: `TIDE_REMINDER_DELIVERY=host` (no tick, no first check, no spawn of delivery tools), `TIDE_SQLITE_BINDING=1` (use the module object the loader stored), `TIDE_NETWORK_INITIAL=none`, `TIDE_PLATFORM=android`.
  - `network_state` before the first call: the core starts as `wifi:false` when `TIDE_NETWORK_INITIAL=none` is set (the Android service always sets it); desktop leaves it unset and behaves as today. The start-up trigger `schedulerRuntime.onStartup()` and every other dial trigger wait for the first `network_state` with `wifi:true`.
  - File hand-over (one file per delivered key, so no lock is needed between the main process and `:core`): the Kotlin receiver creates `delivered/<hash of schedule_key>.json` (JSON with `schedule_key`, `event_id`, `ends_at_ms`, `delivered_at_ms`; written to a temp name, fsynced, renamed). The core imports **at start and again before every `reminders_upcoming`**: list the folder, insert all keys into `delivered_reminders`, fsync the database, build the new list, write `reminder_fires.json` atomically, and only then delete the imported files. A file created while the import runs is either listed (imported now) or imported next time; nothing is truncated or renamed under the receiver's feet.
- **Key write:** `loadOrCreateIdentity` writes with `writeFileAtomic` and `fsyncDir`; an existing key file that cannot be read or has the wrong length is an error shown to the user (the core exits with the new code **79** `EXIT_KEY_UNREADABLE`, defined next to 76 to 78 in `identity_switch.ts:18-22`), never replaced silently. The shell must know the code: add 79 to `switch_cause` in `supervisor.rs` (so the supervisor does not restart it) and a plain sentence for it in `switch_failed_message` (`lib.rs:189`), otherwise desktop would restart the core three times and show a generic message, and on Android the core would loop. (The Start fresh path already writes the new key atomically, `identity_switch.ts:206`; only `loadOrCreateIdentity` changes.)
- **Tests:** new vitest files: the `host` reminder mode (no delivery call, no tick), `reminders_upcoming` (recurrence, time zones, delivered keys, missed), `network_state` (no socket opened with `wifi:false`, counted through a debug seam; with `TIDE_NETWORK_INITIAL=none` **no** dial happens at start, and the start-up sync runs after the first `wifi:true`), delivered-key import (twice-delivered key appears once; a file created during the import is not lost; files are deleted only after the new fires file is written). **T-KEY:** (also a supervisor test: exit 79 gives no restart and one message) first start killed between key creation and completion (simulate with an injected failure after the temp file), then start again: the same identity is found or a clean first start happens, and an empty or 3-byte key file produces the error, not a new identity. All existing tests unchanged.
- **Blind review:** the key change is identity code and touches desktop; it gets the independent blind review before any commit.
- **Definition of done:** `npm test` exit 0 (record live pass counts before and after); `npx tsc --noEmit` exit 0; `npm run harness:three-device` exit 0 (desktop sync unchanged).
- **Size:** M. **Depends on:** WP 0 contract. **Parallel:** WP 2, WP 6.

### WP 5: Data, identity and backup rules

- **Purpose:** the identity and database can never be cloned silently by a restore or a device transfer, and the cases that cannot be blocked are detected as early as the code allows.
- **Files:** `gen/android` manifest and `res/xml/data_extraction_rules.xml`, `res/xml/backup_rules.xml`, WP 3 `dataDir`; `scripts/android/check_backup.sh` (new).
- **Steps:** `android:allowBackup="false"`; `android:dataExtractionRules` excluding every domain from both `<cloud-backup>` and `<device-transfer>`; database, key file and markers in `getNoBackupFilesDir()` (always excluded: PROVEN, https://developer.android.com/identity/data/autobackup, read 2026-12-17). The same page says `allowBackup="false"` may not stop device-to-device transfer on some makers, hence the explicit rules. With minSdk 31 only `dataExtractionRules` (Android 12 and newer) is needed; the older `fullBackupContent` file is not. Decided (section 8.2): Google backup is never used for Tide data; a new phone starts empty and pairs again.
- **T-CLONE (what the existing code detects, from `startupRestoreChecks`, `sidecar_server.ts:2311-2367`):**
  - (a) An older database with the current `sent_mark` file: start-up warning (`mark > own`), sync paused.
  - (b) A database with a different key and at least one paired peer: mismatch, sync off.
  - (c) A **complete** older copy (database, key and `sent_mark` together): the start-up check finds nothing, because the copy matches itself; it starts as a silent identity clone (INFERRED from the code; the test proves it). It must be detected in the first session with a peer (the peer's high-water claim exceeds the copy's own number). Blocking backup and transfer is the only protection against two live clones.
  - Plus: uninstall and reinstall gives a new identity; a restored app via `adb shell bmgr` starts as a fresh install.
- **Tests:** `check_backup.sh` runs the scenarios on the emulator (`bmgr backup`/`restore`, uninstall/reinstall, folder copy by `adb`) and prints one line per case; case (c) passes when the first peer session raises the restore warning (not at start-up).
- **Definition of done:** `scripts/android/check_backup.sh` exit 0, printing `OK a`, `OK b`, `OK c`, `OK reinstall`, `OK bmgr`.
- **Size:** S. **Depends on:** WP 1, WP 3.

### WP 6: Phone user interface

- **Purpose:** every existing screen is usable on a phone.
- **Files:** `frontend/style.css`, `frontend/options.css`, `frontend/index.html`, `frontend/main.ts`, `frontend/menu.ts`, `frontend/calendar.ts`, `frontend/dialog.ts`, `frontend/devices.ts`, `frontend/paired_devices.ts`, `frontend/conflicts.ts`, `frontend/sync_errors.ts`, `frontend/options.ts` (+ options screen inside `index.html`).
- **Steps:** follow DC-29 (phone user interface, approved 2026-12-19); one breakpoint at 600 px (no tablets in version 1); month grid as dots plus day agenda below 600 px; dialogs as full-screen sheets (remove the fixed minimums at `style.css:267,308,579`); tap instead of double-click (`calendar.ts:346`); information from `title=` into visible text or long press; Options as an in-app screen (`menu.ts:13,76`; reuse `options.ts`); back handling (4.3); swipe previous/next; touch targets of at least 48 dp; font scale to 200 %; manual Light/Dark; desktop layout unchanged from 600 px up.
- **Interface:** none new; uses `window.__tideBack()` and the event `tide://android-resume` from WP 3 (stubbed in the browser dev server).
- **Exit code 79 on Android (review of WP 4):** the desktop sentence for a damaged key file tells the user to restore the folder from a backup, which an Android user cannot reach. Android needs its own sentence (for example: Tide cannot start because its identity file is damaged; clear the app data and pair again, or contact the person who set it up).
- **Built (WP 6):** phone screens (DC-29 slice 6a, commit `1681955`) and pairing on Linux, Windows and Android: one area, QR code first, "Load QR image", "Use a pairing code instead" (slice 6c, branch `feat/android-wp6`, commit `74a01d3`). The camera scan followed in WP 13. Exit code 79 now has a button "Use a new identity" (branch `feat/key-reset`, commit `09c720a`; DC-05 Amendment E.2), which replaces the "clear the app data" sentence above.
- **Share-in rule (review of WP 3b):** `tide://share-in` only carries `content://` addresses; the app must ask the user before importing anything that arrives through it, and must treat the content as untrusted.
- **Tests:** vitest DOM tests for the breakpoint structure; screenshots at 360x800, 412x915 and 800x600 in `ui:dev`, checked by the owner himself (house rule); emulator run with font scale 2.0 and TalkBack for focus order.
- **Definition of done:** `npm run ui:build` exit 0; `npm test` exit 0; screenshots of every screen at 360x800 attached to the review.
- **Size:** L. **Depends on:** nothing for most of it; back and resume need WP 3. **Parallel:** with WP 2 to 5.

### WP 7: Reminders and notifications on Android

- **Purpose:** reminders arrive on time with the app closed, after reboot, update, time change and time-zone change, and **exactly once**.
- **Files:** WP 3 receivers; WP 4 ops; permission prompt in `frontend`.
- **Steps:**
  1. After every data change and every sync the core (running with `TIDE_REMINDER_DELIVERY=host`) writes the next 64 fires with `reminders_upcoming` to `reminder_fires.json` in the data folder (atomic: `writeFileAtomic`, `restore_state.ts:37-47`).
  2. Kotlin arms **one** exact alarm for the earliest fire.
  3. The alarm receiver posts the notification from the file with no core running, **creates `delivered/<hash>.json` for the key (temp file, fsync, rename; skips any key whose file already exists)**, then arms the next fire from the fires file minus every key that has a file in `delivered/`.
  4. At the next core start the keys are imported (WP 4) **before** any list is built, so nothing is shown twice. The core never delivers on Android: this removes the case where the 30-second tick and the alarm both fire. Reason for the rule (OBSERVED): the core's guard is loaded only from the database (`reminder_runtime.ts:25-35`) and its first check runs in `main()` before any request.
  5. Receivers for boot, package replaced, time and time-zone change re-arm from the file and ask the core to rebuild it at its next run.
  6. `POST_NOTIFICATIONS` is requested when the first reminder is created, not at launch. Channel "Reminders" at high importance, "Needs attention" low.
  7. Android 12 and 12L (API 31 and 32, the lowest supported versions): `canScheduleExactAlarms()`; if false, fall back to `setAndAllowWhileIdle` and show a visible hint with a button to the "Alarms & reminders" settings screen (section 6.2).
  8. (WP 3b review) Re-arm also on `ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED` and show the Android 12 hint of section 6.2. The delivered marker carries `"posted": true|false`: show unposted reminders as missed and ask for `POST_NOTIFICATIONS`. The inexact Android 12 branch of `ReminderAlarm.arm` is untested (WP 3b ran on API 35 only); test it on the `tide12` image.
- **Built (WP 7, branch `feat/android-wp7`, commit `5a1fe25`):** AlarmManager exact alarm for the earliest fire (inexact fallback when exact alarms are not allowed, with a flag file), re-arm after boot, update, time change, time-zone change and when the core writes a new list, delivered markers with a `posted` field, an overdue reminder posted at once with the missed wording (more than 30 s late), a reminder whose event has ended discarded as on the desktop, a blocked Reminders channel counted as not delivered, notification state with `can_ask`. The page side (permission request, hint with a button to the system setting) was built on 2026-12-27. Emulator script: `scripts/android/check_reminders.sh`.
- **Why one alarm:** `setExactAndAllowWhileIdle` fires at most once per nine minutes per app in Doze (Doze page), so the receiver delivers all due fires in one batch.
- **T-REM:** deliveries are counted in an append-only receiver log (`reminder_receiver.log`, debug builds), not with `dumpsys`, because a second post with the same notification id replaces the first and `dumpsys` would show one. With the core stopped, an alarm fires and one notification is posted; then the core starts: **exactly one** notification in total for that key (count with `adb shell dumpsys notification --noredact | grep -c <tag>` and the log); repeated for a missed reminder after reboot. A second run with the core alive while the alarm fires shows one notification, not two.
- **Tests:** vitest for `reminders_upcoming` and the key import (WP 4); instrumented test for the receiver reading a fixture file; device: create reminders for +2, +5 and +20 minutes, lock the phone, force Doze, check times; reboot; update the APK in place; change the time zone; run the Android 12 emulator image once.
- **Definition of done:** `scripts/android/check_reminders.sh` prints one line per reminder with the delivery delay in seconds and exits 0 when every delay is at most 60 s outside Doze, at most 10 minutes in forced Doze, and **every key was shown exactly once** (limits are INFERRED from the nine-minute rule; adjust only with evidence).
- **Size:** L. **Depends on:** WP 3, WP 4.

### WP 8: Discovery and background sync

- **Purpose:** the phone finds peers, syncs when it should, and does not burn battery.
- **Files:** WP 3 (`multicastLock`, `wifiState`, `HeadlessSync`, periodic work), `src-tauri/src/lib.rs` (host hooks), `src/application/scheduler_runtime.ts` (trigger adapter).
- **Steps:** acquire the multicast lock only while discovering or announcing (the lock "can cause a noticeable battery drain", `WifiManager.MulticastLock` page); sync triggers on app open, on change, when Wi-Fi connects, and from the periodic job (headless client, WP 3); no dialling on mobile data or without Wi-Fi (`network_state`); the periodic job uses last-known endpoints plus `NsdManager` discovery with a 60 s budget, then closes. Manual "Sync now" stays. If mdns-sd fails on a phone model while the UI exists, enable the `NsdManager` register/discover path in Kotlin for the UI case too (WP 8b, only if WP 0 or device tests show the need).
- **Tests:** two-device test with a Linux desktop peer: change on desktop, open the phone, converge; change on the phone with desktop running, converge; periodic job in a forced Doze maintenance window; a desktop peer whose IP address changed (HYPOTHESIS: last-known endpoint fails and `NsdManager` finds the new one); airplane mode and mobile data (**zero** outgoing connections: counted by the debug seam of WP 4 and by `adb shell ss -tn` showing none to LAN addresses).
- **Definition of done:** the three-device harness variant with one phone peer (WP 0 step 6) exits 0 with identical state hashes (P3 script); `adb shell dumpsys batterystats` shows no held multicast lock after 10 minutes in the background; the mobile-data test shows zero connection attempts.
- **Built (WP 8, emulator; branch `feat/android-wp8`, commit `76cd9a8`):** the hourly job is scheduled while at least one device is paired and cancelled when none is (60 minutes: owner decision 2 / section 6.1; the desktop sweep interval of DC-13 §3.1 does not apply to the phone). The multicast lock follows the activity (held while it is on screen, released in `onPause`, also after a pause that came before the plugin loaded). `UNMETERED` means no background job on a metered hotspot or metered Wi-Fi; on Ethernet or a VPN the job may start but the core's Wi-Fi gate refuses to dial (one wasted wake per hour). `scripts/android/check_sync.sh` proves, with a real desktop core as the other peer, equal state hashes after: desktop change then phone open, phone change with the desktop running, the forced periodic job, the forced job in the maintenance window of deep Doze (and not in plain deep idle), and an announced new address found by `NsdManager` after the stored address died; zero outgoing connections without Wi-Fi (core counter, `ss`, and the host peer's accepted-connection count); the lock gone 10 minutes after the app left the screen. The periodic job cannot be released by the system's own timer on the emulator (WorkManager refuses an early run, and a moved clock does not move the system timer), so the script forces it after moving the clock.
- **Size:** L. **Depends on:** WP 3, WP 4, WP 2.

### WP 9: Open and share `.ics`

- **Purpose:** a person can open an `.ics` from mail or files in Tide and send the calendar out.
- **Files:** WP 3 (`readUri`, `writeUri`, `shareFile`, intent filters), `frontend/import_dialog.ts`, `frontend/export.ts`, `src-tauri/src/lib.rs` (`import_ics`/`export_ics` get a `uri` variant).
- **Steps:** intent filters for `ACTION_VIEW` and `ACTION_SEND` with `text/calendar`, `text/x-vcalendar` and `application/ics`; the deep-link plugin does not do MIME intents (PROVEN: https://v2.tauri.app/plugin/deep-linking/, read 2026-12-17), so the Kotlin activity forwards `tide://share-in`; import shows the existing report dialog; export writes into app cache and shares through `FileProvider` with `text/calendar`; menu entries "Import calendar file" (system picker, content URI) and "Share calendar file".
- **Tests:** vitest for the URI variant of the op wrappers; device: open an `.ics` attachment from a mail app, share the export to a mail app.
- **Definition of done:** a recorded device run: import of the 1,000-event file reports `New: 1000`; the exported file re-imports with `New: 0` and `Unchanged: 1000` (idempotent by UID; the report words of the import dialog).
- **Size:** M. **Depends on:** WP 3, WP 6.

### WP 10: Release engineering (signed APK, no store)

- **Purpose:** a signed, 16 KB aligned APK that a user can verify and install over an older one, built by the owner's machine with the project's own key.
- **Files:** `src-tauri/gen/android/app/build.gradle.kts` (signing config), `scripts/android/check_apk.sh` (new), `src-tauri/tauri.android.conf.json` (version code), `.github/workflows/android.yml` (unsigned build check only, no key), licence notices, README install text.
- **Steps:**
  1. **Key (once, by the owner, never through an agent or CI):** `keytool -genkey -v -keystore <path>/tide-release.jks -keyalg RSA -keysize 2048 -validity 10000 -alias tide-release` (command form from https://v2.tauri.app/distribute/sign/android/, read 2026-12-18). Keep the `.jks` file and `keystore.properties` (`password`, `keyAlias`, `storeFile`) outside the repository and out of source control, as that page requires. Make **two offline backups** in two places and keep the passphrase apart from them (section 7.5).
  2. **Signing config:** the Gradle `signingConfigs` block of the Tauri guide reads `keystore.properties` from `src-tauri/gen/android/` and signs the `release` build type. GitHub Actions never gets the key: the workflow only proves that an **unsigned** release build still compiles. (A CI-signed build would copy the key into GitHub secrets, which the owner did not decide.)
  3. **Build:** `npx tauri android build --apk --target aarch64` on the owner's machine (check the flags with `npx tauri android build --help`). versionCode: Tauri derives `major*1000000 + minor*1000 + patch` from `version` (PROVEN: https://v2.tauri.app/distribute/google-play/, read 2026-12-17), so `0.3.0` gives 3000; set `bundle.android.versionCode` explicitly when two builds share a version. A device refuses an update whose versionCode is not higher (INFERRED, standard Android behaviour; test in WP 12).
  4. **Checks in `scripts/android/check_apk.sh`:** `apksigner verify --verbose --print-certs <apk>` prints the expected certificate SHA-256 (the value is also written in the README); `zipalign -c -P 16 -v 4 <apk>` prints "Verification successful"; `llvm-objdump -p` shows `align 2**14` for every LOAD segment of every `.so`; `sha256sum <apk>` is written to the release notes. Size gate: the P5 limit (arm64 APK at most 100 MB, team-chosen).
  5. Third-party licence screen and file (dependency licences were **not** reviewed in this research: HYPOTHESIS that all are permissive); Node security-update procedure for our libnode build.
  6. **Publish** the APK, its SHA-256 and the signing certificate fingerprint on the GitHub releases page (section 7.1).
- **Definition of done:** `scripts/android/check_apk.sh app-universal-release.apk` exit 0, printing the expected certificate digest, `Verification successful` and `ALIGNED` for every arm64 library; installing the APK over the previous build on the phone keeps the calendar data (WP 12).
- **Built (WP 10, branch `feat/android-wp10`, commit `f796988`):** the release APK is signed only when the key file exists (`keystore.properties`, or the path in `TIDE_KEYSTORE_PROPERTIES`); without it the build is unsigned. `scripts/android/check_apk.sh` checks the signature and certificate digest, 16 KB alignment and size (at most 100 MB). The licence list is `docs/android_third_party_licenses.md`, written by `scripts/android/licenses.mjs`. CI builds an unsigned release and checks that it is unsigned. The key itself (step 1) and the published certificate fingerprint are the owner's and are not in the repository.
- **Size:** M. **Depends on:** WP 1, WP 3; the key exists (owner, step 1).

### WP 11: Contract amendments

- **Purpose:** the written rules match what is built (section 4.4).
- **Files:** `docs/contracts/DC-*.md`, `docs/specs/ARCHITECTURE_SPEC_v0.3.md` (only through its own change rule), `README.md` platform row.
- **Definition of done:** each amendment approved by the project owner before its package merges; `grep -n "Android" docs/contracts/DC-13*.md docs/contracts/DC-17*.md` shows the new text.
- **Size:** M (writing). **Depends on:** WP 0 outcome for DC-17 and DC-13. **Parallel:** with everything.

### WP 12: Device test campaign and release candidate

- **Purpose:** prove behaviour on real devices before the first APK is published; there is no store test period to satisfy.
- **Steps:** device matrix (at least: **one phone on Android 12 or 12L** or the `tide12` emulator for the exact-alarm fallback, one Pixel with a 16 KB mode on a current Android, one Samsung, one Xiaomi or OnePlus; Android 14, 15, 16 and the Android 17 preview where a device exists; the lowest supported version is 12); scripts from WP 5, 7, 8, 9, 13; **update path:** install build N, create data, install build N+1 (higher versionCode, same key) over it with the system installer, check that data, identity and paired devices are kept, and that reminder alarms are re-armed (`MY_PACKAGE_REPLACED`); install from a downloaded file with "Install unknown apps" allowed for the browser or file manager used, and write down the exact screens and warnings Android shows (they go into the release notes); a build signed with a different key must be refused as an update (expected, documents section 7.5).
- **Also check (WP 8, not provable on the emulator):** (1) mdns-sd announce and browse between a real phone and a desktop on one Wi-Fi with the multicast lock held, and whether `NsdManager` for the UI case (WP 8b) is needed. (2) The periodic job released by the system itself in a real Doze maintenance window and on maker phones that kill background work. (3) A desktop peer whose address changed on a real LAN (the emulator only proved the discovery path with an announcement made on the same device). (4) The three-device harness with a phone as one peer (the existing harness cannot take an external peer cheaply; `check_sync.sh` with equal state hashes stands in on the emulator). (5) `adb shell dumpsys batterystats` for the multicast lock (the emulator run used `dumpsys wifi`). (6) The Android 12 image for the job and lock paths.
- **Also check:** `@media (hover: hover)` is true on the installed WebKitGTK and WebView2 builds (WP 6 wraps the desktop hover rules in it).
- **Definition of done:** a results table per device, no data-loss defects open, the update-path scenario passes on at least two devices, and the install text in the release notes matches what the screens showed.
- **Size:** L. **Depends on:** WP 10.

### WP 13: QR pairing (version 1)

- **Purpose:** the desktop and the phone show the pairing code as a QR code first, with one switch "Use a pairing code instead" that replaces it with the text and the paste box (owner 2026-12-26); the accepting side has room to paste the code or load a QR picture; the phone scans with its camera. Typing by hand is excluded. (Amendment 2026-12-25, owner: QR first, paste or picture on every platform; camera scan unchanged.)
- **Files:** `frontend/devices.ts` and the Devices dialog markup in `frontend/index.html`, `frontend/style.css`, new `frontend/qr.ts` and `frontend/scan.ts`, `package.json` (add `qrcode-generator` 2.0.4: MIT licence and no dependencies per the npm registry, read 2026-12-18), `src-tauri/Cargo.toml` (mobile-only `tauri-plugin-barcode-scanner`, added with `--target 'cfg(any(target_os = "android", target_os = "ios"))'` as the plugin page recommends), `src-tauri/src/lib.rs` (plugin init under `#[cfg(mobile)]`), `src-tauri/capabilities/` (mobile capability with `barcode-scanner:allow-scan` and the permission commands), manifest `CAMERA` (WP 3).
- **Facts (OBSERVED):** the pairing text already is the QR payload of DC-05 §5.1 (`pairing_offer` returns `qr_text`; `acceptPairingPayload` takes `qrText`); today the desktop shows it only in a text box (`devices.ts:304-306`) and accepts pasted text (`devices.ts:320-326`). No new core operation is needed, so the three-seam rule is not triggered.
- **Steps:**
  1. **Measure first:** a unit test builds a real offer (`createPairingOffer`) and records the length of `qr_text` and the QR version needed at error-correction levels L, M and Q; choose the highest level that keeps the version at most 20 (team-chosen limit so that a laptop screen scans reliably); record the numbers in the test.
  2. `renderQrSvg(text: string): string` in `frontend/qr.ts` (via `qrcode-generator`): black modules on a white square with a quiet zone of at least 4 modules, **independent of the Light or Dark theme** (scanners need contrast). Shown next to the text box on every platform while the offer is open; removed when the existing status polling reports the offer as ended (`CODE_INVALID_TEXT` path).
  3. `scanPairingCode(): Promise<string | null>` in `frontend/scan.ts`: on Android it requests the camera permission (first tap only, with the plain sentence "Tide uses the camera only to read the pairing code"), then calls `scan({ windowed: true, formats: [Format.QRCode] })` of `@tauri-apps/plugin-barcode-scanner` and returns the scanned text; `null` means cancelled, denied or unavailable. The "Scan QR code" button is shown only where the plugin exists (Android).
  4. Wiring: the scanned text goes into the existing input (`pairing-code-in`) and the existing `acceptPairing()` runs unchanged: the same safety-number confirmation, the same refusal text for a code that is not valid. A phone can also show its own offer as a QR for another phone; a desktop has no camera requirement and pastes the phone's code or loads a QR picture. Amendment 2026-12-25, owner: on every platform the offer view shows the QR code first with one switch "Use a pairing code instead" (replaces it with the text and the paste box; owner 2026-12-26) (see DC-29 4.14 amendment); the accepting side has a "Load QR image" button and, after the switch, a paste box (picture file, read with the same QR reader as step 3's text path; reader: jsQR, built in WP 6c; owner 2026-12-26: one switch "Use a pairing code instead", no Create code button, the offer starts when the screen opens).
  5. **Dependency decision (test, not assumption):** the official plugin's Android part depends on CameraX 1.5.1 and `com.google.android.gms:play-services-mlkit-barcode-scanning:18.1.0` (OBSERVED in the plugin's `build.gradle.kts` on the `v2` branch, read 2026-12-18), so it needs Google Play services on the phone. HYPOTHESIS: the recognition model may need a first download; the scan must work with mobile data off and no internet on the Wi-Fi, because the product is LAN-only. If that test fails, or on a phone without Play services, replace the scanner by an own Kotlin component (CameraX plus the ZXing core library, Apache-2.0, licence not read) behind the same `scanPairingCode()` interface.
- **Built 2026-12-27 (camera scan), decision for steps 3 and 5:** neither the plugin nor an own Kotlin component. `frontend/scan.ts` uses the WebView's own camera access (`getUserMedia`; the shell already forwards the system permission question) and reads the pictures with jsQR, the reader of "Load QR image". No Google Play services, no internet, no new dependency and no capability entry; only the `CAMERA` permission in the manifest. `scanPairingCode()` returns the code or the reason there is none; the code goes straight to `acceptPairing()`, not through the paste box. Steps 3 to 5 above are the original plan. **Checked 2026-12-27:** signed 0.3.0 build on a CMF Phone 1 (Android 16): scanning the QR code of a desktop pairs, and the notification question appears after the first appointment with a reminder is saved. Release build on the emulator: a QR code that is not a Tide code is named and scanning goes on; leaving Tide switches the camera off. Not checked: other phone models, an update over an installed version.
- **Interfaces:** `renderQrSvg(text: string): string`; `scanPairingCode(): Promise<ScanResult>` (code, cancelled, enter, off).
- **Tests:** vitest: the SVG for the real offer text has the expected module count and quiet zone, and its colours do not change with the theme; the Devices dialog shows the QR while the offer is open and removes it afterwards; the scan button is hidden on desktop. Device (real phone with a camera, Android 12 and a current version): scan the desktop QR with **mobile data off**; the scanned string equals `qr_text` byte for byte (the debug build logs the SHA-256 of both and the script compares them); pairing completes and both screens show the same safety number; a QR that is not a Tide code gives "That is not a Tide pairing code." and scanning goes on; camera permission denied gives the paste hint; phone-to-phone scan; pasting the phone's code on a desktop, and loading a picture of its QR code, both work.
- **Definition of done:** `npm test` exit 0 (pass counts before and after recorded); `npm run ui:build` exit 0; the recorded device run above passes; the desktop QR is checked visually by the owner himself (house rule). The QR payload equals the pasted code, so no pairing or crypto logic changes; the owner decides whether this still needs a blind review.
- **Size:** M. **Depends on:** DC-05 amendment (WP 11); the scan part needs WP 3 and WP 6; the desktop QR display has no dependency and can start at once.

### WP 14: After version 1

Keystore wrapping of the identity key with an AES-256-GCM key in the Android Keystore, stored without a user-authentication requirement, with its own restore tests (Ed25519 directly in the Keystore is HYPOTHESIS only: AOSP commits show Ed25519 support added during the Android 13 cycle and later reverts, https://gitlab.e.foundation/e/os/android_frameworks_base/-/commit/711efaa0297f845c60a1de0acce680493f90bf02, no API level in official documents; do not depend on it); target API 37 and the `ACCESS_LOCAL_NETWORK` flow (section 6.3); always-on service if owners want it; touch drag; tablets; an update notice (section 7.2).

---

## 6. Platform rules that shape the design

### 6.1 Background execution (PROVEN from Android documents read 2026-12-17)

- **Doze** suspends network access, ignores wake locks, defers standard alarms, does not run `JobScheduler`; `WorkManager` uses `JobScheduler`, so periodic work waits for a maintenance window (https://developer.android.com/training/monitoring-device-state/doze-standby). `setExactAndAllowWhileIdle` fires at most once per nine minutes per app.
- **WorkManager periodic** work has a 15 minute minimum interval (https://developer.android.com/develop/background-work/services/alarms, "flexInterval (15 minutes minimum)").
- **Foreground services:** since Android 12 an app cannot start one from the background except in listed cases; exact-alarm delivery and `BOOT_COMPLETED`/`MY_PACKAGE_REPLACED` receivers are among them (https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start). Since Android 14 every foreground service declares a type (https://developer.android.com/develop/background-work/services/fgs/service-types). The type that fits a LAN peer is `connectedDevice`, whose prerequisite list includes `CHANGE_WIFI_MULTICAST_STATE`; `specialUse` is reviewed free-form. Version 1 starts none. The bound `CoreService` of section 3.4 is **not** a foreground service; whether the system keeps `:core` alive for the 60-second budget while a WorkManager job binds it was tested by P6: it stays alive for the sync (OBSERVED, section 8.4).
- **Battery-exemption prompts:** the direct exemption request (`ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`) is restricted by Google Play policy ("unless the core function of the app is adversely affected"); with no store that policy no longer binds us, but version 1 still uses only the settings screen intent, started by the user. Asking for the direct exemption is a later option if field data shows missed reminders.
- **What this means:** the phone cannot be a server that is always reachable. Incoming sync works while Tide is on screen and during the short background sync windows (the core lives only while a client is bound, section 3.4, and Android can pause a background process at any time: INFERRED, not read on a primary page); otherwise the **phone dials out** (on open, on change, when Wi-Fi connects, and in periodic windows), which works because desktops stay listening. The user text must say "your phone syncs when you open Tide and about every hour on Wi-Fi", not "always".

### 6.2 Reminders

- **`USE_EXACT_ALARM` starts with Android 13.** PROVEN (https://developer.android.com/develop/background-work/services/alarms/schedule, read 2026-12-18): apps targeting Android 12 or higher must declare an "Alarms & reminders" permission; for apps targeting 13 (API 33) or higher "you have the option to declare either the `SCHEDULE_EXACT_ALARM` or the `USE_EXACT_ALARM` permission". `USE_EXACT_ALARM` is granted automatically and cannot be revoked; the only restriction the page names is a Google Play policy (which allows it for "a calendar app that shows event notifications"; https://support.google.com/googleplay/android-developer/answer/9888170, read 2026-12-17). Outside Play there is no declaration form and no review; INFERRED that the system grants it the same way for a sideloaded app (the permission page describes no store check; test on a device). `SCHEDULE_EXACT_ALARM` is user-granted, not pre-granted on fresh installs, and denied after a backup restore to Android 14.
- **Decision:** declare `USE_EXACT_ALARM` **and** `<uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" android:maxSdkVersion="32"/>` so that Android 12 and 12L (API 31 and 32, which are the lowest supported versions: minSdk is 31) also work. Re-derived for minSdk 31 against the same page: the pair does not shrink, because API 31 and 32 are still supported; what drops out is only Android 11 and older, which needed no permission at all. On Android 12 call `canScheduleExactAlarms()`; if false, fall back to an inexact alarm (`setAndAllowWhileIdle`, up to one hour late on Android 12+, per the same page) with a visible hint and a button to the system screen. Receive `ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED` and re-arm. Android 12 is part of the test matrix (WP 7, WP 12; emulator image `tide12`). INFERRED, to test: on an Android 12 device the permission is granted by default for an app that declares it, as the page restricts pre-granting to apps targeting 13 and higher on newer systems; the `canScheduleExactAlarms()` check covers both outcomes.
- Alarms are cancelled at shutdown by default; re-arm from `BOOT_COMPLETED` (needs `RECEIVE_BOOT_COMPLETED`; works only after the user started the app once). Package update, time and time-zone change broadcasts re-arm too (cancel-on-update is INFERRED; test it).
- `POST_NOTIFICATIONS` is a runtime permission on Android 13 and newer (on Android 12 notifications need no permission); ask at the first reminder and explain in plain words if refused. Tauri's notification plugin (2.8.1) can schedule notifications with AlarmManager and restores them after boot (read from its Android sources, 2026-12-17), but it keeps a second copy of the schedule outside the core; recurring appointments change by edit and sync, so the single-alarm design avoids two sources of truth. The plugin may still be used for posting.
- **Makers that kill apps:** the "dontkillmyapp" ranking lists Huawei, Xiaomi, OnePlus, Samsung and Meizu at the top (https://dontkillmyapp.com/, read 2026-12-17, undated). Alarms can be dropped there. Mitigation: a self-check in Options ("Reminders may be late on this phone", with a button to the battery settings) and the device matrix in WP 12.

### 6.3 Local network

- **Multicast:** the Wi-Fi stack filters multicast unless an app holds a `WifiManager.MulticastLock`; holding it costs battery and it is released when the app exits (https://developer.android.com/reference/android/net/wifi/WifiManager.MulticastLock). Hold it only while discovering or announcing.
- **NsdManager** (system mDNS) is the fallback if mdns-sd misbehaves on a vendor build, and the discovery path of the headless job (no Tauri runtime there); DC-11 §7 already names it.
- **Local network permission:** with target API 36 or lower an app with `INTERNET` gets local network access implicitly. For target 37, `ACCESS_LOCAL_NETWORK` becomes a runtime permission in the Nearby devices group and **both** outgoing TCP, **accepting** incoming TCP, and UDP multicast send and receive need it; denied TCP shows as timeouts, UDP as `EPERM`. The system service picker avoids the permission for discovery only, which is not enough for a peer that also accepts connections (https://developer.android.com/privacy-and-security/local-network-permission, read 2026-12-17). v1 targets 36; WP 14 adds the flow and the prompt text ("Allow Tide to find your other devices on this network").
- **IPv6, mobile data, VPN:** the pairing payload advertises one IPv4 address; the host supplies the Wi-Fi address through `network_state`. Sync is Wi-Fi only; no dial attempts on mobile data. A VPN or private DNS can hide LAN peers; the "Sync now" error text already names unreachable peers.
- **Pairing:** the code text is unchanged (`makePairingPayload` `sync_runtime.ts:641-656`); it is shown as a QR code first, with one switch "Use a pairing code instead" (replaces it with the text and the paste box; owner 2026-12-26); the accepting side pastes the code or loads a QR picture; the phone scans with its camera (WP 13); typing by hand stays excluded (Amendment 2026-12-25, owner).
- **Incoming connections with the screen off:** possible only while `:core` runs and the device is not in Doze. Do not promise it.

### 6.4 Keys, backup and uninstall

- **Today:** identity key in `device_identity.key` (0600) next to the database (OBSERVED); the database is not encrypted. DC-25 (approved) wants OS keystore custody; it is not built on Linux or Windows either.
- **Android Keystore facts (PROVEN, https://developer.android.com/privacy-and-security/keystore, read 2026-12-17):** keys can be non-exportable and hardware bound; AES is supported also in StrongBox. The document does not list Ed25519. So the future design (WP 14): keep generating the Ed25519 seed with the existing noble library, encrypt it with an AES-256-GCM key held in the Keystore, store only the ciphertext. Not in v1.
- **Cloud backup and device transfer** copy app files by default and exclude `getNoBackupFilesDir()` and cache (https://developer.android.com/identity/data/autobackup). A restored copy of the database without its identity, or with a cloned identity, is the situation the restore-detection code exists for (`restore_state.ts`, TD-146). Decision: keep everything in `noBackupFilesDir` and switch backup off in both directions (WP 5), and be honest that case (c) of T-CLONE is only detected at the first peer session. Consequences the user must be told: a new phone starts empty and is paired as a new device; if the old phone was the only device, export a calendar file first; uninstall deletes the data and the identity, and the other devices keep listing the old identity until the user unpairs it (DC-27).
- **Data folder:** `getNoBackupFilesDir()`; the web view's localStorage (theme cache) stays in the normal location and is harmless.

---

## 7. Release guide, step by step

Decided (section 8.2): **the only channel is a signed APK on the GitHub releases page.** No Google Play account, no developer-verification account (not even the free limited one), no F-Droid.

### 7.1 Publishing an APK on the releases page

1. **Once:** the owner creates the signing key and two offline backups (WP 10 step 1, section 7.5). The key never goes to CI, a store or an agent.
2. **Each release:** raise `version`; build on the owner's machine (`npx tauri android build --apk --target aarch64`, signed by the Gradle config of WP 10); run `scripts/android/check_apk.sh` (certificate digest, 16 KB alignment, size gate); run the WP 12 update-path test on a phone; publish the APK on the releases page together with its **SHA-256** and the **signing certificate SHA-256 fingerprint** (the same way the desktop installers publish a hash).
3. **Install (README text, to be confirmed by WP 12):** download the APK; Android asks to allow "Install unknown apps" for the app used to open it (browser or file manager); compare the SHA-256; install. Android may show a warning for an app that did not come from a store (INFERRED; WP 12 records the real screens).
4. **Update:** download the newer APK and install it over the old one. It works because the package name and the signing key are the same and the versionCode is higher (INFERRED, standard Android behaviour; WP 12 tests it); calendar data, identity and pairings stay. There is **no automatic update**: a phone stays on its version until the user installs a new one. If a desktop is updated to a sync protocol version the phone does not speak, sync is refused with the existing incompatible-version message (OBSERVED: `IncompatibleVersionError` in the sync code), so the README says "update the phone when the desktop is updated". An update notice inside the app is possible later (WP 14) but needs an internet request the product does not make today.
5. **No store means none of these:** listing, screenshots, privacy-policy URL, data safety form, content rating, review waits, closed test with testers, target-API deadlines as a gate, exact-alarm declaration form.

### 7.2 Version codes

`versionCode` must rise on every release; keep one counter (WP 10 step 3). A lower number is refused as an update (INFERRED, standard behaviour).

### 7.3 Accepted risk: developer verification (decided, to be revisited in 2027)

Google's developer verification (https://developer.android.com/developer-verification and its FAQ, read 2026-12-17): since **2026-09-30** apps from participating stores in Brazil, Indonesia, Singapore and Thailand on certified Android 8+ devices must come from a registered developer; "verification capability will be expanded globally for all apps on certified Android devices in 2027" (no exact date given); as of the July 2026 FAQ, sideloading from outside the listed stores is not enforced yet. Registering means package name plus signing key, through the Android Developer Console (US$25 and government ID) or a limited-distribution account (free, up to 50 devices, no ID).

**The owner decided to register nowhere.** The accepted risk, stated plainly: **from 2027 Google may block installing apps from unverified developers on certified Android devices**, or require users to go through the "advanced flow" (developer mode, a confirmation, a restart and a 24 hour wait, then install; ADB installs are unaffected; an unregistered app can only be updated while the advanced flow is on, per the FAQ). Tide on the phone would then become hard or impossible to install for ordinary users on those devices. **To be revisited when the rollout date and rules are known.** Keeping the same signing key from the first release keeps the later option of registering the existing package open (registration is by package name plus key).

### 7.4 F-Droid

Not used (decided). For the record: the F-Droid main repository requires that "all applications in the repository must be Free, Libre and Open Source Software" (https://f-droid.org/docs/Inclusion_Policy/, read 2026-12-17), and the repository licence is a **source-available non-commercial** licence whose section 4 says it "is not an Open Source license as defined by the Open Source Initiative" (`LICENSE.md`). Not eligible while the licence stays unchanged (decided: unchanged).

### 7.5 Signing key (decided: the project's own key, two offline backups)

- One RSA key created with `keytool` (WP 10), used for every APK. There is no Play App Signing, so Google never holds a copy.
- **Custody:** the keystore file and its passphrase are kept by the owner in **two offline backups in separate places**, with the passphrase stored apart from the files. The key is never put in the repository, in GitHub secrets or in a chat.
- **If the key is lost:** no new build can update installed copies. Android refuses an update signed with a different key, so users must uninstall first, which deletes the local database and the device identity (WP 5); each phone then pairs again as a new device and the other devices keep listing the old identity until it is unpaired (DC-27). Android has a key-rotation mechanism in APK Signature Scheme v3; it was not researched here and cannot be relied on after the key is lost.
- **If the key leaks:** anyone can publish an update that Android accepts as ours. Treat the key like a root certificate authority key.
- Package name: `com.tide.app` is already set (`tauri.conf.json`); debug builds get `.debug` and a different signature, so they never replace a release build.

### 7.6 Licence situation

- **Repository:** "Tide Source-Available Non-Commercial License": personal, educational and non-profit use allowed; commercial use needs a separate written licence; distribution of copies is allowed for non-commercial use with the licence included and the recipient receiving the same rights (sections 2, 7); not OSI open source (section 4); trademarks excluded (section 9). OBSERVED in `LICENSE.md`; legal effect not assessed here. Decided: unchanged.
- **Consequences:** (1) A releases page does not require an open-source licence; the APK carries the licence text and an in-app licences screen includes it. (2) F-Droid main and other FLOSS-only repositories are closed. (3) Charging money or ads would be Commercial Use by whoever does it; decide deliberately before any paid or ad-supported release. (4) Third-party licences must be collected (WP 10); not reviewed here: Tauri, wry, mdns-sd, rusqlite and SQLite, Node, better-sqlite3, `noise-c.wasm` (0BSD, from its `package.json`), `@noble/*`, `qrcode-generator` (MIT per the npm registry), ICU data (permissive licence, not read), AndroidX, CameraX, Google Play services client libraries (if the official scanner plugin stays: its terms were not read), ZXing and Kotlin; expected to be permissive except possibly the Play services client libraries (HYPOTHESIS); the community libnode forks show "Other" licence metadata, another reason to build our own libnode from official source.

---

## 8. Decided technically; decided by the owner; what is not settled

### 8.1 Decided technically (with reason)

1. **Node as a library built by us (option a), unchanged `sidecar.mjs`, in a private non-exported service in its own process (`:core`), channel by inherited pipe descriptors (separate input and blocking output), lifetime equal to the binding.** Same engine, synchronous SQLite, same tests; a core exit or restart never takes the UI down; one owner of the database. Reason: sections 3.2 to 3.5.
2. **No fallback inside the spike.** If WP 0 fails, stop and report; option (c) is a separate project needing owner approval and a spec amendment.
3. **Full ICU in our Node build.** The six `Intl.DateTimeFormat` sites need it (P9).
4. **Version 1 targets API 36, minSdk 31 (Android 12), arm64-v8a (+ x86_64 for emulator only).** 36 is the generated default and no store forces another level; 31 is the owner's decision (section 8.2); 64-bit only saves a second libnode build.
5. **`USE_EXACT_ALARM` plus `SCHEDULE_EXACT_ALARM` (max SDK 32), one outstanding alarm, receiver works without the core, the Kotlin alarm is the only deliverer.** The permission page allows exact alarms for calendar apps; Android 12 and 12L (API 31, 32) need the older permission; reminders must not depend on a live Node process and must not show twice.
6. **No foreground service, no battery-exemption prompt in v1.** Owner decision (no permanent notification) and battery cost; periodic work covers staleness.
7. **mdns-sd with a multicast lock while the UI exists; `NsdManager` for the headless job and as a fallback.** One discovery implementation across desktop platforms (DC-11).
8. **Identity key stays a file in `noBackupFilesDir`, written atomically; backups and device transfer off.** Parity with desktop; a clone of an identity is the dangerous case. Keystore wrapping deferred to WP 14.
9. **Options become an in-app screen; no second window.**
10. **`import_ics`/`export_ics` get content-URI variants through Kotlin; the core ops are untouched.**
11. **`gen/android` is committed.** We edit the manifest, resources and Kotlin there; a script documents how to regenerate (INFERRED that this is the right practice; upstream's recommendation was not re-read).
12. **Phone dials out; the phone is never promised to be reachable.**
13. **Native SQLite module shipped as `libbetter_sqlite3.so` in `jniLibs`.** Inside the checked, aligned APK.
14. **QR code from the existing pairing text, drawn with `qrcode-generator`, scanned with the WebView camera and jsQR (built 2026-12-27; replaces the barcode-scanner plugin, which needs Google Play services).** No change to the pairing protocol (WP 13).
15. **APKs are signed on the owner's machine, not in CI.** The key stays offline (WP 10, section 7.5).

### 8.2 Decided by the owner (2026-12-18)

These replace the open questions of earlier revisions. Each line says what it changes in this plan.

1. **Pairing: QR code and pasted code, both in version 1.** Every platform shows the QR code first with one switch "Use a pairing code instead" (replaces it with the text and the paste box; owner 2026-12-26); the accepting side pastes the code or loads a QR picture; the phone scans with its camera (WP 13); typing by hand is excluded (Amendment 2026-12-25, owner, replaces "typed code as the fallback"). Plan: new WP 13, camera permission in WP 3, QR display on all platforms, scanner on Android (sections 1.2, 4.3, WP 13).
2. **Pocket sync: the phone syncs when Tide is opened and about every hour on Wi-Fi; no permanent notification.** Plan: sections 1.3, 6.1, WP 8.
3. **Signing: the project's own signing key, two offline backups; no Play App Signing.** Plan: section 7.5, WP 10.
4. **Licence unchanged; no F-Droid.** Plan: sections 7.4, 7.6.
5. **No Google Play account and no developer-verification account (not even the free limited one). Distribution: a signed APK on the GitHub releases page only.** Accepted risk: from 2027 Google's developer verification may block installing unverified apps on certified devices; to be revisited then. Plan: section 7 rewritten; Play-only steps removed (closed test, listing, data safety, review timings, target-API deadlines as a gate, exact-alarm declaration, privacy-policy link in the app); kept because they still matter for a sideloaded APK: 16 KB pages, signing, install from unknown sources, the update path without a store (WP 10, WP 12).
6. **Changing phones: never Google backup.** A new phone starts empty and pairs again. Plan: WP 5, section 6.4, DC-27 wording.
7. **Minimum Android version: 12 (API 31).** Plan: minSdk 31 (WP 1); older-version items removed (`fullBackupContent`, notification-channel reasoning, 32-bit and Android 8 to 11 notes); the exact-alarm permission split was re-derived and stays, because API 31 and 32 are supported (section 6.2); the device matrix has Android 12 as its lowest entry (WP 12, emulator `tide12`).

Consequences the owner may want to look at later (not open questions): there is no automatic update on the phone (section 7.1 step 4); and after 2027 the phone app may need the advanced install flow (section 7.3).

### 8.3 What is not settled

- A Gradle build of the **generated Tauri project** (WP 1). WP 0 built only the spike app (Gradle 8.14.3, AGP 8.11.1, JDK 21 Temurin; the default JDK 25 makes Gradle 8.14.3 fail).
- Whether Node ignores input EOF after a job unbinds (P6 finding; the 3 s kill fallback ended it).
- The Gradle task name with flavors (`connectedUniversalDebugAndroidTest` is derived from the template's flavor setup; confirm with `tasks --all`).
- Ed25519 in the Android Keystore by API level (no official statement found).
- What Android 12 to 17 show when a user installs and updates a sideloaded APK (the screens and warnings; WP 12 records them), and whether an update over an old build keeps all data (INFERRED).
- The length of a real pairing offer and the QR version it needs (WP 13 step 1 measures it).
- Whether the system grants `USE_EXACT_ALARM` to a sideloaded app exactly as to a store app (INFERRED; WP 7 device test) and whether `SCHEDULE_EXACT_ALARM` is granted by default on Android 12.
- How APK Signature Scheme v3 key rotation could soften a lost key (not researched).
- Exact date and rules of the 2027 global developer-verification rollout (accepted risk, section 7.3).
- Dependency and ICU licence review.
- Phantom-process limits and `execve` rules from primary Android documents (only secondary sources; matters only for fallback (d)).
- Whether HTML5 drag events fire from touch in the Android WebView; the WebView version floor for the Vite output on Android 12 (the WebView updates separately, so the floor is expected to be current; untested).
- Android 17 behaviours beyond the local-network document.
- Whether a bound, non-foreground `:core` can be paused by Android while a background sync runs (INFERRED; not on a primary page read).

### 8.4 WP 0 results (2026-12-19 and 2026-12-20)

Run on the owner's CMF Phone 1 (Android 16, arm64, 4 KB pages) and on the emulator `tide16k` (`google_apis_ps16k`, x86_64, `getconf PAGE_SIZE` = 16384). Spike branch `spike/android-node`; full record with commands, exit codes and hashes: `android-build/logs/wp0-results.md` (logs in `android-build/logs/p1`, `p5`, `p8`). Libraries: our own libnode v24.22.1 (fogtape recipe at pin, full ICU, `-Wl,-z,max-page-size=16384` added) and better-sqlite3 12.11.1 cross-built against its headers, for arm64-v8a and x86_64.

| Criterion | Result | Evidence (abridged) |
|---|---|---|
| P1 Libraries and alignment | PASS | Every `.so` in the APK (8) `align 2**14` (`check_alignment.sh` exit 0); `zipalign -c -P 16 -v 4` exit 0 "Verification successful"; on `tide16k`: ping, `create_event`, `list_events` returns the row. Loading: `useLegacyPackaging = true` works (path inside the APK not tried). |
| P2 Start | PASS | Unmodified `sidecar.mjs` through the loader; ping, create, list; data survives `kill -9` of `:core`. WAL OBSERVED (`tide.db-wal`); `synchronous = FULL` INFERRED (set unconditionally in `database.ts:46`, same bundle). |
| P3 Sync with desktop peers | PASS | Real Noise over real TCP over Wi-Fi, both directions; phone and desktop `compare_state` SHA-256 identical (events 3, conflicts 0). |
| P4 Import speed | PASS | 1,000-event `.ics`: 9,015 ms on the phone (limit 60 s; desktop 7.7 s); created 1000, failed 0. |
| P5 Cost | PASS | Bind to first ping 671 / 547 / 543 ms (limit 3 s); `:core` RSS 206 MB after the import (limit 250 MB), main process 146 MB; arm64 APK 41.4 MB (limit 100 MB). ICU data `icudt78_dat` 33.1 MB = 35 % of `libnode.so`, about 12.8 MB = 31 % of the download. No AAB is measured, because distribution is APK only (section 8.2 item 5). |
| P6 Background | PASS | Exact alarm from Kotlin only, app swiped away, forced Doze: fired 155 ms late, notification posted. Job with no activity: synced with the desktop (applied 1), identical hashes; `:core` gone 3 s after the job. |
| P7 Exit and restart | PASS | Damaged `fresh_start.intent`: exit 77 on desktop and phone; no key file, no database; exactly 1 start in 30 s after the supervisor fix. |
| P8 Desktop untouched | PASS (note) | Spike HEAD (desktop code differs only by the inert `database.ts` seam): `tsc` and both `cargo check` exit 0; `npm test` exit 1 with 2 real-transport failures under a 4-core cap (`mergefix_f3_real` "listener never accepted", `stepb_sync_real_d` B24), both files green 2 of 2 on rerun, timing project 4/4; 2754 passed in total, as on Node 24. HYPOTHESIS: load flakes. |
| P9 Time zones | PASS | Berlin, New York, Kolkata across the 2027 DST changes: `export_ics` SHA-256 `1635d182...` byte-identical to desktop; `list_events` hash identical. The separate `resolvedOptions().timeZone` check was not run (no op exposes it). |
| P10 Process isolation | PASS | `libnode.so` mapped only in `:core`; `kill -9` of `:core` with the activity bound: new `:core` in 1 s, activity alive; at most 1 `:core` in 30 samples over 5 min. |

**Decision:** option (a) holds; fallback (d) is not needed. WP 1 starts when the owner gives the go.

**Settled by WP 0 (moved from section 8.3):** libnode with full ICU plus our better-sqlite3 runs on a phone and in a private `:core` process; an inherited descriptor works as `process.stdin` and `process.exit` ends `:core` (P2, P7); better-sqlite3 12.11.1 cross-builds against Node 24 headers and loads through `process.dlopen` and the object form of `nativeBinding`; the core passes the whole desktop suite on Node 24 (2754 passed; the one difference is a skipped desktop-shell test with no app binary); the fogtape recipe builds as documented with the 16 KB flag added; SQLite import speed on phone flash (P4); a bound, non-foreground `:core` stays alive for a background sync (P6).

**Findings the real build must keep (WP 3, WP 6, WP 7, WP 8):**
- `libbetter_sqlite3.so` must have NEEDED `libnode.so`; `libnode.so` needs `libc++_shared.so` from the NDK it was built with.
- Keep a reference to the input pipe's `ParcelFileDescriptor`; its finalizer closed the descriptor and the core exited 0 after about 20 s.
- Unbind after `core_exit` for codes 76 to 79, or Android restarts the core in a loop.
- Inbound sync to a phone with the screen off is refused (OBSERVED); the phone must dial out (WP 6, WP 8).
- Jobs with a network constraint need `ACCESS_NETWORK_STATE`.
- Node did not exit on input EOF after a job unbind; the 3 s kill fallback ended it (open, section 8.3).
- Gradle 8.14.3 needs JDK 21: set `JAVA_HOME=/usr/lib/jvm/java-21-temurin-jdk`; the default JDK 25 fails.

---

## 9. Experiments run (research scratch folder; commands and exit codes)

All under `<scratch>/android/`; nothing outside it was installed, no repository file was changed except the two documentation files. Scratch space is RAM-backed.

| ID | Command (abridged) | Exit | Result |
|---|---|---|---|
| E1 | `npm ci --no-audit --no-fund` in a copy of the repository; `node -e "new (require('better-sqlite3'))(':memory:')..."` | 0, 0 | better-sqlite3 12.11.1 loads, SQLite 3.53.2 |
| E2 | `npm run sidecar:build` | 0 | `dist/sidecar.mjs` 574,641 bytes; imports `node:child_process, crypto, fs, module, net, os, path, readline` and `better-sqlite3` |
| E3 | `qjs -e 'console.log(typeof WebAssembly, ...)'` (quickjs-ng 0.18.0) | 0 | `undefined` for WebAssembly, process, require, TextEncoder, setTimeout, crypto, structuredClone, Intl; `function` for BigInt |
| E4 | esbuild `platform=neutral` bundle of `sidecar_server.ts`, `node:*` stubbed; `qjs --std -m core_qjs.mjs` | 1, 1, 0 | fails on `Buffer`, then `TextEncoder`, loads after three polyfills; bundle 612,559 bytes |
| E5 | `parseIcs` on 1,000 events: `qjs --std -m parse_qjs.mjs` x3; Node timing from E6 | 0 | QuickJS 171, 158, 161 ms; Node 16 to 23 ms |
| E6 | bundled `imp_time.mjs <dir> 1000` with `EventCore`, `parseIcs`, `planImport`, `applyImportPlan`; statement counters | 0 | real disk: apply 7,574.5 ms, total 7,720.8 ms; RAM disk: 750 ms; 5,000 events real disk 36,440.9 ms; 20,200 statement executions, 1,202 transactions per 1,000 events |
| E7 | `cargo build --release` of a `snow` 0.10.3 responder (88 s); `node initiator.cjs` using `noise-c.wasm`, prologue `tide-sync/4` | 0, 0 | responder logged the tag payload and a transport message; initiator got `pong-from-snow` |
| E8 | `npx tauri android init --ci` (Tauri CLI 2.11.4, NDK r28c) | 0 (29.6 s) | AGP 8.11.0, Gradle 8.14.3, Kotlin 1.9.25, compileSdk and targetSdk 36, minSdk 24, jvmTarget 1.8 |
| E9 | `cargo check --lib --target aarch64-linux-android` (tauri 2.11.5, wry 0.55.1) | 101, 101, 101 | first two: missing `node.exe` and `../LICENSE.md` resources (the second only because scratch held a copy of `src-tauri` alone); third: dependencies compile (incl. mdns-sd 0.21.0, rusqlite 0.32.1, tauri-plugin-dialog 2.7.3, tauri-plugin-log 2.9.0); 4 errors in our crate, all desktop-only APIs |
| E10 | `sdkmanager` install of platform-tools 37.0.3, platform 36, build-tools 36.0.0, ndk 28.2.13676358 | 0 | sizes in section 2.3 |
| E11 | `dnf repoquery --enablerepo=adoptium-temurin-java-repository 'temurin-21*'`, `--latest-limit=1 temurin-21-jdk`, `-l temurin-21-jdk` (read-only, cache in scratch) | 0 | `temurin-21-jdk` 21.0.13.1.0.2 from repository "Adoptium"; files under `/usr/lib/jvm/java-21-temurin-jdk`; `adoptium-temurin-java-repository` package present in the Fedora repositories; nothing installed |
| E12 | `curl -sI https://packages.adoptium.net/artifactory/rpm/fedora/44/x86_64/repodata/repomd.xml` (and `fedora/43`) | 0 | HTTP 200 for both |

Revision 2 source checks (read-only): the entry guard and the `process.exit` sites in `sidecar_server.ts`, `loadOrCreateIdentity`, `startupRestoreChecks`, `createReminderRuntime`, `SupervisorConfig`, `profile_id()` use sites, the `cc` 1.4.4 Android compiler lookup, `tauri-utils` `parse.rs` merge, the template's `RustPlugin.kt` flavors, the resources map in `tauri.conf.json`, and the primary pages listed in section 10.

The source repository's own default `rustup` was unchanged (still only the Linux and Windows targets); the Android Rust targets were installed into a scratch `RUSTUP_HOME`.

---

## 10. Sources (all read 2026-12-17 unless a date is given)

Android and Google:
- https://developer.android.com/guide/practices/page-sizes (16 KB requirement, February 1, 2027, AGP 8.5.1, NDK r28)
- https://developer.android.com/about/versions/10/behavior-changes-10 (no `execve` in app home directory)
- https://developer.android.com/guide/topics/manifest/service-element (`android:process`, `android:exported`; read 2026-12-18)
- https://developer.android.com/develop/background-work/services/fgs/service-types, `.../fgs/restrictions-bg-start`
- https://developer.android.com/develop/background-work/services/alarms and `.../alarms/schedule` (exact alarms, boot, Doze, WorkManager 15 minutes, `USE_EXACT_ALARM` from API 33; schedule page read 2026-12-18)
- https://developer.android.com/training/monitoring-device-state/doze-standby
- https://developer.android.com/privacy-and-security/local-network-permission
- https://developer.android.com/privacy-and-security/keystore
- https://developer.android.com/identity/data/autobackup
- https://developer.android.com/reference/android/net/wifi/WifiManager.MulticastLock
- https://developer.android.com/develop/connectivity/wifi/use-nsd
- https://developer.android.com/developer-verification and `/guides/faq`
- Google Play support pages (answers 6112435, 14151465, 11926878, 9888170, 9859455, 9842756, 6334282) were read for the earlier revisions and are **not used** after the owner's decision; answer 9888170 is still cited in section 6.2 for the exact-alarm permission policy. The earlier details are in the first committed version of this document (commit `ec94f62`).
- https://dontkillmyapp.com/

Tauri:
- https://v2.tauri.app/start/prerequisites/, https://v2.tauri.app/distribute/google-play/ (versionCode rule only), https://v2.tauri.app/distribute/sign/android/ (keytool, `keystore.properties`, Gradle signing; read 2026-12-18), https://v2.tauri.app/plugin/barcode-scanner/ (read 2026-12-18), https://raw.githubusercontent.com/tauri-apps/plugins-workspace/v2/plugins/barcode-scanner/android/build.gradle.kts (CameraX 1.5.1, ML Kit via Google Play services 18.1.0, minSdk 24; read 2026-12-18), https://www.npmjs.com/package/qrcode-generator (registry metadata read with `npm view` 2026-12-18: version 2.0.4, MIT, no dependencies), https://v2.tauri.app/plugin/notification/, `/plugin/dialog/`, `/plugin/deep-linking/`
- https://github.com/tauri-apps/tauri/issues/9774 (sidecars on mobile)
- Tauri notification plugin Android sources (`TauriNotificationManager.kt`, `NotificationStorage.kt`)

Node on Android:
- https://github.com/nodejs-mobile/nodejs-mobile (releases, PR 154, PR 155, issue 161, branches); https://raw.githubusercontent.com/nodejs-mobile/nodejs-mobile/main/android_configure.py (read 2026-12-18); https://github.com/nodejs-mobile/nodejs-mobile-react-native (read 2026-12-18)
- https://raw.githubusercontent.com/nodejs/node/main/BUILDING.md (Android unsupported; read 2026-12-18)
- https://github.com/fogtape/nodejs-mobile (`recipe` branch; read 2026-12-18), https://github.com/RockinChaos/nodejs-mobile, https://github.com/lakutata/libnode
- https://github.com/digidem/better-sqlite3-nodejs-mobile
- https://github.com/quickjs-ng/quickjs (v0.18.0, 2026-11-01), https://crates.io/crates/rquickjs (0.15.0), https://crates.io/crates/snow (0.10.3), https://github.com/denoland/rusty_v8 (v158.1.0, no Android assets)
- https://docs.gradle.org/current/userguide/compatibility.html
- https://github.com/agnostic-apollo/Android-Docs (phantom processes, secondary)
- https://gitlab.e.foundation/e/os/android_frameworks_base/-/commit/711efaa0297f845c60a1de0acce680493f90bf02 (Ed25519 keystore commit, secondary)

Distribution:
- https://f-droid.org/docs/Inclusion_Policy/, https://f-droid.org/docs/Submitting_to_F-Droid_Quick_Start_Guide/
- https://packages.adoptium.net/artifactory/rpm/fedora/44/x86_64/repodata/repomd.xml (HTTP 200, read 2026-12-18)

Repository files read: `CLAUDE.md`, `LICENSE.md`, `docs/specs/ARCHITECTURE_SPEC_v0.3.md`, contracts DC-05, 07, 11, 13, 17, 25 (the Android passages) and DC-15, 18, 19, 20, 22, 23, 24, 26, 27, 28 (desktop assumptions), `src-tauri/src/*.rs`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src/**`, `frontend/**`, `tests/probes/three_device_harness.mjs`.
