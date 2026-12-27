# TIDE DESIGN CONTRACT DC-30
# Android Platform (version 1)
Status: APPROVED by project owner 2026-12-26
Depends on: Architecture Spec v0.3; DC-05; DC-13; DC-15; DC-22; DC-29
Written 2026-12-25 (WP 11), updated 2026-12-26 to the built state of
WP 6, 7, 8 and 10. Rules marked "not built yet" describe behaviour that
is planned but not in the code.

1. SCOPE
   Android-only rules. Every other contract applies unchanged unless it
   names Android. Minimum Android 12 (API 31); target API 36; arm64-v8a
   (x86_64 for emulators only). Distribution is a signed APK on the
   project's release page; there is no store listing.
   Phones with less than 4 GB of RAM are not supported (owner
   decision 2026-12-26).

2. PROCESS MODEL
   2.1 The user interface (Tauri shell) runs in the app process. The
       domain core (the same TypeScript core as on desktop, run by Node
       built as a library) runs in a second, private process named
       ":core" inside a bound service that is not exported and has no
       intent filter. Only the app can bind it.
   2.2 Exactly one process, ":core", opens the database and holds the
       sync port. The shell and the background job reach it through a
       channel (a socket descriptor) that speaks the same line-based
       messages as the desktop core. Only one shell channel exists at a
       time.
   2.3 The core lives while at least one client is bound. There is no
       permanent notification and no foreground service in version 1.
   2.4 When the core ends with exit code 76, 77, 78 or 79 the shell
       unbinds and shows one plain message; the core is not restarted
       by itself (same rule as DC-13 A.4 on desktop). Codes 76, 77 and
       78 only stop with the message. Code 79 (identity key unusable)
       also shows one button, "Use a new identity"; only the press
       acts, and the shell waits until the old binding to the core is
       gone (restartAfterFatal) before it starts the core once more
       (DC-05 Amendment E.2). The message reads: "Tide cannot start
       because the file that identifies this phone is damaged. Nothing
       was changed and nothing was deleted, so your calendar is still
       on this phone. Tap "Use a new identity" to continue: Tide sets
       the damaged file aside and keeps your calendar. If this phone
       was paired with other devices, Tide then offers Start fresh;
       choose it to get your calendar back from them." Any other death
       is rebound and counts against the limit of 3 restarts in 10
       minutes.
   2.5 The service, not the shell, ends a frozen ":core". A running
       background job keeps the core until the job ends (at most 60
       seconds), even if the shell closes its channel.

3. DATA AND IDENTITY
   3.1 Database, identity key, markers and logs live in the app's
       no-backup folder (getNoBackupFilesDir()).
   3.2 Backup and device transfer never carry Tide data:
       android:allowBackup="false" and data-extraction rules that
       exclude every domain from cloud backup and from device transfer.
   3.3 A new phone starts empty and is paired again. Uninstalling
       deletes the data and the identity; other devices keep listing
       the old identity until it is unpaired (DC-27).
   3.4 The identity key is a file with owner-only access (interim, see
       the DC-25 amendment). It is written atomically; an unreadable
       key file is an error and is never replaced silently (DC-05 §2.5,
       Amendment E). Only the press of "Use a new identity" (§2.4)
       moves it: the file is renamed in place to
       device_identity.key.damaged-<UTC stamp>, never deleted and never
       overwriting an existing file; a key that reads as a valid
       32-byte seed again is kept and nothing is moved. The existing
       missing-key path then keeps the calendar (no paired devices) or
       offers Start fresh (paired devices, identity mismatch).
   3.5 The restore warnings of DC-27 §4.16 apply unchanged. A complete
       older copy of database, key and marker together is detected in
       the first session with a peer, not at start-up.

4. PERMISSIONS (declared in the manifest)
   INTERNET, ACCESS_NETWORK_STATE, CHANGE_WIFI_MULTICAST_STATE,
   POST_NOTIFICATIONS (asked at the first reminder), USE_EXACT_ALARM,
   SCHEDULE_EXACT_ALARM (Android 12 and 12L only), RECEIVE_BOOT_COMPLETED.
   CAMERA (camera hardware not required to install) is asked at the first
   tap on "Scan QR code". No location, contacts or storage
   permission.

5. NETWORK
   5.1 The phone syncs only on Wi-Fi. With no Wi-Fi the core opens no
       outgoing connection. The core starts in the no-Wi-Fi state; its
       start-up sync waits for the first report of Wi-Fi from the host.
   5.2 The pairing code carries the phone's Wi-Fi address as given by
       the host, not a guess among network interfaces.
   5.3 The phone is not promised to be reachable. It dials out: when the
       app opens, after a change, when Wi-Fi connects, and about hourly
       in a short background window (built, WP 8, commit 76cd9a8; see
       DC-13 Amendment D.5). The window is a WorkManager job every 60
       minutes (the platform minimum is 15), on an unmetered network
       only, at most 60 seconds long, with discovery through Android's
       NsdManager. It is on while at least one device is paired and off
       when none is. The multicast lock is held while the app is on
       screen and released when it leaves the screen.

6. REMINDERS
   See the DC-22 amendment (the host delivers; the core lists). Built
   (WP 7, commit 5a1fe25): AlarmManager exact alarms with an inexact
   fallback, re-arm after boot, time change and core list update,
   delivered markers, overdue reminders posted at once with the missed
   wording, ended events discarded, a blocked channel counts as not
   delivered. The page asks for the permission after the first saved
   reminder and shows a hint with a button (DC-29 4.10e).

7. EXIT CODES (shared with DC-13)
   76 identity switch failed, 77 switch journal damaged,
   78 own small files could not be written at start,
   79 identity key unreadable.

8. WHAT IS NOT IN VERSION 1
   Tablets, widgets, store distribution, Android Keystore custody,
   always-on service, touch drag.

9. RELEASE (WP 10 built, commit f796988; see the DC-15 amendment G.1a)
   The release APK is signed only when the owner's key file exists;
   without it the build is unsigned (CI builds unsigned and checks that
   it is unsigned). scripts/android/check_apk.sh checks the signature
   and prints the certificate SHA-256 digest, 16 KB alignment and a
   size of at most 100 MB. The licence list is
   docs/android_third_party_licenses.md.
   OPEN (to be added when built): the certificate digest value (known
   when the key is created), install and update screens (WP 12).
   The camera scan adds no dependency (WP 13).
