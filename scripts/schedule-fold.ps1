#!/usr/bin/env pwsh
<#
  Register (or remove) the scheduled fold.

  Why a host Scheduled Task rather than cron in the container: the fold has to run inside the
  container (the WAL is only coherent there — see docs/guides/不停服改库-2026-11-08.md), but
  putting a cron daemon in the image costs a rebuild and a re-embed for a timer. A Scheduled
  Task on the host runs `docker exec` on a schedule, changes no image, needs no restart, and
  its failures land in the Windows event log where the operator already looks.

  Why this file exists at all: the fold is the only thing that moves `recall-access.jsonl`
  into `access_count`, and `access_count` is the entire evidence base for decay. Without it
  the gate never opens and the policy never fires — measured on production 2026-11-23, where
  the log had been growing for two weeks while the last fold was 2026-11-08.

  The task action is `node scripts/write-in-container.ts --cmd fold`, not a bare `docker
  exec`, so the path translation and the mount checks are the same code the manual run uses.
  Exit codes come back through unchanged: 0 ok, 2 usage, 3 the log could not be archived,
  5 another fold holds the lock, anything else the wrapped command's own failure. Codes 3 and
  5 are the two that need a human, and they are only distinguishable because
  `write-in-container.ts` forwards the wrapped code instead of flattening it to 1.

  Registering does NOT run the fold. The trigger is anchored one interval in the future, so the
  first tick is a tick, not a side effect. Before 2026-11-23 it was anchored at "today 00:05",
  which is in the past for most of the day: measured with a probe task, registering fired it
  within five seconds, so the documented "register only" command folded production on the spot.
  `-RunNow` is the only thing that runs a fold during setup.

  Usage. `pwsh` is PowerShell 7 and is NOT installed on this host, so the `pwsh -File` form
  below fails with "command not found" — which is how the first draft of this header was
  wrong. `powershell` (5.1, shipped with Windows) runs this file fine, and is what the verified
  drill used:

    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-fold.ps1 -RepoRoot E:\tdai-forgetting -WhatIf
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-fold.ps1 -RepoRoot E:\tdai-forgetting
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-fold.ps1 -RepoRoot E:\tdai-forgetting -Remove
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\schedule-fold.ps1 -RepoRoot E:\tdai-forgetting -RunNow

  From a PowerShell prompt, `& .\scripts\schedule-fold.ps1 -RepoRoot E:\tdai-forgetting` is
  equivalent and shorter. Any host with pwsh 7 installed may use `pwsh -File` instead; nothing
  in the script is version-specific, but only 5.1 has been exercised.

  Nothing here is registered unless -WhatIf is absent; -WhatIf prints the exact task action.
