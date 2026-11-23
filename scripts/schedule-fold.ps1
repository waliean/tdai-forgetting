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
  Exit codes come back through: 0 ok, 1 the fold failed, 2 usage, 3 the log could not be
  archived, 5 another fold holds the lock. Codes 3 and 5 are the two that need a human.

  Usage:
    pwsh -File scripts/schedule-fold.ps1 -RepoRoot E:\tdai-forgetting -WhatIf
    pwsh -File scripts/schedule-fold.ps1 -RepoRoot E:\tdai-forgetting
    pwsh -File scripts/schedule-fold.ps1 -RepoRoot E:\tdai-forgetting -Remove
    pwsh -File scripts/schedule-fold.ps1 -RepoRoot E:\tdai-forgetting -RunNow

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
$argsLine = @(
  "`"$wrapper`"",
  '--cmd', 'fold',
  '--db', "`"$DbPath`"",
  '--log', "`"$LogPath`""
) -join ' '

$action = New-ScheduledTaskAction -Execute $node -Argument $argsLine -WorkingDirectory $repoFull
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(5) `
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
  # Run it once now, so "registered" and "works" are the same statement. Start-ScheduledTask
  # returns before the task finishes; poll for the exit code instead of pretending otherwise.
  Start-ScheduledTask -TaskName $TaskName
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 2
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    if ($null -ne $info.LastTaskResult -and $info.LastRunTime -gt (Get-Date).AddMinutes(-5)) {
      Write-Host "last result $($info.LastTaskResult)"
      # 0 is the only success. 3 = the log could not be archived (counters committed, log
      # still there, next fold double-counts). 5 = another fold held the lock, which under a
      # one-minute-apart schedule means the previous tick is still running.
      if ($info.LastTaskResult -ne 0) { exit 1 }
      exit 0
    }
  }
  Write-Host 'task did not report a result within 120 seconds'
  exit 1
}
