; Electron installer hooks. Same semantics as client/src-tauri/windows/
; installer-hooks.nsh (fresh start only with consent, Host stopped before files
; change, notification shortcut ownership, history kept on update). Changes:
;   - recovery and fresh start use the standalone tarobot-installer-helper.exe:
;     an Electron executable cannot run from $PLUGINSDIR;
;   - Host shutdown asks the helper of an Electron install, or the main
;     executable of a Tauri install (`--stop-desktop-host`), whichever owns $INSTDIR.
; Notification registration/history stay with tarocub-client.exe, which must
; be the shortcut target.
!define TAROBOTHELPER "tarobot-installer-helper.exe"
Var TaroBotHostStopper

; Remember installation ownership BEFORE the upgrade page invokes the previous
; uninstaller. An interactive upgrade may not pass /UPDATE to that uninstaller.
; It must never be mistaken for a clean reinstall after its registry is removed.
Var TaroBotHadInstallation
Var TaroBotFreshPrepared
Var TaroBotClearSettings
Var TaroBotBackupRequested
; Uninstall-key value: this uninstaller already settled notifications ("1" for
; cleared, "none" for ERROR_NOT_FOUND / nothing registered) and then began
; removing the program. A later attempt cannot run the program to clear them.
; Removed with the key; any install or repair removes it as well.
!define TAROBOTNOTICESCLEARED "TaroBirdNoticesCleared"
Var TaroBotNoticesCleared
!define MUI_CUSTOMFUNCTION_GUIINIT TaroBotRememberInstallation
Function TaroBotRememberInstallation
  ReadRegStr $TaroBotHadInstallation HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\TaroBot" "UninstallString"
  ${If} $TaroBotHadInstallation == ""
    ReadRegStr $TaroBotHadInstallation HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\TaroBot" "UninstallString"
  ${EndIf}
FunctionEnd

!include "installer-diagnostics.nsh"

!macro BirdBackup HELPER PHASE PREFIX
  bird_backup_retry:
  StrCpy $BirdBackupState "$(birdNotStarted)"
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${DISPLAYNAME}"
  DetailPrint "$BirdOperation — ${PHASE}"
  ClearErrors
  SetDetailsPrint none
  ExecWait '"${HELPER}" --prepare-fresh-install-v2' $R0
  SetDetailsPrint lastused
  ${If} ${Errors}
    !insertmacro BirdProblem "${PHASE}" "$(birdLaunch)" "$(birdRepair)" "BACKUP-LAUNCH" bird_backup_retry
  ${EndIf}
  ${If} $R0 = 0
    StrCpy $BirdBackupState "$(birdCompleted)"
  ${ElseIf} $R0 = 10
    StrCpy $BirdBackupState "$(birdNoData)"
  ${ElseIf} $R0 = 60
    StrCpy $BirdBackupState "$(birdNotFinal)"
    !insertmacro BirdProblem "${PHASE}" "$(birdFinalKey)" "$(birdPreserve)" "B60" ""
  ${Else}
    StrCpy $BirdCode $R0
    ${If} $R0 >= 240
    ${AndIf} $R0 <= 258
      IntOp $BirdCode $R0 - 200
      StrCpy $BirdBackupState "$(birdPartial)"
    ${ElseIf} $R0 >= 140
    ${AndIf} $R0 <= 158
      IntOp $BirdCode $R0 - 100
      StrCpy $BirdBackupState "$(birdRolledBack)"
    ${Else}
      StrCpy $BirdBackupState "$(birdNotStarted)"
    ${EndIf}
    Call ${PREFIX}BirdDescribeReason
    ${If} $BirdNext == ""
      StrCpy $BirdBackupState "$(birdUnknownState)"
      !insertmacro BirdProblem "${PHASE}" "$(birdUnknown)" "$(birdPreserve)" "B-UNKNOWN" ""
    ${ElseIf} $R0 >= 240
      !insertmacro BirdProblem "${PHASE}" "$BirdReason" "$(birdPreserve)" "B$R0" ""
    ${Else}
      !insertmacro BirdProblem "${PHASE}" "$BirdReason" "$BirdNext" "B$R0" bird_backup_retry
    ${EndIf}
  ${EndIf}
  DetailPrint "$BirdOperation — $BirdBackupState"
!macroend

!macro TaroBotStageRecovery
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=tarobot-recovery.exe "${TB_HELPER}"
  SetOutPath "$INSTDIR"
!macroend

