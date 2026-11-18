param(
  [string]$BackendUrl = '',
  [string]$AgentCode = '',
  [string]$AgentToken = '',
  [string]$InstallDir = 'C:\RMSoftSpeed-PrintAgent',
  [string]$LocalSourceDir = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding $false

function Test-HasForbiddenChars([string]$Value) {
  return ($Value -match '[\r\n\x00-\x1F\x7F"''`$;&|<>]')
}

function Assert-ValidBackendUrl([string]$Url) {
  if (-not $Url -or (Test-HasForbiddenChars $Url) -or ($Url -match '\s')) {
    throw 'Backend URL contains forbidden characters or whitespace.'
  }
  $parsed = $null
  if (-not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$parsed)) {
    throw 'Backend URL is not a valid absolute URL.'
  }
  if ($parsed.UserInfo) {
    throw 'Backend URL must not contain embedded credentials.'
  }
  $scheme = $parsed.Scheme.ToLowerInvariant()
  $hostName = $parsed.Host.ToLowerInvariant()
  $isLoopback = ($hostName -eq 'localhost' -or $hostName -eq '127.0.0.1')
  if ($scheme -eq 'https') {
    return
  }
  if ($scheme -eq 'http' -and $isLoopback) {
    return
  }
  throw 'Backend URL must use https:// (http:// is permitted only for localhost or 127.0.0.1).'
}

function Assert-ValidAgentCode([string]$Code) {
  if (-not ($Code -cmatch '^[A-Za-z0-9._-]{2,64}$')) {
    throw 'Agent Code must match ^[A-Za-z0-9._-]{2,64}$ (no spaces, quotes, or control characters).'
  }
}

function Assert-ValidAgentToken([string]$Token) {
  if (-not ($Token -cmatch '^[A-Za-z0-9._-]{16,256}$')) {
    throw 'AGENT_TOKEN must match ^[A-Za-z0-9._-]{16,256}$ (no spaces, quotes, or control characters).'
  }
}

function Assert-ValidInstallDir([string]$Dir) {
  if (-not $Dir -or (Test-HasForbiddenChars $Dir)) {
    throw 'InstallDir contains forbidden characters.'
  }
}

function Assert-ValidAuthenticodeSignature([string]$FilePath, [string]$Label) {
  $sig = Get-AuthenticodeSignature -FilePath $FilePath
  if (-not $sig -or $sig.Status -ne 'Valid') {
    $statusText = if ($sig) { "$($sig.Status): $($sig.StatusMessage)" } else { 'No signature' }
    Remove-Item -Path $FilePath -Force -ErrorAction SilentlyContinue
    throw "Authenticode signature verification failed for $Label ($statusText). Aborting installation."
  }
  Write-Host "      Verified Authenticode signature for $Label ($($sig.SignerCertificate.Subject))" -ForegroundColor Gray
}

