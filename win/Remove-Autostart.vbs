' Islamiya 1 - stop running automatically when this Windows user signs in.
'
'   wscript //nologo tools\Remove-Autostart.vbs

Option Explicit

Dim fso, shell, startup, link

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

startup = shell.SpecialFolders("Startup")
link = startup & "\Islamiya 1.lnk"

If fso.FileExists(link) Then
  fso.DeleteFile link, True
  WScript.Echo "Startup entry removed."
Else
  WScript.Echo "There was no Startup entry."
End If
