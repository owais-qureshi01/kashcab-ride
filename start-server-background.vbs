Set WshShell = CreateObject("WScript.Shell")
projectDir = "C:\Users\HP\Downloads\kashcab"
WshShell.CurrentDirectory = projectDir

Set execObj = WshShell.Exec("powershell -NoProfile -Command ""(Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue) -ne $null""")
output = Trim(execObj.StdOut.ReadAll)

If InStr(LCase(output), "true") = 0 Then
  WshShell.Run """C:\Program Files\nodejs\node.exe"" server.js", 0, False
End If
