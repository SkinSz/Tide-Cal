<p align="center">
  <img src="frontend/assets/tide-icon-256.png" width="140" alt="Tide logo">
</p>

<h1 align="center">Tide Calendar</h1>

<p align="center">
  <strong>Your Appointments — Your Data.</strong><br>
  A privacy-first, local-first calendar for Linux, Windows, and Android,<br>
  with direct peer-to-peer synchronization between your own devices on the way.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/release-0.1.1-7c3aed?style=flat-square" alt="Release 0.1.1">
  <img src="https://img.shields.io/badge/Linux-0.1.1%20released-0d9488?style=flat-square&logo=linux&logoColor=white" alt="Linux: 0.1.1 released">
  <img src="https://img.shields.io/badge/Windows-active%20development-5b21b6?style=flat-square" alt="Windows: active development">
  <img src="https://img.shields.io/badge/Android-in%20development-5b21b6?style=flat-square&logo=android&logoColor=white" alt="Android: in development">
  <br>
  <img src="https://img.shields.io/badge/P2P%20sync-target%200.2.0-115e59?style=flat-square" alt="Peer-to-peer sync: target 0.2.0">
  <img src="https://img.shields.io/badge/ICS-import%20%26%20export-115e59?style=flat-square" alt="ICS import and export">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-source--available%2C%20non--commercial-4c1d95?style=flat-square" alt="License: source-available, non-commercial"></a>
</p>

<p align="center">
  No cloud. No hosted server. No account required.<br>
  Just your calendar, your devices, and your data.
</p>

<p align="center">
  <img src="assets/screenshots/calendar-month.png" width="900" alt="Tide month view with sample events">
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <a href="assets/screenshots/calendar-week.png"><img src="assets/screenshots/calendar-week.png" alt="Week view"></a><br>
      <sub><b>Week view</b></sub>
    </td>
    <td align="center" width="50%">
      <a href="assets/screenshots/event-editor.png"><img src="assets/screenshots/event-editor.png" alt="Event editor with reminder and repeat rule"></a><br>
      <sub><b>Event editor</b>: reminders and repeat rules</sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <a href="assets/screenshots/import-export.png"><img src="assets/screenshots/import-export.png" width="600" alt="Menu with ICS import and export"></a><br>
      <sub><b>.ics import / export</b> from the menu</sub>
    </td>
  </tr>
</table>

<p align="center"><sub>
  Screenshots: Tide 0.1.1 on Linux with fictional sample events. Linux and Windows share the same interface.
  The <i>Devices</i>, <i>Conflicts</i> and <i>Sync errors</i> buttons in the toolbar belong to the peer-to-peer synchronization work targeted for 0.2.0.
</sub></p>

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## About Tide

Tide started with a simple frustration:

**Why is it so difficult to have a private calendar across your own devices without running someone else's infrastructure?**

Most modern calendar applications assume that your data belongs in a cloud service. Alternatives often require maintaining a server, paying for a subscription, or settling for software that hasn't kept up with modern platforms and user expectations.

Tide is an attempt to build something different.

I'm an IT administrator, not a professional software developer. I started this project because I wanted a calendar that worked the way I thought it should: local, private, available across my devices, and capable of synchronizing without depending on a server somewhere on the Internet.

There's also a second motivation behind the project: **curiosity.**

Modern AI coding tools have become surprisingly capable. Tide is partly an experiment to see whether an experienced IT administrator, working alongside AI, can take a reasonably complex piece of software from an idea to a working, secure, and maintainable application.

AI plays a significant role in the development process, assisting with research, architecture, implementation, debugging, testing, and documentation. However, the project still requires human direction, engineering decisions, testing, and accountability.

Whether AI can genuinely help build something like Tide — rather than merely generate impressive-looking code — is something I intend to find out.

The goal remains simple:

> **Build a calendar that belongs to its users, and see how far we can take it.**

### Your Calendar. Your Devices. Your Data.

