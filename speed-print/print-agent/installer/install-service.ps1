# Installs SPEED PRINT Agent as a Windows Service using NSSM (Non-Sucking Service Manager)
# Note: Services running under LocalSystem may not see per-user mapped printers;
# configure the service Log On account to the shop user account that owns the Canon printer queues.
$ErrorActionPreference = 'Stop'

$Nssm = Get-Command nssm -ErrorAction SilentlyContinue
if (-not $Nssm) {
  Write-Error "NSSM is not installed. Install via 'winget install NSSM.NSSM' or use install-startup-task.ps1 instead."
}

$AgentRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$NodeExe = (Get-Command node).Source
$ServiceName = 'SpeedPrintAgent'

nssm install $ServiceName $NodeExe "`"$AgentRoot\src\index.js`""
nssm set $ServiceName AppDirectory $AgentRoot
nssm set $ServiceName AppStdout "$AgentRoot\logs\service-stdout.log"
nssm set $ServiceName AppStderr "$AgentRoot\logs\service-stderr.log"
nssm set $ServiceName Start SERVICE_AUTO_START
nssm start $ServiceName

Write-Host "Windows Service '$ServiceName' installed and started."

