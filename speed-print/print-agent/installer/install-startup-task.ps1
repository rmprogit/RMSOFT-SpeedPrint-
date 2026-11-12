# Registers SPEED PRINT Agent to auto-start on Windows logon (with automatic restart on failure)
# Run as Administrator in PowerShell
$ErrorActionPreference = 'Stop'

$AgentRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$NodeExe = (Get-Command node).Source
$EntryScript = Join-Path $AgentRoot 'src\index.js'
$TaskName = 'SpeedPrintLocalAgent'

$Action = New-ScheduledTaskAction -Execute $NodeExe -Argument "`"$EntryScript`"" -WorkingDirectory $AgentRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description 'SPEED PRINT Local Windows Print Agent' `
  -Force

Write-Host "Scheduled Task '$TaskName' installed. Starting now..."
Start-ScheduledTask -TaskName $TaskName