#>
param(
  [Parameter(Mandatory = $true)][string]$RepoRoot,
  [string]$TaskName = 'tdai-forgetting-fold',
  [int]$EveryMinutes = 60,
  # Not named `$Db`: `db` is a PowerShell alias for `-Debug` on every function, so a parameter
  # with that name fails to bind with "conflicts with the alias of parameter Debug".
  [string]$DbPath = 'E:/dsh-data/tdai-data/core/vectors.db',
  [string]$LogPath = 'E:/dsh-data/tdai-data/core/recall-access.jsonl',
  # The container the wrapper should talk to. Empty means the wrapper's own default
  # (tdai-memory-core). Named here so a drill can point the whole path — task, wrapper, fold —
  # at a container that mounts a *copy*, which is the only way to prove the scheduled path
  # works without folding production to find out.
  [string]$Container = '',
  [switch]$Remove,
  [switch]$RunNow,
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

$repoFull = (Resolve-Path -LiteralPath $RepoRoot).Path
$wrapper = Join-Path $repoFull 'scripts\write-in-container.ts'
if (-not (Test-Path -LiteralPath $wrapper)) {
  throw "write-in-container.ts not found under $repoFull\scripts"
}

# Absolute node, and `--` before the script path: the task runs under SYSTEM's PATH, not the
# interactive shell's, so "node" alone resolves to whatever the machine-wide PATH happens to
# have. Pinning it here is the difference between a task that works and one that fails at
# 03:00 with a code nobody sees.
$node = (Get-Command node -ErrorAction Stop).Source
$argParts = @(
  "`"$wrapper`"",
  '--cmd', 'fold',
  '--db', "`"$DbPath`"",
  '--log', "`"$LogPath`""
)
if ($Container) { $argParts += @('--container', "`"$Container`"") }
$argsLine = $argParts -join ' '

$action = New-ScheduledTaskAction -Execute $node -Argument $argsLine -WorkingDirectory $repoFull
# Anchored one interval ahead, not at "today 00:05". A `-Once -At` boundary in the past makes
# the Task Scheduler fire the task immediately: measured 2026-11-23 with a probe task registered
# at 20:55 whose trigger said 00:05 — it ran within five seconds and then again on every
# repetition. For a fold that means `-WhatIf`-less registration would have folded the
# production log on the spot, which is exactly what "registering changes no data" promises it
# does not do. `-At (Get-Date).AddMinutes($EveryMinutes)` makes the first tick a tick.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes($EveryMinutes) `
  -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -DontStopOnIdleEnd `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
  -MultipleInstances IgnoreNew

# Least privilege that still works: a scheduled task needs a logon type, and the fold only
# needs to run `docker exec`. The current user is the one whose Docker context holds the
# container, so running as anyone else is what "docker: command not found" would look like.
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive

Write-Host "task      $TaskName"
Write-Host "every     $EveryMinutes minute(s)"
Write-Host "action    $node $argsLine"
Write-Host "workdir   $repoFull"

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
  -Description 'Fold the tdai recall access log into access_count, inside the container, one at a time.' -Force | Out-Null
Write-Host 'registered'

if ($RunNow) {
  # Run it once now, so "registered" and "works" are the same statement.
  #
  # Two things this loop must not do, both measured on 2026-11-23 with a throwaway task that
  # slept 8 seconds:
  #
  #   1. It must not read `LastTaskResult` before the task has finished. While a task is
  #      running, the Task Scheduler reports 267009 (0x41301, "the task is currently running")
  #      and updates `LastRunTime` to the moment it started — so the old condition
  #      (`LastTaskResult` non-null AND `LastRunTime` within 5 minutes) was true from the first
  #      tick, printed 267009 as if it were the fold's exit code, and exited 1. Every real
  #      fold of a non-empty log takes longer than zero, so “-RunNow says the fold failed” was
  #      the ordinary case, not the edge. The loop now waits for `State -ne Running` as well.
  #   2. It must not report a *previous* run's result. `LastRunTime` starts at 1999-11-30 with
  #      result 267011 (0x41303, "not yet run"); a run left over from an earlier manual start
  #      would otherwise be read as this invocation's outcome. The anchor is the timestamp
  #      taken just before `Start-ScheduledTask`, and only a `LastRunTime` at or after it
  #      counts. The two-second grace exists because `LastRunTime` is stored to the second:
  #      starting at 20:58:01.9 and recording 20:58:01 would make a strict `-ge` never match,
  #      and the loop would then wait for the *next* hourly tick and time out instead.
  #
  # Exit code: the task's own code, so 3 (counters committed, log not archived) and 5 (another
  # fold holds the lock) reach the caller instead of collapsing into 1. Those two call for
  # different actions, which is why the runbook lists them separately.
  $startedAt = (Get-Date).AddSeconds(-2)
  Start-ScheduledTask -TaskName $TaskName
  $result = $null
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 2
    $task = Get-ScheduledTask -TaskName $TaskName
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    # 'Ready', not '-ne Running': a task that is queued has not produced a result either, and
    # reading LastTaskResult there reports the previous run as if it were this one's.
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
  if ($result -ne 0) {
    # 3 = the log could not be archived (counters committed, log still there, next fold
    # double-counts). 5 = another fold held the lock, which under a one-hour schedule means
    # the previous tick is still running. Anything else is the wrapped command's own failure.
    Write-Host 'the fold did not succeed; see docs/guides/折叠与淘汰-runbook-2026-11-23.md §二'
    exit $result
  }
  exit 0
}
