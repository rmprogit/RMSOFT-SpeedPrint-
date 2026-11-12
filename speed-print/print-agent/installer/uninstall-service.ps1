$ErrorActionPreference = 'SilentlyContinue'
Unregister-ScheduledTask -TaskName 'SpeedPrintLocalAgent' -Confirm:$false
if (Get-Command nssm -ErrorAction SilentlyContinue) {
  nssm stop SpeedPrintAgent
  nssm remove SpeedPrintAgent confirm
}
Write-Host "SPEED PRINT Agent startup task / service removed."

