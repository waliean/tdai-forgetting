#!/usr/bin/env pwsh
<#
  Register (or remove) the scheduled health check.

  Why this exists — the last hole in the 2026-11-25 outage. `src/fold-schedule.ts` was added so the
  health check would NOTICE a fold that had stopped, but nothing ran the health check on a schedule.
  It spoke only when a human typed it. So "the fold died silently" had merely moved one level up:
  "the thing that would have said so died silently". Measured 2026-11-25: 42 hours of a dead fold,
  and the check that exists to catch exactly that never ran.

  Why a separate script rather than a mode on schedule-fold.ps1: the two tasks differ in every
  part that matters — command, interval, and what a failure means. One script that registered
  either would need a branch in each of those places, and the branch would be the only place the
  difference is written down. Two scripts that register one task each are easier to read and
  easier to remove independently.

  The action is `wscript.exe scripts\run-hidden.vbs "<workdir>" "<node>" scripts\healthcheck-scheduled.ts ...`
  — the same launcher the fold uses, for the same measured reason: a task action naming node.exe
  directly pops a console window on the interactive desktop at every tick.

  Why `healthcheck-scheduled.ts` and not `healthcheck.ts` straight: the scheduler keeps exactly ONE
  `LastTaskResult` per task and overwrites it on the next tick, so a check whose verdict lives only
  there has the same blind spot as the fold it is watching. `healthcheck-scheduled.ts` appends each
  run's output to a log and rotates it; the exit code is still forwarded, so `LastTaskResult` keeps
  meaning what it says.

  Registering does NOT run the check. The trigger is anchored one interval ahead — the same rule
  schedule-fold.ps1 documents at length, and for the same reason: `-Once -At` in the past fires
  immediately, which would make "register only" a side effect. `-RunNow` is the only thing that
  runs a check during setup.

  Usage. `pwsh` is PowerShell 7 and is NOT installed on this host; `powershell` (5.1, shipped with
  Windows) is what was exercised:

    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-healthcheck.ps1 -RepoRoot E:\tdai-forgetting -WhatIf
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-healthcheck.ps1 -RepoRoot E:\tdai-forgetting
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-healthcheck.ps1 -RepoRoot E:\tdai-forgetting -RunNow
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-healthcheck.ps1 -RepoRoot E:\tdai-forgetting -Remove

  Nothing here is registered unless -WhatIf is absent; -WhatIf prints the exact task action.
#>
param(
  [Parameter(Mandatory = $true)][string]$RepoRoot,
  [string]$TaskName = 'tdai-forgetting-health',
  [int]$EveryMinutes = 60,
  # Not named `$Db`: `db` is an alias for `-Debug` on every PowerShell function.
  [string]$DbPath = 'E:/dsh-data/tdai-data/core/vectors.db',
  [string]$LogPath = 'E:/dsh-data/tdai-data/core/recall-access.jsonl',
  # The task the fold check asks about. Passed explicitly, because `foldSchedule` is SKIP without
  # it — and a SKIP is not health, it is "did not look". Defaulting it here is what makes the
  # scheduled check actually watch the fold instead of politely declining to.
  [string]$FoldTask = 'tdai-forgetting-fold',
  # The container the fold drains. Passed for the same reason, and learned the hard way on
  # 2026-12-03: four consecutive ticks exited 2 and `foldSchedule` could only say "exit 2 — usage
  # or a missing prerequisite", because exit 2 is a shared code. The containers had been stopped
  # since the 16:46 reboot (Docker Desktop's logon autostart is off on this host), so the fold was
  # right and the report was useless. With this, `memoryStack` names the real state and
  # `foldSchedule` stays quiet about the cause it cannot see.
  [string]$Container = 'tdai-memory-core',
  # Where each run's output is appended. Separate from the database directory's other `.log` files
  # so "what did the check say last night" is one file, not a search.
  [string]$OutLog = 'E:/dsh-data/tdai-data/core/healthcheck.log',
  # Refuse to start on battery, and stop if the machine switches to it. The Task Scheduler's own
  # default, and root cause #2 of the 2026-11-25 outage: on a machine with a battery the default
  # lets a tick be skipped with no `LastRunTime`, no error, and `NumberOfMissedRuns` still 0. The
  # health check costs ~3 seconds; there is no battery reason to skip it.
  [switch]$RefuseOnBatteries,
  [switch]$Remove,
  [switch]$RunNow,
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

$repoFull = (Resolve-Path -LiteralPath $RepoRoot).Path
$runner = Join-Path $repoFull 'scripts\healthcheck-scheduled.ts'
if (-not (Test-Path -LiteralPath $runner)) {
  throw "healthcheck-scheduled.ts not found under $repoFull\scripts"
}
$launcher = Join-Path $repoFull 'scripts\run-hidden.vbs'
if (-not (Test-Path -LiteralPath $launcher)) {
  throw "run-hidden.vbs not found under $repoFull\scripts"
}

# Absolute node, for the reason schedule-fold.ps1 records: the task does not inherit the
# interactive shell's PATH, so a bare `node` resolves to whatever the machine-wide PATH happens
# to hold — which is how a task works when tested and fails at 03:00.
$node = (Get-Command node -ErrorAction Stop).Source

$argParts = @(
  "`"$runner`"",
  '--db', "`"$DbPath`"",
  '--log', "`"$LogPath`"",
  '--fold-task', $FoldTask,
  '--container', $Container,
  '--out', "`"$OutLog`""
)
$argsLine = $argParts -join ' '

# Launch through wscript: node.exe is a console program and the fold's own task was measured
# popping a console window on every tick (2026-11-25 19:02:10). Same launcher, same reason.
$action = New-ScheduledTaskAction -Execute 'wscript.exe' `
  -Argument "`"$launcher`" `"$repoFull`" `"$node`" $argsLine" -WorkingDirectory $repoFull

# Anchored one interval ahead — see the header. A boundary in the past fires immediately.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes($EveryMinutes) `
  -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)

