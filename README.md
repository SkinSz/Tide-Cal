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
  <a href="https://github.com/SkinSz/Tide-Cal/releases"><img src="https://img.shields.io/github/v/release/SkinSz/Tide-Cal?style=flat-square&color=7c3aed&label=release" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Linux-released-0d9488?style=flat-square&logo=linux&logoColor=white" alt="Linux: released">
  <img src="https://img.shields.io/badge/Windows-released-0d9488?style=flat-square" alt="Windows: released">
  <img src="https://img.shields.io/badge/P2P%20sync-0.2.0-115e59?style=flat-square" alt="Peer-to-peer sync: 0.2.0">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-source--available%2C%20non--commercial-4c1d95?style=flat-square" alt="License: source-available, non-commercial"></a>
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

## Contents

- [About Tide](#about-tide)
- [Features](#features)
- [Platforms and releases](#platforms-and-releases)
- [How synchronization works](#how-synchronization-works)
- [Known limitations](#known-limitations)
- [Technology](#technology)
- [Roadmap](#roadmap)
- [Security](#security)
- [License](#license)
- [AI-assisted development](#ai-assisted-development)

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

### Your calendar. Your devices. Your data.

| | |
|---|---|
| ☁️ **No cloud account** | 🖥️ **No hosted server** |
| 💳 **No subscription** | 📡 **No mandatory Internet connection** |
| 🤝 **No central device that owns your data** | 🔒 **Your data stays on your devices** |

---

## Features

<table>
  <tr>
    <th width="50%">✅ Released in 0.1.1 (Linux)</th>
    <th width="50%">✅ New in 0.2.0 (Linux, Windows)</th>
  </tr>
  <tr>
    <td valign="top">

**Calendar**

- Month and week views
- Create, edit, and delete appointments
- All-day and multi-day appointments
- Descriptions
- Repeating appointments
- Reminders as desktop notifications
- Works fully offline
- Local SQLite storage

**Interoperability**

- `.ics` import
- `.ics` export

</td>
    <td valign="top">

**Peer-to-peer synchronization**

- Devices on the same network find each other automatically
- Pairing by exchanging a one-time code, so only your own devices get access
- Encrypted, authenticated device-to-device connections
- Automatic sync after a change, at start-up, and when a paired device comes online
- Changes made offline are exchanged later
- Conflicting edits are shown so you can choose which version to keep
- Unpair a device at any time

**Calendar**

- Edit one date or the whole series of a repeating appointment
- Turn an existing appointment into a repeating one

**Windows**

- Windows installer (first Windows release)

</td>
  </tr>
</table>

---

## Platforms and releases

| Platform | Status |
|---|---|
| 🐧 **Linux** | **0.2.0 released** (`.deb` and `.rpm` on the [releases page](https://github.com/SkinSz/Tide-Cal/releases)) |
| 🪟 **Windows** | **0.2.0 released** (installer on the [releases page](https://github.com/SkinSz/Tide-Cal/releases)) |
| 🤖 **Android** | Planned, not started yet |

| Version | Focus | Status |
|---|---|---|
| **0.1.1** | Standalone calendar | ✅ Released (Linux) |
| **0.2.0** | Peer-to-peer synchronization, Windows | ✅ Released (Linux, Windows) |

Tide is still evolving and should not yet be considered production-ready.

### Windows installer

The Windows installer is **unsigned** (there is no code-signing certificate yet), so Windows SmartScreen shows a "Windows protected your PC" warning on first run. To check that the installer you downloaded is intact, compare its SHA256 checksum with the value on the same release page:

```text
certutil -hashfile Tide_<version>_x64-setup.exe SHA256
```

If the values do not match exactly, do not run the installer and please open an issue.

---

## How synchronization works

Every device keeps its own complete copy of your calendar. Every device is an equal peer: there is no master device and no central server.

```mermaid
flowchart LR
    subgraph LAN["Your local network"]
        direction LR
        L["🐧 Linux<br/>own local database"]
        W["🪟 Windows<br/>own local database"]
        A["🤖 Android (planned)<br/>own local database"]
    end
    L <-. "encrypted P2P sync" .-> W
    W <-. "encrypted P2P sync" .-> A
    A <-. "encrypted P2P sync" .-> L

    classDef peer fill:#2e1065,stroke:#14b8a6,stroke-width:2px,color:#f0fdfa
    class L,W,A peer
    style LAN fill:transparent,stroke:#7c3aed,stroke-dasharray:4 4
```

- **Discovery is not trust.** Devices find each other on the local network with mDNS. Seeing a Tide device on the network does not give it access to your calendar: devices must be paired first.
- **Pairing.** You pair a new device once by exchanging a code between the two devices. After that, the two devices recognize each other by their cryptographic identity.
- **Secure transport.** Paired devices talk directly over an encrypted, mutually authenticated connection (Noise protocol, Ed25519 device keys).
- **Offline first.** Changes made while a device is offline stay on that device and are exchanged when its peers are reachable again.
- **Conflicts.** If the same appointment was changed on two devices, Tide does not silently pick one. It shows the conflict and lets you decide.

Synchronization needs the devices to be on the same local network. Nothing is sent over the Internet.

---

## Known limitations

- **Restoring a device from a backup is not supported.** If a device was restored from a backup or a copy of its data folder, use **Start fresh** in *Devices & sync*: the device gets a new identity and receives your calendar again from your other paired devices. Tide tries to detect a restore and warns you, but detection is best-effort.
- **Unpairing removes only the direct pairing link.** To remove a device completely, unpair it on every one of your devices.
- **Interface language:** English only for now.

---

## Technology

| | Technology | Role |
|---|---|---|
| 🦀 | **Rust + Tauri 2** | The application shell: windows, tray icon, native integration, and local network discovery. |
| 🟦 | **TypeScript** | The user interface and the calendar core: appointment and repeat logic, `.ics` import/export, and the synchronization engine. |
| 🟩 | **Node.js** | Runs the TypeScript calendar core as a local background process next to the application window. |
| 🗄️ | **SQLite** | The local database on each device: appointments, repeat rules, and synchronization state. |

Architecture and design documents are in [`docs/`](docs/), including the [architecture specification](docs/specs/ARCHITECTURE_SPEC_v0.3.md) and the [design contracts](docs/contracts/).

---

## Roadmap

| Feature | Status |
|---|---|
| Calendar views, appointments, repeating appointments, reminders | ✅ Released in 0.1.1 |
| `.ics` import/export | ✅ Released in 0.1.1 |
| Local network discovery, pairing, peer-to-peer sync | ✅ Released in 0.2.0 |
| Conflict view | ✅ Released in 0.2.0 |
| Windows release | ✅ Released in 0.2.0 |
| Android client | 📝 Planned |
| Multiple calendars / categories | 📝 Planned |
| Multi-language support | 📝 Planned |
| Light and Dark theme | ✅ Released in 0.2.0 |
| More color palettes | 📝 Planned |

---

## Security

Please **do not report security vulnerabilities through public GitHub issues**. Use GitHub's private vulnerability reporting instead.

See [`SECURITY.md`](SECURITY.md) for the disclosure policy.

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
