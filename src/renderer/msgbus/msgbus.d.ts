import { IpcRendererEvent } from 'electron';
import {
  CloseFileReturn,
  DirListReturn,
  DiskUsage,
  OpenDirReturn,
  OpenFileReturn,
} from '../../main/util/util-preload';

declare global {
  interface Window {
    Util: {
      onUserMessage(
        callback: (event: IpcRendererEvent, level: string, msg: string) => void,
      ): void;
      openFileDialog(): Promise<OpenFileReturn>;
      openDirDialog(title: string, defaultPath: string): Promise<OpenDirReturn>;
      /** Resolves to an error message to show, or '' when the folder opened */
      openFileExplorer(path: string): Promise<string>;
      openLogFolder(): Promise<string>;
      multicastSend(msg: object): Promise<void>;
      windowsTime(action: 'check' | 'apply'): Promise<void>;
      getDiskUsage(folder: string): Promise<DiskUsage>;
      getFilesInDirectory(dirPath: string): Promise<DirListReturn>;
      deleteFile(filename: string): Promise<CloseFileReturn>;
      getDocumentsFolder(): Promise<string>;
      onNativeMessage(
        callback: (message: { sender: string; content: any }) => void,
      ): void;
    };
    platform: {
      platform: string;
      pathSeparator: string;
      appVersion: string;
    };
  }
}

declare global {
  interface Window {
    msgbus: {
      sendMessage<T, R>(dest: string, message: T): Promise<R>;
    };
  }
}

export {};
