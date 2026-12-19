import { UseDatum } from 'react-usedatum';

import { UseStoredDatum } from '../store/UseElectronDatum';
import type { DiskUsage } from '../../main/util/util-preload';
import generateTestPattern from '../util/ImageUtils';
import {
  DefaultRecordingProps,
  DefaultRecordingStatus,
  GrabFrameResponse,
  RecordingLogEntry,
  RecordingProps,
  RecordingStatus,
} from './RecorderTypes';

export const [useRecordingPropsPending, setRecordingPropsPending] =
  UseDatum(false);
export const [useRecordingProps, _setRecordingProps, getRecordingProps] =
  UseStoredDatum<RecordingProps>('record', DefaultRecordingProps);

window.Util.getDocumentsFolder()
  .then((folder) => {
    if (DefaultRecordingProps.recordingFolder === './') {
      DefaultRecordingProps.recordingFolder = folder;
    }
    const recordingProps = getRecordingProps();
    if (recordingProps.recordingFolder === './') {
      _setRecordingProps({ ...recordingProps, recordingFolder: folder });
    }
    return '';
  })
  .catch(() => {});
export const [
  useRecordingStartTime,
  setRecordingStartTime,
  getRecordingStartTime,
] = UseDatum(0);
export const [useIsRecording, setIsRecording, getIsRecording] = UseDatum(false);

export const [useRecordingStatus, setRecordingStatus] =
  UseDatum<RecordingStatus>(DefaultRecordingStatus);

export const [useFrameGrab, setFrameGrab, getFrameGrab] = UseDatum<
  GrabFrameResponse | undefined
>(generateTestPattern());

export const [useCameraTimeSample, setCameraTimeSample, getCameraTimeSample] =
  UseDatum<
    | {
        camera: string;
        protocol: string;
        cameraTime: number;
        systemTime: number;
      }
    | undefined
  >(undefined);

export const [useGuide, setGuide, getGuide] = UseStoredDatum('guide', {
  pt1: 0,
  pt2: 0,
});

/** Preview colour of the timing line, chosen to stand out against the water and boats. */
export type GuideColor = 'white' | 'black' | 'red' | 'green';
/** Canvas colour for each choice; CSS 'green' is too dark to see on water, so use a bright green. */
export const guideColorValues: Record<GuideColor, string> = {
  white: 'white',
  black: 'black',
  red: 'red',
  green: '#00e000',
};
export const [useGuideColor] = UseStoredDatum<GuideColor>('guideColor', 'red');

export const [useSystemLog, setSystemLog, getSystemLog] = UseDatum<
  RecordingLogEntry[]
>([]);

/** Shows the signal health panel on the Recorder tab. */
export const [useNerdMode] = UseStoredDatum('nerdMode', false);
export const [useCaptureHealthExpanded] = UseStoredDatum(
  'captureHealthExpanded',
  false,
);

/** Folder the current recording writes to; the setting may change mid-recording. */
export const [useActiveRecordingFolder, setActiveRecordingFolder] =
  UseDatum('');

/** Usage of the disk holding the recording folder; undefined until first polled. */
export const [useRecordingDiskUsage, setRecordingDiskUsage] = UseDatum<
  DiskUsage | undefined
>(undefined);

export const [useWaypointList, setWaypointList, getWaypointList] = UseDatum<
  string[]
>([]);
export const [useWaypoint] = UseStoredDatum('waypoint', '');

export interface FocusProps {
  enabled: boolean;
  xPct: number;
  yPct: number;
  sizePct: number;
}

export const [useFocusArea] = UseStoredDatum<FocusProps>('focusArea', {
  enabled: false,
  xPct: 0.5,
  yPct: 0.5,
  sizePct: 0.2,
});

/** Horizontal reference line on the preview, as a fraction of the frame height. */
export const [useHorizon] = UseStoredDatum('horizon', {
  enabled: false,
  yPct: 0.5,
});
