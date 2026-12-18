; Tide NSIS installer hook — DC-24 §6.5 (binding, owner-approved 2026-10-11)
; Removes the two firewall rules the app created (Tide mDNS / Tide sync)
; during uninstall. Wired via tauri.conf.json bundle.windows.nsis
; installerHooks. The uninstaller runs elevated under NSIS by default, so
; netsh delete does not need its own elevation prompt (DC-24 §6.5).
; Failure is non-fatal: a leftover rule is inert once the program path is
; gone (§6.5: "uninstall continues").
; No telemetry, no network calls (DC-24 §2 standing rule).

; DC-19 A.5.6: a real uninstall removes the start-with-the-computer values; a reinstall or update
; keeps the choice. Tauri's installer template (cli 2.11.4) deletes HKCU Run "Tide" in EVERY
; uninstall that was not given /UPDATE, and a manual reinstall runs the old uninstaller without it.
; The uninstaller started by the installer runs in place (the installer passes _?=<install dir>), so
; its own folder is the install folder; one started from Settings or Start copies itself to a
; temporary folder first. That tells a reinstall from a real uninstall.
; The StartupApproved value (Task Manager switch) is never touched by the template, so it only
; needs to be left alone on a reinstall; the Run value is saved before and written back after.
!macro NSIS_HOOK_PREUNINSTALL
  Push $0
  ${If} "$EXEDIR" == "$INSTDIR"
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Tide"
    ${If} $0 != ""
      WriteRegStr HKCU "Software\Tide\ReinstallKeep" "Run" "$0"
    ${EndIf}
  ${EndIf}
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ReadRegStr $0 HKCU "Software\Tide\ReinstallKeep" "Run"
  ${If} $0 != ""
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Tide" "$0"
  ${EndIf}
  DeleteRegValue HKCU "Software\Tide\ReinstallKeep" "Run"
  DeleteRegKey /ifempty HKCU "Software\Tide\ReinstallKeep"
  DeleteRegKey /ifempty HKCU "Software\Tide"
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DetailPrint "Removing Tide firewall rules (DC-24 §6.5)..."
  nsExec::Exec 'netsh advfirewall firewall delete rule name="Tide mDNS"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="Tide sync"'
  ${If} $UpdateMode <> 1
  ${AndIf} "$EXEDIR" != "$INSTDIR"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Tide"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Tide"
  ${EndIf}
!macroend
