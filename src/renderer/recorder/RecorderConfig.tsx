import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  TextField,
  Typography,
  MenuItem,
  Tooltip,
  IconButton,
  Link,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
} from '@mui/material';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import VideocamOffOutlinedIcon from '@mui/icons-material/VideocamOffOutlined';
import {
  useRecordingStatus,
  useRecordingProps,
  useRecordingPropsPending,
  useIsRecording,
  getIsRecording,
  useNerdMode,
  useFrameGrab,
} from './RecorderData';
import { FullSizeWindow } from '../components/FullSizeWindow';
import PreviewCanvas from '../components/PreviewCanvas';
import { showErrorDialog } from '../components/ErrorDialog';
import { Panel } from '../components/Panel';
import { SignalHealth } from './SignalHealth';
import ValidationPanel from './ValidationPanel';
import CaptureHealthPanel from './CaptureHealthPanel';
import ViscaControlPanel from '../visca/ViscaControlPanel';
import { ZoomCalibrationWizard } from '../visca/ZoomCalibration';
import { useZoomCalibrationCamera, useViscaIP } from '../visca/ViscaState';
import { useSelectedPage } from '../pages/SelectedPage';
import {
  refreshCameraList,
  useBaslerError,
  useCameraList,
  useInitialCameraSearchComplete,
} from './CameraMonitor';
import { ViscaPortSelector } from '../visca/ViscaPortSelector';
import BaslerPanel from './BaslerPanel';
import type { BaslerLimits } from './RecorderTypes';
import RotationSelector from './RotationSelector';
import { RegattaSettings } from './RegattaSettings';
import { startPreview, stopPreview, updateSettings } from './RecorderApi';
import {
  CAMERA_FALLBACK_IP,
  showCameraFallbackDialog,
} from './CameraFallbackDialog';

const { openDirDialog, openFileExplorer } = window.Util;
const isMac = window.platform.platform === 'darwin';

type Camera = { name: string; address: string };
const cameraLabel = (camera: Camera) =>
  `${camera.name.replace(camera.address, '').replace('-)', ')')} — ${camera.address}`;

const RecordingError = () => {
  const [recordingStatus] = useRecordingStatus();
  return recordingStatus.error ? (
    <Alert severity="error">{recordingStatus.error}</Alert>
  ) : null;
};

/** Quick-pick buttons for cameras that were found instead of the selected one. */
const CameraChoices: React.FC<{
  cameras: Camera[];
  onSelect: (name: string) => void;
}> = ({ cameras, onSelect }) => (
  <>
    {cameras.slice(0, 4).map((camera) => (
      <Button
        key={camera.name}
        variant="outlined"
        onClick={() => onSelect(camera.name)}
      >
        {`Use ${cameraLabel(camera)}`}
      </Button>
    ))}
  </>
);

/** Spinner and headline filling the preview area while something is in progress. */
const BusyMessage: React.FC<{ title: string; children?: React.ReactNode }> = ({
  title,
  children,
}) => (
  <Box
    role="status"
    sx={{
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 2,
      p: 4,
      textAlign: 'center',
    }}
  >
    <CircularProgress />
    <Typography variant="h6" component="h2">
      {title}
    </Typography>
    {children}
  </Box>
);

/** How long a newly started preview may take to deliver its first frame. */
const FIRST_FRAME_TIMEOUT_MS = 10000;
/** A running stream with no new frame for this long has stopped. */
const FRAME_STALL_TIMEOUT_MS = 3000;

/** Give up waiting on a requested rescan after this long. */
const RESCAN_TIMEOUT_MS = 10000;

/**
 * Asks for a camera search now and reports until it finishes. The periodic search pauses while
 * a camera is previewing, to keep the network quiet, so this is how a newly added camera is found.
 */
const useCameraSearch = () => {
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    if (!searching) return undefined;
    // Poll until the native side reports the requested scan has finished.
    const started = Date.now();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      timer = setTimeout(async () => {
        const pending = await refreshCameraList();
        if (cancelled) return;
        if (pending && Date.now() - started < RESCAN_TIMEOUT_MS) {
          poll();
        } else {
          setSearching(false);
        }
      }, 1000);
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searching]);
  const search = () => {
    setSearching(true);
    refreshCameraList(true);
  };
  return { searching, search };
};

const baslerMessage = (issue: string) => {
  if (!issue.includes('pylon runtime')) return issue;
  return (
    <>
      {issue}
      <br />
      <Link
        href="https://www.baslerweb.com/en-us/downloads/software/"
        target="_blank"
        rel="noopener noreferrer"
        variant="inherit"
      >
        Download pylon
        <OpenInNewIcon
          sx={{ ml: 0.5, fontSize: '1em', verticalAlign: 'middle' }}
        />
      </Link>
    </>
  );
};

