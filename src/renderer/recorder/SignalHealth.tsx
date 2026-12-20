import { ReactNode } from 'react';
import { Box, LinearProgress, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { monoFont, Panel } from '../components/Panel';
import {
  useCameraTimeSample,
  useRecordingDiskUsage,
  useRecordingStatus,
  useSystemLog,
} from './RecorderData';
import { hasCameraTimeMismatch } from './CameraTime';
import { eventLevel, isGapEvent } from '../pages/RecordingLogTable';
import { RecordingLogEntry } from './RecorderTypes';

// FrameProcessor discards its queue beyond this many frames
const MAX_BACKLOG = 500;
// Recording disk usage at which to warn; matches CrewTimer Video Review
export const DISK_WARN_PERCENT = 85;
// A running reader with no video frame for this long is not connected
const FRAME_ARRIVAL_TIMEOUT_MS = 3000;

const formatFps = (fps: number) => fps.toFixed(fps >= 100 ? 0 : 2);

export const formatBytes = (bytes: number) =>
  bytes >= 1e12
    ? `${(bytes / 1e12).toFixed(1)} TB`
    : `${Math.round(bytes / 1e9)} GB`;

export type Tone = 'success' | 'warning' | 'error' | undefined;

const Metric = ({
  label,
  value,
  note,
  tone,
  children,
}: {
  label: string;
  value: string;
  note?: string;
  tone?: Tone;
  children?: ReactNode;
}) => (
  <Box
    sx={{
      p: 1.25,
      borderRadius: 1,
      border: 1,
      borderColor: (theme) =>
        tone === 'warning' || tone === 'error'
          ? alpha(theme.palette[tone].main, 0.5)
          : theme.palette.divider,
      bgcolor: (theme) =>
        tone === 'warning' || tone === 'error'
          ? alpha(theme.palette[tone].main, 0.1)
          : theme.palette.background.default,
      display: 'flex',
      flexDirection: 'column',
      gap: 0.5,
    }}
  >
    <Typography variant="caption" color="text.secondary">
      {label}
    </Typography>
    <Typography sx={{ fontFamily: monoFont, fontSize: 20 }}>{value}</Typography>
    {note && (
      <Typography variant="caption" color={tone ? `${tone}.main` : undefined}>
        {note}
      </Typography>
    )}
    {children}
  </Box>
);

export const formatLag = (ms: number) =>
  Math.abs(ms) < 10000
    ? `${ms >= 0 ? '+' : ''}${Math.round(ms)} ms`
    : `${ms >= 0 ? '+' : ''}${(ms / 1000).toFixed(1)} s`;

const total = (entries: RecordingLogEntry[]) =>
  entries.reduce((sum, e) => sum + (e.count ?? 1), 0);

/** Live metrics and their warning levels, shared by the health panel and status bar. */
export const useSignalStats = () => {
  const [status] = useRecordingStatus();
  const [timeSample] = useCameraTimeSample();
  const [log] = useSystemLog();
  const [disk] = useRecordingDiskUsage();

  const { clockOffsetMs, lastTsMilli, frameBacklog, filename, lowFrameRate } =
    status.frameProcessor;
  const source = status.recording ? status.frameProcessor : status.preview;
  const { fps = 0, measuredFps = 0, width = 0, height = 0 } = source ?? {};
  // More than 1% off the camera's declared rate means frames are missing or extra
  const fpsOff =
    fps > 0 && measuredFps > 0 && Math.abs(measuredFps - fps) > 0.01 * fps;
  const gaps = log.filter(isGapEvent);
  // While recording, the native module measures the offset where frames arrive;
  // otherwise fall back to the preview frame sampled by the UI.
  const offsetAtArrival = status.recording && measuredFps > 0;
  let offset: number | undefined;
  let clockOff = false;
  if (offsetAtArrival) {
    offset = clockOffsetMs;
    clockOff = hasCameraTimeMismatch(lastTsMilli, lastTsMilli - clockOffsetMs);
  } else if (timeSample) {
    offset = timeSample.cameraTime - timeSample.systemTime;
    clockOff = hasCameraTimeMismatch(
      timeSample.cameraTime,
      timeSample.systemTime,
    );
  }
  let backlogTone: Tone = 'success';
  if (frameBacklog > 200) backlogTone = 'error';
  else if (frameBacklog > 100) backlogTone = 'warning';
  const diskUsage = disk && !disk.error ? disk : undefined;
  // Whether video is actually arriving; discovery stops while recording, so
  // the camera list alone would miss a camera that drops mid-recording.
  // Measured when the status was read, not now: a render prompted by a
  // regatta time or log entry between reads would otherwise see an old
  // arrival time and report no video while frames are arriving.
  const connected =
    status.readerRunning &&
    status.queriedAtMilli - status.lastFrameArrivalMilli <
      FRAME_ARRIVAL_TIMEOUT_MS;
  // Compare the rounded value so the percentage shown and its colour agree
  const diskFull =
    !!diskUsage && Math.round(diskUsage.usedPercent) >= DISK_WARN_PERCENT;

  return {
    recording: status.recording,
    reconnecting: status.reconnecting,
    connected,
    filename,
    fps,
    measuredFps,
    fpsOff,
    lowFrameRate,
    diskUsage,
    diskFull,
    width,
    height,
    frameBacklog,
    backlogTone,
    // PC arrival time minus camera frame time: the network/pipeline delay when
    // the clocks agree, so it reads as a small positive number.
    // Hidden once video stops: the last frame's time against a running clock
    // would show a lag that grows without measuring anything.
    arrivalLag: !connected || offset === undefined ? undefined : -offset,
    offsetAtArrival,
    clockOff: connected && clockOff,
    gapCount: total(gaps),
    errorCount: total(log.filter((e) => eventLevel(e) === 'Error')),
  };
};

export const SignalHealth = ({ connected }: { connected: boolean }) => {
  const {
    recording,
    reconnecting,
    connected: receiving,
    fps,
    measuredFps,
    fpsOff,
    width,
    height,
    frameBacklog,
    backlogTone,
    arrivalLag,
    offsetAtArrival,
    clockOff,
    lowFrameRate,
  } = useSignalStats();

  if (
    reconnecting ||
    (recording && (!receiving || (lowFrameRate && !measuredFps)))
  ) {
    return (
      <Panel title="Signal health">
        <Typography role="status" color="error.main" variant="body2">
          {reconnecting
            ? 'Camera disconnected. Reconnecting…'
            : 'No frames arriving.'}
          {recording && ' Recording will resume when video returns.'}
        </Typography>
      </Panel>
    );
  }

  if (!connected) {
    return (
      <Panel title="Signal health">
        <Typography variant="body2" color="text.secondary">
          Shows frame rate, camera clock offset and frame gaps once a camera is
          connected.
        </Typography>
      </Panel>
    );
  }

  const warnings = [clockOff, fpsOff, backlogTone !== 'success'].filter(
    Boolean,
  ).length;

  return (
    <Panel
      title="Signal health"
      aside={
        warnings > 0 && (
          <Typography
            color="warning.main"
            sx={{ fontSize: 12, fontWeight: 600 }}
          >
            {`${warnings} warning${warnings > 1 ? 's' : ''}`}
          </Typography>
        )
      }
    >
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          gap: 1.25,
        }}
      >
        <Metric
          label="Frame rate (actual)"
          value={measuredFps ? formatFps(measuredFps) : '—'}
          note={
            fps
              ? `${lowFrameRate ? 'low data rate, ' : ''}target ${formatFps(fps)}`
              : 'Waiting for video'
          }
          tone={(lowFrameRate && 'error') || (fpsOff && 'warning') || undefined}
        />
        <Metric
          label="Arrival lag"
          value={arrivalLag === undefined ? '—' : formatLag(arrivalLag)}
          note={
            clockOff
              ? 'check camera time'
              : `${offsetAtArrival ? '' : 'preview, '}network delay + clock offset`
          }
          tone={clockOff ? 'error' : undefined}
        />
        <Metric
          label="Pixel rate"
          value={
            measuredFps
              ? `${Math.round((width * height * measuredFps) / 1e6)} Mpx/s`
              : '—'
          }
          note={width && height ? `${width}×${height}` : 'Waiting for video'}
        />
        <Metric
          label="Encoder backlog"
          value={recording ? `${frameBacklog} frames` : '—'}
          tone={backlogTone === 'success' ? undefined : backlogTone}
        >
          <LinearProgress
            variant="determinate"
            color={backlogTone}
            value={Math.min(100, (100 * frameBacklog) / MAX_BACKLOG)}
            sx={{ height: 4, borderRadius: 2 }}
          />
        </Metric>
      </Box>
    </Panel>
  );
};
