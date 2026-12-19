import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  MenuItem,
  Select,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { Panel, monoFont } from '../components/Panel';
import {
  getFrameGrab,
  useRecordingProps,
  useRecordingStatus,
} from './RecorderData';
import {
  locations,
  ntsMaxExposure,
  Mode,
  Reading,
  spread95,
  summarize,
  Validator,
} from './SlateDecoder';

import findSlate from './SlateAlignment';
import { shutterLabels } from '../visca/ViscaAPI';
import {
  ExposureMode,
  useCameraState,
  useViscaState,
} from '../visca/ViscaState';

import { ClockPair, Row, ValidationHistory } from './ValidationHistory';

type Batch = ClockPair & {
  status: string;
  samples: Float64Array;
  missed: number;
  epoch: number;
};
const request = (points: number[]) =>
  window.msgbus.sendMessage<{ op: string; points: number[] }, Batch>(
    'recorder',
    { op: 'slate-samples', points },
  );
const format = (us: number, signed = true) => {
  if (!Number.isFinite(us)) return '—';
  const unit = Math.abs(us) >= 1000 ? 'ms' : 'µs';
  const value = unit === 'ms' ? (us / 1000).toFixed(3) : us.toFixed(1);
  return `${signed && us > 0 ? '+' : ''}${value} ${unit}`;
};
const modes = {
  nts: 'NTS · 24 LEDs',
  gray: 'PPS · 8 LEDs · Gray 0.25 ms',
  ms: 'PPS · 8 LEDs · 1 ms',
};
const initial = (mode: Mode, rotation: number) => {
  if (mode !== 'nts') return [0.5, 0.1, 0.5, 0.9];
  const ends = [0.935, 0.081];
  if (rotation === -90 || rotation === -180) ends.reverse();
  return Math.abs(rotation) === 90
    ? [0.5, ends[0], 0.5, ends[1]]
    : [ends[0], 0.5, ends[1], 0.5];
};

