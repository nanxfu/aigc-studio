; AIGC Studio custom darkroom installer / uninstaller UI hooks for electron-builder NSIS.
; Silent installs (/S, /D=..., auto-updater --updated) bypass the custom window completely
; and continue through electron-builder's standard installation & differential update pipeline.

!include "LogicLib.nsh"
!addplugindir /x86-unicode "${PROJECT_DIR}\.tmp\nsis-ui"

!ifndef BUILD_UNINSTALLER
  Var AigcUseCustomUi
  Var AigcCreateDesktop
  Var AigcCreateStartMenu
  Var AigcTempDir

  !macro customHeader
    ShowInstDetails nevershow
    AutoCloseWindow true
    !ifdef LANG_SIMPCHINESE
      SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI" 9
    !endif
  !macroend

  !define MUI_CUSTOMFUNCTION_GUIINIT AigcGuiInit
  Function AigcGuiInit
    ${If} $AigcUseCustomUi == "1"
      System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i -32000, i -32000, i 0, i 0, i 0x0015)'
      ShowWindow $HWNDPARENT 0
    ${EndIf}
  FunctionEnd

  !macro customInit
    StrCpy $AigcUseCustomUi "0"
    StrCpy $AigcCreateDesktop "1"
    StrCpy $AigcCreateStartMenu "1"
    ${IfNot} ${Silent}
      ${IfNot} ${isUpdated}
        ${IfNot} ${UAC_IsInnerInstance}
          StrCpy $AigcUseCustomUi "1"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customInstallMode
    ; Skip the native per-user / per-machine radio page in interactive custom UI flow.
    ; Keep per-machine when upgrading an existing per-machine installation.
    ${If} $AigcUseCustomUi == "1"
      ${If} $hasPerMachineInstallation == "1"
        StrCpy $isForceMachineInstall "1"
      ${Else}
        StrCpy $isForceCurrentInstall "1"
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customWelcomePage
    Page custom AigcCustomWelcome
  !macroend

  Function AigcCustomWelcome
    ${If} $AigcUseCustomUi != "1"
      Abort
    ${EndIf}

    InitPluginsDir
    File "/oname=$PLUGINSDIR\aigc-icon.png" "${BUILD_RESOURCES_DIR}\icon.png"

    ; Hide the classic NSIS host frame while our frameless darkroom window handles input.
    ShowWindow $HWNDPARENT 0

    ; Push args in reverse pop order: startMenuDefault, desktopDefault, appFolder, appName, defaultDir, iconPath
    Push "1"
    Push "1"
    Push "${APP_FILENAME}"
    Push "${PRODUCT_NAME}"
    Push "$INSTDIR"
    Push "$PLUGINSDIR\aigc-icon.png"
    AigcSetupUI::ShowInstall
    Pop $0
    Pop $AigcTempDir
    Pop $AigcCreateDesktop
    Pop $AigcCreateStartMenu

    ${If} $0 != "install"
      AigcSetupUI::Close
      Quit
    ${EndIf}

    ${If} $AigcTempDir != ""
      StrCpy $INSTDIR "$AigcTempDir"
    ${EndIf}
  FunctionEnd

  !macro customInstall
    ${If} $AigcUseCustomUi == "1"
      ${If} $AigcCreateDesktop == "0"
        WinShell::UninstShortcut "$newDesktopLink"
        Delete "$newDesktopLink"
      ${EndIf}
      ${If} $AigcCreateStartMenu == "0"
        WinShell::UninstShortcut "$newStartMenuLink"
        Delete "$newStartMenuLink"
        !ifdef MENU_FILENAME
          RMDir "$SMPROGRAMS\${MENU_FILENAME}"
        !endif
      ${EndIf}
      ${If} $AigcCreateDesktop == "0"
      ${OrIf} $AigcCreateStartMenu == "0"
        System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
      ${EndIf}
    ${EndIf}
  !macroend

  ; Hook MUI_PAGE_INSTFILES right before it runs to attach our darkroom progress bar
  ; and keep the classic Win32 progress window hidden.
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW AigcInstFilesShow
  Function AigcInstFilesShow
    ${If} $AigcUseCustomUi == "1"
      SetAutoClose true
      ShowWindow $HWNDPARENT 0
      FindWindow $0 "#32770" "" $HWNDPARENT
      GetDlgItem $1 $0 1004
      Push "$1"
      Push "$HWNDPARENT"
      AigcSetupUI::AttachProgress
    ${EndIf}
  FunctionEnd

  !macro customFinishPage
    Function AigcCustomFinish
      ${If} $AigcUseCustomUi != "1"
        Abort
      ${EndIf}
      AigcSetupUI::ShowDone
      Pop $0
      ${If} $0 == "launch"
        ${StdUtils.ExecShellAsUser} $1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" ""
      ${EndIf}
      Quit
    FunctionEnd
    Page custom AigcCustomFinish
  !macroend

!else
  ; ---------------- Uninstaller ----------------
  Var AigcUnUseCustomUi

  !macro customHeader
    ShowUninstDetails nevershow
    AutoCloseWindow true
    !ifdef LANG_SIMPCHINESE
      SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI" 9
    !endif
  !macroend

  !define MUI_CUSTOMFUNCTION_UNGUIINIT un.AigcUnGuiInit
  Function un.AigcUnGuiInit
    ${If} $AigcUnUseCustomUi == "1"
      System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i -32000, i -32000, i 0, i 0, i 0x0015)'
      ShowWindow $HWNDPARENT 0
    ${EndIf}
  FunctionEnd

  !macro customUnInit
    StrCpy $AigcUnUseCustomUi "0"
    ${IfNot} ${Silent}
      ${IfNot} ${isUpdated}
        StrCpy $AigcUnUseCustomUi "1"
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customUnWelcomePage
    UninstPage custom un.AigcCustomWelcome
  !macroend

  Function un.AigcCustomWelcome
    ${If} $AigcUnUseCustomUi != "1"
      Abort
    ${EndIf}

    InitPluginsDir
    File "/oname=$PLUGINSDIR\aigc-icon.png" "${BUILD_RESOURCES_DIR}\icon.png"

    ShowWindow $HWNDPARENT 0

    Push "${PRODUCT_NAME}"
    Push "$PLUGINSDIR\aigc-icon.png"
    AigcSetupUI::ShowUninstall
    Pop $0

    ${If} $0 != "uninstall"
      AigcSetupUI::Close
      Quit
    ${EndIf}
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.AigcUnInstFilesShow
  Function un.AigcUnInstFilesShow
    ${If} $AigcUnUseCustomUi == "1"
      SetAutoClose true
      ShowWindow $HWNDPARENT 0
      FindWindow $0 "#32770" "" $HWNDPARENT
      GetDlgItem $1 $0 1004
      Push "$1"
      Push "$HWNDPARENT"
      AigcSetupUI::AttachProgress
    ${EndIf}
  FunctionEnd

  !macro customUninstallPage
    !define MUI_PAGE_CUSTOMFUNCTION_PRE un.AigcUnFinishPre
  !macroend

  Function un.AigcUnFinishPre
    ${If} $AigcUnUseCustomUi == "1"
      AigcSetupUI::ShowUninstallDone
      Pop $0
      Quit
    ${EndIf}
  FunctionEnd

!endif
