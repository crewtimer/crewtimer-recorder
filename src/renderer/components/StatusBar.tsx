import { ReactNode } from 'react';
import { Box, ButtonBase, Stack, Tooltip } from '@mui/material';
import {
  useRecordingProps,
  useRecordingStatus,
} from '../recorder/RecorderData';
import { useCameraList } from '../recorder/CameraMonitor';
import {
  formatBytes,
  formatLag,
  Tone,
  useSignalStats,
} from '../recorder/SignalHealth';
import { useSelectedPage } from '../pages/SelectedPage';

const formatFrameRate = (measured: number, target: number) => {
  if (!(measured > 0)) return `${Math.round(target)} fps`;
  const rate = `${Math.round(measured)} fps`;
  return target > 0
    ? `${rate} (${Math.round((100 * measured) / target)}%)`
    : rate;
};

const toneColor = (tone: Tone) => (tone ? `${tone}.main` : 'text.secondary');

const Stat = ({ tone, children }: { tone?: Tone; children: ReactNode }) => (
  <Box component="span" sx={{ color: toneColor(tone) }}>
    {children}
  </Box>
);

const Dot = ({ color }: { color: string }) => (
  <Box
    sx={{
      width: 8,
      height: 8,
      borderRadius: '50%',
      bgcolor: color,
      flexShrink: 0,
    }}
  />
);

/** Always-visible summary of the source and recording health. */
export const StatusBar = () => {
  const [{ networkCamera, protocol, cropArea }] = useRecordingProps();
  const [cameraList] = useCameraList();
  const [{ ptpStatus }] = useRecordingStatus();
  const [, setSelectedPage] = useSelectedPage();
  const stats = useSignalStats();
  const camera = cameraList.find((c) => c.name === networkCamera);

  const cropped = cropArea.width !== 1 || cropArea.height !== 1;
  const cropText = cropped
    ? ` → ${Math.round((cropArea.width * stats.width) / 4) * 4}×${Math.round((cropArea.height * stats.height) / 4) * 4}`
    : '';

  let sourceText = `${networkCamera || 'No camera selected'} · ${protocol}`;
  if (networkCamera && !camera) sourceText += ' · not found';

  return (
    <Box
      component="footer"
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        px: 2.5,
        height: 28,
        flexShrink: 0,
        bgcolor: 'background.paper',
        borderTop: 1,
        borderColor: 'divider',
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        // One font and line box for every item so they share a baseline;
        // tabular digits keep changing numbers from shifting
        fontSize: 12,
        lineHeight: '20px',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <Stack
        direction="row"
        alignItems="center"
        spacing={1}
        sx={{ minWidth: 0 }}
      >
        <Dot color={camera ? 'success.main' : 'warning.main'} />
        <Box
          component="span"
          sx={{ overflow: 'hidden', textOverflow: 'ellipsis' }}
        >
          {sourceText}
        </Box>
      </Stack>

      <Stack direction="row" alignItems="center" spacing={2} sx={{ flex: 1 }}>
        {protocol === 'BASLER' && camera && ptpStatus && (
          <Stat tone={ptpStatus === 'PTP Pending' ? 'warning' : 'success'}>
            {ptpStatus}
          </Stat>
        )}
        {stats.recording && stats.width > 0 && (
          <>
            <Stat>{`${stats.width}×${stats.height}${cropText}`}</Stat>
            <Tooltip
              title={`${stats.measuredFps > 0 ? `Measured ${stats.measuredFps.toFixed(2)} fps · ` : ''}Target ${stats.fps.toFixed(2)} fps${stats.lowFrameRate ? ' · Low data rate, frames are being lost' : ''}`}
            >
              <span>
                <Stat
                  tone={
                    (stats.lowFrameRate && 'error') ||
                    (stats.fpsOff && 'warning') ||
                    undefined
                  }
                >
                  {formatFrameRate(stats.measuredFps, stats.fps)}
                </Stat>
              </span>
            </Tooltip>
            <Tooltip title="Frames waiting to be encoded">
              <span>
                <Stat
                  tone={
                    stats.backlogTone === 'success'
                      ? undefined
                      : stats.backlogTone
                  }
                >
                  {`backlog ${stats.frameBacklog}`}
                </Stat>
              </span>
            </Tooltip>
          </>
        )}
        {camera && stats.arrivalLag !== undefined && (
          <Tooltip
            title={`PC arrival time minus camera frame time: network delay when the clocks agree; a large value means the camera clock is off (${stats.offsetAtArrival ? 'measured at frame arrival' : 'from the preview'})`}
          >
            <span>
              <Stat tone={stats.clockOff ? 'error' : undefined}>
                {`lag ${formatLag(stats.arrivalLag)}`}
              </Stat>
            </span>
          </Tooltip>
        )}
        {stats.diskUsage && (
          <Tooltip
            title={`Recording disk: ${formatBytes(stats.diskUsage.freeBytes)} free of ${formatBytes(stats.diskUsage.totalBytes)}`}
          >
            <span>
              <Stat tone={stats.diskFull ? 'error' : undefined}>
                {`disk ${Math.round(stats.diskUsage.usedPercent)}%`}
              </Stat>
            </span>
          </Tooltip>
        )}
      </Stack>

      <Tooltip
        title={`Last 5 minutes shown. Session totals since last clear — ${stats.sessionGaps} gaps and ${stats.sessionErrors} errors.`}
      >
        <ButtonBase
          onClick={() => setSelectedPage('/log')}
          aria-label={`${stats.gapCount} frame gaps, ${stats.errorCount} errors in the last 5 minutes. Open event log`}
          sx={{ height: '100%', px: 1, gap: 2, borderRadius: 1 }}
        >
          <Stat>5 min</Stat>
          <Stack direction="row" alignItems="center" spacing={0.75}>
            <Dot color={stats.gapCount ? 'warning.main' : 'success.main'} />
            <Stat tone={stats.gapCount ? 'warning' : undefined}>
              {`${stats.gapCount} gaps`}
            </Stat>
          </Stack>
          <Stack direction="row" alignItems="center" spacing={0.75}>
            <Dot color={stats.errorCount ? 'error.main' : 'success.main'} />
            <Stat tone={stats.errorCount ? 'error' : undefined}>
              {`${stats.errorCount} errors`}
            </Stat>
          </Stack>
        </ButtonBase>
      </Tooltip>
    </Box>
  );
};
