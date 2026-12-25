# Post-restart check for the pagefile move. Run elevated:
#
#   powershell -ExecutionPolicy Bypass -NoProfile -File scripts\verify-pagefile.ps1
#   powershell -ExecutionPolicy Bypass -NoProfile -File scripts\verify-pagefile.ps1 -DeleteOld
#
# -DeleteOld removes the now-unused C:\pagefile.sys, recovering ~16 GB on C:.
param([switch]$DeleteOld)

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

Write-Host '--- configured pagefiles'
Get-CimInstance Win32_PageFileSetting | Select-Object Name, InitialSize, MaximumSize | Format-Table -AutoSize

Write-Host '--- pagefiles in use'
Get-CimInstance Win32_PageFileUsage | Select-Object Name, AllocatedBaseSize, CurrentUsage, PeakUsage | Format-Table -AutoSize

Write-Host '--- memory budget'
Get-CimInstance Win32_OperatingSystem | Select-Object `
  @{n = 'RAM_GB'; e = { [math]::Round($_.TotalVisibleMemorySize / 1MB, 1) } },
  @{n = 'CommitLimit_GB'; e = { [math]::Round($_.TotalVirtualMemorySize / 1MB, 1) } },
  @{n = 'CommitFree_GB'; e = { [math]::Round($_.FreeVirtualMemory / 1MB, 2) } },
  @{n = 'FreeRAM_GB'; e = { [math]::Round($_.FreePhysicalMemory / 1MB, 2) } } | Format-List

Write-Host '--- drives'
Get-PSDrive C, D | Select-Object Name, @{n = 'FreeGB'; e = { [math]::Round($_.Free / 1GB, 2) } } | Format-Table -AutoSize

$old = 'C:\pagefile.sys'
if (Test-Path -LiteralPath $old) {
  $size = [math]::Round((Get-Item -LiteralPath $old -Force).Length / 1GB, 1)
  Write-Host "leftover $old = $size GB"
  if ($DeleteOld) {
    if (-not $isAdmin) {
      Write-Host 'FAILED: deleting the old pagefile needs an elevated shell'
      exit 1
    }
    try {
      Remove-Item -LiteralPath $old -Force -ErrorAction Stop
      Write-Host "deleted $old, C: should now have ~$size GB more free"
    } catch {
      Write-Host "FAILED to delete ${old}: $($_.Exception.Message)"
    }
  } else {
    Write-Host "run again with -DeleteOld (elevated) to recover that space"
  }
} else {
  Write-Host 'no leftover C:\pagefile.sys'
}