; Tauri CLI 2.12.1 invokes POSTINSTALL after its owned Start Menu shortcuts.
; Reuse those links, including upgrade locations; never create another shortcut.
!macro TaroBotRegisterNotificationShortcut LINK
  !define _TB_REG_ID ${__COUNTER__}
  !insertmacro IsShortcutTarget "${LINK}" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $R0
  ${If} $R0 = 1
    bird_reg_notice_retry_${_TB_REG_ID}:
    DetailPrint "$BirdOperation — $(birdNoticeRegStage)"
    ClearErrors
    SetDetailsPrint none
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --register-notification-shortcut "${LINK}"' $R0
    SetDetailsPrint lastused
    ${If} ${Errors}
    ${OrIf} $R0 <> 0
      !insertmacro BirdProblem "$(birdNoticeRegStage)" "$(birdNoticeRegFailed)" "$(birdNoticeRegStep)" "NOTICE-REGISTER" bird_reg_notice_retry_${_TB_REG_ID}
    ${EndIf}
    StrCpy $R1 1
  ${EndIf}
  !undef _TB_REG_ID
!macroend

!macro TaroBotStopLocalHost INSTALLER
  !define _TB_STOP_ID ${__COUNTER__}
  bird_stop_retry_${_TB_STOP_ID}:
  ; Close this installation's running App via Restart Manager BEFORE stopping
  ; the local Host or moving data, so a background tray/app process cannot hold
  ; files open or respawn the Host. Never kill processes by name.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${DISPLAYNAME}"
  ; Use only the stopper for this installation. Old Tauri installations use
  ; their main executable. Companion installations have no runtime. An
  ; Electron program refuses --stop-desktop-host (exit 64), so an Electron
  ; layout (resources\app.asar, resources\host) never uses it, even with a
  ; Tauri host\ folder left over from the upgrade.
  StrCpy $TaroBotHostStopper ""
  ${If} ${FileExists} "$INSTDIR\${TAROBOTHELPER}"
    StrCpy $TaroBotHostStopper "$INSTDIR\${TAROBOTHELPER}"
  ${ElseIf} ${FileExists} "$INSTDIR\host\node.exe"
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
  ${AndIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
  ${AndIfNot} ${FileExists} "$INSTDIR\resources\host\node.exe"
    StrCpy $TaroBotHostStopper "$INSTDIR\${MAINBINARYNAME}.exe"
  ${EndIf}
  ; A Host runtime whose stopper is missing (removed or quarantined) may still
  ; be running, so it is never treated as stopped. The installer confirms with
  ; its own recovery helper below; the uninstaller has none and asks for repair.
  ; Without a runtime there is no Host of this installation to stop.
  StrCpy $R0 0
  ${If} $TaroBotHostStopper == ""
  ${AndIf} ${FileExists} "$INSTDIR\resources\host\node.exe"
    StrCpy $R0 1
  ${ElseIf} $TaroBotHostStopper == ""
  ${AndIf} ${FileExists} "$INSTDIR\host\node.exe"
    StrCpy $R0 1
  ${EndIf}
  ${If} $R0 = 1
    DetailPrint "$BirdOperation — $(birdHostStage)"
    !if "${INSTALLER}" != "1"
      !insertmacro BirdProblem "$(birdHostStage)" "$(birdNoStopper)" "$(birdRepairThenUninstall)" "HOST-NO-STOPPER" ""
    !endif
  ${EndIf}
  ${If} $TaroBotHostStopper != ""
  ${OrIf} $R0 = 1
    ${If} $TaroBotHostStopper != ""
      DetailPrint "$BirdOperation — $(birdHostStage)"
      ClearErrors
      SetDetailsPrint none
      ExecWait '"$TaroBotHostStopper" --stop-desktop-host' $R0
      SetDetailsPrint lastused
      ${If} ${Errors}
        ClearErrors
        StrCpy $R0 1
      ${EndIf}
    ${EndIf}
    !if "${INSTALLER}" == "1"
      ; Preserve the read-only fallback for old/broken stoppers, including
      ; a launch failure or timeout. Never override explicit ownership refusals.
      ${If} $R0 != 0
        ${If} $R0 < 40
        ${OrIf} $R0 > 58
        ${OrIf} $R0 = 55
        ${OrIf} $R0 = 56
          Push $R1
          StrCpy $R1 $R0
          !insertmacro TaroBotStageRecovery
          ClearErrors
          SetDetailsPrint none
          ExecWait '"$PLUGINSDIR\tarobot-recovery.exe" --confirm-host-stopped-v2' $R0
          SetDetailsPrint lastused
          ${If} ${Errors}
            StrCpy $R0 $R1
          ${EndIf}
          Delete "$PLUGINSDIR\tarobot-recovery.exe"
          Pop $R1
        ${EndIf}
      ${EndIf}
    !endif
    ${If} $R0 != 0
      StrCpy $BirdCode $R0
      !if "${INSTALLER}" == "1"
        Call BirdDescribeReason
      !else
        Call un.BirdDescribeReason
      !endif
      ${If} $BirdCode = 40
        StrCpy $BirdNext "$(birdCheckService)"
      ${EndIf}
      ${If} $BirdNext == ""
        !insertmacro BirdProblem "$(birdHostStage)" "$(birdStop)" "$(birdCloseHost)" "HOST-UNCONFIRMED" bird_stop_retry_${_TB_STOP_ID}
      ${Else}
        !insertmacro BirdProblem "$(birdHostStage)" "$BirdReason" "$BirdNext" "H$BirdCode" bird_stop_retry_${_TB_STOP_ID}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  !undef _TB_STOP_ID
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $BirdOperation "$(birdInstall)"
  StrCpy $BirdBackupState "$(birdNotRequested)"
  StrCpy $BirdNoticeState ""
  StrCpy $TaroBotFreshPrepared 0
  ; Silent/passive installs and every upgrade keep state. Only an interactive
  ; reinstall with residual data offers a fresh start, and only after consent.
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
  ${AndIf} $TaroBotHadInstallation == ""
    ${If} ${FileExists} "$APPDATA\com.tarobot.client"
    ${OrIf} ${FileExists} "$LOCALAPPDATA\com.tarobot.client"
    ${OrIf} ${FileExists} "$APPDATA\com.tarocub.client"
    ${OrIf} ${FileExists} "$LOCALAPPDATA\com.tarocub.client"
      MessageBox MB_ICONQUESTION|MB_YESNOCANCEL|MB_DEFBUTTON2 "$(birdInstallConsent)" /SD IDCANCEL IDYES tarobot_fresh_install IDNO tarobot_keep_data
      Abort
      tarobot_fresh_install:
      StrCpy $BirdBackupState "$(birdNotStarted)"
      !insertmacro TaroBotStopLocalHost 1
      !insertmacro TaroBotStageRecovery
      !insertmacro BirdBackup "$PLUGINSDIR\tarobot-recovery.exe" "$(birdInstallBackup)" ""
      StrCpy $TaroBotFreshPrepared 1
      Delete "$PLUGINSDIR\tarobot-recovery.exe"
      tarobot_keep_data:
    ${EndIf}
  ${EndIf}
  ${If} $TaroBotFreshPrepared <> 1
    !insertmacro TaroBotStopLocalHost 1
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $R0
  Push $R1
  StrCpy $R1 0
  !insertmacro TaroBotRegisterNotificationShortcut "$SMPROGRAMS\$AppStartMenuFolder\${DISPLAYNAME}.lnk"
  ${If} $R1 = 0
    !insertmacro TaroBotRegisterNotificationShortcut "$SMPROGRAMS\${DISPLAYNAME}.lnk"
  ${EndIf}
  ${If} $R1 = 0
    !insertmacro TaroBotRegisterNotificationShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  ${EndIf}
  ${If} $R1 = 0
    !insertmacro TaroBotRegisterNotificationShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  ${EndIf}
  ${If} $R1 = 0
    ; /NS or an upgrade with a deleted shortcut: do not report notification-ready.
    Delete "$INSTDIR\tarocub-notification-shortcut.json"
    DetailPrint "No owned Start Menu shortcut; TaroBird desktop notifications are unavailable."
  ${EndIf}
  ; Tauri -> Electron: an update skips the old uninstaller, so the Tauri Host
  ; runtime in host\ would stay forever. The helper takes no path: it removes
  ; exactly host\ beside itself, only an identified bundled runtime without
  ; reparse points, after resources\host is written and the Host is stopped.
  ; A refusal keeps the folder and never fails the installation.
  ${If} ${FileExists} "$INSTDIR\host\*.*"
    ClearErrors
    ExecWait '"$INSTDIR\${TAROBOTHELPER}" --remove-legacy-host-runtime' $R0
    ${If} ${Errors}
    ${OrIf} $R0 <> 0
      DetailPrint "TaroBird kept the previous host folder (code $R0)."
    ${EndIf}
  ${EndIf}
  Pop $R1
  Pop $R0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$INSTDIR\tarocub-notification-shortcut.json"
  RMDir "$INSTDIR"
  ${If} $TaroBotClearSettings = 1
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $BirdOperation "$(birdUninstall)"
  StrCpy $BirdBackupState "$(birdNotRequested)"
  StrCpy $BirdNoticeState ""
  StrCpy $TaroBotClearSettings 0
  StrCpy $TaroBotBackupRequested 0
  StrCpy $TaroBotNoticesCleared ""
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
  ${AndIf} $DeleteAppDataCheckboxState = 1
    StrCpy $BirdBackupState "$(birdNotStarted)"
  ${EndIf}
  !insertmacro TaroBotStopLocalHost 0
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
  ${AndIf} $DeleteAppDataCheckboxState = 1
    MessageBox MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON2 "$(birdUninstallConsent)" /SD IDNO IDYES tarobot_uninstall_fresh
    Abort
    tarobot_uninstall_fresh:
    StrCpy $TaroBotBackupRequested 1
  ${EndIf}
  ; Updates retain history. An old install must not clear a newer owner's notices.
  ${If} $UpdateMode <> 1
    Push $R0
    bird_notice_retry:
    StrCpy $BirdNoticeState ""
    StrCpy $TaroBotNoticesCleared ""
    ClearErrors
    ReadRegStr $R0 SHCTX "Software\Classes\tarocub\shell\open\command" ""
    ClearErrors
    ${If} $R0 == '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
    ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${DISPLAYNAME}"
      DetailPrint "$BirdOperation — $(birdNoticeStage)"
      ClearErrors
      SetDetailsPrint none
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --clear-notification-history' $R0
      SetDetailsPrint lastused
      ${If} ${Errors}
        ClearErrors
        StrCpy $BirdReason "$(birdNoticeLaunch)"
        StrCpy $BirdCode "NOTICE-CLEAR-LAUNCH"
      ${ElseIf} $R0 = 0
        StrCpy $BirdNoticeState "$(birdNoticeCleared)"
        StrCpy $TaroBotNoticesCleared "1"
        DetailPrint "$BirdOperation — $(birdNoticeStage) — $BirdNoticeState"
        Goto bird_notice_done
      ${ElseIf} $R0 = 10
        StrCpy $BirdNoticeState "$(birdNoticeNone)"
        StrCpy $TaroBotNoticesCleared "none"
        DetailPrint "$BirdOperation — $(birdNoticeStage) — $BirdNoticeState"
        Goto bird_notice_done
      ${ElseIf} $R0 = 1
        StrCpy $BirdReason "$(birdNotice)"
        StrCpy $BirdCode "NOTICE-CLEAR-1"
      ${ElseIf} $R0 = 2
        StrCpy $BirdReason "$(birdNoticeUnavailable)"
        StrCpy $BirdCode "NOTICE-CLEAR-2"
      ${Else}
        StrCpy $BirdReason "$(birdNotice)"
        StrCpy $BirdCode "NOTICE-CLEAR-OTHER"
      ${EndIf}
      !insertmacro BirdNoticeProblem "$(birdNoticeStage)" "$BirdReason" "$(birdNoticeStep)" "$BirdCode" bird_notice_retry bird_notice_skipped
    ${ElseIf} $R0 == '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\"'
      ; The program is gone, so it cannot clear notifications. Only an earlier
      ; attempt of this uninstaller deletes it, after settling notifications and
      ; recording the outcome ("1" cleared, "none" nothing registered) in
      ; Section Uninstall. Legacy uninstallers wrote "1". If not recorded, allow
      ; continuing while accurately reporting that notifications were not cleared (#345).
      ClearErrors
      ReadRegStr $R0 SHCTX "${UNINSTKEY}" "${TAROBOTNOTICESCLEARED}"
      ClearErrors
      ${If} $R0 == "1"
        StrCpy $BirdNoticeState "$(birdNoticeClearedEarlier)"
        StrCpy $TaroBotNoticesCleared "1"
        DetailPrint "$BirdOperation — $(birdNoticeStage) — $BirdNoticeState"
      ${ElseIf} $R0 == "none"
        StrCpy $BirdNoticeState "$(birdNoticeNoneEarlier)"
        StrCpy $TaroBotNoticesCleared "none"
        DetailPrint "$BirdOperation — $(birdNoticeStage) — $BirdNoticeState"
      ${Else}
        !insertmacro BirdNoticeProblem "$(birdNoticeStage)" "$(birdNoticeMissing)" "$(birdNoticeMissingStep)" "NOTICE-MISSING" "" bird_notice_skipped
      ${EndIf}
      Goto bird_notice_done
    ${EndIf}
    Goto bird_notice_done
    bird_notice_skipped:
    ClearErrors
    StrCpy $TaroBotNoticesCleared ""
    bird_notice_done:
    ClearErrors
    Pop $R0
  ${EndIf}
  ; Back up only after notification cleanup has settled. A later backup refusal
  ; accurately reports whether notifications were cleared or not, while leaving
  ; program files intact.
  ${If} $TaroBotBackupRequested = 1
    !insertmacro BirdBackup "$INSTDIR\${TAROBOTHELPER}" "$(birdUninstallBackup)" "un."
    ; Clear installer settings only after the backup returned a known success.
    StrCpy $DeleteAppDataCheckboxState 0
    StrCpy $TaroBotClearSettings 1
  ${EndIf}
!macroend
