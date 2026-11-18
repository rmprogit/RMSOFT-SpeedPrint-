param(
  [string]$InstallDir = 'C:\RMSoftSpeed-PrintAgent'
)

$ErrorActionPreference = 'SilentlyContinue'

# 1. Remove Scheduled Tasks
foreach ($taskName in @('SpeedPrintLocalAgent', 'RMSoftSpeed-PrintAgent')) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
}

# 2. Remove NSSM Windows Service if present
if (Get-Command nssm -ErrorAction SilentlyContinue) {
  nssm stop SpeedPrintAgent
  nssm remove SpeedPrintAgent confirm
}

# 3. Remove Startup folder VBS launcher if present
$startupDir = [Environment]::GetFolderPath('Startup')
$startupVbs = Join-Path $startupDir 'RMSoftSpeed-PrintAgent.vbs'
if (Test-Path $startupVbs) {
  Remove-Item -Path $startupVbs -Force -ErrorAction SilentlyContinue
}

# 4. Stop running agent node.exe processes strictly scoped to InstallDir / local agent dir
$scriptParent = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$targetDirs = @($InstallDir.TrimEnd('\'), $scriptParent.TrimEnd('\')) | Select-Object -Unique

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object {
    $cmd = $_.CommandLine
    $cmd -and ($cmd -like '*src\index.js*') -and ($targetDirs | Where-Object { $cmd -like "*$_*" })
  } |
  ForEach-Object {
    $procId = [int]$_.ProcessId
    $procObj = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($procObj) {
      $null = $procObj.CloseMainWindow()
      if (-not $procObj.WaitForExit(5000)) {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      }
    }
  }

Write-Host 'SPEED PRINT Agent startup task, service, Startup VBS, and running process removed.'