$settings = if ($RefuseOnBatteries) {
  New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -DontStopOnIdleEnd `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
    -MultipleInstances IgnoreNew
} else {
  New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -DontStopOnIdleEnd `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
    -MultipleInstances IgnoreNew
}

# Interactive logon type: the check runs `docker exec` against the container, and the current user
# is the one whose Docker context holds it.
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive

Write-Host "task      $TaskName"
Write-Host "every     $EveryMinutes minute(s)"
Write-Host "action    wscript.exe `"$launcher`" -> $node $argsLine"
Write-Host "workdir   $repoFull"
Write-Host "container $Container"
$batteryStart = if ($settings.DisallowStartIfOnBatteries) { 'refused' } else { 'allowed' }
$batteryStop = if ($settings.StopIfGoingOnBatteries) { 'refused' } else { 'allowed' }
Write-Host "battery   start=$batteryStart stop=$batteryStop"
Write-Host "outlog    $OutLog"

if ($Remove) {
  if ($WhatIf) { Write-Host '(WhatIf: would unregister)'; exit 0 }
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $existing) { Write-Host 'not registered, nothing to remove'; exit 0 }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host 'removed'
  exit 0
}

if ($WhatIf) {
  Write-Host '(WhatIf: not registering)'
  exit 0
}

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description 'Run the tdai health check and append its verdict to healthcheck.log, so a stopped fold says so.' -Force | Out-Null
Write-Host 'registered'

if ($RunNow) {
  # Same two hazards schedule-fold.ps1 documents, both measured there with a probe task:
  #   1. do not read LastTaskResult while the task is still running (it reports 267009);
  #   2. do not report a previous run's result (LastRunTime starts at 1999 with 267011).
  # The anchor is the instant just before Start-ScheduledTask, minus a two-second grace because
  # LastRunTime is stored to the second.
  $startedAt = (Get-Date).AddSeconds(-2)
  Start-ScheduledTask -TaskName $TaskName
  $result = $null
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 2
    $task = Get-ScheduledTask -TaskName $TaskName
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    if ($task.State -eq 'Ready' -and $info.LastRunTime -ge $startedAt) {
      $result = [int]$info.LastTaskResult
      break
    }
  }
  if ($null -eq $result) {
    $state = (Get-ScheduledTask -TaskName $TaskName).State
    Write-Host "task did not report a result within 120 seconds (state: $state)"
    exit 1
  }
  Write-Host "last result $result"
  if (Test-Path -LiteralPath $OutLog) {
    Write-Host "latest block:"
    $tail = Get-Content -LiteralPath $OutLog -Tail 25
    $tail | ForEach-Object { Write-Host "  $_" }
  }
  if ($result -ne 0) {
    # 1 = at least one check FAILed; 2 = usage. Both mean the health check itself has something to
    # say, which is the point of running it, so the code is returned unchanged.
    Write-Host 'the health check reported a failure; see the block above'
    exit $result
  }
  exit 0
}
