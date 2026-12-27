import { HandlerResponse } from '../msgbus/MsgbusTypes';
import { ViscaMessage, ViscaResponse } from './ViscaTypes';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BaslerSettings {
  width: number;
  height: number;
  gain: number;
  exposureUs: number;
  autoExposure: boolean;
  enablePTP: boolean;
  maxFps: boolean;
  mono: boolean;
}
export type BaslerLimits = Record<
  Exclude<
    keyof BaslerSettings,
    'autoExposure' | 'enablePTP' | 'maxFps' | 'mono'
  >,
  { min: number; max: number; step: number }
>;
export const defaultBasler: BaslerSettings = {
  width: 1216,
  height: 900,
  gain: 0,
  exposureUs: 1000,
  autoExposure: true,
  enablePTP: false,
  maxFps: false,
  mono: false,
};

export type SourceType = 'AIDA' | 'BASLER' | 'NDI';
export type BaslerStatus = 'ok' | 'no-runtime' | 'not-built' | 'incompatible';
export interface RecordingProps {
  sourceType?: SourceType;
  sourceSettings?: Partial<
    Record<
      SourceType,
      {
        camera: string;
        protocol: string;
        viscaPort: number;
        rotation: RecordingProps['rotation'];
      }
    >
  >;
  basler?: BaslerSettings;
  recordingFolder: string;
  recordingPrefix: string;
  recordingDuration: number;
  recordingQuality: number;
  /** Each file after the first also starts with the last 2 s of the previous one */
  overlapRecording: boolean;
  networkCamera: string;
  networkIP: string;
  showFinishGuide: boolean;
  cropArea: Rect;
  waypoint: string;
  /** CrewTimer regatta whose times at the waypoint split the recording */
  regattaId: string;
  protocol: string;
  rotation: -180 | -90 | 0 | 90;
}

export interface RecorderMessage {
  scanBasler?: boolean;
  rescan?: boolean;
  op:
    | 'start-recording'
    | 'stop-recording'
    | 'start-preview'
    | 'stop-preview'
    | 'recording-status'
    | 'recording-log'
    | 'grab-frame'
    | 'get-camera-list'
    | 'send-visca-cmd'
    | 'split-video'
    | 'settings';
}

export interface SettingsMessage extends RecorderMessage {
  op: 'settings';
  props: { [key: string]: number | string | object };
}

export interface SplitVideoMessage extends RecorderMessage {
  op: 'split-video';
  /** UTC time of the crossing */
  props: { tsMilli: number };
}

/** OK when the crossing needs a split, Ignored when a closed or closing file owns it, or Not recording */
export interface SplitVideoResponse extends HandlerResponse {
  status: 'OK' | 'Ignored' | 'Not recording';
}

export interface StartRecorderMessage extends RecorderMessage {
  op: 'start-recording';
  props: {
    recordingFolder: string;
    recordingPrefix: string;
    recordingDuration: number;
    recordingQuality: number;
    overlapRecording: boolean;
    networkCamera: string;
    cropArea: Rect;
    guide: { pt1: number; pt2: number };
    rotation: -180 | -90 | 0 | 90;
    /** Added to each frame timestamp, in 100 ns units. */
    timestampCorrection100ns: number;
    /** Frame times from the NDI timecode instead of the NDI timestamp. */
    useTimecode: boolean;
  };
}
export interface PreviewRecorderMessage extends RecorderMessage {
  op: 'start-preview' | 'stop-preview';
  props?: {
    networkCamera: string;
    basler?: BaslerSettings;
    protocol: string;
    rotation: -180 | -90 | 0 | 90;
  };
}
export interface RecorderResponse extends HandlerResponse {}
export interface GrabFrameResponse extends HandlerResponse {
  data: Buffer;
  width: number;
  height: number;
  totalBytes: number;
  tsMilli: number;
  focus: number;
}

export interface RecordingStatus extends HandlerResponse {
  ptpStatus?: string;
  healthSerial?: string;
  captureSamples?: import('./CaptureHealth').CaptureSample[];
  recording: boolean;
  recordingDuration: number;
  /** A camera reader is running. */
  readerRunning: boolean;
  reconnecting?: boolean;
  /** Delivered video before UI sampling. Only present while previewing. */
  preview?: {
    width: number;
    height: number;
    fps: number;
    measuredFps: number;
  };
  /** PC time (UTC ms) the reader's last video frame arrived; 0 before the first. */
  lastFrameArrivalMilli: number;
  /** PC time (UTC ms) this status was read; 0 before the first read. */
  queriedAtMilli: number;
  frameProcessor: {
    recording: boolean;
    error: string;
    filename: string;
    width: number;
    height: number;
    fps: number;
    /** Measured from camera timestamps; 0 until the first ~1 s window. */
    measuredFps: number;
    /** Camera timestamp minus PC arrival time, least-delayed frame per ~1 s; valid when measuredFps > 0. */
    clockOffsetMs: number;
    /** Measured rate below 90% of fps, or no frames for 2 s, until it recovers to 95%. */
    lowFrameRate: boolean;
    frameBacklog: number;
    lastTsMilli: number;
    /** Camera time at which the current file ends; 0 before the first file. */
    sliceEndMilli: number;
  };
}

export const DefaultRecordingStatus: RecordingStatus = {
  status: 'OK',
  error: '',
  recording: false,
  recordingDuration: 0,
  readerRunning: false,
  lastFrameArrivalMilli: 0,
  queriedAtMilli: 0,
  frameProcessor: {
    recording: false,
    error: '',
    filename: '',
    width: 0,
    height: 0,
    fps: 0,
    measuredFps: 0,
    clockOffsetMs: 0,
    lowFrameRate: false,
    frameBacklog: 0,
    lastTsMilli: 0,
    sliceEndMilli: 0,
  },
};

export const DefaultRecordingProps: RecordingProps = {
  recordingFolder: './',
  recordingPrefix: 'CT_',
  recordingDuration: 120,
  recordingQuality: 80,
  overlapRecording: true,
  networkCamera: '',
  networkIP: '',
  showFinishGuide: true,
  cropArea: { x: 0, y: 0, width: 1, height: 1 },
  waypoint: '',
  regattaId: '',
  protocol: 'SRT',
  rotation: 0,
};

export interface RecordingLogEntry {
  canFixTime?: boolean;
  tsMilli: number;
  subsystem: string;
  message: string;
  count?: number;
}
export interface RecordingLog extends HandlerResponse {
  list: RecordingLogEntry[];
}

export interface CameraListResponse extends HandlerResponse {
  baslerStatus?: BaslerStatus;
  baslerError?: string;
  /** False until the first camera search has finished. */
  initialScanComplete: boolean;
  /** True while a requested rescan has not yet finished. */
  rescanInProgress: boolean;
  /** Native discovery is currently scanning, whether automatic or manual. */
  searching: boolean;
  cameras: {
    basler?: boolean;
    name: string;
    address: string;
  }[];
}

export type RecorderMessageTypes =
  | StartRecorderMessage
  | RecorderMessage
  | ViscaMessage
  | SplitVideoMessage
  | SettingsMessage;
export type RecorderMessageResponseType =
  | HandlerResponse
  | RecorderResponse
  | GrabFrameResponse
  | CameraListResponse
  | RecordingStatus
  | RecordingLog
  | SplitVideoResponse
  | ViscaResponse;
