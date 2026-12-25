# Moves the Windows pagefile off the full system drive onto D: and lets Windows
# size it automatically. Run from an elevated PowerShell:
#
#   powershell -ExecutionPolicy Bypass -NoProfile -File scripts\configure-pagefile.ps1
#
# Why: C: has 0 bytes free and its pagefile is pinned at a fixed 16 GB, so the
# commit limit (RAM + pagefile) could never grow. esbuild/V8 then failed with
# "VirtualAlloc failed errno=1455" / "MemoryChunk allocation failed".
#
# Takes effect after a restart. After rebooting you can delete the leftover
# C:\pagefile.sys (16 GB) since nothing uses it any more.
$ErrorActionPreference = 'Continue'
$log = Join-Path $PSScriptRoot '..\tools\.tmp\pagefile-change.log'
$log = [System.IO.Path]::GetFullPath($log)
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null

function Write-Log($message) {
  $line = "{0}  {1}" -f (Get-Date -Format 'HH:mm:ss'), $message
  Write-Host $line
  Add-Content -Path $log -Value $line
}

Write-Log '--- configure-pagefile start'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Write-Log "elevated: $isAdmin"
if (-not $isAdmin) {
  Write-Log 'FAILED: not elevated; no changes made'
  exit 1
}

# 1. Let explicit settings win over OS-managed sizing.
try {
  $cs = Get-CimInstance Win32_ComputerSystem
  if ($cs.AutomaticManagedPagefile) {
    Set-CimInstance -InputObject $cs -Property @{ AutomaticManagedPagefile = $false }
    Write-Log 'AutomaticManagedPagefile -> false'
  } else {
    Write-Log 'AutomaticManagedPagefile already false'
  }
} catch {
  Write-Log "WARN: could not change AutomaticManagedPagefile: $($_.Exception.Message)"
}

# 2. Best effort: drop the pagefile entry from C: via WMI.
try {
  Get-CimInstance Win32_PageFileSetting | ForEach-Object {
    Write-Log "existing pagefile: $($_.Name) init=$($_.InitialSize) max=$($_.MaximumSize)"
    if ($_.Name -like 'C:*') {
      Remove-CimInstance -InputObject $_
      Write-Log "removed WMI pagefile entry $($_.Name)"
    }
  }
} catch {
  Write-Log "WARN: WMI pagefile removal failed: $($_.Exception.Message)"
}

# 3. Best effort: add a system-managed pagefile on D:.
try {
  $hasD = Get-CimInstance Win32_PageFileSetting | Where-Object { $_.Name -like 'D:*' }
  if (-not $hasD) {
    New-CimInstance -ClassName Win32_PageFileSetting -Property @{ Name = 'D:\pagefile.sys'; InitialSize = 0; MaximumSize = 0 } | Out-Null
    Write-Log 'created WMI pagefile entry D:\pagefile.sys (system managed)'
  } else {
    Write-Log 'D: pagefile entry already present'
  }
} catch {
  Write-Log "WARN: WMI D: pagefile creation failed: $($_.Exception.Message)"
}

# 4. Authoritative configuration: the MultiString read at boot.
#    "0 0" means system managed.
$mm = 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management'
try {
  $before = (Get-ItemProperty -Path $mm -Name PagingFiles).PagingFiles
  Write-Log "registry PagingFiles before: $($before -join ' | ')"
  Set-ItemProperty -Path $mm -Name PagingFiles -Value @('D:\pagefile.sys 0 0') -Type MultiString
  $after = (Get-ItemProperty -Path $mm -Name PagingFiles).PagingFiles
  Write-Log "registry PagingFiles after:  $($after -join ' | ')"
} catch {
  Write-Log "FAILED: could not write PagingFiles: $($_.Exception.Message)"
  exit 1
}

# 5. Kernel crash dumps need a pagefile on the boot volume; we no longer have
#    one, so disable dumps instead of pointing them at a file that can't exist.
try {
  Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl' -Name CrashDumpEnabled -Value 0 -Type DWord
  Write-Log 'CrashControl.CrashDumpEnabled -> 0 (no boot-volume pagefile)'
} catch {
  Write-Log "WARN: could not set CrashDumpEnabled: $($_.Exception.Message)"
}

Write-Log 'DONE - restart Windows to apply'
