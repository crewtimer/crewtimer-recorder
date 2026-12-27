import { execFile } from 'child_process';
import { dialog, ipcMain } from 'electron';
import { nativeVideoRecorder } from 'crewtimer_video_recorder';
import { getMainWindow } from '../mainWindow';
import { checkWindowsTime, powershell, TimeCheck } from './windows-time';
import setup from '../../../scripts/WindowsTime.ps1';

let busy = false;
export const timeRepairActive = () => busy;

export function reportTime(check: TimeCheck) {
  const subsystem = 'Windows Time';
  console.log(`Event: ${subsystem}: ${check.message}`);
  getMainWindow()?.webContents.send('native-message', {
    sender: 'sysevent',
    content: {
      tsMilli: Date.now(),
      subsystem,
      message: check.message,
      canFixTime: check.canFix,
    },
  });
}

// Only the build-time script is elevated. Never interpolate IPC data or read
// commands from a writable file after the user has approved the dialog.
function applySettings(): Promise<number> {
  const command = Buffer.from(
    `& {\n${setup}\n} -Apply -FromRecorder`,
    'utf16le',
  ).toString('base64');
  const launch = `
 $ErrorActionPreference='Stop'
 try {
   $child=Start-Process -FilePath "$PSHOME\\powershell.exe" -ArgumentList '-NoProfile -NonInteractive -EncodedCommand ${command}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru
   exit $child.ExitCode
 } catch {
   if ($_.Exception.NativeErrorCode -eq 1223 -or $_.Exception.InnerException.NativeErrorCode -eq 1223) {exit 1223}
   exit 1
 }`;
  return new Promise((resolve) => {
    execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', launch],
      { windowsHide: true },
      (err) => resolve(err ? Number(err.code) : 0),
    );
  });
}

function idle() {
  const status = nativeVideoRecorder({ op: 'recording-status' });
  return (
    status.status === 'OK' &&
    (!('recording' in status) || status.recording === false)
  );
}

if (process.platform === 'win32') {
  ipcMain.handle('windows-time', async (event, action: unknown) => {
    const win = getMainWindow();
    if (
      !win ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      (action !== 'check' && action !== 'apply')
    )
      throw Error('Invalid time request');
    if (action === 'check') {
      reportTime(await checkWindowsTime());
      return;
    }
    if (busy) throw Error('A Windows Time change is already in progress.');
    busy = true;
    try {
      if (!idle()) throw Error('Stop recording before changing Windows Time.');
      const current = await checkWindowsTime();
      if (!current.canFix) {
        reportTime(current);
        return;
      }
      const result = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Windows Time',
        message: 'Apply recommended Windows Time settings to this PC?',
        detail:
          'This replaces your NTP servers with time.cloudflare.com, enables automatic Windows Time startup and sets adaptive polling to 64–256 seconds with a 1-second phase threshold.\n\nWindows will restart the time service and may change the PC clock immediately. Do not proceed if you use a dedicated time server or other clock software.\n\nSetup saves a rollback copy during repair and keeps the original backup. Windows will ask for administrator approval.',
        buttons: ['Cancel', 'Apply fix'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (result.response !== 1) return;
      if (!idle()) throw Error('Stop recording before changing Windows Time.');
      const code = await applySettings();
      if (code === 1223) return;
      const updated = await checkWindowsTime();
      let { message } = updated;
      if (code !== 0)
        message =
          (code === 20
            ? 'Warning: Cannot reach time.cloudflare.com. Check NTP access. No settings changed. '
            : 'Warning: Windows Time setup failed. Check administrator permissions and clock settings. ') +
          message;
      else if (!message.startsWith('Warning'))
        message = `Settings applied. ${message}`;
      reportTime({ ...updated, message });
    } finally {
      busy = false;
    }
  });
}
