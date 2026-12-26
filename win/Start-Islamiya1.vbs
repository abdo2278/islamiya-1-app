' Islamiya 1 - start.
'
' Double-clicking this file starts the program with no window at all: wscript
' runs it, and it runs the launcher (runtime\node.exe launcher\main.mjs) hidden.
' Nothing is installed and no administrator rights are used.
'
' The Windows Startup entry created at first run points at this same file with
' /quiet, which means "start, but do not open the browser": at login nobody is
' waiting for a screen, and the program should just be there when they are.

Option Explicit

Dim fso, shell, root, node, launcher, extra

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(WScript.ScriptFullName)
node = root & "\runtime\node.exe"
launcher = root & "\launcher\main.mjs"
extra = ""

If WScript.Arguments.Named.Exists("quiet") Then extra = " --quiet"

If Not fso.FileExists(node) Then
  MsgBox "runtime\node.exe is missing." & vbCrLf & vbCrLf & _
         "The folder was copied or unzipped incompletely. Unpack the release zip again into a folder of its own.", _
         16, "Islamiya 1"
  WScript.Quit 1
End If

If Not fso.FileExists(launcher) Then
  MsgBox "launcher\main.mjs is missing." & vbCrLf & vbCrLf & _
         "The folder was copied or unzipped incompletely. Unpack the release zip again into a folder of its own.", _
         16, "Islamiya 1"
  WScript.Quit 1
End If

shell.CurrentDirectory = root
' 0 = hidden window, False = do not wait for it to finish.
shell.Run """" & node & """ """ & launcher & """" & extra, 0, False
