import uuidgen from 'short-uuid';
import { HandlerResponse } from '../msgbus/MsgbusTypes';
import {
  StartRecorderMessage,
  PreviewRecorderMessage,
  RecorderMessage,
  GrabFrameResponse,
  RecordingStatus,
  CameraListResponse,
  DefaultRecordingProps,
  SettingsMessage,
  RecordingLogEntry,
  SplitVideoMessage,
  SplitVideoResponse,
} from './RecorderTypes';
import {
  getGuide,
  getIsRecording,
  getRecordingProps,
  getSystemLog,
  getWaypointList,
  setFrameGrab,
  getCameraTimeSample,
  setCameraTimeSample,
  setIsRecording,
  setRecordingPropsPending,
  setRecordingStartTime,
  setActiveRecordingFolder,
  setSystemLog,
  setWaypointList,
} from './RecorderData';
import { showErrorDialog } from '../components/ErrorDialog';
import { ViscaMessage, ViscaMessageProps, ViscaResponse } from './ViscaTypes';
import { setViscaState } from '../visca/ViscaState';
import { eventLevel } from '../pages/RecordingLogTable';
import { sendViscaCommand } from '../visca/ViscaAPI';
import {
  cameraFeatures,
  viscaCameraId,
  timestampCorrectionMs,
  viscaModelFromVersion,
} from '../visca/CameraFeatures';
import { snooze } from '../util/Util';

/**
 * The frame-time settings for the camera at the VISCA address, which CameraMonitor keeps on
 * the selected camera: the correction for the recording protocol in 100 ns units and whether
 * to use the NDI timecode.
 * Asks the camera its model, since settings from another camera would shift every recorded
 * time; none if it doesn't answer in time.
 */
const frameTimeSettings = async () => {
  const version = await Promise.race([
    sendViscaCommand({ type: 'VERSION_VALUE' }),
    snooze(2000).then(() => undefined),
  ]).catch(() => undefined);
  const model = viscaModelFromVersion(version?.data);
  const features = cameraFeatures(viscaCameraId(model));
  return {
    timestampCorrection100ns: Math.round(
      timestampCorrectionMs(features, getRecordingProps().protocol) * 10000,
    ),
    useTimecode: features.useTimecode ?? false,
  };
};

export const startRecording = async () => {
  setRecordingStartTime(Date.now());
  setRecordingPropsPending(false);
  setIsRecording(true);
  const frameTime = await frameTimeSettings();
  // Stopped while the camera was asked its model.
  if (!getIsRecording()) return { status: 'OK' } as HandlerResponse;
  // console.log(`recording props: ${JSON.stringify(getRecordingProps())}`);
  const recordingProps = { ...DefaultRecordingProps, ...getRecordingProps() };
  recordingProps.recordingDuration = Number(recordingProps.recordingDuration);
  // Always overlap, whatever an older version saved; the option is hidden for now
  recordingProps.overlapRecording = true;
  setActiveRecordingFolder(recordingProps.recordingFolder);
  const cropArea = { ...recordingProps.cropArea };
  const guide = getGuide();
  return window.msgbus
    .sendMessage<StartRecorderMessage, HandlerResponse>('recorder', {
      op: 'start-recording',
      props: {
        ...recordingProps,
        cropArea,
        guide,
        ...frameTime,
      },
    })
    .catch((e) => {
      console.log('Error requesting start recording');
      throw e;
    });
};
export const stopRecording = () => {
  setIsRecording(false);
  setRecordingPropsPending(false);
  return window.msgbus
    .sendMessage<RecorderMessage, HandlerResponse>('recorder', {
      op: 'stop-recording',
    })
    .catch((e) => {
      console.log('Error stopping recording');
      throw e;
    });
};

