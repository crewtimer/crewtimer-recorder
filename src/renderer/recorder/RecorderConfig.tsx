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
import {
  useZoomCalibrationCamera,
  useViscaIP,
  useViscaPort,
} from '../visca/ViscaState';
import { useSelectedPage } from '../pages/SelectedPage';
import {
  refreshCameraList,
  useBaslerError,
  useBaslerStatus,
  useCameraList,
  useSearching,
  useInitialCameraSearchComplete,
} from './CameraMonitor';
import { ViscaPortSelector } from '../visca/ViscaPortSelector';
import BaslerPanel from './BaslerPanel';
import { sourceOf, switchSource } from './SourceSelection';
import type { BaslerLimits, SourceType, BaslerStatus } from './RecorderTypes';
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

const SearchLabel = ({ searching }: { searching: boolean }) => (
  <>
    <span style={{ visibility: searching ? 'hidden' : 'visible' }}>
      Search now
    </span>
    {searching && (
      <CircularProgress
        aria-label="Searching for cameras"
        size={18}
        sx={{ position: 'absolute', color: 'primary.main' }}
      />
    )}
  </>
);

const useCameraSearch = () => {
  const [active] = useSearching();
  const [status] = useBaslerStatus();
  const [props] = useRecordingProps();
  const unavailable = props.protocol === 'BASLER' && status && status !== 'ok';
  return {
    searching: active && !unavailable,
    search: () => refreshCameraList(true),
  };
};