const NoCamera: React.FC<{
  selectedCamera: string;
  cameras: Camera[];
  onSelect: (name: string) => void;
  /** The camera is on the network but its video stopped. */
  noVideo?: boolean;
  baslerIssue?: string;
  genericBasler?: boolean;
  retryBasler?: () => void;
}> = ({
  selectedCamera,
  cameras,
  onSelect,
  noVideo,
  retryBasler,
  baslerIssue = '',
  genericBasler,
}) => {
  // Discovery is slow on first launch; avoid flashing the macOS permission hint
  const [hintReady, setHintReady] = useState(false);
  const { searching, search } = useCameraSearch();
  useEffect(() => {
    const timer = setTimeout(() => setHintReady(true), 6000);
    return () => clearTimeout(timer);
  }, []);

  return (
    <Box
      sx={{
        height: '100%',
        border: '1px dashed',
        borderColor: 'divider',
        borderRadius: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
        p: 4,
        textAlign: 'center',
      }}
    >
      <VideocamOffOutlinedIcon sx={{ fontSize: 56, color: 'text.secondary' }} />
      <Typography variant="h6" component="h2">
        {noVideo && `No video from ${selectedCamera}`}
        {!noVideo &&
          (baslerIssue
            ? 'Basler unavailable'
            : genericBasler
              ? 'Select a Basler camera'
              : selectedCamera
                ? `${selectedCamera} isn't on the network`
                : 'No camera selected')}
      </Typography>
      <Typography color="text.secondary" sx={{ maxWidth: 540 }}>
        {baslerMessage(baslerIssue) ||
          (genericBasler &&
            'Connect a Basler GigE camera and select it from the Camera list.') ||
          (retryBasler
            ? 'Check camera power and the Ethernet connection, then retry the preview.'
            : isMac
              ? 'Check that the camera is powered and on the same network as this Mac, and that Local Network access is allowed for this app.'
              : 'Check that the camera is powered and on the same network as this PC, and that Windows Firewall allows NDI and SRT.')}{' '}
        {!genericBasler &&
          !baslerIssue &&
          !retryBasler &&
          (noVideo
            ? 'The recorder reconnects automatically when video returns.'
            : 'Cameras are searched for every 5 seconds.')}
      </Typography>
      <Stack direction="row" gap={1} flexWrap="wrap" justifyContent="center">
        {retryBasler && (
          <Button variant="contained" onClick={retryBasler}>
            Retry preview
          </Button>
        )}
        <Button
          variant={retryBasler ? 'outlined' : 'contained'}
          disabled={searching}
          onClick={search}
        >
          {searching ? 'Searching…' : 'Search again'}
        </Button>
        {!baslerIssue && isMac && hintReady && cameras.length === 0 && (
          <Button
            variant="outlined"
            onClick={() =>
              window.open(
                'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork',
                '_blank',
              )
            }
          >
            Open Local Network settings
          </Button>
        )}
        <CameraChoices
          cameras={
            retryBasler
              ? cameras.filter((c) => c.name !== selectedCamera)
              : cameras
          }
          onSelect={onSelect}
        />
      </Stack>
    </Box>
  );
};

const baslerSource = '__basler_source__';

