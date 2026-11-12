param(
  [string]$BackendUrl = '',
  [string]$AgentCode = '',
  [string]$AgentToken = '',
  [string]$InstallDir = 'C:\RMSoftSpeed-PrintAgent',
  [string]$LocalSourceDir = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  RMSoftSpeed - 1-Click Windows Print Agent Installer' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

if (-not $BackendUrl) {
  $BackendUrl = (Read-Host 'Enter Website URL (e.g. https://rmsoftkisokprint.vercel.app)').Trim()
}
$BackendUrl = $BackendUrl.Trim().TrimEnd('/')
if (-not $BackendUrl) {
  Write-Host 'ERROR: Backend URL is required.' -ForegroundColor Red
  exit 1
}

if (-not $AgentCode) {
  $inCode = (Read-Host 'Enter Agent Code [SHOP-PC-01]').Trim()
  $AgentCode = if ($inCode) { $inCode } else { 'SHOP-PC-01' }
}

if (-not $AgentToken) {
  $AgentToken = (Read-Host 'Paste AGENT_TOKEN from Admin Dashboard').Trim()
}
if (-not $AgentToken) {
  Write-Host 'ERROR: AGENT_TOKEN is required.' -ForegroundColor Red
  exit 1
}

function Refresh-ProcessPath {
  $machinePath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
  $combined = @($machinePath, $userPath, "$env:ProgramFiles\nodejs", "${env:ProgramFiles(x86)}\nodejs") | Where-Object { $_ }
  $env:Path = ($combined -join ';')
}

function Find-NodeExe {
  Refresh-ProcessPath
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) {
    return $cmd.Source
  }
  foreach ($candidate in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe")) {
    if (Test-Path $candidate) { return $candidate }
  }
  return $null
}

function Get-NodeMajor([string]$nodePath) {
  if (-not $nodePath) { return 0 }
  try {
    $v = (& $nodePath -p "process.versions.node.split('.')[0]" 2>$null).Trim()
    return [int]$v
  } catch {
    return 0
  }
}

# 1. Ensure Node.js >= 18
Write-Host '[1/5] Checking Node.js...' -ForegroundColor Yellow
$nodeExe = Find-NodeExe
$nodeMajor = Get-NodeMajor $nodeExe