Every device keeps its own local copy of your calendar. The goal is to let trusted devices discover each other on the local network and synchronize directly, without relying on a central service.

| | |
|---|---|
| ☁️ **No cloud account** | 🖥️ **No hosted server** |
| 💳 **No subscription** | 📡 **No mandatory Internet connection** |
| 🤝 **No central device that owns your data** | 🔒 **Your data stays on your devices** |

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## Platforms

| Platform | Status |
|---|---|
| 🐧 **Linux** | **0.1.1 released** |
| 🪟 **Windows** | Working build — active development |
| 🤖 **Android** | Development in progress |

The Linux client is currently the most mature implementation and is available in version **0.1.1**.

The Windows client has a working build and is receiving further development and refinement. It shares the same interface as the Linux app.

Android remains under active development, with platform-specific frontend and integration work still underway.

### Release milestones

| Version | Focus | Status |
|---|---|---|
| **0.1.1** | Standalone calendar functionality | ✅ Released (Linux) |
| **0.2.0** | Peer-to-peer synchronization | 🚧 In development, currently being debugged |

Tide is still evolving. While the first release is available, the project as a whole should not yet be considered production-ready.

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## Features

<table>
  <tr>
    <th width="50%">✅ Available in 0.1.1</th>
    <th width="50%">🚧 Coming in 0.2.0</th>
  </tr>
  <tr>
    <td valign="top">

**Calendar**

- Month and week views
- Create, edit, and delete events
- All-day events
- Event descriptions
- Recurring events
- Event notifications and reminders
- Offline-first operation
- Local SQLite storage

**Interoperability**

- `.ics` calendar import
- `.ics` calendar export

</td>
    <td valign="top">

**Peer-to-peer synchronization**

- Direct device-to-device synchronization
- Automatic local network device discovery
- Bidirectional synchronization
- Device pairing and authentication
- Secure device-to-device communication
- Offline changes and later reconciliation
- No cloud or central synchronization server

Synchronization is currently undergoing active debugging and reliability testing ahead of its 0.2.0 release. It is **not** part of the 0.1.1 release.

</td>
  </tr>
</table>

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## Privacy & Synchronization

Tide is built around one simple principle:

> **Your calendar should belong to you.**

Each device stores its own local copy of your calendar. With peer-to-peer synchronization in 0.2.0, trusted devices will be able to discover each other on the local network using **mDNS** and establish secure connections. Every device is an equal peer: there is no master device and no central server.

```mermaid
flowchart LR
    subgraph LAN["Your local network"]
        direction LR
        L["🐧 Linux<br/>own local database"]
        W["🪟 Windows<br/>own local database"]
        A["🤖 Android<br/>own local database"]
    end
    L <-. "secure P2P sync (0.2.0)" .-> W
    W <-. "secure P2P sync (0.2.0)" .-> A
    A <-. "secure P2P sync (0.2.0)" .-> L

    classDef peer fill:#2e1065,stroke:#14b8a6,stroke-width:2px,color:#f0fdfa
    class L,W,A peer
    style LAN fill:transparent,stroke:#7c3aed,stroke-dasharray:4 4
```

**mDNS is used for discovery, not trust.**

Seeing a Tide device on the network does not grant it access to your calendar. Devices must first be paired and authenticated before synchronization is permitted.

```mermaid
flowchart LR
    D["Device found<br/>via mDNS"] --> P{"Paired and<br/>authenticated?"}
    P -- "no" --> X["No access to<br/>your calendar"]
    P -- "yes" --> S["Exchange changes<br/>and reconcile"]

    classDef ok fill:#134e4a,stroke:#14b8a6,color:#f0fdfa
    classDef stop fill:#3b0764,stroke:#a855f7,color:#faf5ff
    class S ok
    class X stop
```

Changes made while offline remain on the local device. When paired devices become available again, Tide exchanges changes and reconciles the two calendars.

There is no permanent master device. Each device owns its own copy and can make changes independently.

Your calendar data is stored locally and transmitted directly between trusted devices whenever synchronization is required.

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## Technology

