param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("Start", "Stop", "InstallAutoStart", "UninstallAutoStart", "Status")]
  [string]$ServiceAction,

  [switch]$OpenBrowser,

  [string]$TaskName = "Wechat2Codex"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Get-ProjectRoot {
  return (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

function Get-EnvMap {
  $map = @{}
  $envPath = Join-Path (Get-ProjectRoot) ".env"
  if (-not (Test-Path $envPath)) {
    return $map
  }

  foreach ($line in Get-Content -Path $envPath -Encoding UTF8) {
    if ($line -match "^\s*#" -or $line -match "^\s*$") {
      continue
    }

    $parts = $line -split "=", 2
    if ($parts.Length -ne 2) {
      continue
    }

    $key = $parts[0].Trim()
    $value = $parts[1].Trim()
    if (
      ($value.StartsWith('"') -and $value.EndsWith('"')) -or
      ($value.StartsWith("'") -and $value.EndsWith("'"))
    ) {
      $value = $value.Substring(1, $value.Length - 2)
    }

    $map[$key] = $value
  }

  return $map
}

function Get-ConfigValue([string]$Key, [string]$DefaultValue) {
  $map = Get-EnvMap
  if ($map.ContainsKey($Key) -and -not [string]::IsNullOrWhiteSpace($map[$Key])) {
    return $map[$Key]
  }

  return $DefaultValue
}

function Get-ServicePort {
  $raw = Get-ConfigValue -Key "PORT" -DefaultValue "38200"
  return [int]$raw
}

function Resolve-ProjectPath([string]$PathValue) {
  $root = Get-ProjectRoot
  if ([string]::IsNullOrWhiteSpace($PathValue)) {
    return $root
  }

  if ([System.IO.Path]::IsPathRooted($PathValue)) {
    return $PathValue
  }

  return (Join-Path $root $PathValue)
}

function Get-DataDirectory {
  $raw = Get-ConfigValue -Key "DATA_DIR" -DefaultValue "data"
  return Resolve-ProjectPath -PathValue $raw
}

function Get-LogsDirectory {
  $logsDir = Join-Path (Get-DataDirectory) "logs"
  if (-not (Test-Path $logsDir)) {
    New-Item -ItemType Directory -Path $logsDir -Force | Out-Null
  }
  return $logsDir
}

function Get-PidFilePath {
  $dataDir = Get-DataDirectory
  if (-not (Test-Path $dataDir)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  }
  return (Join-Path $dataDir "service.pid.json")
}

function Get-StdoutLogPath {
  return (Join-Path (Get-LogsDirectory) "service.stdout.log")
}

function Get-StderrLogPath {
  return (Join-Path (Get-LogsDirectory) "service.stderr.log")
}

function Get-HealthUrl {
  $port = Get-ServicePort
  return "http://127.0.0.1:$port/health"
}

function Test-NodeEnvironment {
  Get-Command node -ErrorAction Stop | Out-Null
  Get-Command npm -ErrorAction Stop | Out-Null
}

function Get-PidRecord {
  $pidFile = Get-PidFilePath
  if (-not (Test-Path $pidFile)) {
    return $null
  }

  try {
    return Get-Content -Path $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    return $null
  }
}

function Save-PidRecord([int]$ProcessId, [int]$Port) {
  $record = @{
    pid = $ProcessId
    port = $Port
    startedAt = (Get-Date).ToString("o")
    projectRoot = (Get-ProjectRoot)
  }
  $record | ConvertTo-Json | Set-Content -Path (Get-PidFilePath) -Encoding UTF8
}

function Remove-PidRecord {
  $pidFile = Get-PidFilePath
  if (Test-Path $pidFile) {
    Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue
  }
}

function Get-ListeningProcesses([int]$Port) {
  try {
    return Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop |
      Select-Object -ExpandProperty OwningProcess -Unique
  } catch {
    return @()
  }
}

function Test-ServiceHealthy {
  try {
    $response = Invoke-WebRequest -Uri (Get-HealthUrl) -UseBasicParsing -TimeoutSec 2
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

function Ensure-Dependencies {
  $root = Get-ProjectRoot
  if (-not (Test-Path (Join-Path $root "node_modules"))) {
    Write-Host "[Wechat2Codex] Installing dependencies..."
    & npm install
  }

  Write-Host "[Wechat2Codex] Building project..."
  & npm run build
}

function Start-ServiceProcess {
  Test-NodeEnvironment

  $root = Get-ProjectRoot
  $port = Get-ServicePort
  $pidRecord = Get-PidRecord

  if ($pidRecord) {
    try {
      $existing = Get-Process -Id ([int]$pidRecord.pid) -ErrorAction Stop
      if ($existing -and (Test-ServiceHealthy)) {
        Write-Host "[Wechat2Codex] Service is already running on port $port."
        if ($OpenBrowser) {
          Start-Process "http://127.0.0.1:$port/"
        }
        return
      }
    } catch {
    }
  }

  $listening = @(Get-ListeningProcesses -Port $port)
  if ($listening.Count -gt 0) {
    throw "[Wechat2Codex] Port $port is already in use. Stop the existing process before starting again."
  }

  Ensure-Dependencies

  $stdoutLog = Get-StdoutLogPath
  $stderrLog = Get-StderrLogPath
  $nodeCommand = (Get-Command node -ErrorAction Stop).Source
  $process = Start-Process -FilePath $nodeCommand `
    -ArgumentList "dist/src/index.js" `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutLog `
    -RedirectStandardError $stderrLog `
    -PassThru

  Save-PidRecord -ProcessId $process.Id -Port $port

  $healthy = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Seconds 1

    try {
      $null = Get-Process -Id $process.Id -ErrorAction Stop
    } catch {
      Remove-PidRecord
      throw "[Wechat2Codex] Service exited during startup. Check logs: $stdoutLog and $stderrLog"
    }

    if (Test-ServiceHealthy) {
      $healthy = $true
      break
    }
  }

  if (-not $healthy) {
    throw "[Wechat2Codex] Service started but did not become healthy in time. Check logs: $stdoutLog and $stderrLog"
  }

  Write-Host "[Wechat2Codex] Service started in background on port $port."
  Write-Host "[Wechat2Codex] Logs:"
  Write-Host "  STDOUT: $stdoutLog"
  Write-Host "  STDERR: $stderrLog"

  if ($OpenBrowser) {
    Start-Process "http://127.0.0.1:$port/"
  }
}

function Stop-ServiceProcess {
  $port = Get-ServicePort
  $stopped = @()
  $pidRecord = Get-PidRecord

  if ($pidRecord) {
    try {
      Stop-Process -Id ([int]$pidRecord.pid) -Force -ErrorAction Stop
      $stopped += [int]$pidRecord.pid
    } catch {
    }
  }

  foreach ($processId in @(Get-ListeningProcesses -Port $port)) {
    if ($stopped -contains [int]$processId) {
      continue
    }

    try {
      Stop-Process -Id ([int]$processId) -Force -ErrorAction Stop
      $stopped += [int]$processId
    } catch {
    }
  }

  Remove-PidRecord

  if ($stopped.Count -eq 0) {
    Write-Host "[Wechat2Codex] No running service was found on port $port."
    return
  }

  Write-Host "[Wechat2Codex] Stopped process id(s): $($stopped -join ', ')"
}

function Get-AutoStartFilePath {
  $startupDir = [Environment]::GetFolderPath("Startup")
  return (Join-Path $startupDir "$TaskName.vbs")
}

function Install-AutoStartTask {
  $scriptPath = Join-Path $PSScriptRoot "wechat2codex-service.ps1"
  $launcherPath = Get-AutoStartFilePath
  $escapedScriptPath = $scriptPath.Replace('"', '""')
  $content = @"
Set shell = CreateObject("WScript.Shell")
shell.Run "powershell.exe -NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$escapedScriptPath"" -ServiceAction Start", 0, False
"@

  Set-Content -Path $launcherPath -Value $content -Encoding ASCII
  Write-Host "[Wechat2Codex] Installed autostart launcher:"
  Write-Host "  $launcherPath"
}

function Uninstall-AutoStartTask {
  $launcherPath = Get-AutoStartFilePath
  if (-not (Test-Path $launcherPath)) {
    Write-Host "[Wechat2Codex] Autostart launcher '$TaskName' is not installed."
    return
  }

  Remove-Item -Path $launcherPath -Force
  Write-Host "[Wechat2Codex] Removed autostart launcher:"
  Write-Host "  $launcherPath"
}

function Show-Status {
  $port = Get-ServicePort
  $pidRecord = Get-PidRecord
  $isHealthy = Test-ServiceHealthy
  $launcherPath = Get-AutoStartFilePath

  Write-Host "[Wechat2Codex] Project root: $(Get-ProjectRoot)"
  Write-Host "[Wechat2Codex] Port: $port"
  Write-Host "[Wechat2Codex] Health: $(if ($isHealthy) { 'healthy' } else { 'not responding' })"
  if ($pidRecord) {
    Write-Host "[Wechat2Codex] PID file: $(Get-PidFilePath)"
    Write-Host "[Wechat2Codex] PID: $($pidRecord.pid)"
  } else {
    Write-Host "[Wechat2Codex] PID: not recorded"
  }
  Write-Host "[Wechat2Codex] Autostart: $(if (Test-Path $launcherPath) { 'installed' } else { 'not installed' })"
  Write-Host "[Wechat2Codex] Autostart file: $launcherPath"
  Write-Host "[Wechat2Codex] STDOUT log: $(Get-StdoutLogPath)"
  Write-Host "[Wechat2Codex] STDERR log: $(Get-StderrLogPath)"
}

switch ($ServiceAction) {
  "Start" {
    Start-ServiceProcess
  }
  "Stop" {
    Stop-ServiceProcess
  }
  "InstallAutoStart" {
    Install-AutoStartTask
  }
  "UninstallAutoStart" {
    Uninstall-AutoStartTask
  }
  "Status" {
    Show-Status
  }
}
