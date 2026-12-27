<#
Standalone Windows recorder time setup. Run without arguments to inspect.
Run from an elevated PowerShell with -Apply or -Restore while not recording.
-Apply replaces Speed-Soft Time-Sync if installed. Check for other third-party
clock software first. Windows can still step large errors. No PTP changes.
#>
[CmdletBinding()]
param([switch]$Apply, [switch]$Restore, [switch]$Resume, [switch]$FromRecorder)
$ErrorActionPreference = 'Stop'
if ($Resume) { $Apply = $true }
if ($Apply -and $Restore) { throw 'Choose either Apply or Restore.' }
$root = 'HKLM:\SYSTEM\CurrentControlSet\Services'
$base = "$root\W32Time"
$backup = 'HKLM:\SOFTWARE\CrewTimer\StandaloneTimeBackup'
$server = 'time.cloudflare.com'
$client = 'ServiceTimeSyncClient'
$hasClient = Test-Path "$root\$client"
$services = @('W32Time')
if ($hasClient) { $services += $client }
$settings = @(
    @('Parameters','Type'), @('Parameters','NtpServer'),
    @('Config','MinPollInterval'), @('Config','MaxPollInterval'),
    @('Config','MaxAllowedPhaseOffset'), @('TimeProviders\NtpClient','Enabled')
)
$domain = (Get-CimInstance Win32_ComputerSystem).PartOfDomain
if ($FromRecorder) {
    if (!$Apply -or $Resume -or $Restore -or $null -eq $domain) { throw 'Invalid Recorder request.' }
    if ($hasClient) {
        $other = Get-Service -Name $client
        if ($other.Status -ne 'Stopped' -or $other.StartType -ne 'Disabled') { throw 'Time-Sync is configured.' }
        $services = @('W32Time')
        $hasClient = $false
    }
}
function Show-ClockSetup {
    Write-Output "Domain joined = $domain"
    Get-Service -Name $services | Format-Table Name, Status, StartType
    foreach ($entry in $settings) {
        $value = Get-ItemPropertyValue -LiteralPath "$base\$($entry[0])" -Name $entry[1]
        Write-Output "$($entry[1]) = $value"
    }
    if ((Get-Service W32Time).Status -eq 'Running') { & "$env:SystemRoot\System32\w32tm.exe" /query /status /verbose }
}
if (!$Apply -and !$Restore) {
    Show-ClockSetup
    & "$env:SystemRoot\System32\w32tm.exe" /stripchart /computer:time.cloudflare.com /dataonly /samples:5
    exit $LASTEXITCODE
}
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run from an administrator PowerShell.' }
if ($domain -or (Test-Path 'HKLM:\SOFTWARE\Policies\Microsoft\W32Time')) { throw 'This script is for unmanaged standalone PCs.' }

# Keep the original pre-install configuration across subsequent repairs.
# A pending repair takes precedence on restore after an interrupted run.
$slot = 'Original'
$pending = Get-ItemProperty -LiteralPath $backup -Name PendingRepair -ErrorAction SilentlyContinue
if ($pending) {
    if (!$Restore) { throw 'An interrupted repair needs -Restore first.' }
    $slot = 'PendingRepair'
}
function Restore-ClockSetup {
    $state = Get-ItemPropertyValue -LiteralPath $backup -Name $slot | ConvertFrom-Json
    Stop-Service -Name W32Time
    foreach ($entry in $settings) {
        $name = $entry[1]
        Set-ItemProperty -LiteralPath "$base\$($entry[0])" -Name $name -Value $state.$name
    }
    foreach ($name in $services) {
        $service = $state.$name
        if (!$service -or !(Test-Path "$root\$name")) { continue }
        $mode = switch ($service.Start) { 2 {'Automatic'} 3 {'Manual'} 4 {'Disabled'} default {throw 'Unknown startup mode'} }
        Set-Service -Name $name -StartupType $mode
        if ($service.Delayed) { Set-ItemProperty -LiteralPath "$root\$name" -Name DelayedAutoStart -Value 1 }
        if ($service.Running) { Start-Service -Name $name }
    }
    Remove-ItemProperty -LiteralPath $backup -Name $slot
}
if ($Restore) { Restore-ClockSetup; Show-ClockSetup; exit 0 }
$saved = Get-ItemProperty -LiteralPath $backup -Name Original -ErrorAction SilentlyContinue
if ($Resume -and !$saved) { throw 'No configuration to resume.' }
if ($saved -and $FromRecorder) {
    $slot = 'PendingRepair'
} elseif ($saved -and !$Resume) {
    throw 'A saved configuration already exists. Use -Restore before applying again.'
}
$probe = & "$env:SystemRoot\System32\w32tm.exe" /stripchart /computer:time.cloudflare.com /dataonly /samples:3
$probe
if ($LASTEXITCODE -ne 0 -or !($probe -match '[+-]\d+[.,]\d+s')) {
    if ($FromRecorder) { exit 20 }
    throw 'Cloudflare NTP probe failed. No settings changed.'
}
if (!$Resume) {
$original = @{}
foreach ($entry in $settings) {
    $original[$entry[1]] = Get-ItemPropertyValue -LiteralPath "$base\$($entry[0])" -Name $entry[1]
}
foreach ($name in $services) {
    $info = Get-ItemProperty -LiteralPath "$root\$name"
    $original[$name] = @{Start=$info.Start; Delayed=$info.DelayedAutoStart; Running=((Get-Service $name).Status -eq 'Running')}
}
if (!(Test-Path $backup)) { New-Item -Path $backup -Force | Out-Null }
New-ItemProperty -LiteralPath $backup -Name $slot -PropertyType String -Value ($original | ConvertTo-Json) | Out-Null
}
try {
    if ($hasClient) {
        Stop-Service -Name $client
        Set-Service -Name $client -StartupType Disabled
    }
    Stop-Service -Name W32Time
    # Client mode 0x8 uses adaptive polling. Poll bounds are powers of two seconds.
    Set-ItemProperty "$base\Parameters" -Name Type -Value 'NTP'
    Set-ItemProperty "$base\Parameters" -Name NtpServer -Value "$server,0x8"
    Set-ItemProperty "$base\TimeProviders\NtpClient" -Name Enabled -Value 1
    Set-ItemProperty "$base\Config" -Name MinPollInterval -Value 6
    Set-ItemProperty "$base\Config" -Name MaxPollInterval -Value 8
    Set-ItemProperty "$base\Config" -Name MaxAllowedPhaseOffset -Value 1
    Set-Service -Name W32Time -StartupType Automatic
    Start-Service -Name W32Time
    & "$env:SystemRoot\System32\w32tm.exe" /resync /rediscover /nowait
    $deadline = (Get-Date).AddSeconds(90)
    do {
        Start-Sleep -Seconds 3
        $source = (& "$env:SystemRoot\System32\w32tm.exe" /query /status /verbose) -join ' '
        if ($LASTEXITCODE -eq 0 -and $source -match '\btime\.cloudflare\.com\b') {
            Show-ClockSetup
            if ($slot -eq 'PendingRepair') { Remove-ItemProperty -LiteralPath $backup -Name $slot }
            exit 0
        }
    } while ((Get-Date) -lt $deadline)
    throw "Windows did not select Cloudflare. Source was $source."
} catch {
    Write-Warning "Restoring prior settings after failure. $_"
    Restore-ClockSetup
    throw
}
