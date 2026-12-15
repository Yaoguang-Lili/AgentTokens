Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
  nodeExe = "C:\Program Files\nodejs\node.exe"
ElseIf fso.FileExists("D:\ruanjian\nodejs\node.exe") Then
  nodeExe = "D:\ruanjian\nodejs\node.exe"
End If
WshShell.Run """" & nodeExe & """ """ & dir & "\sync.cjs""", 0, False