function Chart({ rows }: { rows: Row[] }) {
  const slate = rows.map((r) => r.offset).filter(Number.isFinite);
  const pc = rows.map((r) => r.delta ?? NaN).filter(Number.isFinite);
  if (!slate.length && !pc.length) return null;
  const end = rows[rows.length - 1].time;
  const left = 60;
  const right = 240;
  const x = (us: number) => right - ((end - us) * (right - left)) / 60000000;
  // Keep zero on the slate axis. Center the PC axis on its observed range
  // so a fixed delivery delay doesn't hide small changes in the PC clock.
  const unit = (values: number[]) =>
    values.some((v) => Math.abs(v) >= 1000) ? 'ms' : 'µs';
  const axis = (field: 'offset' | 'delta', values: number[]) => {
    if (!values.length) return null;
    const isPC = field === 'delta';
    const min = Math.min(...values);
    const max = Math.max(...values);
    const center = isPC ? Math.round((min + max) / 2) : 0;
    const half = Math.ceil(
      Math.max(10, 1.15 * Math.max(max - center, center - min)),
    );
    const y = (v: number) => 54 - ((v - center) * 44) / half;
    const ms = unit(values) === 'ms';
    const label = (v: number) =>
      ms ? (v / 1000).toFixed(half >= 10000 ? 1 : 3) : v.toFixed(0);
    let path = '';
    let previous: number | undefined;
    const dots = rows.map((r) => {
      const value = r[field];
      if (value === undefined || !Number.isFinite(value)) {
        previous = undefined;
        return null;
      }
      const join = previous !== undefined && r.time - previous < 2000000;
      path += `${(join ? 'L' : 'M') + x(r.time)},${y(value)}`;
      previous = r.time;
      return (
        <circle
          key={r.time}
          cx={x(r.time)}
          cy={y(value)}
          r={join ? 1.35 : 2}
          fill="currentColor"
        >
          <title>{`${isPC ? 'PC \u2212 camera' : 'Camera \u2212 slate'} ${format(value)}`}</title>
        </circle>
      );
    });
    return (
      <Box component="g" sx={{ color: isPC ? 'warning.dark' : 'primary.main' }}>
        <path
          d={path}
          stroke="currentColor"
          strokeWidth="1.8"
          strokeDasharray={isPC ? '5 3' : undefined}
          fill="none"
        />
        {dots}
        {[center + half, center, center - half].map((v) => (
          <text
            key={v}
            x={isPC ? right + 5 : left - 5}
            y={y(v) + 4}
            textAnchor={isPC ? 'start' : 'end'}
            fill="currentColor"
          >
            {label(v)}
          </text>
        ))}
      </Box>
    );
  };

  return (
    <Box>
      <Stack direction="row" justifyContent="space-between">
        <Typography variant="caption" color="primary.main">
          ━ Cam − slate {slate.length ? unit(slate) : '—'}
        </Typography>
        <Typography variant="caption" color="warning.dark">
          ┄ PC − cam {pc.length ? unit(pc) : '—'}
        </Typography>
      </Stack>
      <Box
        component="svg"
        viewBox="0 0 300 122"
        role="img"
        aria-label="Last 60 seconds. Camera minus slate on the left, PC arrival minus PTP camera time on the right."
        sx={{
          width: '100%',
          display: 'block',
          fontSize: 11,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <path
          d="M60 10H240 M60 54H240 M60 98H240 M105 10V98 M150 10V98 M195 10V98"
          stroke="currentColor"
          strokeOpacity=".12"
          fill="none"
        />
        {axis('offset', slate)}
        {axis('delta', pc)}
        {['−60 s', '−30 s', 'Now'].map((s, i) => (
          <text
            key={s}
            x={left + i * 90}
            y={115}
            textAnchor="middle"
            fill="currentColor"
            opacity=".7"
          >
            {s}
          </text>
        ))}
      </Box>
    </Box>
  );
}
// The thumbnail is only for alignment. Measurement uses every native frame.
function Alignment({
  mode,
  ends,
  onChange,
}: {
  mode: Mode;
  ends: number[];
  onChange: (v: number[]) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [first, setFirst] = useState<number[]>();
  const [ready, setReady] = useState(false);
  const [size, setSize] = useState([1, 1]);
  const tall = size[1] > size[0];
  const project = (x: number, y: number) => (tall ? [y, 1 - x] : [x, y]);
  const pts = locations(mode, ends);
  useEffect(() => {
    let stop = false;
    const draw = async () => {
      const f = getFrameGrab();
      if (!f?.data || !f.tsMilli || !canvas.current) return;
      const target = canvas.current;
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(f.data)], { type: 'image/jpeg' }),
      );
      if (!stop) {
        const ctx = target.getContext('2d');
        if (ctx) {
          const vertical = f.height > f.width;
          ctx.save();
          if (vertical) {
            ctx.translate(0, target.height);
            ctx.rotate(-Math.PI / 2);
          }
          ctx.drawImage(
            bitmap,
            0,
            0,
            vertical ? target.height : target.width,
            vertical ? target.width : target.height,
          );
          ctx.restore();
          setSize([f.width, f.height]);
          setReady(true);
        }
      }
      bitmap.close();
    };
    const refresh = () => {
      draw().catch(() => {
        if (!stop) setReady(false);
      });
    };
    refresh();
    const timer = setInterval(refresh, 400);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);
  const labels =
    mode === 'nts' ? ['ALIGN beside VALID', 'opposite ALIGN'] : ['QA', 'QH'];
  return (
    <Stack spacing={0.75}>
      <Typography variant="caption">
        {ready
          ? `Select ${labels[first ? 1 : 0]} in the image. ${tall ? 'Top is on the left.' : ''}`
          : 'Waiting for preview…'}
      </Typography>
      <Box
        sx={{
          position: 'relative',
          cursor: 'crosshair',
          height: Math.max(
            68,
            Math.min(220, (300 * Math.min(...size)) / Math.max(...size)),
          ),
          bgcolor: 'black',
          overflow: 'hidden',
          borderRadius: 1,
        }}
        onClick={(event) => {
          if (!ready) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const x = (event.clientX - rect.left) / rect.width;
          const y = (event.clientY - rect.top) / rect.height;
          const pair = tall ? [1 - y, x] : [x, y];
          if (!first) setFirst(pair);
          else if (Math.hypot(pair[0] - first[0], pair[1] - first[1]) > 0.05) {
            onChange([...first, ...pair]);
            setFirst(undefined);
          }
        }}
      >
        <canvas
          ref={canvas}
          width={920}
          height={270}
          style={{ width: '100%', height: '100%', display: 'block' }}
        />
        {Array.from({ length: first ? 1 : pts.length / 2 }, (_, i) => {
          const [x, y] = first
            ? project(first[0], first[1])
            : project(pts[2 * i], pts[2 * i + 1]);
          return (
            <Box
              key={i}
              sx={{
                position: 'absolute',
                pointerEvents: 'none',
                left: `${x * 100}%`,
                top: `${y * 100}%`,
                transform: 'translate(-50%,-50%)',
                width: 7,
                height: 7,
                borderRadius: '50%',
                border: '1px solid',
                borderColor: i ? '#36e9e7' : '#ffbc48',
                boxShadow: '0 0 1px black',
              }}
            />
          );
        })}
      </Box>
      <Stack direction="row">
        <Button
          size="small"
          onClick={() => {
            setFirst(undefined);
            onChange([...ends.slice(2), ...ends.slice(0, 2)]);
          }}
        >
          Reverse order
        </Button>
        {first && (
          <Button size="small" onClick={() => setFirst(undefined)}>
            Cancel
          </Button>
        )}
      </Stack>
    </Stack>
  );
}

function useAutoAlign(enabled: boolean, onChange: (v: number[]) => void) {
  const [attempt, retry] = useState(0);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!enabled) {
      setMessage('');
      return undefined;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let last = 0;
    let frames = 0;
    let projection = new Uint8Array(0);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const start = Date.now();
    setMessage('Locating slate…');
    const failed = () => {
      if (!stopped) setMessage('Preview unavailable. Retry alignment.');
    };
    const scan = async () => {
      if (stopped) return;
      const f = getFrameGrab();
      if (ctx && f?.data && f.tsMilli && f.tsMilli !== last) {
        last = f.tsMilli;
        const bmp = await createImageBitmap(
          new Blob([new Uint8Array(f.data)], { type: 'image/jpeg' }),
        );
        if (stopped) {
          bmp.close();
          return;
        }
        const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        if (canvas.width !== w || canvas.height !== h || !projection.length) {
          canvas.width = w;
          canvas.height = h;
          projection = new Uint8Array(w * h);
          frames = 0;
        }
        ctx.drawImage(bmp, 0, 0, w, h);
        bmp.close();
        const { data } = ctx.getImageData(0, 0, w, h);
        for (let i = 0; i < projection.length; i += 1) {
          projection[i] = Math.max(
            projection[i],
            (data[4 * i] + 2 * data[4 * i + 1] + data[4 * i + 2]) / 4,
          );
        }
        frames += 1;
        if (frames === 12 || frames === 18 || frames === 24) {
          const found = findSlate(projection, w, h);
          if (found) {
            onChange(found);
            setMessage('Slate aligned');
            return;
          }
        }
      }
      if (Date.now() - start > 8000 || frames >= 24) {
        setMessage('Slate not found. Retry or align manually.');
        return;
      }
      timer = setTimeout(() => scan().catch(failed), 100);
    };
    scan().catch(failed);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [enabled, attempt, onChange]);
  return { message, retry: () => retry((a) => a + 1) };
}