export const startPreview = () => {
  const recordingProps = { ...DefaultRecordingProps, ...getRecordingProps() };
  return window.msgbus
    .sendMessage<PreviewRecorderMessage, HandlerResponse>('recorder', {
      op: 'start-preview',
      props: {
        networkCamera: recordingProps.networkCamera,
        protocol: recordingProps.protocol,
        rotation: recordingProps.rotation,
      },
    })
    .catch((e) => {
      console.log('Error requesting start preview');
      throw e;
    });
};

export const stopPreview = () => {
  return window.msgbus
    .sendMessage<PreviewRecorderMessage, HandlerResponse>('recorder', {
      op: 'stop-preview',
    })
    .catch((e) => {
      console.log('Error requesting stop preview');
      throw e;
    });
};

export const queryRecordingStatus = () => {
  return window.msgbus
    .sendMessage<RecorderMessage, RecordingStatus>('recorder', {
      op: 'recording-status',
    })
    .catch((e) => {
      console.log('Error requesting recorder-status1');
      throw e;
    });
};

export const queryCameraList = (rescan = false) => {
  return window.msgbus
    .sendMessage<RecorderMessage, CameraListResponse>('recorder', {
      op: 'get-camera-list',
      rescan,
    })
    .catch((e) => {
      console.log('Error requesting camera list');
      throw e;
    });
};

export const requestVideoFrame = async () => {
  const { networkCamera, protocol } = getRecordingProps();
  window.msgbus
    .sendMessage<RecorderMessage, GrabFrameResponse>('recorder', {
      op: 'grab-frame',
    })
    .then((frame) => {
      if (frame.status === 'OK' && frame.data) {
        // The recorder keeps returning its last frame after video stops; only a
        // new frame gives a fresh sample, or the old frame's time against the
        // running clock would grow into a false camera-time mismatch.
        const prev = getCameraTimeSample();
        if (
          prev?.camera !== networkCamera ||
          prev?.protocol !== protocol ||
          prev?.cameraTime !== frame.tsMilli
        ) {
          setCameraTimeSample({
            camera: networkCamera,
            protocol,
            cameraTime: frame.tsMilli,
            systemTime: Date.now(),
          });
        }
        setFrameGrab(frame);
      }
      // else {
      //   setFrameGrab(undefined);
      // }
      return frame;
    })
    .catch((e) => {
      console.log('error requesting video frame');
      showErrorDialog(e);
    });
};

/** Ask the recorder to split for a crossing at tsMilli (UTC). */
export const requestSplitAt = (tsMilli: number) =>
  window.msgbus.sendMessage<SplitVideoMessage, SplitVideoResponse>('recorder', {
    op: 'split-video',
    props: { tsMilli },
  });

export const updateSettings = (props: {
  [key: string]: string | number | object;
}) => {
  return window.msgbus.sendMessage<SettingsMessage, HandlerResponse>(
    'recorder',
    {
      op: 'settings',
      props,
    },
  );
};

const viscaHandlers: { [key: string]: (reult: ViscaResponse) => void } = {};
export const sendViscaCommandToDevice = async ({
  ip,
  port,
  data,
}: ViscaMessageProps) => {
  if (port === 0) {
    return { status: 'OK' } as ViscaResponse;
  }
  return new Promise<ViscaResponse>((resolve, reject) => {
    // console.log(JSON.stringify({ ip, port, data }));
    const id = uuidgen.generate();
    viscaHandlers[id] = resolve;
    const props = {
      id,
      ip,
      port,
      data,
    };
    window.msgbus
      .sendMessage<ViscaMessage, ViscaResponse>('recorder', {
        op: 'send-visca-cmd',
        props,
      })
      .then((/* result */) => {
        return undefined; // the promise is completed with either resolve or reject so this is a no-op
      })
      .catch((reason) => {
        console.log('Error sending visca command ', props);
        showErrorDialog(reason);
        reject(reason);
      });
  });
};

/**
 * Adds an event to the system log, folding a repeat of the last message into
 * its count, and multicasts warnings and errors as they occur.
 */