Tide uses a small number of technologies, each with a specific responsibility:

| | Technology | Role |
|---|---|---|
| 🟦 | **TypeScript** | The user interface (calendar views, event editing, navigation) and the calendar core: event and recurrence logic, local storage access, `.ics` import/export, and the synchronization engine. |
| 🦀 | **Rust + Tauri** | The application shell: windows, tray icon, native integration, and local network discovery. Bridges the TypeScript code with native functionality. |
| 🟩 | **Node.js** | Runs the TypeScript calendar core as a local background process next to the application window. |
| 🗄️ | **SQLite** | The local database on each device. Calendar data, events, recurrence information, and synchronization state are stored locally instead of on a central server. |

The goal is to share as much application logic as practical across Windows, Linux, and Android while using platform-specific functionality where necessary.

Architecture and design documents are available in [`docs/`](docs/), including the [architecture specification](docs/specs/ARCHITECTURE_SPEC_v0.3.md) and the [design contracts](docs/contracts/).

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## Roadmap

Development is currently focused on completing and refining the existing clients rather than expanding the feature set indiscriminately.

| Feature | Status |
|---|---|
| Linux calendar client | ✅ 0.1.1 released |
| Windows calendar client | 🚧 Active development |
| Android client | 🚧 In development |
| Local SQLite storage | ✅ Implemented |
| Calendar event management | ✅ Implemented |
| Recurring events | ✅ Implemented |
| Notifications and reminders | ✅ Implemented |
| `.ics` import/export | ✅ Implemented |
| Local network discovery (mDNS) | 🎯 Target: 0.2.0 |
| Peer-to-peer synchronization | 🎯 Target: 0.2.0 |
| Device pairing and authentication | 🎯 Target: 0.2.0 |
| Multi-language support | 📝 Planned |
| Multiple calendars / categories | 📝 Planned |
| Themes and customizable color palettes | 📝 Planned |

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## Security

Please **do not report security vulnerabilities through public GitHub issues**.

Use GitHub's private vulnerability reporting where available.

See [`SECURITY.md`](SECURITY.md) for the vulnerability disclosure policy.

Additional architecture and security documentation can be found in [`docs/`](docs/).

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## License

### Tide's Licensing Philosophy

Tide is **source-available and non-commercial**.

The source is available for anyone to read, study, modify, and use for personal, educational, experimental, hobbyist, qualifying nonprofit, academic, or governmental purposes.

Tide is **not Open Source in the OSI sense**. Commercial use is intentionally restricted.

If you're a company, freelancer, consultant, or anyone else looking to use Tide as part of a commercial product, service, or business, that's absolutely something we can talk about. Commercial licensing is available by agreement.

The idea is simple: Tide should remain freely available to individuals and communities, while commercial users who get real business value from it can help support the project financially.

This section explains the philosophy behind the licensing model. The license itself — [`LICENSE.md`](LICENSE.md) — is the authoritative document governing permitted use.

I'm not trying to build a licensing maze. I just don't want large commercial interests getting a free ride on something that's meant to stay accessible to people and communities.

**Commercial licensing inquiries:**

[skins@uplink-incorporated.net](mailto:skins@uplink-incorporated.net)

<p align="center"><img src="assets/decorations/divider.svg" width="600" alt=""></p>

## AI-Assisted Development

Tide is developed with significant assistance from AI tools, including **GLM-5.3-Flash** and **Claude**.

AI is used for research, architecture, implementation, debugging, testing, and documentation.

AI-generated work is reviewed, tested, and modified as part of the development process. The project lead remains responsible for the project's direction, decisions, and final result.

AI tools can make mistakes. The source code, tests, documentation, and actual behavior of the software should therefore be considered the authoritative representation of the project — not the fact that AI was involved in producing it.

---

<p align="center">
  <img src="frontend/assets/tide-icon-64.png" width="32" alt=""><br>
  <b>Tide Calendar — Your Appointments. Your Devices. Your Data.</b>
</p>