if ($nodeMajor -lt 18) {
  Write-Host '      Node.js 18+ not found. Installing Node.js LTS automatically...' -ForegroundColor Gray
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    try {
      & winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent | Out-Null
      $nodeExe = Find-NodeExe
      $nodeMajor = Get-NodeMajor $nodeExe
    } catch {
      Write-Host '      winget install skipped, using direct Node.js MSI...' -ForegroundColor Gray
    }
  }

  if ($nodeMajor -lt 18) {
    $arch = if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }
    $msiUrl = "https://nodejs.org/dist/v20.18.1/node-v20.18.1-$arch.msi"
    $msiPath = Join-Path $env:TEMP "nodejs-lts-$arch.msi"
    Write-Host "      Downloading $msiUrl ..." -ForegroundColor Gray
    Invoke-WebRequest -UseBasicParsing -Uri $msiUrl -OutFile $msiPath
    Write-Host '      Running Node.js installer (please accept prompt if shown)...' -ForegroundColor Gray
    Start-Process msiexec.exe -ArgumentList "/i `"$msiPath`" /passive /norestart" -Wait
    Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
    $nodeExe = Find-NodeExe
    $nodeMajor = Get-NodeMajor $nodeExe
  }
}

if ($nodeMajor -lt 18 -or -not $nodeExe) {
  Write-Host 'ERROR: Could not install Node.js 18+. Please install Node.js from https://nodejs.org and re-run.' -ForegroundColor Red
  exit 1
}
Write-Host "      OK: Node.js found ($nodeExe)" -ForegroundColor Green

# 2. Ensure SumatraPDF.exe
Write-Host '[2/5] Checking SumatraPDF...' -ForegroundColor Yellow
$sumatraCandidates = @(
  (Join-Path $InstallDir 'SumatraPDF\SumatraPDF.exe'),
  "$env:ProgramFiles\SumatraPDF\SumatraPDF.exe",
  "${env:ProgramFiles(x86)}\SumatraPDF\SumatraPDF.exe",
  "$env:LOCALAPPDATA\SumatraPDF\SumatraPDF.exe"
)
$sumatraExe = $sumatraCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $sumatraExe) {
  Write-Host '      Downloading portable SumatraPDF (no wizard needed)...' -ForegroundColor Gray
  $sumatraDir = Join-Path $InstallDir 'SumatraPDF'
  New-Item -ItemType Directory -Force -Path $sumatraDir | Out-Null
  $sumatraZipUrl = if ([Environment]::Is64BitOperatingSystem) {
    'https://www.sumatrapdfreader.org/dl/rel/3.5.2/SumatraPDF-3.5.2-64.zip'
  } else {
    'https://www.sumatrapdfreader.org/dl/rel/3.5.2/SumatraPDF-3.5.2.zip'
  }
  $sumatraZipPath = Join-Path $env:TEMP 'sumatrapdf-portable.zip'
  Invoke-WebRequest -UseBasicParsing -Uri $sumatraZipUrl -OutFile $sumatraZipPath
  Expand-Archive -Path $sumatraZipPath -DestinationPath $sumatraDir -Force
  Remove-Item $sumatraZipPath -Force -ErrorAction SilentlyContinue

  $extractedExe = Get-ChildItem -Path $sumatraDir -Filter 'SumatraPDF*.exe' | Select-Object -First 1
  if (-not $extractedExe) {
    Write-Host 'ERROR: SumatraPDF.exe not found after extracting.' -ForegroundColor Red
    exit 1
  }
  $targetSumatra = Join-Path $sumatraDir 'SumatraPDF.exe'
  if ($extractedExe.FullName -ne $targetSumatra) {
    Move-Item -Path $extractedExe.FullName -Destination $targetSumatra -Force
  }
  $sumatraExe = $targetSumatra
}
Write-Host "      OK: SumatraPDF ready ($sumatraExe)" -ForegroundColor Green

# 3. Stop any existing agent running from $InstallDir
Write-Host '[3/5] Installing Print Agent files...' -ForegroundColor Yellow
try {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like '*src\index.js*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch { }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

if ($LocalSourceDir -and (Test-Path (Join-Path $LocalSourceDir 'src\index.js'))) {
  Write-Host "      Copying files from $LocalSourceDir ..." -ForegroundColor Gray
  Copy-Item -Path (Join-Path $LocalSourceDir 'package.json') -Destination $InstallDir -Force
  if (Test-Path (Join-Path $LocalSourceDir 'package-lock.json')) {
    Copy-Item -Path (Join-Path $LocalSourceDir 'package-lock.json') -Destination $InstallDir -Force
  }
  Copy-Item -Path (Join-Path $LocalSourceDir 'src') -Destination $InstallDir -Recurse -Force
  if (Test-Path (Join-Path $LocalSourceDir 'installer')) {
    Copy-Item -Path (Join-Path $LocalSourceDir 'installer') -Destination $InstallDir -Recurse -Force
  }
} else {
  $zipUrl = "$BackendUrl/downloads/rmsoftspeed-print-agent.zip"
  $zipPath = Join-Path $env:TEMP 'rmsoftspeed-print-agent.zip'
  Write-Host "      Downloading agent package from $zipUrl ..." -ForegroundColor Gray
  Invoke-WebRequest -UseBasicParsing -Uri $zipUrl -OutFile $zipPath
  Expand-Archive -Path $zipPath -DestinationPath $InstallDir -Force
  Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
}

# 4. Write .env and install npm dependencies
Write-Host '[4/5] Configuring connection & dependencies...' -ForegroundColor Yellow
$wsUrl = ($BackendUrl -replace '^http', 'ws') + '/ws/print-agent'
$envLines = @(
  "AGENT_BACKEND_URL=$BackendUrl",
  "AGENT_WS_URL=$wsUrl",
  "AGENT_CODE=$AgentCode",
  "AGENT_TOKEN=$AgentToken",
  "SUMATRA_PDF_PATH=$sumatraExe",
  "AGENT_POLL_INTERVAL_MS=4000",
  "AGENT_HEARTBEAT_INTERVAL_MS=15000",
  "AGENT_HEALTH_PORT=4100"
)
$envContent = ($envLines -join "`n") + "`n"
$envPath = Join-Path $InstallDir '.env'
[System.IO.File]::WriteAllText($envPath, $envContent, (New-Object System.Text.UTF8Encoding $false))

Push-Location $InstallDir
try {
  $npmCmd = Join-Path (Split-Path $nodeExe -Parent) 'npm.cmd'
  if (-not (Test-Path $npmCmd)) { $npmCmd = 'npm.cmd' }
  & cmd.exe /c "`"$npmCmd`" install --omit=dev --no-audit --no-fund"
  if ($LASTEXITCODE -ne 0) {
    throw "npm install failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}
Write-Host '      OK: Configuration saved and dependencies installed.' -ForegroundColor Green

# 5. Configure Auto-Start on Windows Login (Silent background runner) & Start Now
Write-Host '[5/5] Setting up auto-start & starting Print Agent...' -ForegroundColor Yellow
$vbsPath = Join-Path $InstallDir 'start-agent-hidden.vbs'
$vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$InstallDir"
WshShell.Run """$nodeExe"" src\index.js", 0, False
"@
[System.IO.File]::WriteAllText($vbsPath, $vbsContent, [System.Text.Encoding]::ASCII)

$startBat = @"
@echo off
wscript.exe "$vbsPath"
echo RMSoftSpeed Print Agent started in background.
echo Check status at http://127.0.0.1:4100/health
pause
"@
[System.IO.File]::WriteAllText((Join-Path $InstallDir 'Start-Print-Agent.bat'), $startBat, [System.Text.Encoding]::ASCII)

$stopBat = @"
@echo off
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { `$_.CommandLine -like '*src\index.js*' } | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force }"
echo RMSoftSpeed Print Agent stopped.
pause
"@
[System.IO.File]::WriteAllText((Join-Path $InstallDir 'Stop-Print-Agent.bat'), $stopBat, [System.Text.Encoding]::ASCII)

$startupDir = [Environment]::GetFolderPath('Startup')
$startupVbs = Join-Path $startupDir 'RMSoftSpeed-PrintAgent.vbs'
Copy-Item -Path $vbsPath -Destination $startupVbs -Force

Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$vbsPath`""

$health = $null
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  try {
    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:4100/health' -TimeoutSec 2
    if ($health -and $health.status) { break }
  } catch { }
}

Write-Host ''
if ($health -and $health.status) {
  Write-Host '============================================================' -ForegroundColor Green
  Write-Host '  SUCCESS! RMSoftSpeed Print Agent is RUNNING!' -ForegroundColor Green
  Write-Host '============================================================' -ForegroundColor Green
  Write-Host "  Agent Code : $($health.agentCode)" -ForegroundColor White
  Write-Host "  Status     : $($health.status)" -ForegroundColor White
  Write-Host "  Install Dir: $InstallDir" -ForegroundColor White
  Write-Host "  Auto-Start : Enabled on Windows Login" -ForegroundColor White
  if ($health.printers -and $health.printers.Count -gt 0) {
    Write-Host '  Detected Windows Printers:' -ForegroundColor Cyan
    foreach ($p in $health.printers) {
      Write-Host "    - $($p.windowsPrinterName) [$($p.status)]" -ForegroundColor White
    }
  } else {
    Write-Host '  Detected Windows Printers: (none yet - check Windows printer connection)' -ForegroundColor Yellow
  }
  Write-Host ''
  Write-Host '  Next: Go to Admin Panel -> Printers & Agents -> click "Scan Windows Printers"' -ForegroundColor Cyan
} else {
  Write-Host 'WARNING: Agent started, but health check at http://127.0.0.1:4100/health did not respond in 15s.' -ForegroundColor Yellow
  Write-Host "Check logs in: $InstallDir\logs" -ForegroundColor Yellow
}
Write-Host ''
