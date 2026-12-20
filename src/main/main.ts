/* eslint global-require: off, no-console: off, promise/always-return: off */

/**
 * This module executes inside of electron's main process. You can start
 * electron renderer process from here and communicate with the other processes
 * through IPC.
 *
 * When running `npm run build` or `npm run build:main`, this file is compiled to
 * `./src/main.js` using webpack. This gives us some performance wins.
 */
import './dll-path';
import path from 'path';
import {
  app,
  BrowserWindow,
  nativeTheme,
  screen,
  session,
  shell,
} from 'electron';
import electronDebug from 'electron-debug';
import {
  requestLocalNetworkPermission,
  setLogFile,
  setNativeMessageCallback,
} from 'crewtimer_video_recorder';
import MenuBuilder from './menu';
import { resolveHtmlPath } from './util';
import { getStoredValue } from './store/store';
import './msgbus/msgbus-main';
import { stopRecorder, initRecorder } from './recorder/recorder-main';
import { setMainWindow } from './mainWindow';
import './util/fileops-handler';
import { checkWindowsTime } from './util/windows-time';
import { sendRecorderExit } from './util/status-handler';
import { onPropertyChange } from '../renderer/store/StoreUtil';

// Drives prefers-color-scheme, so MUI, the markdown CSS and scrollbars all follow the in-app choice
const applyThemeMode = () => {
  nativeTheme.themeSource = getStoredValue<'system' | 'light' | 'dark'>(
    'themeMode',
    'system',
  );
};
onPropertyChange('themeMode', applyThemeMode);
applyThemeMode();

let mainWindow: BrowserWindow | null = null;

if (process.env.NODE_ENV === 'production') {
  const sourceMapSupport = require('source-map-support');
  sourceMapSupport.install();
}

const isDebug =
  process.env.NODE_ENV === 'development' || process.env.DEBUG_PROD === 'true';

if (isDebug) {
  electronDebug();
}

// Keep the previous session's log, then start a fresh one.  The native
// recorder writes to the same file, so both writers must append; a plain
// write stream overwrites the native output at its own file offset.
const logFilePath = path.join(app.getPath('userData'), 'applog.txt');
const prevLogFilePath = path.join(app.getPath('userData'), 'applog.prev.txt');
try {
  require('fs').renameSync(logFilePath, prevLogFilePath);
} catch {
  // No log from a previous session
}
console.log(`Logging to ${logFilePath}`);
const logStream = require('fs').createWriteStream(logFilePath, {
  flags: 'a',
});

// Redirect console.log to the log file
console.log = (...args) => {
  const msg = `${args.map((x) => String(x)).join(' ')}\n`;
  logStream.write(msg);
  process.stdout.write(msg);
};

// Redirect console.error to the log file
console.error = (...args) => {
  const msg = `${args.map((x) => String(x)).join(' ')}\n`;
  logStream.write(msg);
  process.stderr.write(msg);
};

setLogFile(logFilePath);
console.log('Starting app...');

const installExtensions = async () => {
  const installer = require('electron-devtools-installer');
  const forceDownload = !!process.env.UPGRADE_EXTENSIONS;
  const extensions = ['REACT_DEVELOPER_TOOLS'];

  return installer
    .default(
      extensions.map((name) => installer[name]),
      {
        forceDownload,
        // Installer v4 uses the old Session API; Extensions provides the same
        // methods and events through Electron's current API.
        session: session.defaultSession.extensions,
      },
    )
    .catch(console.log);
};

const createWindow = async () => {
  if (isDebug) {
    await installExtensions();
  }

  const RESOURCES_PATH = app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(__dirname, '../../assets');

  const getAssetPath = (...paths: string[]): string => {
    return path.join(RESOURCES_PATH, ...paths);
  };

  // The UI is laid out for about 1280x800; shrink it to fit smaller screens
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const zoomFactor = Math.max(
    0.67,
    Math.min(1, workArea.width / 1280, workArea.height / 800),
  );

  mainWindow = new BrowserWindow({
    show: false,
    width: Math.min(1280, workArea.width),
    height: Math.min(800, workArea.height),
    minWidth: 800,
    minHeight: 540,
    icon: getAssetPath('icon.png'),
    webPreferences: {
      zoomFactor,
      // Keep polling recorder status and reporting health while the window
      // is hidden behind Video Review or minimized.
      backgroundThrottling: false,
      preload: app.isPackaged
        ? path.join(__dirname, 'preload.js')
        : path.join(__dirname, '../../.erb/dll/preload.js'),
    },
  });

  setMainWindow(mainWindow);

  mainWindow.webContents.once('did-finish-load', () => {
    checkWindowsTime((message) => {
      const subsystem = 'Windows Time';
      console.log(`Event: ${subsystem}: ${message}`);
      mainWindow?.webContents.send('native-message', {
        sender: 'sysevent',
        content: { tsMilli: Date.now(), subsystem, message },
      });
    });
  });

  mainWindow.loadURL(resolveHtmlPath('index.html'));

  mainWindow.on('ready-to-show', () => {
    if (!mainWindow) {
      throw new Error('"mainWindow" is not defined');
    }
    initRecorder();
    if (process.env.START_MINIMIZED) {
      mainWindow.minimize();
    } else {
      mainWindow.show();
    }
  });

  // startRecording();

  process.on('uncaughtException', (error) => {
    console.error('Uncaught Exception:', error);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    setMainWindow(null);
  });

  const menuBuilder = new MenuBuilder(mainWindow);
  menuBuilder.buildMenu();

  // Open urls in the user's browser
  mainWindow.webContents.setWindowOpenHandler((edata) => {
    shell.openExternal(edata.url);
    return { action: 'deny' };
  });

  // Remove this if your app does not use auto updates
  // eslint-disable-next-line
  // new AppUpdater();
};

/**
 * Add event listeners...
 */

// will-quit follows every way of quitting, after the windows have closed
let exitSent = false;
app.on('will-quit', (event) => {
  if (exitSent) return;
  event.preventDefault();
  exitSent = true;
  sendRecorderExit()
    .then(() => app.quit())
    .catch(() => app.quit());
});

app.on('window-all-closed', () => {
  // Respect the OSX convention of having the application in memory even
  // after all windows have been closed
  // Nope, it's a pain for the most part. (Glenn)
  // if (process.platform !== 'darwin') {
  //   app.quit();
  // }
  console.log('Window all closed handler calling stopRecorder');
  stopRecorder();
  console.log('Recording stopped, app quit pending');
  app.quit();
});

app
  .whenReady()
  .then(() => {
    if (process.platform === 'darwin') {
      requestLocalNetworkPermission();
    }
    createWindow();
    app.on('activate', () => {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (mainWindow === null) createWindow();
    });
  })
  .catch(console.log);

app.on('ready', () => {
  setNativeMessageCallback((message) => {
    mainWindow?.webContents.send('native-message', message);
  });
});
