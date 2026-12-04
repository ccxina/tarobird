; Only localized constants and allowlisted reason codes enter these dialogs.
; The standard Windows MessageBox copies its caption and text with Ctrl+C.
Var BirdOperation
Var BirdBackupState
Var BirdNoticeState
Var BirdCode
Var BirdReason
Var BirdNext
Var BirdMessage
!include "installer-notes.nsh"

!macro BirdProblem PHASE REASON ACTION CODE RETRY
  StrCpy $BirdNotePhase "${PHASE}"
  StrCpy $BirdNoteCode "${CODE}"
  !insertmacro BirdNoteCall
  StrCpy $BirdMessage "$BirdOperation — ${PHASE}$\r$\n${REASON}$\r$\n$BirdBackupState$\r$\n$BirdNoticeState$\r$\n$\r$\n${ACTION}$\r$\n$\r$\nTaroBird ${VERSION} · TB-${CODE} · $(birdCopy)"
  ${If} $BirdNoteKept = 1
    StrCpy $BirdMessage "$BirdMessage$\r$\n$(birdNoteKept)"
  ${EndIf}
  ; The Details list shows each DetailPrint as one row and ignores line breaks,
  ; and a /P run shows no dialog. Print the dialog's lines one row each, minus
  ; the Ctrl+C hint, which only applies to the dialog.
  DetailPrint "$BirdOperation — ${PHASE}"
  DetailPrint "${REASON}"
  ${If} $BirdBackupState != ""
    DetailPrint "$BirdBackupState"
  ${EndIf}
  ${If} $BirdNoticeState != ""
    DetailPrint "$BirdNoticeState"
  ${EndIf}
  ${If} "${ACTION}" != ""
    DetailPrint "${ACTION}"
  ${EndIf}
  DetailPrint "TaroBird ${VERSION} · TB-${CODE}"
  ${If} $BirdNoteKept = 1
    DetailPrint "$(birdNoteKept)"
  ${EndIf}
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode != 1
    !if "${RETRY}" == ""
      MessageBox MB_ICONSTOP|MB_OK "$BirdMessage" /SD IDOK
    !else
      MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL|MB_DEFBUTTON2 "$BirdMessage" /SD IDCANCEL IDRETRY ${RETRY}
    !endif
  ${EndIf}
  Abort "$BirdOperation — ${PHASE} (TB-${CODE})"
!macroend

