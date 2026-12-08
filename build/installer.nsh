!include "LogicLib.nsh"
!include "nsDialogs.nsh"

!ifndef BUILD_UNINSTALLER
  Var DesktopShortcutCheckbox
  Var DesktopShortcutState
  Var DesktopShortcutPageShown
!endif

# 启用 HiDPI 感知与现代清晰系统字体（同时作用于安装程序与卸载程序）：
# - ManifestDPIAware true：提供旧版 Windows 下的系统级 DPI 感知回退；
# - ManifestDPIAwareness "PerMonitorV2,System"：Win10 1703+ / Win11 原生 Per-Monitor V2 缩放，
#   界面文字、控件、标题栏与多分辨率图标在 125%/150%/200% 及跨屏拖拽时均保持清晰；
# - ManifestSupportedOS all：声明现代 Windows 兼容性，避免系统兼容性虚拟化；
# - SetFont：替换 NSIS 默认的 宋体 / MS Shell Dlg，避免高分屏字体发虚与锯齿。
!macro customHeader
  ManifestDPIAware true
  ManifestDPIAwareness "PerMonitorV2,System"
  ManifestSupportedOS all

  SetFont "Segoe UI" 9
  !ifdef LANG_SIMPCHINESE
    SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI" 9
  !endif
  !ifdef LANG_TRADCHINESE
    SetFont /LANG=${LANG_TRADCHINESE} "Microsoft JhengHei UI" 9
  !endif
  !ifdef LANG_JAPANESE
    SetFont /LANG=${LANG_JAPANESE} "Yu Gothic UI" 9
  !endif
  !ifdef LANG_KOREAN
    SetFont /LANG=${LANG_KOREAN} "Malgun Gothic" 9
  !endif
!macroend

# 安装 / 卸载前检测正在运行的 Dreamisle 实例，存在则先完整结束再继续（覆盖默认实现）：
# - 不依赖 PowerShell，也不局限于当前 $INSTDIR（更换安装目录或旧版路径运行同样能检出）；
# - Dreamisle 关窗默认最小化到托盘，且 electron-builder 默认模板在 perMachine 模式下未传 /F，
#   这里直接用 taskkill /F /T 结束整棵进程树（含 Chromium 渲染/GPU 子进程与插件 utilityProcess），
#   并轮询确认全部退出及文件句柄释放，避免覆盖安装或卸载时被占用报错。
!macro customCheckAppRunning
  !define _CHECK_APP_UID ${__LINE__}

  Push $0
  Push $1
  Push $2
  Push $8

  ; 防御性判断：若安装/卸载程序自身被改名为目标主程序同名，则跳过避免误杀或死循环
  ${If} "$EXEFILE" != "${APP_EXECUTABLE_FILENAME}"
    System::Call 'kernel32::GetCurrentProcessId() i.r8'

    ; 优先用 nsProcess 原生 Win32 快照检测；若返回非 0 且非 603（未找到），降级用 tasklist 复核
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
    ${If} $0 != 0
    ${AndIf} $0 != 603
      nsExec::Exec `"$SYSDIR\cmd.exe" /C ""$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FI "PID ne $8" /NH 2>NUL | "$SYSDIR\findstr.exe" /I /C:"${APP_EXECUTABLE_FILENAME}" >NUL"`
      Pop $0
    ${EndIf}

    ${If} $0 == 0
      ${IfNot} ${Silent}
        SetDetailsPrint textonly
        !ifdef LANG_SIMPCHINESE
          ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
            DetailPrint "检测到 ${PRODUCT_NAME} 正在运行，正在结束实例..."
          !ifdef LANG_TRADCHINESE
          ${ElseIf} $LANGUAGE == ${LANG_TRADCHINESE}
            DetailPrint "偵測到 ${PRODUCT_NAME} 正在執行，正在結束執行個體..."
          !endif
          ${Else}
            DetailPrint "$(appClosing)"
          ${EndIf}
        !else
          DetailPrint "$(appClosing)"
        !endif
      ${EndIf}

      check_app_running_retry_${_CHECK_APP_UID}:
      nsExec::Exec `"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $8"`
      Pop $1

      StrCpy $2 0
      check_app_running_wait_${_CHECK_APP_UID}:
        Sleep 300
        ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
        ${If} $0 != 0
        ${AndIf} $0 != 603
          nsExec::Exec `"$SYSDIR\cmd.exe" /C ""$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FI "PID ne $8" /NH 2>NUL | "$SYSDIR\findstr.exe" /I /C:"${APP_EXECUTABLE_FILENAME}" >NUL"`
          Pop $0
        ${EndIf}

        ${If} $0 != 0
          ; 所有实例均已退出，短暂缓冲等待内核释放 app.asar / koffi.node 文件句柄
          Sleep 300
          Goto check_app_running_done_${_CHECK_APP_UID}
        ${EndIf}

        IntOp $2 $2 + 1
        ; 仍有残留子进程时补发一次强杀，并兜底调用 nsProcess::KillProcess
        ${If} $2 == 5
        ${OrIf} $2 == 10
          nsExec::Exec `"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $8"`
          Pop $1
          ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $1
        ${EndIf}

        ${If} $2 < 15
          Goto check_app_running_wait_${_CHECK_APP_UID}
        ${EndIf}

      ; 多次尝试仍无法结束（例如被外部调试器或安全软件锁定），提示用户手动关闭后重试
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY check_app_running_retry_${_CHECK_APP_UID}
      ${nsProcess::Unload}
      ${IfNot} ${Silent}
        SetDetailsPrint none
      ${EndIf}
      Pop $8
      Pop $2
      Pop $1
      Pop $0
      SetErrorLevel 2
      Quit

      check_app_running_done_${_CHECK_APP_UID}:
      ${IfNot} ${Silent}
        !ifndef BUILD_UNINSTALLER
          DetailPrint "$(installing)"
        !else
          DetailPrint ""
        !endif
        SetDetailsPrint none
      ${EndIf}
    ${EndIf}

    ${nsProcess::Unload}
  ${EndIf}

  Pop $8
  Pop $2
  Pop $1
  Pop $0

  !undef _CHECK_APP_UID