const baslerMessage = (issue: string, status?: BaslerStatus) => {
  if (!issue || status !== 'no-runtime') return issue;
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

const discoveryHint: Record<SourceType, string> = {
  AIDA: 'Check that the AIDA camera is powered on and connected to the same network. Enable NDI discovery even when using SRT.',
  NDI: 'Check that the NDI source is running and connected to the same network.',
  BASLER:
    'Check that the Basler camera is powered on and connected by Ethernet.',
};

const NoCamera: React.FC<{
  source: SourceType;
  cameraSearch: ReturnType<typeof useCameraSearch>;
  selectedCamera: string;
  cameras: Camera[];
  onSelect: (name: string) => void;
  /** The camera is on the network but its video stopped. */
  noVideo?: boolean;
  baslerIssue?: string;
  baslerStatus?: BaslerStatus;

  retryBasler?: () => void;
}> = ({
  selectedCamera,
  cameras,
  onSelect,
  noVideo,
  retryBasler,
  baslerIssue = '',
  baslerStatus,
  source,
  cameraSearch,
}) => {
  // Discovery is slow on first launch; avoid flashing the macOS permission hint
  const [hintReady, setHintReady] = useState(false);
  const { searching, search } = cameraSearch;
  const [isRecording] = useIsRecording();
  const needsBaslerCamera = source === 'BASLER' && !selectedCamera;
  const canSearch = !isRecording && (!baslerStatus || baslerStatus === 'ok');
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
            : needsBaslerCamera
              ? 'Select a Basler camera'
              : selectedCamera
                ? `${selectedCamera} isn't on the network`
                : 'No camera selected')}
      </Typography>
      <Typography color="text.secondary" sx={{ maxWidth: 540 }}>
        {baslerMessage(baslerIssue, baslerStatus) ||
          (noVideo
            ? retryBasler
              ? 'Check camera power and the Ethernet connection, then retry the preview.'
              : 'The recorder reconnects automatically when video returns.'
            : !selectedCamera && cameras.length
              ? 'Select a camera from the list.'
              : discoveryHint[source])}
        {!noVideo &&
          !baslerIssue &&
          canSearch &&
          (selectedCamera || !cameras.length) && (
            <> Discovery retries automatically every 5 seconds.</>
          )}
      </Typography>
      <Stack direction="row" gap={1} flexWrap="wrap" justifyContent="center">
        {retryBasler && (
          <Button variant="contained" onClick={retryBasler}>
            Retry preview
          </Button>
        )}
        <Button
          variant={retryBasler ? 'outlined' : 'contained'}
          aria-busy={searching}
          disabled={searching || !canSearch}
          onClick={search}
        >
          <SearchLabel searching={searching} />
        </Button>
        {source !== 'BASLER' &&
          !baslerIssue &&
          isMac &&
          hintReady &&
          cameras.length === 0 && (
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

const RecorderConfig: React.FC<{ showPreview?: boolean }> = ({
  showPreview = true,
}) => {
  const [recordingProps, setRecordingProps] = useRecordingProps();
  const [, setRecordingPropsPending] = useRecordingPropsPending();
  const basler = recordingProps.protocol === 'BASLER';
  const [limits, setLimits] = useState<BaslerLimits>();
  const [zoomCalibrationCamera] = useZoomCalibrationCamera();
  const source = sourceOf(recordingProps);
  const [viscaPort, setViscaPort] = useViscaPort();
  const [baslerStatus] = useBaslerStatus();
  const [discovered] = useCameraList();
  const cameraList = discovered.filter((c) => Boolean(c.basler) === basler);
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

  const selectSource = (next: SourceType) => {
    if (next === source || isRecording) return;
    const { settings, port } = switchSource(recordingProps, viscaPort, next);
    setRecordingPropsPending(true);
    setRecordingProps(settings);
    if (next !== 'BASLER') setViscaPort(port);
  };

  const selectCamera = (name: string) => {
    setRecordingPropsPending(true);
    const camera = cameraList.find((c) => c.name === name);
    setRecordingProps({ ...recordingProps, networkCamera: name });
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
  const needsBaslerCamera = basler && !selectedCamera;
  const hasBasler = basler && cameraList.length > 0;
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

  const showCameraControls = !['/recording', '/source', '/nerd'].includes(page);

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
              source={source}
              cameraSearch={cameraSearch}
              baslerStatus={basler ? baslerStatus : undefined}
              baslerIssue={baslerIssue}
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
                source={source}
                cameraSearch={cameraSearch}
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
          {/* Keep sampling and retain the CSV archive while other tabs are active. */}
          {nerdMode && (
            <Box sx={{ display: page === '/nerd' ? 'contents' : 'none' }}>
              <SignalHealth connected={camFound} />
              {basler && <CaptureHealthPanel />}
              <ValidationPanel />
            </Box>
          )}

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
              <TextField
                select
                fullWidth
                size="small"
                label="Source Type"
                value={basler && baslerStatus === 'not-built' ? '' : source}
                disabled={isRecording}
                onChange={(e) => selectSource(e.target.value as SourceType)}
              >
                <MenuItem value="AIDA">AIDA</MenuItem>
                {baslerStatus !== 'not-built' && (
                  <MenuItem value="BASLER">
                    {baslerStatus === 'no-runtime'
                      ? 'Basler — pylon not installed'
                      : baslerStatus === 'incompatible'
                        ? 'Basler — unavailable'
                        : 'Basler GigE'}
                  </MenuItem>
                )}
                <MenuItem value="NDI">NDI (generic)</MenuItem>
              </TextField>
              <Stack direction="row" alignItems="flex-start" gap={1}>
                <TextField
                  select
                  label="Camera"
                  size="small"
                  value={selectedCamera}
                  onChange={(e) => selectCamera(e.target.value)}
                  error={
                    initialSearchComplete &&
                    !camFound &&
                    (!!selectedCamera || !!baslerIssue)
                  }
                  helperText={
                    !initialSearchComplete
                      ? 'Searching for cameras…'
                      : needsBaslerCamera
                        ? baslerMessage(baslerIssue, baslerStatus) ||
                          (hasBasler
                            ? 'Select a Basler camera from the list.'
                            : 'No Basler cameras found.')
                        : !camFound && selectedCamera
                          ? baslerMessage(baslerIssue, baslerStatus) ||
                            'Camera not found on the network.'
                          : undefined
                  }
                  fullWidth
                >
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
                    basler && baslerIssue
                      ? baslerIssue
                      : isRecording
                        ? 'Searching is paused while recording'
                        : 'Search immediately. Automatic discovery pauses during preview.'
                  }
                >
                  <span>
                    <Button
                      variant="outlined"
                      aria-busy={cameraSearch.searching}
                      disabled={
                        cameraSearch.searching ||
                        isRecording ||
                        (basler && !!baslerStatus && baslerStatus !== 'ok')
                      }
                      onClick={cameraSearch.search}
                      sx={{ height: 40, whiteSpace: 'nowrap' }}
                    >
                      <SearchLabel searching={cameraSearch.searching} />
                    </Button>
                  </span>
                </Tooltip>
              </Stack>
              {!basler && (
                <Stack direction="row" alignItems="flex-end" gap={1.5}>
                  {source === 'AIDA' && (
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
                        <ToggleButton value="NDI">NDI</ToggleButton>
                        <ToggleButton value="SRT">SRT</ToggleButton>
                      </ToggleButtonGroup>
                    </Box>
                  )}
                  <ViscaPortSelector />
                </Stack>
              )}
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
