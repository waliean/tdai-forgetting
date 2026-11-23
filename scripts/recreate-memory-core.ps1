#!/usr/bin/env pwsh
# Recreate the production memory-core container from the settings measured on 2026-11-08.
#
# Why a script: the container is created by `start-memory-core.sh` on a host with bash, and
# this host has none. Every recreation so far was a hand-assembled `docker run` copied from the
# previous one, which is how the `--network-alias` was very nearly lost (tdai-proxy resolves
# `memory-core` by that alias). This file is the single copy of those flags.
#
# Two changes relative to the pre-2026-11-08 container, both deliberate:
#   1. -v "<repo>:/repo:ro"  — lets scripts/write-in-container.ts run fold/apply/rollback
#      inside the container, where the WAL is coherent (see .agents/run/ledger-4.md §X1).
#   2. none else. Mounts, env, network alias, healthcheck and entrypoint are unchanged.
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
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

$existing = docker ps -a --filter "name=^/$Name$" --format '{{.Names}}'
if ($existing) {
  Write-Host "removing existing container $Name"
  if (-not $WhatIf) { docker rm -f $Name | Out-Null }
}

$args = @(
  'run', '-d',
  '--name', $Name,
  '--network', 'tdai-memory-stack',
  '--network-alias', 'memory-core',
  '--add-host', 'host.docker.internal:host-gateway',
  '-p', '8420:8420',
  '-v', "${Volume}:/data/tdai-memory",
  '-v', "${Config}:/data/config/tdai-gateway.yaml:ro",
  '-v', "${RepoRoot}:/repo:ro",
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