!macroend

# 目录页之后的自定义页：是否创建桌面快捷方式。
# 默认不勾选：更新时不会自动创建；取消勾选也不删除已有图标。
!macro customPageAfterChangeDir
  Page custom DesktopShortcutPageCreate DesktopShortcutPageLeave

  Function DesktopShortcutPageCreate
    StrCpy $DesktopShortcutPageShown "1"

    !ifdef LANG_SIMPCHINESE
      ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
        !insertmacro MUI_HEADER_TEXT "桌面快捷方式" "选择是否在桌面创建 ${PRODUCT_NAME} 快捷方式。"
        StrCpy $1 "创建桌面快捷方式"
      !ifdef LANG_TRADCHINESE
      ${ElseIf} $LANGUAGE == ${LANG_TRADCHINESE}
        !insertmacro MUI_HEADER_TEXT "桌面捷徑" "選擇是否在桌面建立 ${PRODUCT_NAME} 捷徑。"
        StrCpy $1 "建立桌面捷徑"
      !endif
      ${Else}
        !insertmacro MUI_HEADER_TEXT "Desktop Shortcut" "Choose whether to create a ${PRODUCT_NAME} shortcut on the desktop."
        StrCpy $1 "Create desktop shortcut"
      ${EndIf}
    !else
      !insertmacro MUI_HEADER_TEXT "Desktop Shortcut" "Choose whether to create a ${PRODUCT_NAME} shortcut on the desktop."
      StrCpy $1 "Create desktop shortcut"
    !endif

    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}

    ${NSD_CreateCheckbox} 0 0 100% 14u "$1"
    Pop $DesktopShortcutCheckbox
    ${If} $DesktopShortcutState == ${BST_CHECKED}
      ${NSD_Check} $DesktopShortcutCheckbox
    ${EndIf}

    nsDialogs::Show
  FunctionEnd

  Function DesktopShortcutPageLeave
    ${NSD_GetState} $DesktopShortcutCheckbox $DesktopShortcutState
  FunctionEnd
!macroend

# 内置快捷方式创建已由 createDesktopShortcut: false 关闭，这里按用户选择执行。
# 静默安装/更新不会显示页面（PageShown=0），因此不会碰现有图标。
!macro customInstall
  ${If} $DesktopShortcutPageShown == "1"
  ${AndIf} $DesktopShortcutState == ${BST_CHECKED}
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
  ${EndIf}
!macroend

# 只在真正卸载时清理；更新时不碰图标。
!macro customUnInstall
  ${IfNot} ${isUpdated}
  ${AndIfNot} ${isKeepShortcuts}
    ClearErrors
    WinShell::UninstShortcut "$DESKTOP\${SHORTCUT_NAME}.lnk"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
    ClearErrors
  ${EndIf}
!macroend
