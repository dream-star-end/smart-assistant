; Clarvy Windows NSIS custom installer hooks
; Registers per-user openclaude:// URL Protocol handler in HKCU so OAuth PKCE
; and Local Agent Host enrollment deep links work without UAC elevation.

!macro customInstall
  WriteRegStr HKCU "Software\Classes\openclaude" "" "URL:Clarvy Protocol"
  WriteRegStr HKCU "Software\Classes\openclaude" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\openclaude\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKCU "Software\Classes\openclaude\shell" "" "open"
  WriteRegStr HKCU "Software\Classes\openclaude\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\openclaude"
!macroend
