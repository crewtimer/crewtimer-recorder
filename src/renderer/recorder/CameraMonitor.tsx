import { useEffect } from 'react';
import { UseDatum } from 'react-usedatum';
import type { BaslerStatus } from './RecorderTypes';
import { queryCameraList } from './RecorderApi';
import { showErrorDialog } from '../components/ErrorDialog';
import {
  getRecordingProps,
  getIsRecording,
  useIsRecording,
  useRecordingProps,
} from './RecorderData';
import { useViscaIP } from '../visca/ViscaState';

export const [useSearching, setSearching] = UseDatum(false);
export const [useBaslerStatus, setBaslerStatus] = UseDatum<
  BaslerStatus | undefined
>(undefined);
export const [useBaslerError, setBaslerError] = UseDatum('');
export const [useCameraList, setCameraList] = UseDatum<
  { name: string; address: string; basler?: boolean }[]
>([]);

export const [useInitialCameraSearchComplete, setInitialCameraSearchComplete] =
  UseDatum(false);

/** Show "not found" after this long even if the native side never reports a completed scan. */
const MAX_INITIAL_SEARCH_MS = 12000;

// Ignore replies from the previous discovery service.
let sourceGeneration = 0;
const baslerUnavailable = (status?: BaslerStatus) =>
  status !== undefined && status !== 'ok';

/** Fetch the latest snapshot, including scans that started before the UI mounted. */
export const refreshCameraList = async (rescan = false) => {
  const generation = sourceGeneration;
  try {
    const result = await queryCameraList(rescan);
    if (generation !== sourceGeneration) return;
    setSearching(result?.status === 'OK' && !!result.searching);
    setBaslerStatus(result?.baslerStatus);
    setCameraList(result?.cameras || []);
    setBaslerError(result?.baslerError ?? '');
    // Treat errors as complete so the UI never waits on a search that
    // won't report back.
    if (
      result?.status !== 'OK' ||
      result.initialScanComplete ||
      (baslerUnavailable(result.baslerStatus) &&
        getRecordingProps().protocol === 'BASLER')
    ) {
      setInitialCameraSearchComplete(true);
    }
  } catch (e) {
    if (generation !== sourceGeneration) return;
    setInitialCameraSearchComplete(true);
    setSearching(false);
    showErrorDialog(e);
  }
};

// Subscribe once, outside React. The preload API has no unsubscribe function.
window.Util.onNativeMessage(({ sender, content }) => {
  if (sender !== 'camera-discovery' || getIsRecording()) return;
  if (content.basler !== (getRecordingProps().protocol === 'BASLER')) return;
  setSearching(content.active);
  if (!content.active) refreshCameraList();
});

export const CameraMonitor = () => {
  const [isRecording] = useIsRecording();
  const [recordingProps] = useRecordingProps();
  const basler = recordingProps.protocol === 'BASLER';
  const [cameraList] = useCameraList();
  const [, setViscaIP] = useViscaIP();

  useEffect(() => {
    sourceGeneration += 1;
    setCameraList([]);
    setInitialCameraSearchComplete(false);
    const timer = setTimeout(
      () => setInitialCameraSearchComplete(true),
      MAX_INITIAL_SEARCH_MS,
    );
    return () => clearTimeout(timer);
  }, [basler]);

  /** Recover from a missed notification on startup or renderer reload. */
  useEffect(() => {
    setSearching(false);
    if (isRecording) {
      return () => {};
    }
    refreshCameraList();
    const timer = setInterval(() => refreshCameraList(), 15000);
    return () => clearInterval(timer);
  }, [isRecording, basler]);

  useEffect(() => {
    // Keep the camera IP address in sync with the selected camera
    const camera = cameraList.find(
      (c) => c.name === recordingProps.networkCamera,
    );
    setViscaIP(basler || camera?.basler ? '' : (camera?.address ?? ''));
  }, [basler, cameraList, recordingProps.networkCamera, setViscaIP]);

  /** Periodically send a VISCA Command to detect camera connection issues */
  // useEffect(() => {
  //   // const monitor = () => {
  //   //   sendViscaCommand({ type: 'AUTO_FOCUS_VALUE' })
  //   //     .then(() => {
  //   //       return true;
  //   //     })
  //   //     .catch(() => {});
  //   // };
  //   // monitor();
  //   // const timer = setInterval(monitor, 5000);
  //   // return () => clearInterval(timer);
  //   return undefined;
  // }, [viscaIP]);

  // eslint-disable-next-line react/jsx-no-useless-fragment
  return <></>;
};
export default CameraMonitor;