type View = {
  message: string;
  leds: number[];
  ranges?: string[];
  moving?: number;
  rows: Row[];
  values: number[];
  total: number;
  missed: number;
  fresh: boolean;
};
const empty: View = {
  message: 'Waiting for frames',
  leds: [],
  rows: [],
  values: [],
  total: 0,
  missed: 0,
  fresh: false,
};
function useValidation(
  mode: Mode,
  points: number[],
  exposure: number,
  reset: number,
) {
  const [view, setView] = useState(empty);
  const archive = useRef<ValidationHistory>();
  useEffect(() => {
    const history = new ValidationHistory();
    archive.current = history;
    setView(empty);
    if (
      !Number.isFinite(exposure) ||
      exposure < 1 ||
      exposure > (mode === 'nts' ? ntsMaxExposure : 5000)
    ) {
      setView({ ...empty, message: 'Check exposure range' });
      return undefined;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let epoch = -1;
    let decoder = new Validator(mode, exposure);

    let windowData: Reading[] = [];

    let total = 0;
    let missed = 0;

    let previous = 0;
    const clear = () => {
      history.discontinuity();
      windowData = [];
      total = 0;
      missed = 0;
    };
    const poll = async () => {
      try {
        const reply = await request(points);
        if (stopped) return;
        if (reply.status !== 'OK' || !reply.samples)
          throw Error('Validation requires the updated recorder module.');
        if (epoch !== reply.epoch) {
          clear();
          decoder = new Validator(mode, exposure);
          epoch = reply.epoch;
          previous = 0;
          setView(empty);
        }
        const { samples } = reply;
        if (!samples.length) {
          if (Date.now() - previous > 1500) {
            clear();
            decoder = new Validator(mode, exposure);
            setView({ ...empty, message: 'Waiting for live frames' });
          }
          return;
        }
        previous = Date.now();
        const b = decoder.ingest(samples);
        if (b.jump) clear();
        total += b.total;
        missed += reply.missed;
        history.add(samples[0], b, total, missed, reply);
        windowData = windowData
          .filter((r) => r.us > b.time - 10000000)
          .concat(b.good);
        setView({
          message: b.status,
          leds: b.leds,
          ranges: b.ranges,
          moving: b.moving,
          rows: history.chart,
          values: windowData.map((r) => r.offset),
          total,
          missed,
          fresh: b.fresh,
        });
      } catch (e) {
        if (!stopped)
          setView({
            ...empty,
            message: e instanceof Error ? e.message : 'Validation unavailable',
          });
      } finally {
        if (!stopped) timer = setTimeout(poll, 300);
      }
    };
    poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      request([]).catch(() => {});
    };
  }, [mode, points, exposure, reset]);
  return { ...view, archive: archive.current };
}
function exportHistory(rows: Row[]) {
  const text = [
    'camera_utc_us,median_offset_us,sd_us,valid_frames,received_total,sampler_missed_total,paired_camera_utc_us,pc_arrival_utc_us,ptp_locked,pc_minus_ptp_us,change_since_lock_us,segment,modulating_leds',
    ...rows.map((r) =>
      [
        r.time,
        Number.isFinite(r.offset) ? r.offset.toFixed(2) : '',
        Number.isFinite(r.sd) ? r.sd.toFixed(2) : '',
        r.count,
        r.total,
        r.missed,
        r.pair?.cameraUs,
        r.pair?.pcUs,
        r.pair ? Number(r.pair.ptpLocked) : '',
        r.delta,
        r.change,
        r.segment,
        r.moving,
      ].join(','),
    ),
  ].join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  a.download = `slate-${Date.now()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Keep the chosen board when the panel is closed and reopened.
const boardByCamera = new Map<string, Mode>();
function Validation() {
  const [cameraConfig] = useRecordingProps();
  const [{ ptpStatus }] = useRecordingStatus();
  const basler = cameraConfig.protocol === 'BASLER';
  const [camera] = useCameraState();
  const [visca] = useViscaState();
  const denominator = Number(
    shutterLabels[camera.shutter]?.match(/^1\/(\d+)s/)?.[1],
  );
  const viscaUs =
    !basler &&
    visca === 'Connected' &&
    denominator &&
    (camera.exposureMode === ExposureMode.EXPOSURE_MANUAL ||
      camera.exposureMode === ExposureMode.EXPOSURE_SHUTTER)
      ? Math.round(1e6 / denominator)
      : undefined;
  const baslerFixed =
    basler &&
    cameraConfig.basler !== undefined &&
    !cameraConfig.basler.autoExposure;
  const fixed = baslerFixed || !!viscaUs;
  const cameraKey = cameraConfig.networkCamera;
  const [mode, setMode] = useState<Mode>(
    () => boardByCamera.get(cameraKey) ?? (basler ? 'nts' : 'gray'),
  );
  const [ends, setEnds] = useState(() => initial(mode, cameraConfig.rotation));
  const [width, setWidth] = useState('200');
  const [align, setAlign] = useState(false);
  const [auto, setAuto] = useState(true);
  const detectBoard =
    mode === 'gray' && !boardByCamera.has(cameraKey) && !align;
  const aligned = React.useCallback(
    (points: number[]) => {
      boardByCamera.set(cameraKey, 'nts');
      setMode('nts');
      setEnds(points);
    },
    [cameraKey],
  );
  const alignment = useAutoAlign(
    (mode === 'nts' || detectBoard) && auto,
    aligned,
  );
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() =>
      content.current
        ?.closest('.MuiPaper-root')
        ?.scrollIntoView({ block: 'nearest' }),
    );
    return () => cancelAnimationFrame(id);
  }, [align]);
  const [reset, setReset] = useState(0);
  const points = useMemo(() => locations(mode, ends), [mode, ends]);
  const exposure =
    baslerFixed && cameraConfig.basler
      ? cameraConfig.basler.exposureUs
      : (viscaUs ?? Number(width));
  const longExposure = mode === 'nts' && exposure > ntsMaxExposure;
  const view = useValidation(mode, points, exposure, reset);
  const stats = useMemo(() => summarize(view.values), [view.values]);
  const spread = useMemo(
    () => spread95(view.values, stats.offset),
    [view.values, stats.offset],
  );
  const chart = useMemo(() => <Chart rows={view.rows} />, [view.rows]);
  const latest = view.rows[view.rows.length - 1];
  const live = view.fresh && view.values.length > 0;
  const locked = ptpStatus?.startsWith('PTP Valid');
  return (
    <Stack ref={content} spacing={1.25}>
      <Select
        size="small"
        value={mode}
        inputProps={{ 'aria-label': 'Timing hardware' }}
        onChange={(e) => {
          const next = e.target.value as Mode;
          boardByCamera.set(cameraKey, next);
          setAuto(true);
          setMode(next);
          setEnds(initial(next, cameraConfig.rotation));
        }}
      >
        {Object.entries(modes).map(([key, title]) => (
          <MenuItem value={key} key={key}>
            {title}
          </MenuItem>
        ))}
      </Select>
      <Stack direction="row" alignItems="center" justifyContent="space-between">
        {fixed ? (
          <Typography variant="caption">{exposure} µs exposure</Typography>
        ) : (
          <TextField
            size="small"
            label="Exposure (µs)"
            type="number"
            value={width}
            onChange={(e) => setWidth(e.target.value)}
            sx={{ maxWidth: 148 }}
          />
        )}
        <Button size="small" onClick={() => setAlign(!align)}>
          {align ? 'Done' : 'Align LEDs'}
        </Button>
      </Stack>
      {mode === 'nts' && (
        <Stack direction="row" alignItems="center" spacing={0.6}>
          <Button
            size="small"
            sx={{ whiteSpace: 'nowrap' }}
            onClick={() => {
              setAuto(true);
              alignment.retry();
            }}
          >
            Auto align
          </Button>
          <Typography variant="caption">{alignment.message}</Typography>
        </Stack>
      )}
      {align && (
        <Alignment
          key={mode}
          mode={mode}
          ends={ends}
          onChange={(v) => {
            setAuto(false);
            setEnds(v);
          }}
        />
      )}
      {!fixed && (
        <Typography variant="caption" color="text.secondary">
          Use a fixed exposure matching the camera. Maximum{' '}
          {mode === 'nts' ? ntsMaxExposure : 5000} µs.
        </Typography>
      )}
      <Stack direction="row" spacing={0.4} aria-label="Sampled LED brightness">
        {Array.from({ length: points.length / 2 }, (_, i) => (
          <Box
            key={i}
            title={`LED ${i + 1} · ${view.ranges?.[i] ?? '—'}`}
            sx={{
              flex: 1,
              height: 10,
              borderRadius: 0.5,
              bgcolor:
                i === 1 && mode === 'nts' ? 'success.main' : 'primary.main',
              opacity: 0.12 + 0.88 * (view.leds[i] || 0),
            }}
          />
        ))}
      </Stack>
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        gap={1}
      >
        <Typography
          variant="caption"
          color={live ? 'success.main' : 'text.secondary'}
        >
          {view.message}
        </Typography>
        {basler && (
          <Typography
            variant="caption"
            color={locked ? 'success.main' : 'warning.main'}
          >
            {locked
              ? 'PTP locked'
              : cameraConfig.basler?.enablePTP
                ? 'PTP pending'
                : 'PTP off'}
          </Typography>
        )}
      </Stack>
      <Box>
        <Typography variant="caption" color="text.secondary">
          Camera − exposure start · 10 s median
        </Typography>
        <Typography
          sx={{
            fontFamily: monoFont,
            fontWeight: 600,
            fontSize: 25,
            lineHeight: 1.3,
          }}
        >
          {live ? format(stats.offset) : '—'}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {live
            ? `SD ${format(stats.sd, false)} · ${view.values.length.toLocaleString()} valid frames`
            : longExposure
              ? 'For NTS decoding use 1/500 s or faster. Try 1/2000 s.'
              : 'Align the lit bar and check the selected mode.'}
        </Typography>
        {live && (
          <Typography
            display="block"
            variant="caption"
            color="text.secondary"
            title="Spread around the 10-second median for accepted frames. Includes camera jitter and excludes fixed timing bias. LED count shows brightness changes over four seconds."
          >
            {spread !== undefined
              ? `95% within ±${format(spread, false)}`
              : 'Estimating spread'}
            {' · '}
            {view.moving}/{mode === 'nts' ? 14 : 8} LEDs varying
          </Typography>
        )}
      </Box>
      {locked && latest?.delta !== undefined && (
        <Typography
          variant="caption"
          title="Lowest PC arrival minus PTP exposure start in each interval, including frame delivery delay."
        >
          PC − PTP {format(latest.delta)} · {format(latest.change ?? 0)} since
          lock
        </Typography>
      )}
      {chart}
      {mode !== 'nts' && (
        <Typography variant="caption" color="text.secondary">
          PPS gives phase within ±0.5 s. Whole-second errors are invisible.
          Short exposures can resolve only a single slot.
        </Typography>
      )}
      <Typography variant="caption" color="text.secondary">
        Positive means late. {view.total.toLocaleString()} frames sampled ·{' '}
        {view.missed} sampler misses
      </Typography>
      <Stack direction="row" justifyContent="space-between">
        <Button size="small" onClick={() => setReset(reset + 1)}>
          Reset
        </Button>
        <Button
          size="small"
          title="Export the full validation run, including clock changes"
          disabled={!view.archive?.hasData}
          onClick={() => exportHistory(view.archive?.snapshot() ?? [])}
        >
          Export full CSV
        </Button>
      </Stack>
    </Stack>
  );
}
export default function ValidationPanel() {
  const [enabled, setEnabled] = useState(false);
  const [cameraConfig] = useRecordingProps();
  return (
    <Panel
      title="Validation mode"
      aside={
        <Switch
          size="small"
          inputProps={{ 'aria-label': 'Validation mode' }}
          checked={enabled}
          onChange={(_, checked) => setEnabled(checked)}
        />
      }
    >
      {enabled && (
        <Validation
          key={[
            cameraConfig.networkCamera,
            cameraConfig.protocol,
            cameraConfig.rotation,
            cameraConfig.basler?.width,
            cameraConfig.basler?.height,
            cameraConfig.basler?.mono,
          ].join(':')}
        />
      )}
    </Panel>
  );
}
