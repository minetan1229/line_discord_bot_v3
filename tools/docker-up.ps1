$ErrorActionPreference = 'Stop'

function Resolve-DockerBinDir {
  $cmd = Get-Command docker -ErrorAction SilentlyContinue
  if ($cmd) {
    return Split-Path -Parent $cmd.Source
  }
  $candidate = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin'
  if (Test-Path (Join-Path $candidate 'docker.exe')) {
    return $candidate
  }
  throw 'docker.exe was not found.'
}

function Resolve-DockerDesktopExe {
  $candidate = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
  if (Test-Path $candidate) {
    return $candidate
  }
  return $null
}

function Ensure-DockerDaemonReady {
  param([int]$TimeoutSeconds = 90)
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & docker info *> $null
  $ok = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = $prevPref
  if ($ok) {
    return
  }

  $desktopExe = Resolve-DockerDesktopExe
  if (-not $desktopExe) {
    throw 'Docker daemon is not running and Docker Desktop.exe was not found.'
  }

  $proc = Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue
  if (-not $proc) {
    Start-Process -FilePath $desktopExe
  }

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    $ErrorActionPreference = 'Continue'
    & docker info *> $null
    $ready = ($LASTEXITCODE -eq 0)
    $ErrorActionPreference = $prevPref
    if ($ready) {
      return
    }
  }
  throw "Docker daemon did not become ready within $TimeoutSeconds seconds."
}

function Invoke-Compose {
  param([string[]]$Arguments)
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & docker compose version *> $null
  $hasPlugin = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = $prevPref

  if ($hasPlugin) {
    & docker compose @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "docker compose failed with exit code $LASTEXITCODE"
    }
    return
  }

  $fallbackExe = Join-Path $env:ProgramFiles 'Docker\Docker\resources\cli-plugins\docker-compose.exe'
  if (Test-Path $fallbackExe) {
    & $fallbackExe @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "docker-compose.exe failed with exit code $LASTEXITCODE"
    }
    return
  }

  throw 'docker compose plugin was not found.'
}

function Assert-RequiredEnv {
  param([string]$EnvFile)
  if (-not (Test-Path $EnvFile)) {
    throw '.env file was not found.'
  }
  $map = @{}
  foreach ($line in Get-Content $EnvFile) {
    if ($line -match '^\s*([^#=]+?)=(.*)$') {
      $map[$matches[1].Trim()] = $matches[2].Trim()
    }
  }
  if ([string]::IsNullOrWhiteSpace($map['DISCORD_TOKEN'])) {
    throw 'DISCORD_TOKEN is empty in .env.'
  }
  if ([string]::IsNullOrWhiteSpace($map['MASTER_ENCRYPTION_KEY'])) {
    throw 'MASTER_ENCRYPTION_KEY is empty in .env.'
  }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
  Assert-RequiredEnv (Join-Path $repoRoot '.env')
  $binDir = Resolve-DockerBinDir
  if (-not ($env:Path -split ';' | Where-Object { $_ -eq $binDir })) {
    $env:Path = "$env:Path;$binDir"
  }
  Ensure-DockerDaemonReady
  Invoke-Compose @('up', '-d', '--build')
  Invoke-Compose @('ps')
} finally {
  Pop-Location
}
