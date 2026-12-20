; Included by Tauri's installerHooks before the MUI pages are expanded.
; Only the interactive first install gets a WebView. Keep NSIS in charge of
; maintenance, silent installs, updates, WebView2 bootstrap and uninstall.
!define MUI_CUSTOMFUNCTION_GUIINIT KeylineGuide
!define KEYLINE_GUIDE_EXE "${__FILEDIR__}/keyline-setup.exe"

Function KeylineGuide
  IfSilent native
  ${GetParameters} $0
  StrCmp $0 "" 0 native
  ReadRegStr $0 SHCTX "Software\Microsoft\Windows\CurrentVersion\Uninstall\Keyline" "UninstallString"
  StrCmp $0 "" 0 native
  IfFileExists "$INSTDIR\keyline.exe" native
  Call FindWixInstall
  StrCmp $R6 "" 0 native

  InitPluginsDir
  ClearErrors
  File "/oname=$PLUGINSDIR\keyline-setup.exe" "${KEYLINE_GUIDE_EXE}"
  IfErrors native
  ; The guide performs the actual install through this same installer /S.
  ; A silent child does not run .onGUIInit. Never fall through on cancellation.
  ExecWait '"$PLUGINSDIR\keyline-setup.exe" "$EXEPATH" "$INSTDIR"' $0
  IfErrors native
  StrCmp $0 42 native
  SetErrorLevel $0
  Quit
  native:
  ClearErrors
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  ; Tauri's /NS skips both shortcuts. The checkbox controls only the desktop.
  ${If} ${Silent}
  ${AndIf} $NoShortcutMode = 1
    ReadEnvStr $0 KEYLINE_GUIDED_INSTALL
    ${If} $0 == 1
      StrCpy $NoShortcutMode 0
      Call CreateOrUpdateStartMenuShortcut
      StrCpy $NoShortcutMode 1
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend
