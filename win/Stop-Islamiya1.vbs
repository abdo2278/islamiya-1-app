' Islamiya 1 - stop.
'
' Asks the running launcher to shut down, which stops the API and then stops
' PostgreSQL with -m fast (open transactions roll back, files are flushed).
' Closing the browser does not stop the program; this does.

Option Explicit

Dim fso, shell, root, portFile, port, http

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(WScript.ScriptFullName)
portFile = root & "\run\control.port"

If Not fso.FileExists(portFile) Then
  MsgBox "Islamiya 1 is not running.", 64, "Islamiya 1"
  WScript.Quit 0
End If

Dim stream
Set stream = fso.OpenTextFile(portFile, 1)
port = Trim(stream.ReadAll)
stream.Close

If port = "" Then
  MsgBox "Islamiya 1 is not running.", 64, "Islamiya 1"
  WScript.Quit 0
End If

On Error Resume Next
Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
http.setTimeouts 2000, 2000, 5000, 8000
http.Open "POST", "http://127.0.0.1:" & port & "/stop", False
http.Send ""

If Err.Number <> 0 Then
  Err.Clear
  MsgBox "Islamiya 1 is not running.", 64, "Islamiya 1"
  WScript.Quit 0
End If

If http.Status <> 200 Then
  MsgBox "Stop failed (HTTP " & http.Status & "). Open the status page and try the Stop button there.", 16, "Islamiya 1"
End If

On Error GoTo 0
