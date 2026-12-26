' Islamiya 1 - run automatically when this Windows user signs in.
'
' Per-user, no administrator rights and no Windows service: a shortcut in this
' user's own Startup folder. The first run adds it; this file can add it again
' after it was removed.
'
'   wscript //nologo tools\Add-Autostart.vbs

Option Explicit

Dim fso, shell, tools, root, startup, link, shortcut

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

tools = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(tools)
startup = shell.SpecialFolders("Startup")
link = startup & "\Islamiya 1.lnk"

Set shortcut = shell.CreateShortcut(link)
shortcut.TargetPath = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\wscript.exe")
shortcut.Arguments = """" & root & "\Start-Islamiya1.vbs"" /quiet"
shortcut.WorkingDirectory = root
shortcut.WindowStyle = 7
shortcut.Description = "Islamiya 1 - Al-Islamiya cold storage"
shortcut.Save

WScript.Echo "Startup entry created: " & link
