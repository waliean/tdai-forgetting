' run-hidden.vbs — start a command with no console window, forwarding its exit code.
'
' Why this file exists: node.exe is a console program, and a Task Scheduler action pointing
' straight at `node` pops a console window on the interactive desktop at every tick. Launching
' through wscript keeps that window invisible. Measured 2026-11-25: an automatic tick at
' 19:02:10 did exactly that.
'
' Why it takes the command as *arguments* rather than hardcoding it: the previous version of
' this launcher spelled out one whole fold command line inside itself, which meant the task's
' real action and `scripts/schedule-fold.ps1` (which registers `node` directly) had quietly
' become two different things. Nothing in the repository referenced that file, nobody could
' find it, and re-running the registration script would have silently reverted the fix. Taking
' argv makes this file the single, reusable, committed half of the pair: the launcher is
' generic, and `schedule-fold.ps1` is what knows the command.
'
' Usage (the shape `schedule-fold.ps1 -Hidden` registers):
'
'   wscript.exe run-hidden.vbs "<workdir>" "<program>" [args...]
'
' Semantics:
'   - the child's exit code becomes wscript's exit code, so LastTaskResult keeps meaning what
'     schedule-fold.ps1 says it means: 0 ok, 2 usage, 3 the log could not be archived (do NOT
'     fold again), 5 another fold holds the lock.
'   - window style 0 = hidden, bWaitOnReturn = True, so the launcher outlives the fold it started.
'
' Two things measured on 2026-11-26 that constrain this file:
'
'   1. WScript.Echo MUST NOT be called. Under wscript.exe it opens a modal dialog and blocks
'      until someone clicks it — measured: a single Echo line made the launcher hang past an
'      8-second timeout and had to be killed. A "hidden" launcher that pops a dialog every hour
'      is worse than the console window it replaced. Nothing here writes to the UI.
'   2. An argument containing a double quote never arrives as one. Measured 2026-11-26: the
'      Node -> wscript.exe boundary rewrites `say "hi" now` into `say \hi\ now` before this
'      script ever sees it, so a quote check *here* is unreachable — the quote is already gone.
'      What this file can still see, and does refuse, is the wreckage: a lone backslash where a
'      quote used to be. Exit 64 (nothing starts) is the honest outcome, and it is not one of
'      the fold's own codes, so `fold-schedule.ts` reports it as a wrapped-command failure.
'      No path in this repository contains a quote; the guard exists so that one never gets
'      forwarded as a *different* argument than the caller wrote.
'
' Arguments with spaces, and arguments ending in a backslash, ARE forwarded faithfully
' (measured: `E:\dsh-data\` survived as itself rather than escaping its closing quote).
' ENCODING — read this before editing the file.
'
' Measured 2026-11-26, all three forms:
'   - UTF-8 with a BOM: the launcher stops working entirely (the six behavioural tests go 6/6
'     fail, one of them hanging for its full 60-second timeout).
'   - UTF-16LE with a BOM: the Windows Script Host accepts it, but git and the rest of this
'     repository treat it as a binary blob.
'   - UTF-8 without a BOM: WORKS, and is what this file is saved as. It is the opposite rule from
'     the .ps1 files next to it, which need a BOM for PowerShell 5.1.
'
' The catch: without a BOM the Windows Script Host decodes non-ASCII as ANSI (GBK on this host),
' so a Chinese character or an em dash in a *comment* comes back as mojibake. Measured: an em dash
' decoded to codepoint 37413 instead of 8212. That is cosmetic today — every non-ASCII character
' in this file is inside a comment, which is asserted by test/run-hidden.test.ts so that nobody
' puts one in executable code and gets a silently corrupted script.
'
' If you need a comment here in Chinese, write it in ASCII instead. The test will stop you
' otherwise, which is the point: a wrong script that still exits 0 is this repository's recurring
' failure shape.

Option Explicit

Const EXIT_BAD_ARGUMENTS = 64

Dim shell, workdir, program, i, parts, rc, value, n

If WScript.Arguments.Count < 2 Then
  WScript.Quit EXIT_BAD_ARGUMENTS
End If

workdir = WScript.Arguments(0)
program = WScript.Arguments(1)

parts = Quote(program)
For i = 2 To WScript.Arguments.Count - 1
  parts = parts & " " & Quote(WScript.Arguments(i))
Next

Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = workdir
rc = shell.Run(parts, 0, True)
WScript.Quit rc

' Wrap one value for the Windows command line.
'
' A trailing backslash is doubled, because a single one would escape the closing quote and
' swallow it — the classic "C:\path\" argv bug.
'
' A lone backslash anywhere else is refused. It is the fingerprint of a double quote that the
' Node -> wscript boundary mangled; forwarding it would hand the child an argument the caller
' never wrote. Backslashes that are part of a Windows path always come in runs of one or more
' (`E:\dsh-data\`, `\\server\share`) and never appear alone mid-string, so this refuses the
' wreckage without touching any legitimate path. A wrong argument is worse than a refused one.
Function Quote(s)
  Dim v, last
  v = CStr(s)
  last = Len(v)
  If IsMangled(v) Then WScript.Quit EXIT_BAD_ARGUMENTS
  If last > 0 Then
    If Mid(v, last, 1) = "\" Then v = v & "\"
  End If
  Quote = """" & v & """"
End Function

' True when a backslash sits in a position no real Windows path would put one.
'
' Judged by runs, because Windows puts backslashes in exactly two legitimate shapes:
'   - a run of two or more at the very start: the UNC prefix (`\\server\share`). A single
'     leading backslash is NOT that, and is refused — it is what `\hello` becomes.
'   - a lone separator with a non-space character on both sides (`E:\dsh-data\`).
' A backslash preceded by whitespace (or by punctuation that whitespace follows in prose) matches
' neither, and is the fingerprint of a double quote the Node -> wscript boundary mangled:
' `say \hi\ now`, `("x")` -> `(\x\)`.
Function IsMangled(v)
  Dim i, c, n, prev, nextChar
  n = Len(v)
  For i = 1 To n
    c = Mid(v, i, 1)
    If c = "\" Then
      prev = ""
      If i > 1 Then prev = Mid(v, i - 1, 1)
      nextChar = ""
      If i < n Then nextChar = Mid(v, i + 1, 1)

      If i = 1 And nextChar = "\" Then
        ' leading run: UNC prefix, legitimate
      ElseIf i > 1 And prev = "\" Then
        ' inside a run: legitimate continuation
      Else
        If prev = "" Or prev = " " Or prev = "(" Or prev = "=" Or prev = "," Or prev = """" Then
          IsMangled = True
          Exit Function
        End If
      End If
    End If
  Next
  IsMangled = False
End Function
