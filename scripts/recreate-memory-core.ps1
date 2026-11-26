#!/usr/bin/env pwsh
# Recreate the production memory-core container from the settings measured on 2026-11-08.
#
# Why a script: the container is created by `start-memory-core.sh` on a host with bash, and
# this host has none. Every recreation so far was a hand-assembled `docker run` copied from the
# previous one, which is how the `--network-alias` was very nearly lost (tdai-proxy resolves
# `memory-core` by that alias). This file is the single copy of those flags.
#
# Changes relative to the pre-2026-11-08 container, all deliberate:
#   1. -v "<repo>:/repo:ro"  — lets scripts/write-in-container.ts run fold/apply/rollback
#      inside the container, where the WAL is coherent (see .agents/run/ledger-4.md §X1).
#   2. --restart unless-stopped — this is the flag whose *absence* was the production outage
#      of 2026-11-23..25: the container came up as `restart=no`, so after a reboot Docker
#      Desktop started and memory-core did not, and every hourly fold tick exited 2 on
#      "container is not running" for 42 hours without saying so. Pinning it here — not only
#      with a one-off `docker update` — is what makes the policy survive the next recreation,
#      which is the whole reason this file exists.
#   3. none else. Mounts, env, network alias, healthcheck and entrypoint are unchanged.
#
# Still not pinned here: tdai-proxy and tdai-memory-hub. They were created by hand on
# 2026-11-06 and their `docker run` flags live in start-proxy.sh / start-memory-hub.sh in the
# upstream deploy tree, not in this repository. Their restart policy is set, but it is not
# reproducible from anything this repository can rebuild — measured and written up in
# docs/experiments/容器重启策略-2026-11-26.md §4.3.
#
# Usage:
#   pwsh -File scripts/recreate-memory-core.ps1 -RepoRoot E:\tdai-forgetting
#   pwsh -File scripts/recreate-memory-core.ps1 -RepoRoot E:\tdai-forgetting -WhatIf
param(
  [Parameter(Mandatory = $true)][string]$RepoRoot,
  [string]$Image = 'agentmemory/memory-core:forgetting',
  [string]$Name = 'tdai-memory-core',
  [string]$Volume = 'E:/dsh-data/tdai-data/core',
  [string]$Config = 'E:/TencentDB-Agent-Memory/deploy/global-images/.memory-core-config/tdai-gateway.yaml',
  # Overridable so a drill can reproduce the pre-2026-11-26 behaviour (`-RestartPolicy no`)
  # instead of having to hand-edit this file to study the outage it caused.
  [string]$RestartPolicy = 'unless-stopped',
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

# Refuse a repo root that does not exist, *before* the destructive steps below. Docker Desktop
# creates a missing bind-mount source as an empty directory rather than failing, so a typo here
# yields a container that starts healthy, passes its healthcheck, and then fails every fold at
# 03:00 with "cannot find module" — the silent shape this repository keeps paying for.
# `schedule-fold.ps1` already refuses the same argument for the same reason; this was the one
# copy of the flags that did not.
$repoFull = (Resolve-Path -LiteralPath $RepoRoot -ErrorAction Stop).Path

$existing = docker ps -a --filter "name=^/$Name$" --format '{{.Names}}'
if ($existing) {
  Write-Host "removing existing container $Name"
  if (-not $WhatIf) { docker rm -f $Name | Out-Null }
}

$args = @(
  'run', '-d',
  '--name', $Name,
  '--restart', $RestartPolicy,
  '--network', 'tdai-memory-stack',
  '--network-alias', 'memory-core',
  '--add-host', 'host.docker.internal:host-gateway',
  '-p', '8420:8420',
  '-v', "${Volume}:/data/tdai-memory",
  '-v', "${Config}:/data/config/tdai-gateway.yaml:ro",
  '-v', "${repoFull}:/repo:ro",
  '-e', 'TDAI_GATEWAY_PORT=8420',
  '-e', 'TDAI_GATEWAY_HOST=0.0.0.0',
  '-e', 'TDAI_GATEWAY_API_KEY=',
  '-e', 'TDAI_DATA_DIR=/data/tdai-memory',
  $Image
)

Write-Host ("docker " + ($args -join ' '))
if ($WhatIf) {
  Write-Host '(WhatIf: not running)'
  exit 0
}

$id = docker @args
if ($LASTEXITCODE -ne 0) { throw "docker run failed with exit $LASTEXITCODE" }
Write-Host "started $($id.Substring(0, 12))"

# The image's own healthcheck is the readiness signal; waiting here means a caller can run the
# verification steps immediately instead of racing a container that is still booting.
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Seconds 2
  $status = docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' $Name
  if ($status -eq 'healthy') { Write-Host 'healthy'; exit 0 }
  if ($status -eq 'unhealthy' -or $status -eq 'exited') {
    docker logs --tail 30 $Name
    throw "container is $status"
  }
}
throw 'container did not become healthy within 120 seconds'
