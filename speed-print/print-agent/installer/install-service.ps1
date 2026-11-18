<#
.SYNOPSIS
  Installs SPEED PRINT Agent as a Windows Service using NSSM (Non-Sucking Service Manager).
.DESCRIPTION
  Runs with automatic NSSM log rotation (5 MB cap) and supports a dedicated least-privilege
  service user account via -ServiceUser (recommended over LocalSystem so per-user printer
  mappings are accessible and privileges remain minimal).
.EXAMPLE
  .\install-service.ps1 -ServiceUser ".\PrintShopUser"
#>
param(
  [string]$ServiceUser = '',
  [SecureString]$ServicePassword = $null
)

$ErrorActionPreference = 'Stop'

$Nssm = Get-Command nssm -ErrorAction SilentlyContinue
if (-not $Nssm) {
  Write-Error "NSSM is not installed. Install via 'winget install NSSM.NSSM' or use install-startup-task.ps1 instead."
}

$AgentRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$NodeExe = (Get-Command node).Source
$ServiceName = 'SpeedPrintAgent'

New-Item -ItemType Directory -Force -Path (Join-Path $AgentRoot 'logs') | Out-Null

function Invoke-Nssm {
  param([string[]]$ArgsList)
  & nssm @ArgsList
  if ($LASTEXITCODE -ne 0) {
    throw "nssm $($ArgsList -join ' ') failed with exit code $LASTEXITCODE"
  }
}

$existingSvc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existingSvc) {
  & nssm stop $ServiceName | Out-Null
  & nssm remove $ServiceName confirm | Out-Null
}

Invoke-Nssm @('install', $ServiceName, $NodeExe, "`"$AgentRoot\src\index.js`"")
Invoke-Nssm @('set', $ServiceName, 'AppDirectory', $AgentRoot)
Invoke-Nssm @('set', $ServiceName, 'AppStdout', "$AgentRoot\logs\service-stdout.log")
Invoke-Nssm @('set', $ServiceName, 'AppStderr', "$AgentRoot\logs\service-stderr.log")
Invoke-Nssm @('set', $ServiceName, 'AppRotateFiles', '1')
Invoke-Nssm @('set', $ServiceName, 'AppRotateOnline', '1')
Invoke-Nssm @('set', $ServiceName, 'AppRotateBytes', '5242880')
Invoke-Nssm @('set', $ServiceName, 'Start', 'SERVICE_AUTO_START')

if ($ServiceUser) {
  if (-not $ServicePassword) {
    $ServicePassword = Read-Host "Enter password for least-privilege service account '$ServiceUser'" -AsSecureString
  }
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($ServicePassword)
  try {
    $plainPass = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    Invoke-Nssm @('set', $ServiceName, 'ObjectName', $ServiceUser, $plainPass)
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
  $envPath = Join-Path $AgentRoot '.env'
  if (Test-Path $envPath) {
    & icacls "$envPath" /grant "$($ServiceUser):(R)" | Out-Null
  }
} else {
  Write-Host 'Note: Running under default LocalSystem. For least-privilege operation and per-user mapped printers,' -ForegroundColor Yellow
  Write-Host '      re-run with -ServiceUser ".\ShopPrintAccount" or configure the service Log On account in services.msc.' -ForegroundColor Yellow
}

Invoke-Nssm @('start', $ServiceName)

Write-Host "Windows Service '$ServiceName' installed and started (log rotation: 5 MB)."

