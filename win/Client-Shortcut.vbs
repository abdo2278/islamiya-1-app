' Islamiya 1 - put a shortcut on THIS PC's desktop.
'
' Run this on each of the other PCs (the read-only ones), from the shared
' folder. It copies the shortcut the host wrote (client\Islamiya1.url) onto the
' desktop of whoever runs it. No install, no admin rights, no drive mapping.
'
' If the host's address ever changes, run it again, or pass the address:
'   wscript //nologo Client-Shortcut.vbs http://192.168.1.5:8080/

Option Explicit

Dim fso, shell, tools, root, source, target, url, stream

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
' The shortcut sits beside this file when the share folder is the one shared;
' fall back to the host's client folder for a copy run from the whole package.
source = here & "\Islamiya1.url"
If Not fso.FileExists(source) Then source = root & "\client\Islamiya1.url"
target = shell.SpecialFolders("Desktop") & "\Islamiya 1.url"

If WScript.Arguments.Count > 0 Then
  url = WScript.Arguments(0)
ElseIf fso.FileExists(source) Then
  Set stream = fso.OpenTextFile(source, 1)
  Dim line
  Do Until stream.AtEndOfStream
    line = stream.ReadLine
    If Left(line, 4) = "URL=" Then url = Mid(line, 5)
  Loop
  stream.Close
End If

If url = "" Then
  MsgBox "There is no address yet." & vbCrLf & vbCrLf & _
         "Start the program once on the PC that holds the database, then run this again." & vbCrLf & _
         "Or pass the address: wscript Client-Shortcut.vbs http://192.168.1.5:8080/", _
         48, "Islamiya 1"
  WScript.Quit 1
End If

Dim f
Set f = fso.CreateTextFile(target, True)
f.WriteLine "[InternetShortcut]"
f.WriteLine "URL=" & url
f.Close

MsgBox "Shortcut created on this desktop:" & vbCrLf & url, 64, "Islamiya 1"