export const addSystemEvent = (entry: RecordingLogEntry) => {
  console.log(entry.message);
  const log = getSystemLog();
  const last = log[log.length - 1];
  if (
    last &&
    last.message === entry.message &&
    last.subsystem === entry.subsystem
  ) {
    const updated = [...log];
    updated[updated.length - 1] = {
      ...last,
      count: (last.count ?? 1) + 1,
      tsMilli: entry.tsMilli,
    };
    setSystemLog(updated);
  } else {
    setSystemLog([...log, entry]);
  }

  const level = eventLevel(entry);
  if (level !== 'Info') {
    window.Util.multicastSend({
      cmd: 'recorder-event',
      wp: getRecordingProps().waypoint,
      tsMilli: entry.tsMilli,
      level,
      subsystem: entry.subsystem,
      message: entry.message,
    });
  }
};

/**
 * A split request for this recorder's waypoint while stopped starts a
 * recording; when recording, the native module splits the file itself.
 */
const startRecordingOnSplit = (wp: string) => {
  const { waypoint } = getRecordingProps();
  if (getIsRecording() || (waypoint && waypoint !== wp)) return;
  addSystemEvent({
    tsMilli: Date.now(),
    subsystem: 'mcast',
    message: `Split request from ${wp || 'any'} waypoint while stopped; starting recording`,
  });
  startRecording()
    .then((result) => {
      if (result?.status !== 'OK') {
        addSystemEvent({
          tsMilli: Date.now(),
          subsystem: 'mcast',
          message: `Error: Could not start recording on split request: ${result?.error || result?.status}`,
        });
      }
      return result;
    })
    .catch((err) => {
      addSystemEvent({
        tsMilli: Date.now(),
        subsystem: 'mcast',
        message: `Error: Could not start recording on split request: ${err}`,
      });
    });
};

interface SysEventMessage {
  sender: 'sysevent';
  content: {
    tsMilli: number;
    subsystem: string;
    message: string;
  };
}
interface GenericMessage {
  sender: string;
  content: any;
}
type NativeMessage = SysEventMessage | GenericMessage;

window.Util.onNativeMessage((nativeMessage: NativeMessage) => {
  const { sender, content } = nativeMessage;

  // Handle the message based on the sender and content
  switch (sender) {
    case 'file-closed':
      // Video Review lists the new file now rather than at its next poll
      window.Util.multicastSend({
        cmd: 'recorder-file-closed',
        wp: getRecordingProps().waypoint,
        filename: content.filename,
        tsMilli: Date.now(),
      });
      break;
    case 'mcast': {
      if (content.cmd === 'split-video') {
        startRecordingOnSplit(content.wp);
      }
      if (content.cmd === 'split-video' || content.cmd === 'info') {
        const { wp } = content;
        let waypointList = getWaypointList();
        if (!waypointList.includes(wp)) {
          waypointList = [...waypointList, wp].sort((a, b) =>
            a.localeCompare(b, undefined, {
              numeric: true,
              sensitivity: 'base',
            }),
          );
          setWaypointList(waypointList);
        }
      }
      break;
    }
    case 'visca-status':
      {
        const statusMessage = content.msg;
        console.log(statusMessage);
        // Update the UI or handle the status change
      }
      break;

    // case 'system':
    //   const errorMessage = content;
    //   console.error('SYSTEM ERROR:', errorMessage);
    //   break;
    case 'visca-result':
      {
        const { id } = content;
        const resolve = viscaHandlers[id];
        if (resolve) {
          resolve(content);
          delete viscaHandlers[id];
        }
      }
      break;

    case 'visca-state':
      {
        const { state } = content;
        setViscaState(state);
        console.log(`Visca state: ${state} `);
      }
      break;

    case 'sysevent':
      addSystemEvent(content);
      break;

    // case 'VID':
    //   const videoMessage = content;
    //   console.log('VIDEO MESSAGE:', videoMessage);
    //   break;
    default:
      console.warn(`Unhandled message sender: ${sender}`);
      break;
  }
});