; Recoverable diagnostic for non-fatal Windows notification history cleanup (#345).
; Genuine Host shutdown, App close, backup and file-removal failures continue to
; use BirdProblem and always abort. Here, interactive users can retry, continue
; uninstalling without clearing notifications, or stop; /S and /P continue while
; recording the TB code and un-cleared notification state in Details and notes.
!macro BirdNoticeProblem PHASE REASON ACTION CODE RETRY CONTINUE
  !define _TB_NOTICE_ID ${__COUNTER__}
  StrCpy $BirdNotePhase "${PHASE}"
  StrCpy $BirdNoteCode "${CODE}"
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode != 1
    StrCpy $BirdNoticeState "$(birdNoticeNotCleared)"
  ${Else}
    StrCpy $BirdNoticeState "$(birdNoticeSkipped)"
  ${EndIf}
  !insertmacro BirdNoteCall
  StrCpy $BirdMessage "$BirdOperation — ${PHASE}$\r$\n${REASON}$\r$\n$BirdBackupState$\r$\n$BirdNoticeState$\r$\n$\r$\n${ACTION}$\r$\n$\r$\nTaroBird ${VERSION} · TB-${CODE} · $(birdCopy)"
  ${If} $BirdNoteKept = 1
    StrCpy $BirdMessage "$BirdMessage$\r$\n$(birdNoteKept)"
  ${EndIf}
  DetailPrint "$BirdOperation — ${PHASE}"
  DetailPrint "${REASON}"
  ${If} $BirdBackupState != ""
    DetailPrint "$BirdBackupState"
  ${EndIf}
  ${If} $BirdNoticeState != ""
    DetailPrint "$BirdNoticeState"
  ${EndIf}
  ${If} "${ACTION}" != ""
    DetailPrint "${ACTION}"
  ${EndIf}
  DetailPrint "TaroBird ${VERSION} · TB-${CODE}"
  ${If} $BirdNoteKept = 1
    DetailPrint "$(birdNoteKept)"
  ${EndIf}
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode != 1
    !if "${RETRY}" == ""
      MessageBox MB_ICONEXCLAMATION|MB_YESNO|MB_DEFBUTTON2 "$BirdMessage" /SD IDYES IDYES bird_notice_cont_${_TB_NOTICE_ID}
      Abort "$BirdOperation — ${PHASE} (TB-${CODE})"
    !else
      MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE|MB_DEFBUTTON2 "$BirdMessage" /SD IDIGNORE IDRETRY ${RETRY} IDIGNORE bird_notice_cont_${_TB_NOTICE_ID}
      Abort "$BirdOperation — ${PHASE} (TB-${CODE})"
    !endif
    bird_notice_cont_${_TB_NOTICE_ID}:
    StrCpy $BirdNoticeState "$(birdNoticeSkipped)"
    !insertmacro BirdNoteCall
    DetailPrint "$BirdOperation — ${PHASE} — $BirdNoticeState"
  ${EndIf}
  Goto ${CONTINUE}
  !undef _TB_NOTICE_ID
!macroend

; Only fixed files in this version's install manifest use this macro. NSIS
; Delete succeeds for an already-absent file, so a partial uninstall can retry.
; Never postpone deletion to reboot and remove the recovery entry prematurely.
!macro BirdDeleteOwnedFile FILE
  !define _TB_FILE_ID ${__COUNTER__}
  bird_file_retry_${_TB_FILE_ID}:
  ClearErrors
  SetDetailsPrint none
  Delete "${FILE}"
  SetDetailsPrint lastused
  ${If} ${Errors}
    !insertmacro BirdProblem "$(birdFilesStage)" "$(birdFilesFailed)" "$(birdFilesStep)" "FILES-REMOVE" bird_file_retry_${_TB_FILE_ID}
  ${EndIf}
  !undef _TB_FILE_ID
!macroend

; Installer and uninstaller are separate NSIS programs. Both decode the same
; finite Rust Reason values. Unknown values never authorize a backup retry.
!macro BirdReasonFunction PREFIX
Function ${PREFIX}BirdDescribeReason
  ${Select} $BirdCode
    ${Case} 40
      StrCpy $BirdReason "$(birdService)"
      StrCpy $BirdNext "$(birdServiceStep)"
    ${Case} 41
      StrCpy $BirdReason "$(birdRunning)"
      StrCpy $BirdNext "$(birdCloseHost)"
    ${Case} 42
      StrCpy $BirdReason "$(birdOwner)"
      StrCpy $BirdNext "$(birdOwnerStep)"
    ${Case} 43
      StrCpy $BirdReason "$(birdProcess)"
      StrCpy $BirdNext "$(birdCloseHost)"
    ${Case} 44
      StrCpy $BirdReason "$(birdDenied)"
      StrCpy $BirdNext "$(birdPermissions)"
    ${Case} 45
      StrCpy $BirdReason "$(birdUnreadable)"
      StrCpy $BirdNext "$(birdPermissions)"
    ${Case} 46
      StrCpy $BirdReason "$(birdRedirect)"
      StrCpy $BirdNext "$(birdLayoutStep)"
    ${Case} 47
      StrCpy $BirdReason "$(birdUnavailable)"
      StrCpy $BirdNext "$(birdPermissions)"
    ${Case} 48
      StrCpy $BirdReason "$(birdInvalid)"
      StrCpy $BirdNext "$(birdRepair)"
    ${Case} 49
      StrCpy $BirdReason "$(birdExists)"
      StrCpy $BirdNext "$(birdKeepBackup)"
    ${Case} 50
      StrCpy $BirdReason "$(birdCreate)"
      StrCpy $BirdNext "$(birdCreateStep)"
    ${Case} 51
      StrCpy $BirdReason "$(birdCreateDenied)"
      StrCpy $BirdNext "$(birdCreateStep)"
    ${Case} 52
      StrCpy $BirdReason "$(birdMove)"
      StrCpy $BirdNext "$(birdMoveStep)"
    ${Case} 53
      StrCpy $BirdReason "$(birdMoveDenied)"
      StrCpy $BirdNext "$(birdMoveStep)"
    ${Case} 54
      StrCpy $BirdReason "$(birdConflict)"
      StrCpy $BirdNext "$(birdOwnerStep)"
    ${Case} 55
      StrCpy $BirdReason "$(birdStop)"
      StrCpy $BirdNext "$(birdCloseHost)"
    ${Case} 56
      StrCpy $BirdReason "$(birdTimeout)"
      StrCpy $BirdNext "$(birdCloseHost)"
    ${Case} 57
      StrCpy $BirdReason "$(birdUpdate)"
      StrCpy $BirdNext "$(birdWaitUpdate)"
    ${Case} 58
      StrCpy $BirdReason "$(birdStorage)"
      StrCpy $BirdNext "$(birdLayoutStep)"
    ${CaseElse}
      StrCpy $BirdReason "$(birdUnknown)"
      StrCpy $BirdNext ""
  ${EndSelect}
FunctionEnd
!macroend
!insertmacro BirdReasonFunction ""
!insertmacro BirdReasonFunction "un."
