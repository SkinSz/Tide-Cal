<p align="center">
  <img src="frontend/assets/tide-icon-256.png" width="128" alt="Tide logo">
</p>

<h1 align="center">Tide Calendar</h1>

<p align="center">
  <strong>Your Appointments — Your Data.</strong><br>
  A privacy-first, local-first calendar that synchronizes directly between your own devices.<br>
  No cloud. No hosted server. No account required.
</p>

<p align="center">
  <a href="https://github.com/SkinSz/Tide-Cal/releases"><img src="assets/badges/download.svg" alt="Download the latest release"></a>
  <img src="assets/badges/linux.svg" alt="Linux: released">
  <img src="assets/badges/windows.svg" alt="Windows: released">
  <img src="assets/badges/android.svg" alt="Android: released">
  <a href="LICENSE.md"><img src="assets/badges/license.svg" alt="License: source-available, non-commercial"></a>
</p>

<p align="center">
  <img src="assets/screenshots/month.png" width="900" alt="Tide month view with sample appointments">
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <a href="assets/screenshots/week.png"><img src="assets/screenshots/week.png" alt="Week view"></a><br>
      <sub><b>Week view</b></sub>
    </td>
    <td align="center" width="50%">
      <a href="assets/screenshots/event-editor.png"><img src="assets/screenshots/event-editor.png" alt="Event editor with reminder and repeat rule"></a><br>
      <sub><b>Event editor</b> with reminders and repeat rules</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <a href="assets/screenshots/devices.png"><img src="assets/screenshots/devices.png" alt="Devices and sync window"></a><br>
      <sub><b>Devices & sync</b>: pair your own devices</sub>
    </td>
    <td align="center" width="50%">
      <a href="assets/screenshots/menu.png"><img src="assets/screenshots/menu.png" alt="Main menu with calendar import and export"></a><br>
      <sub><b>Main menu</b> with <code>.ics</code> import and export</sub>
    </td>
  </tr>
</table>

<p align="center"><sub>
  Screenshots: Tide 0.2.0 on Linux, with fictional sample appointments. Windows uses the same interface.
</sub></p>

---

## About Tide

Tide started with a simple frustration:

**Why is it so difficult to have a private calendar across your own devices without running someone else's infrastructure?**

Most modern calendar applications assume that your data belongs in a cloud service. Alternatives often require maintaining a server, paying for a subscription, or settling for software that hasn't kept up with modern platforms and user expectations.

Tide is an attempt to build something different.

I'm an IT administrator, not a professional software developer. I started this project because I wanted a calendar that worked the way I thought it should: local, private, available across my devices, and capable of synchronizing without depending on a server somewhere on the Internet.

There's also a second motivation behind the project: **curiosity.**

Modern AI coding tools have become surprisingly capable. Tide is partly an experiment to see whether an experienced IT administrator, working alongside AI, can take a reasonably complex piece of software from an idea to a working, secure, and maintainable application.

Whether AI can genuinely help build something like Tide — rather than merely generate impressive-looking code — is something I intend to find out.

> **Build a calendar that belongs to its users, and see how far we can take it.**

---

## Features

**📅 Calendar**
- Month and week views, with a quick jump to any month
- Timed and all-day appointments
- Repeating appointments: daily, weekly, monthly or yearly, with an optional end date
- Change or delete one date of a series, or the whole series
- Reminders as notifications on every platform

**🔄 Sync between your devices**
- Automatic and encrypted, directly over your local network
- Pair a device once with a QR code or a pairing code
- Works fully offline: changes are exchanged when your devices meet again
- Same appointment changed on two devices? Tide shows both versions and you decide

**📤 Import and export**
- Move your calendar in and out as an `.ics` file, including repeat rules and reminders

**🎛️ Made to fit your setup**
- Light and Dark theme, 12- or 24-hour clock, choice of date format
- Linux and Windows: drag appointments to move them, start with the computer, minimize to the tray, keyboard shortcuts
- Android: a layout made for phones, with swiping, pull to sync and hourly background sync on Wi-Fi

