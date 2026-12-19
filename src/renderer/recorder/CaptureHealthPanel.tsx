import { useState } from 'react';
import { alpha, useTheme } from '@mui/material/styles';
import {
  Box,
  Button,
  ButtonBase,
  Paper,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import ExpandMore from '@mui/icons-material/ExpandMore';
import DownloadOutlined from '@mui/icons-material/DownloadOutlined';
import { useCaptureHealthExpanded, useRecordingStatus } from './RecorderData';
import {
  captureHistory,
  captureState,
  healthWindow,
  scaleCeiling,
  healthCsv,
  metrics,
  Metric,
} from './CaptureHealth';

const style: Record<Metric, [string, string, string, string]> = {
  missing: [
    'Missing frames',
    '#b82843',
    '#ff808b',
    'Gaps in camera frame IDs. Only these count toward camera frame loss.',
  ],
  incomplete: [
    'Incomplete grabs',
    '#a44b06',
    '#ffb15e',
    'Failed grabs can also show up as missing frames.',
  ],
  underruns: [
    'Buffer underruns',
    '#7842b2',
    '#c3a1ff',
    'Times the camera driver ran out of receive buffers.',
  ],
  queueDrops: [
    'Queue drops',
    '#2369ba',
    '#7db4f5',
    'Frames discarded when the recorder queue overflowed.',
  ],
  resends: [
    'Resent packets',
    '#00736f',
    '#51d6c8',
    'Retransmitted network packets. A frame can still arrive intact.',
  ],
};
const count = (n: number) => (n < 0 ? '—' : n.toLocaleString());
const fps = (n: number) => n.toFixed(n >= 100 ? 0 : 2);
const ranges = [
  { seconds: 60, label: '60s' },
  { seconds: 300, label: '5m' },
  { seconds: 3600, label: '1h' },
];

export default function CaptureHealthPanel() {
  const { palette } = useTheme();
  const dark = palette.mode === 'dark';
  const grid = alpha(palette.text.primary, dark ? 0.15 : 0.12);
  const baseline = alpha(palette.text.primary, dark ? 0.23 : 0.2);
  const noData = alpha(palette.text.primary, dark ? 0.065 : 0.05);
  const cursor = alpha(palette.primary.main, dark ? 0.34 : 0.17);
  const [status] = useRecordingStatus();
  const [expanded, setExpanded] = useCaptureHealthExpanded();
  const [span, setSpan] = useState(60);
  const [hover, setHover] = useState<number>();
  const range = ranges.find((r) => r.seconds === span) ?? ranges[0];
  const { rows, total, bins } = healthWindow(
    status.healthSerial === captureHistory.serial ? captureHistory.rows : [],
    span,
  );
  const last = rows.at(-1);
  // Reserve a slot for the partial oldest interval on longer ranges.
  const slots = span === 60 ? 60 : 61;
  const pad = slots - bins.length;
  const focus = hover === undefined ? undefined : bins[hover - pad];
  const exportData = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(
      new Blob([healthCsv(rows)], { type: 'text/csv' }),
    );
    a.download = `capture-health-${Date.now()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const state = captureState(rows, status);
  const loss = total.loss === null ? '—' : `${total.loss.toFixed(3)}%`;
  const rate = total.fps === null ? '—' : fps(total.fps);
  return (
    <Paper
      variant="outlined"
      sx={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}
    >
      <Box component="h2" sx={{ m: 0, lineHeight: 1 }}>
        <ButtonBase
          aria-label="Capture health"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
            setHover(undefined);
          }}
          sx={{
            width: '100%',
            display: 'flex',
            justifyContent: 'space-between',
            textAlign: 'left',
            px: 2,
            py: 1.4,
            borderRadius: 1,
            '&:hover': { bgcolor: 'action.hover' },
            '&.Mui-focusVisible': {
              outline: '2px solid',
              outlineColor: 'primary.main',
            },
          }}
        >
          <Box component="span" sx={{ display: 'grid', gap: 0.3 }}>
            <Typography
              component="span"
              sx={{
                fontSize: 15,
                fontWeight: 600,
                color: `${state.tone}.main`,
              }}
            >
              Capture health
              <Typography component="span" variant="caption" sx={{ ml: 1 }}>
                {state.label}
              </Typography>
            </Typography>
            {last && (
              <Typography
                component="span"
                variant="caption"
                color="text.secondary"
              >
                {rate}
                {expanded && last.targetFps > 0
                  ? ` / ${fps(last.targetFps)}`
                  : ''}{' '}
                FPS ·{' '}
                <Box
                  component="span"
                  sx={{ color: total.missing ? 'error.main' : 'inherit' }}
                >
                  {loss} loss
                </Box>
                {!expanded && ` · ${range.label}`}
              </Typography>
            )}
          </Box>
          <ExpandMore
            sx={{
              color: 'text.secondary',
              transform: expanded ? 'rotate(180deg)' : 'none',
            }}
          />
        </ButtonBase>
      </Box>
      {expanded && (
        <Box sx={{ px: 2, pb: 1.5 }}>
          <Stack
            direction="row"
            alignItems="center"
            justifyContent="space-between"
            sx={{ borderTop: 1, borderColor: 'divider', pt: 1.25 }}
          >
            <ToggleButtonGroup
              size="small"
              exclusive
              aria-label="History duration"
              value={span}
              onChange={(_, v) => {
                if (v) {
                  setSpan(v);
                  setHover(undefined);
                }
              }}
            >
              {ranges.map((r) => (
                <ToggleButton
                  key={r.seconds}
                  value={r.seconds}
                  sx={{ py: 0.2, px: 1.1, fontSize: 12, textTransform: 'none' }}
                >
                  {r.label}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            <Button
              size="small"
              disabled={!last}
              onClick={exportData}
              startIcon={<DownloadOutlined />}
              sx={{ textTransform: 'none', minWidth: 0 }}
            >
              Export CSV
            </Button>
          </Stack>
          {last && (
            <>
              <Stack
                direction="row"
                justifyContent="space-between"
                sx={{
                  my: 1.25,
                  fontSize: 12,
                  color: 'text.secondary',
                  gap: 0.5,
                  flexWrap: 'wrap',
                }}
              >
                <span>
                  Longest interval{' '}
                  <strong>
                    {total.frames ? `${total.gapMs.toFixed(2)} ms` : '—'}
                  </strong>
                </span>
                <span>
                  Disconnects <strong>{count(total.disconnects)}</strong>
                </span>
              </Stack>
              <Box onPointerLeave={() => setHover(undefined)}>
                <Stack
                  direction="row"
                  justifyContent="space-between"
                  sx={{ fontSize: 11, color: 'text.secondary', mb: 0.75 }}
                >
                  <span>
                    {focus
                      ? focus.time
                        ? new Date(focus.time).toLocaleTimeString()
                        : 'No sample'
                      : 'Window totals'}
                  </span>
                  <span>{span / 60}s per bar</span>
                </Stack>
                {metrics.map((m) => {
                  const [label, lightColor, darkColor, description] = style[m];
                  const color = dark ? darkColor : lightColor;
                  const peak = scaleCeiling(Math.max(...bins.map((b) => b[m])));
                  const v = (focus ?? total)[m];
                  const bars: string[] = [];
                  const empty: string[] = [];
                  bins.forEach((b, i) => {
                    const x = (i + pad) * 5;
                    if (!b.time || b[m] < 0) empty.push(`M${x} 0h5v24h-5z`);
                    else if (b[m] > 0)
                      bars.push(
                        `M${x} 24v-${Math.max(3, (23 * b[m]) / peak)}h4V24z`,
                      );
                  });
                  return (
                    <Box key={m} sx={{ mb: 1.15 }}>
                      <Stack
                        direction="row"
                        justifyContent="space-between"
                        alignItems="center"
                        sx={{ fontSize: 12, mb: 0.25 }}
                      >
                        <Tooltip title={description} placement="top-start">
                          <Box
                            component="span"
                            sx={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 0.8,
                              cursor: 'help',
                            }}
                          >
                            <Box
                              component="span"
                              sx={{
                                width: 7,
                                height: 7,
                                bgcolor: color,
                                borderRadius: '50%',
                              }}
                            />
                            {label}
                          </Box>
                        </Tooltip>
                        <Box
                          component="strong"
                          sx={{ color: v > 0 ? color : 'text.secondary' }}
                        >
                          {focus && !focus.time ? '—' : count(v)}
                        </Box>
                      </Stack>
                      <svg
                        role="img"
                        aria-label={`${label} over time`}
                        viewBox={`0 0 ${slots * 5} 24`}
                        preserveAspectRatio="none"
                        width="100%"
                        height={m === 'resends' ? 28 : 21}
                        style={{
                          display: 'block',
                          background: 'transparent',
                          cursor: 'crosshair',
                        }}
                        onPointerMove={(e) => {
                          const b = e.currentTarget.getBoundingClientRect();
                          setHover(
                            Math.min(
                              slots - 1,
                              Math.max(
                                pad,
                                Math.floor(
                                  (slots * (e.clientX - b.left)) / b.width,
                                ),
                              ),
                            ),
                          );
                        }}
                      >
                        <path d={empty.join(' ')} fill={noData} />
                        <path
                          d="M75 0V24 M150 0V24 M225 0V24"
                          stroke={grid}
                          strokeDasharray="2 2"
                        />
                        <path d={`M0 23.5H${slots * 5}`} stroke={baseline} />
                        {hover !== undefined && (
                          <rect
                            x={hover * 5}
                            width="5"
                            height="24"
                            fill={cursor}
                          />
                        )}
                        <path d={bars.join(' ')} fill={color} />
                      </svg>
                    </Box>
                  );
                })}
                <Stack
                  direction="row"
                  justifyContent="space-between"
                  sx={{ fontSize: 11, color: 'text.secondary' }}
                >
                  <span>−{range.label}</span>
                  <span>{new Date(last.timeMs).toLocaleTimeString()}</span>
                </Stack>
              </Box>
              <Typography
                component="p"
                sx={{ fontSize: 11, mt: 0.8, color: 'text.secondary' }}
              >
                Rows scale in steps. Shading marks missing data.
              </Typography>
            </>
          )}
        </Box>
      )}
    </Paper>
  );
}