const RecorderConfig: React.FC<{ showPreview?: boolean }> = ({
  showPreview = true,
}) => {
  const [recordingProps, setRecordingProps] = useRecordingProps();
  const [, setRecordingPropsPending] = useRecordingPropsPending();
  const basler = recordingProps.protocol === 'BASLER';
  const [limits, setLimits] = useState<BaslerLimits>();
  const [zoomCalibrationCamera] = useZoomCalibrationCamera();
  const [cameraList] = useCameraList();
  const [baslerError] = useBaslerError();
  const baslerIssue = basler ? baslerError : '';
  const [initialSearchComplete] = useInitialCameraSearchComplete();
  const [isRecording] = useIsRecording();
  const cameraSearch = useCameraSearch();
  const [viscaIP] = useViscaIP();
  const [nerdMode] = useNerdMode();
  const [page] = useSelectedPage();
  const { waypoint } = recordingProps;

  useEffect(() => {
    updateSettings({ waypoint });
  }, [waypoint]);

  const chooseDir = () => {
    openDirDialog('Choose Video Folder', recordingProps.recordingFolder)
      .then((result) => {
        if (!result.cancelled) {
          setRecordingPropsPending(true);
          setRecordingProps({
            ...recordingProps,
            recordingFolder: result.path,
          });
        }
        return null;
      })
      .catch(showErrorDialog);
  };

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const value =
      event.target.type === 'checkbox'
        ? event.target.checked
        : event.target.value;

    if (
      ['recordingDuration', 'recordingPrefix', 'recordingQuality'].includes(
        event.target.name,
      )
    ) {
      setRecordingPropsPending(true);
    }
    setRecordingProps({
      ...recordingProps,
      [event.target.name]:
        event.target.name === 'recordingQuality' ? Number(value) : value,
    });
  };

  const selectCamera = (name: string) => {
    setRecordingPropsPending(true);
    if (name === baslerSource) {
      setRecordingProps({
        ...recordingProps,
        protocol: 'BASLER',
        networkCamera: '',
      });
      return;
    }
    const camera = cameraList.find((c) => c.name === name);
    const previous = recordingProps.protocol;
    setRecordingProps({
      ...recordingProps,
      networkCamera: name,
      protocol: camera?.basler
        ? 'BASLER'
        : previous === 'BASLER'
          ? 'SRT'
          : previous,
    });
    if (camera?.address === CAMERA_FALLBACK_IP) {
      showCameraFallbackDialog();
    }
  };

  const selectProtocol = (protocol: string | null) => {
    if (!protocol) return;
    setRecordingPropsPending(true);
    setRecordingProps({ ...recordingProps, protocol });
  };

  const selectedCamera = recordingProps.networkCamera;
  const genericBasler = basler && !selectedCamera;
  const hasBasler = cameraList.some((camera) => camera.basler);
  const camFound = cameraList.some((c) => c.name === selectedCamera);

  // After the stream drops the native side keeps returning its last frame, so a camera
  // timestamp that stops advancing is what shows the video is gone.
  const [frame] = useFrameGrab();
  const [retry, setRetry] = useState(0);
  const [noVideo, setNoVideo] = useState(false);
  const [connecting, setConnecting] = useState(false);
  // The preview restarts whenever one of these changes; give each new connection
  // longer to deliver its first frame than a running stream gets between frames.
  const connectionKey = `${camFound}|${selectedCamera}|${recordingProps.protocol}|${retry}`;
  const connection = useRef({
    key: '',
    startTs: undefined as number | undefined,
  });
  useEffect(() => {
    setNoVideo(false);
    if (!camFound) {
      setConnecting(false);
      return undefined;
    }
    if (connection.current.key !== connectionKey) {
      connection.current = { key: connectionKey, startTs: frame?.tsMilli };
    }
    const awaitingFirstFrame = frame?.tsMilli === connection.current.startTs;
    setConnecting(awaitingFirstFrame);
    const timer = setTimeout(
      () => setNoVideo(true),
      awaitingFirstFrame ? FIRST_FRAME_TIMEOUT_MS : FRAME_STALL_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [frame?.tsMilli, connectionKey, camFound]);

  useEffect(() => {
    if (isRecording) {
      return () => {};
    }

    if (camFound && selectedCamera) {
      setLimits(undefined);
      startPreview()
        .then((result) => {
          if (result.status !== 'OK')
            throw new Error(result.error || 'Preview failed');
          setLimits(result.baslerLimits);
          return result;
        })
        .catch(showErrorDialog);
    } else {
      stopPreview().catch(showErrorDialog);
    }

    return () => {
      if (!getIsRecording()) {
        stopPreview().catch(showErrorDialog);
      }
    };
  }, [isRecording, recordingProps.protocol, selectedCamera, camFound, retry]);

  // Rotation is applied per frame by the native side, so a running preview takes
  // the new value without reconnecting. While recording it waits for a restart.
  const lastRotation = useRef(recordingProps.rotation);
  useEffect(() => {
    if (lastRotation.current === recordingProps.rotation) return;
    lastRotation.current = recordingProps.rotation;
    if (!isRecording && camFound && selectedCamera) {
      startPreview().catch(showErrorDialog);
    }
  }, [recordingProps.rotation, isRecording, camFound, selectedCamera]);

  const restartNote = isRecording && (
    <Typography variant="caption" color="text.secondary" noWrap>
      Applies when recording restarts
    </Typography>
  );

  const showCameraControls = !['/recording', '/source'].includes(page);

  return (
    <Box
      sx={{ display: 'flex', flexDirection: 'column', gap: 2, height: '100%' }}
    >
      <RecordingError />
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          // Side by side, preview filling the height, when there is room; stacked otherwise
          flexWrap: { xs: 'wrap', md: 'nowrap' },
          gap: 2.5,
          alignItems: 'stretch',
        }}
      >
        <Box
          component="section"
          aria-label="Live preview"
          sx={{
            flex: '999 1 440px',
            minWidth: 0,
            minHeight: { xs: 360, md: 0 },
            // Contain the absolutely positioned preview canvas
            position: 'relative',
            overflow: 'hidden',
          }}
        >
          {camFound ? (
            showPreview && <FullSizeWindow component={PreviewCanvas} />
          ) : !initialSearchComplete ? (
            <BusyMessage
              title={
                selectedCamera
                  ? `Searching for ${selectedCamera}…`
                  : 'Searching for cameras…'
              }
            >
              {cameraList.length > 0 && (
                <>
                  <Typography color="text.secondary">
                    {selectedCamera
                      ? 'Other cameras found so far:'
                      : 'Cameras found so far:'}
                  </Typography>
                  <Stack
                    direction="row"
                    gap={1}
                    flexWrap="wrap"
                    justifyContent="center"
                  >
                    <CameraChoices
                      cameras={cameraList}
                      onSelect={selectCamera}
                    />
                  </Stack>
                </>
              )}
            </BusyMessage>
          ) : (
            <NoCamera
              baslerIssue={baslerIssue}
              genericBasler={genericBasler}
              selectedCamera={selectedCamera}
              cameras={cameraList}
              onSelect={selectCamera}
            />
          )}
          {/* These cover the preview rather than replacing it: the preview is what polls for frames */}
          {camFound && connecting && !noVideo && (
            <Box
              sx={{
                position: 'absolute',
                inset: 0,
                bgcolor: 'background.default',
              }}
            >
              <BusyMessage title={`Connecting to ${selectedCamera}…`} />
            </Box>
          )}
          {camFound && noVideo && (
            <Box
              sx={{
                position: 'absolute',
                inset: 0,
                bgcolor: 'background.default',
              }}
            >
              <NoCamera
                selectedCamera={selectedCamera}
                cameras={cameraList}
                onSelect={selectCamera}
                noVideo
                retryBasler={
                  basler && !isRecording
                    ? () => setRetry((v) => v + 1)
                    : undefined
                }
              />
            </Box>
          )}
        </Box>

        <Box
          component="aside"
          aria-label="Settings and health"
          sx={{
            flex: '1 1 320px',
            maxWidth: 400,
            overflowY: { md: 'auto' },
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {nerdMode && <SignalHealth connected={camFound} />}
          {nerdMode && basler && <CaptureHealthPanel />}
          {nerdMode && <ValidationPanel />}

          {showCameraControls &&
            (basler ? (
              <BaslerPanel
                key={selectedCamera}
                limits={camFound ? limits : undefined}
              />
            ) : (
              <ViscaControlPanel />
            ))}

          {page === '/source' && (
            <Panel title="Source" aside={restartNote}>
              <Stack direction="row" alignItems="flex-start" gap={1}>
                <TextField
                  select
                  label="Camera"
                  size="small"
                  value={genericBasler ? baslerSource : selectedCamera}
                  onChange={(e) => selectCamera(e.target.value)}
                  error={
                    initialSearchComplete &&
                    !camFound &&
                    (!!selectedCamera || !!baslerIssue)
                  }
                  helperText={
                    !initialSearchComplete
                      ? 'Searching for cameras…'
                      : genericBasler
                        ? baslerMessage(baslerIssue) ||
                          (hasBasler
                            ? 'Select a Basler camera from the list.'
                            : 'Searching for Basler cameras every 5 s.')
                        : !camFound && selectedCamera
                          ? baslerMessage(baslerIssue) ||
                            'Not found on the network. Searching every 5 s.'
                          : undefined
                  }
                  fullWidth
                >
                  {(!hasBasler || genericBasler) && (
                    <MenuItem value={baslerSource}>Basler GigE</MenuItem>
                  )}
                  {cameraList.map((c) => (
                    <MenuItem key={c.name} value={c.name}>
                      {cameraLabel(c)}
                    </MenuItem>
                  ))}
                  {!camFound && selectedCamera && (
                    <MenuItem value={selectedCamera}>
                      {`${selectedCamera} — ${initialSearchComplete ? 'not found' : 'searching…'}`}
                    </MenuItem>
                  )}
                </TextField>
                <Tooltip
                  describeChild
                  title={
                    isRecording
                      ? 'Searching is paused while recording'
                      : 'Search the network for cameras now. While a camera is previewing, the regular search pauses, so use this after adding a camera.'
                  }
                >
                  <span>
                    <Button
                      variant="outlined"
                      disabled={cameraSearch.searching || isRecording}
                      onClick={cameraSearch.search}
                      sx={{ height: 40, whiteSpace: 'nowrap' }}
                    >
                      {cameraSearch.searching ? 'Searching…' : 'Search'}
                    </Button>
                  </span>
                </Tooltip>
              </Stack>
              <Stack direction="row" alignItems="flex-end" gap={1.5}>
                <Box sx={{ flex: 1 }}>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    component="div"
                    id="protocol-label"
                  >
                    Protocol
                  </Typography>
                  <ToggleButtonGroup
                    exclusive
                    fullWidth
                    size="small"
                    color="primary"
                    aria-labelledby="protocol-label"
                    value={recordingProps.protocol}
                    onChange={(_, value) => selectProtocol(value)}
                    sx={{ height: 40 }}
                  >
                    {recordingProps.protocol === 'BASLER' ? (
                      <ToggleButton value="BASLER">Basler GigE</ToggleButton>
                    ) : (
                      [
                        <ToggleButton key="NDI" value="NDI">
                          NDI
                        </ToggleButton>,
                        <ToggleButton key="SRT" value="SRT">
                          SRT
                        </ToggleButton>,
                      ]
                    )}
                  </ToggleButtonGroup>
                </Box>
                {recordingProps.protocol !== 'BASLER' && <ViscaPortSelector />}
              </Stack>
              {basler ? (
                <BaslerPanel
                  key={selectedCamera}
                  source
                  limits={camFound ? limits : undefined}
                />
              ) : (
                <Box>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    component="div"
                  >
                    Rotation
                  </Typography>
                  <RotationSelector />
                </Box>
              )}
              {camFound && !basler && (
                <Button
                  size="small"
                  endIcon={<OpenInNewIcon fontSize="small" />}
                  onClick={() => window.open(`http://${viscaIP}`)}
                  sx={{ alignSelf: 'flex-start' }}
                >
                  {`Open camera web page (${viscaIP})`}
                </Button>
              )}
            </Panel>
          )}

          {page === '/source' && <RegattaSettings />}

          {page === '/recording' && (
            <Panel title="Recording" aside={restartNote}>
              <TextField
                label="Folder"
                size="small"
                fullWidth
                value={recordingProps.recordingFolder}
                onClick={chooseDir}
                InputProps={{ readOnly: true }}
              />
              <Stack direction="row" spacing={0.75} alignItems="center">
                <Button
                  variant="outlined"
                  onClick={chooseDir}
                  sx={{ flexShrink: 0 }}
                >
                  Change…
                </Button>
                <Tooltip title="Open folder">
                  <IconButton
                    aria-label="Open recording folder"
                    onClick={() =>
                      openFileExplorer(recordingProps.recordingFolder).then(
                        (error) => error && showErrorDialog(error),
                      )
                    }
                  >
                    <FolderOpenIcon />
                  </IconButton>
                </Tooltip>
              </Stack>
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                  gap: 1.5,
                }}
              >
                <TextField
                  size="small"
                  label="File prefix"
                  name="recordingPrefix"
                  value={recordingProps.recordingPrefix}
                  onChange={handleChange}
                />
                <TextField
                  size="small"
                  label="Slice length (s)"
                  name="recordingDuration"
                  type="number"
                  value={String(recordingProps.recordingDuration)}
                  onChange={handleChange}
                />
                <Tooltip
                  placement="top"
                  title="Higher quality uses more disk space. Applies on next start."
                >
                  <TextField
                    select
                    size="small"
                    label="Quality"
                    name="recordingQuality"
                    value={recordingProps.recordingQuality ?? 80}
                    onChange={handleChange}
                  >
                    <MenuItem value={60}>Standard</MenuItem>
                    <MenuItem value={70}>Medium</MenuItem>
                    <MenuItem value={80}>High</MenuItem>
                    <MenuItem value={90}>Very High</MenuItem>
                  </TextField>
                </Tooltip>
              </Box>
            </Panel>
          )}
        </Box>

        {showCameraControls && !basler && zoomCalibrationCamera && (
          <Box
            component="aside"
            aria-label="Calibrate Zoom"
            sx={{ flex: '1 1 300px', maxWidth: 360, overflowY: { md: 'auto' } }}
          >
            <ZoomCalibrationWizard />
          </Box>
        )}
      </Box>
    </Box>
  );
};

export default RecorderConfig;