---

## Platforms

| Platform | Status |
|---|---|
| 🐧 **Linux** | ✅ Released |
| 🪟 **Windows** | ✅ Released |
| 🤖 **Android** (12 or newer) | ✅ Released |

**[Download the latest release](https://github.com/SkinSz/Tide-Cal/releases)**. The release notes explain how to install it.

Tide has left early development: the basic calendar and sync features are in place on all three platforms. It is still a work in progress, and more is on the way.

**Planned:** multiple calendars and categories, more languages, more color palettes.

---

## How it works

Every device is an equal peer: there is no master device and no central server.

```mermaid
flowchart LR
    subgraph LAN["Your local network"]
        direction LR
        L["🐧 Linux<br/>own local database"]
        W["🪟 Windows<br/>own local database"]
        A["🤖 Android<br/>own local database"]
    end
    L <-. "encrypted P2P sync" .-> W
    W <-. "encrypted P2P sync" .-> A
    A <-. "encrypted P2P sync" .-> L

    classDef peer fill:#2e1065,stroke:#14b8a6,stroke-width:2px,color:#f0fdfa
    class L,W,A peer
    style LAN fill:transparent,stroke:#7c3aed,stroke-dasharray:4 4
```

Devices on the same network find each other, but only paired devices can connect. They recognize each other by their cryptographic identity and talk over an encrypted connection (Noise protocol, Ed25519 device keys). Nothing is sent over the Internet.

**Built with** Rust and Tauri 2 (app shell), TypeScript (interface, calendar and sync logic), Node.js (runs the calendar core) and SQLite (local storage). More in the [architecture specification](docs/specs/ARCHITECTURE_SPEC_v0.3.md) and the [design contracts](docs/contracts/).

---

## Good to know

- **Same network only.** Devices sync when they are on the same local network.
- **Restoring a device from a backup is not supported.** Use **Start fresh** in *Devices & sync* instead: the device gets a new identity and receives your calendar from your other devices.
- **Unpairing removes only the direct pairing link.** To remove a device completely, unpair it on every one of your devices.
- **English only** for now.

---

## Security

Please **do not report security vulnerabilities through public GitHub issues**. Use GitHub's private vulnerability reporting instead. See [`SECURITY.md`](SECURITY.md).

---

## License

Tide is **source-available and non-commercial**.

The source is available for anyone to read, study, modify, and use for personal, educational, experimental, hobbyist, qualifying nonprofit, academic, or governmental purposes.

Tide is **not Open Source in the OSI sense**. Commercial use is intentionally restricted.

If you're a company, freelancer, consultant, or anyone else looking to use Tide as part of a commercial product, service, or business, that's absolutely something we can talk about. Commercial licensing is available by agreement.

The idea is simple: Tide should remain freely available to individuals and communities, while commercial users who get real business value from it can help support the project financially. I'm not trying to build a licensing maze. I just don't want large commercial interests getting a free ride on something that's meant to stay accessible to people and communities.

This section explains the philosophy behind the licensing model. The license itself — [`LICENSE.md`](LICENSE.md) — is the authoritative document governing permitted use.

**Commercial licensing inquiries:** [skins@uplink-incorporated.net](mailto:skins@uplink-incorporated.net)

---

## AI-assisted development

Tide is developed with significant assistance from AI tools, including **GLM-5.3-Flash** and **Claude**. AI is used for research, architecture, implementation, debugging, testing, and documentation.

AI-generated work is reviewed, tested, and modified as part of the development process. The project lead remains responsible for the project's direction, decisions, and final result.

AI tools can make mistakes. The source code, tests, documentation, and actual behavior of the software should therefore be considered the authoritative representation of the project — not the fact that AI was involved in producing it.

---

<p align="center">
  <img src="frontend/assets/tide-icon-64.png" width="32" alt=""><br>
  <b>Tide Calendar — Your Appointments. Your Devices. Your Data.</b>
</p>
