Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "C:\Users\HP\Downloads\kashcab"
WshShell.Run "cmd /c node server.js", 0, False
