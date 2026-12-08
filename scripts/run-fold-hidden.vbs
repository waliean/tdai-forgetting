' run-fold-hidden.vbs — silent launcher for the tdai-forgetting-fold scheduled task.
'
' Why this file exists: node.exe is a console program, and a Task Scheduler action pointing
' straight at it pops a console window on the interactive desktop every hourly tick
' (measured 2026-11-25). Launching through wscript keeps that window invisible; the fold
' itself — command line, working directory, exit codes — is unchanged.
'
' Window style 0 = hidden. bWaitOnReturn = True so wscript exits with node's exit code,
' which is what makes LastTaskResult keep meaning what schedule-fold.ps1's header says it
' means: 0 ok, 2 usage, 3 the log could not be archived, 5 another fold holds the lock.
' If the action ever changes, change the command here to match — this file is the task's
' action now, not a copy of it.

Dim shell, rc
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "E:\tdai-forgetting"
rc = shell.Run( _
  """C:\Program Files\nodejs\node.exe"" ""E:\tdai-forgetting\scripts\write-in-container.ts""" & _
  " --cmd fold --db ""E:/dsh-data/tdai-data/core/vectors.db""" & _
  " --log ""E:/dsh-data/tdai-data/core/recall-access.jsonl""", _
  0, True)
WScript.Quit rc
