# Product

<!-- impeccable:product-schema 1 -->

## Platform

adaptive

Windows and Linux desktop, plus Android. One product, but each OS should feel native: Android follows Android conventions, desktop follows desktop conventions (product decision, 2026-11-22). Today a single TypeScript UI (`frontend/`) runs inside a Tauri shell; Linux is released (0.1.x), Windows is in development via CI builds, and no Android client exists yet (the README lists an "Android Port and Frontend Rewrite").

## Users

Privacy-minded individuals who want one personal calendar across their own devices without handing it to a cloud service. Not assumed to be technical. Tide is single-user: one person, several devices (typically 3+: Windows, Linux, Android). The project lead is the first user.

## Product Purpose

A local, private calendar that synchronizes directly between the user's own paired devices on the same local network. No cloud, no hosted server, no account, no subscription, no mandatory Internet connection. Success: the user's appointments are the same on every device, and the data never leaves devices they own.

## Positioning

Every device is an equal peer with its own full local copy; there is no master device and no server. Devices find each other via mDNS but discovery grants no trust: only paired, authenticated devices sync. Offline changes stay local and reconcile when peers meet again.

## Operating Context

- Day-to-day calendar use: month and week views (the README also lists a day view; none exists in the UI as of 2026-11-22); create/edit/delete events, all-day events, descriptions, recurrence, reminders/notifications.
- Device management: pairing devices, naming devices, viewing paired devices, manual "Sync now", per-device sync outcome, sync errors and conflicts (`frontend/devices.ts`, `paired_devices.ts`, `sync_lines.ts`, `sync_errors.ts`, `conflicts.ts`).
- Options/settings page (`frontend/options.html`), import/export dialogs.
- Sync works only when devices share a local network.

## Capabilities and Constraints

- Stack: vanilla TypeScript + Vite UI (`frontend/`, entries index and options), Rust + Tauri 2 shell (tray, options window, mDNS, Windows firewall), TypeScript domain core run as a Node sidecar, SQLite (better-sqlite3) local DB per device, Noise_XX + Ed25519 for device trust.
- Conflicts: open conflicts keep the local value until resolved; the UI must surface them truthfully.
- Sync status must be honest: a sync is "complete" only when everything announced arrived; no borrowed or optimistic success states.
- Planned, not built: `.ics` import/export, multiple calendars/categories, multi-language, themes/colour palettes, Android client.
- Open decision: how much UI code is shared between desktop and the native-feeling Android client.

## Brand Commitments

- Name: Tide Calendar. Tagline: "Your Appointments — Your Data." Also "Your Calendar. Your Devices. Your Data."
- App icons: `src-tauri/icons/`.
- Voice: plain, direct, honest about limits (e.g. unsigned Windows installer is explained, not hidden).
- Never frame devices as server/client; describe each peer symmetrically.

## Evidence on Hand

- README feature list and platform status table; architecture spec `docs/specs/ARCHITECTURE_SPEC_v0.3.md`; contracts in `docs/contracts/`.
- No testimonials, user counts, benchmarks or press exist. Licence is source-available, non-commercial (`LICENSE.md`); do not describe Tide as "open source".

## Product Principles

1. Data stays on the user's devices; never imply a cloud, account or server.
2. Truthful status over reassuring status: show what actually synced, failed or conflicts.
3. Settings are set-and-forget, plain manual choices (e.g. Light / Dark); no "follow system" default.
4. Native expectations per OS beat a forced uniform look.
5. No internal jargon in user-visible text; plain words a non-technical user understands.

## Accessibility & Inclusion

- Full keyboard operation on desktop: everything doable without a mouse.
- Multi-language ready: UI currently English only; layouts and strings must allow longer translated text and later localisation.