function Stop-ScopedAgentProcesses([string]$TargetDir) {
  $normalizedDir = $TargetDir.TrimEnd('\')
  try {
    Stop-ScheduledTask -TaskName 'RMSoftSpeed-PrintAgent' -ErrorAction SilentlyContinue
  } catch { }
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
      Where-Object {
        $_.CommandLine -and
        $_.CommandLine -like '*src\index.js*' -and
        $_.CommandLine -like "*$normalizedDir*"
      }
    foreach ($p in $procs) {
      $procId = [int]$p.ProcessId
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
  } catch { }
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  RMSoftSpeed - 1-Click Windows Print Agent Installer' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

Assert-ValidInstallDir $InstallDir

if (-not $BackendUrl) {
  $BackendUrl = (Read-Host 'Enter Website URL (e.g. https://rmsoftkioskprint.vercel.app)').Trim()
}
$BackendUrl = $BackendUrl.Trim().TrimEnd('/')
try {
  Assert-ValidBackendUrl $BackendUrl
} catch {
  Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}

if (-not $AgentCode) {
  $inCode = (Read-Host 'Enter Agent Code [SHOP-PC-01]').Trim()
  $AgentCode = if ($inCode) { $inCode } else { 'SHOP-PC-01' }
}
$AgentCode = $AgentCode.Trim()
try {
  Assert-ValidAgentCode $AgentCode
} catch {
  Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}

# Prefer environment variable over CLI argument to avoid leaking token in process list
if (-not $AgentToken -and $env:AGENT_TOKEN) {
  $AgentToken = $env:AGENT_TOKEN.Trim()
}
if (-not $AgentToken) {
  $secToken = Read-Host 'Paste AGENT_TOKEN from Admin Dashboard' -AsSecureString
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secToken)
  try {
    $AgentToken = ([System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)).Trim()
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}
$AgentToken = $AgentToken.Trim()
try {
  Assert-ValidAgentToken $AgentToken
} catch {
  Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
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

# 1. Ensure Node.js >= 20
Write-Host '[1/5] Checking Node.js...' -ForegroundColor Yellow
$nodeExe = Find-NodeExe
$nodeMajor = Get-NodeMajor $nodeExe

if ($nodeMajor -lt 20) {
  Write-Host '      Node.js 20+ not found. Installing Node.js 20 LTS automatically...' -ForegroundColor Gray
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

  if ($nodeMajor -lt 20) {
    $arch = if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }
    $msiUrl = "https://nodejs.org/dist/v20.19.0/node-v20.19.0-$arch.msi"
    $msiPath = Join-Path $env:TEMP "nodejs-lts-$arch.msi"
    Write-Host "      Downloading $msiUrl ..." -ForegroundColor Gray
    Invoke-WebRequest -UseBasicParsing -Uri $msiUrl -OutFile $msiPath
    Assert-ValidAuthenticodeSignature -FilePath $msiPath -Label 'Node.js MSI'
    Write-Host '      Running Node.js installer (please accept prompt if shown)...' -ForegroundColor Gray
    Start-Process msiexec.exe -ArgumentList "/i `"$msiPath`" /passive /norestart" -Wait
    Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
    $nodeExe = Find-NodeExe
    $nodeMajor = Get-NodeMajor $nodeExe
  }
}

if ($nodeMajor -lt 20 -or -not $nodeExe) {
  Write-Host 'ERROR: Could not install Node.js 20+. Please install Node.js 20 LTS from https://nodejs.org and re-run.' -ForegroundColor Red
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
  Assert-ValidAuthenticodeSignature -FilePath $extractedExe.FullName -Label 'SumatraPDF.exe'
  $targetSumatra = Join-Path $sumatraDir 'SumatraPDF.exe'
  if ($extractedExe.FullName -ne $targetSumatra) {
    Move-Item -Path $extractedExe.FullName -Destination $targetSumatra -Force
  }
  $sumatraExe = $targetSumatra
}
Write-Host "      OK: SumatraPDF ready ($sumatraExe)" -ForegroundColor Green

# 3. Stop any existing agent running strictly from $InstallDir
Write-Host '[3/5] Installing Print Agent files...' -ForegroundColor Yellow
Stop-ScopedAgentProcesses -TargetDir $InstallDir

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
  $shaUrl = "$zipUrl.sha256"
  $zipPath = Join-Path $env:TEMP 'rmsoftspeed-print-agent.zip'
  Write-Host "      Downloading agent package from $zipUrl ..." -ForegroundColor Gray
  Invoke-WebRequest -UseBasicParsing -Uri $zipUrl -OutFile $zipPath

  # Verify SHA-256 manifest if published alongside the release archive
  try {
    $shaResp = Invoke-WebRequest -UseBasicParsing -Uri $shaUrl -ErrorAction Stop
    $expectedHash = ($shaResp.Content.Trim() -split '\s+')[0].ToLowerInvariant()
    if ($expectedHash -match '^[a-f0-9]{64}$') {
      $actualHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($actualHash -ne $expectedHash) {
        Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
        throw "SHA-256 checksum mismatch for rmsoftspeed-print-agent.zip (expected $expectedHash, got $actualHash)"
      }
      Write-Host '      Verified SHA-256 checksum for agent package.' -ForegroundColor Gray
    }
  } catch {
    if ($_.Exception.Message -like 'SHA-256 checksum mismatch*') {
      throw
    }
    Write-Host '      Note: Optional .sha256 manifest not available on server; continuing.' -ForegroundColor Gray
  }

  Expand-Archive -Path $zipPath -DestinationPath $InstallDir -Force
  Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
}

# 4. Write .env (hardened NTFS ACLs) and install npm dependencies
Write-Host '[4/5] Configuring connection & dependencies...' -ForegroundColor Yellow
$wsUrl = ($BackendUrl -replace '^http', 'ws') + '/ws/print-agent'
$envLines = @(
  "AGENT_BACKEND_URL=$BackendUrl",
  "AGENT_WS_URL=$wsUrl",
  "AGENT_CODE=$AgentCode",
  "AGENT_TOKEN=$AgentToken",
  "SUMATRA_PDF_PATH=$sumatraExe",
  "AGENT_POLL_INTERVAL_MS=2000",
  "AGENT_HEARTBEAT_INTERVAL_MS=15000",
  "AGENT_HEALTH_PORT=4100"
)
$envContent = ($envLines -join "`n") + "`n"
$envPath = Join-Path $InstallDir '.env'
[System.IO.File]::WriteAllText($envPath, $envContent, $Utf8NoBom)

# Lock down .env permissions immediately using locale-independent SIDs so other local users cannot read AGENT_TOKEN
$currentIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
try {
  & icacls "$envPath" /inheritance:r /grant:r "$($currentIdentity):(R,W)" "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "      WARNING: icacls exited with code $LASTEXITCODE on $envPath" -ForegroundColor Yellow
  }
} catch {
  Write-Host "      WARNING: Failed to tighten NTFS ACLs on $envPath ($($_.Exception.Message))" -ForegroundColor Yellow
}

Push-Location $InstallDir
try {
  $npmCmd = Join-Path (Split-Path $nodeExe -Parent) 'npm.cmd'
  if (-not (Test-Path $npmCmd)) { $npmCmd = 'npm.cmd' }
  if (Test-Path (Join-Path $InstallDir 'package-lock.json')) {
    & $npmCmd ci --omit=dev --no-audit --no-fund
  } else {
    & $npmCmd install --omit=dev --no-audit --no-fund
  }
  if ($LASTEXITCODE -ne 0) {
    throw "npm dependency installation failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}
Write-Host '      OK: Configuration saved (ACL-hardened) and dependencies installed.' -ForegroundColor Green

# 5. Configure Auto-Start (Scheduled Task with auto-restart, falling back to Startup .vbs) & Start Now
Write-Host '[5/5] Setting up auto-start & starting Print Agent...' -ForegroundColor Yellow
$entryScript = Join-Path $InstallDir 'src\index.js'
$vbsPath = Join-Path $InstallDir 'start-agent-hidden.vbs'
$vbsLines = @(
  'Set WshShell = CreateObject("WScript.Shell")',
  "WshShell.CurrentDirectory = `"$InstallDir`"",
  "WshShell.Run `"`"`"$nodeExe`"`" `"`"$entryScript`"`"`", 0, False"
)
[System.IO.File]::WriteAllText($vbsPath, ($vbsLines -join "`r`n") + "`r`n", $Utf8NoBom)

$startBatLines = @(
  '@echo off',
  "wscript.exe `"$vbsPath`"",
  'echo RMSoftSpeed Print Agent started in background.',
  'echo Check status at http://127.0.0.1:4100/health',
  'pause'
)
[System.IO.File]::WriteAllText((Join-Path $InstallDir 'Start-Print-Agent.bat'), ($startBatLines -join "`r`n") + "`r`n", $Utf8NoBom)

$escapedInstallDirForLike = $InstallDir.TrimEnd('\').Replace("'", "''")
$stopBatLines = @(
  '@echo off',
  "powershell -NoProfile -Command `"Stop-ScheduledTask -TaskName 'RMSoftSpeed-PrintAgent' -ErrorAction SilentlyContinue; Get-CimInstance Win32_Process -Filter \`"Name='node.exe'\`" | Where-Object { `$_.CommandLine -like '*src\index.js*' -and `$_.CommandLine -like '*$escapedInstallDirForLike*' } | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }`"",
  'echo RMSoftSpeed Print Agent stopped.',
  'pause'
)
[System.IO.File]::WriteAllText((Join-Path $InstallDir 'Stop-Print-Agent.bat'), ($stopBatLines -join "`r`n") + "`r`n", $Utf8NoBom)

$taskName = 'RMSoftSpeed-PrintAgent'
$autoStartMode = 'Scheduled Task (auto-restart enabled)'
$taskRegistered = $false

try {
  $action = New-ScheduledTaskAction -Execute $nodeExe -Argument "`"$entryScript`"" -WorkingDirectory $InstallDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentIdentity
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

  Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description 'RMSoftSpeed Local Windows Print Agent' `
    -Force | Out-Null

  Start-ScheduledTask -TaskName $taskName
  $taskRegistered = $true
} catch {
  Write-Host "      Scheduled Task registration unavailable ($($_.Exception.Message)); falling back to Startup folder..." -ForegroundColor Yellow
  $autoStartMode = 'Windows Startup folder (.vbs fallback)'
  $startupDir = [Environment]::GetFolderPath('Startup')
  $startupVbs = Join-Path $startupDir 'RMSoftSpeed-PrintAgent.vbs'
  Copy-Item -Path $vbsPath -Destination $startupVbs -Force
  Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$vbsPath`""
}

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
  Write-Host "  Auto-Start : $autoStartMode" -ForegroundColor White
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
