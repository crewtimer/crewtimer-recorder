import { execFile } from 'child_process';
import path from 'path';

// Keep these checks aligned with scripts/WindowsTime.ps1. This probe never
// starts a service, requests elevation, contacts a peer or changes the clock.
const probe = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = 'HKLM:\SYSTEM\CurrentControlSet\Services\W32Time'
$service = Get-Service W32Time
$domain = (Get-CimInstance Win32_ComputerSystem).PartOfDomain
if ($null -eq $domain) { throw 'Cannot detect domain membership.' }
$managed = (Test-Path 'HKLM:\SOFTWARE\Policies\Microsoft\W32Time') -or $domain
$config = Get-ItemProperty "$root\Config"
$params = Get-ItemProperty "$root\Parameters"
$client = Get-ItemProperty "$root\TimeProviders\NtpClient"
$other = Get-Service ServiceTimeSyncClient -ErrorAction SilentlyContinue
$status = ''
if ($service.Status -eq 'Running') {
  $output = & "$env:SystemRoot\System32\w32tm.exe" /query /status /verbose
  if ($LASTEXITCODE -eq 0) { $status = $output -join [Environment]::NewLine }
}
[pscustomobject]@{
  running = $service.Status -eq 'Running'
  automatic = $service.StartType -eq 'Automatic'
  managed = [bool]$managed
  pendingRepair = $null -ne (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\CrewTimer\StandaloneTimeBackup' -Name PendingRepair -ErrorAction SilentlyContinue)
  otherConfigured = $null -ne $other -and $other.StartType -ne 'Disabled'
  timeSync = $other.Status -eq 'Running'
  type = $params.Type
  peers = $params.NtpServer
  enabled = $client.Enabled -eq 1
  min = $config.MinPollInterval
  max = $config.MaxPollInterval
  phase = $config.MaxAllowedPhaseOffset
  status = $status
} | ConvertTo-Json -Compress
`;

type TimeConfig = {
  running: boolean;
  automatic: boolean;
  managed: boolean;
  timeSync: boolean;
  pendingRepair?: boolean;
  otherConfigured?: boolean;
  type: string;
  peers: string;
  enabled: boolean;
  min: number;
  max: number;
  phase: number;
  status: string;
};

function configurationIssues(c: TimeConfig) {
  const issues: string[] = [];
  if (!c.automatic) issues.push('automatic startup is off');
  if (!c.enabled || c.type?.toUpperCase() !== 'NTP')
    issues.push('standalone NTP client is disabled or misconfigured');
  const peers = (c.peers || '').trim().split(/\s+/).filter(Boolean);
  if (!peers.length) issues.push('no NTP server configured');
  else if (peers.some((p) => !/,0x0*8$/i.test(p)))
    issues.push(
      'check peer flags (recommended 0x8 for adaptive client polling)',
    );
  if (c.min !== 6 || c.max !== 8)
    issues.push('recommended poll range is 64–256 s');
  if (c.phase !== 1) issues.push('recommended phase threshold is 1 s');
  return issues;
}

export function assessTime(c: TimeConfig): string {
  const issues: string[] = [];
  const info: string[] = [];
  if (c.managed) info.push('Domain or policy managed');
  if (c.timeSync && c.running)
    issues.push('Windows Time and Time-Sync are both running');
  if (!c.running) {
    if (c.timeSync)
      return 'Time-Sync is active. Windows Time is stopped. Check the external clock source.';
    return 'Warning: Windows Time is stopped. Verify the PC clock source.';
  }
  if (!c.managed) {
    issues.push(...configurationIssues(c));
    info.push(
      `Poll limits ${2 ** c.min}–${2 ** c.max} s, phase threshold ${c.phase} s`,
    );
  }
  // w32tm uses localized labels. Missing fields mean unknown, never a pass.
  const source = c.status.match(/^Source:[ \t]*(.+)$/im)?.[1].trim();
  const leap = c.status.match(/^Leap Indicator:\s*(\d+)/im)?.[1];
  const error = c.status.match(/^Last Sync Error:\s*(\d+)/im)?.[1];
  const age = c.status.match(
    /^Time since Last Good Sync Time:\s*([\d.,]+)s/im,
  )?.[1];
  const seconds = age ? Number(age.replace(',', '.')) : NaN;
  if (source) info.push(`source ${source}`);
  if (Number.isFinite(seconds))
    info.push(`last sync ${Math.round(seconds)} s ago`);
  if (
    leap === '3' ||
    (error && Number(error) !== 0) ||
    /^(Local CMOS Clock|Free-running System Clock)$/i.test(source || '')
  )
    issues.push('Windows reports no reliable time sync');
  else if (!source || !leap || !error || !Number.isFinite(seconds))
    issues.push('sync status unavailable');
  else if (!c.managed && seconds > 2 * 2 ** c.max)
    issues.push('last sync is older than two maximum polling intervals');
  const label = issues.length
    ? 'Warning: '
    : c.managed
      ? ''
      : 'Recorder settings match. ';
  return label + [...issues, ...info].join(' · ');
}

export type TimeCheck = { message: string; canFix: boolean };

export function assessRepair(c: TimeConfig): TimeCheck {
  const message = assessTime(c);
  if (!message.startsWith('Warning')) return { message, canFix: false };
  const mismatch = !c.running || configurationIssues(c).length > 0;
  let advice = '';
  if (c.managed)
    advice = 'Ask your administrator to check time synchronization.';
  else if (c.timeSync || c.otherConfigured)
    advice = 'Check Time-Sync before changing Windows Time.';
  else if (!mismatch)
    advice =
      'Check network access to the time server and retry the time check.';
  else if (c.pendingRepair)
    advice =
      'A previous repair was interrupted. Run scripts/WindowsTime.ps1 -Restore as administrator before reapplying.';
  return {
    message: advice ? `${message} · ${advice}` : message,
    canFix: !advice,
  };
}

export const powershell = path.win32.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

export function checkWindowsTime(): Promise<TimeCheck> {
  return new Promise((resolve) => {
    execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', probe],
      { windowsHide: true, timeout: 15000, encoding: 'utf8', maxBuffer: 65536 },
      (err, stdout) => {
        if (!err) {
          try {
            const config = JSON.parse(stdout.trim());
            if (
              typeof config.managed === 'boolean' &&
              typeof config.running === 'boolean' &&
              typeof config.pendingRepair === 'boolean' &&
              typeof config.otherConfigured === 'boolean'
            ) {
              resolve(assessRepair(config));
              return;
            }
          } catch {
            /* A blocked probe must not interrupt capture. */
          }
        }
        resolve({
          message:
            'Warning: Windows time check unavailable. Verify the PC clock source.',
          canFix: false,
        });
      },
    );
  });
}
