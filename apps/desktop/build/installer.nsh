; Clarvy Windows NSIS custom installer hooks
; Registers per-user openclaude:// URL Protocol handler in HKCU so OAuth PKCE
; and Local Agent Host enrollment deep links work without UAC elevation.

; electron-builder's default update check can force-kill the running client.
; Wait for the app and its helpers to finish naturally; fail closed on timeout.
!macro customCheckAppRunning
  Push $R0
  !ifndef BUILD_UNINSTALLER
    ${If} ${isUpdated}
    ${AndIf} ${Silent}
      ReadEnvStr $R0 "CLARVY_UPDATE_DIR"
      ${If} $R0 != "$INSTDIR"
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  !endif
  nsExec::Exec /TIMEOUT=65000 `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$ErrorActionPreference='Stop'; $$until=[DateTime]::UtcNow.AddSeconds(60); while([Diagnostics.Process]::GetProcessesByName('Clarvy').Length -gt 0) { if([DateTime]::UtcNow -gt $$until){ exit 2 }; Start-Sleep -Milliseconds 250 }; exit 0"`
  Pop $R0
  ${If} $R0 != "0"
    MessageBox MB_OK|MB_ICONSTOP "请先完全退出从简，再重试安装或卸载。" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  Pop $R0
!macroend

!macro customInstall
  WriteRegStr HKCU "Software\Classes\openclaude" "" "从简桌面版"
  WriteRegStr HKCU "Software\Classes\openclaude" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\openclaude\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\openclaude\shell" "" "open"
  WriteRegStr HKCU "Software\Classes\openclaude\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\openclaude"
!macroend
