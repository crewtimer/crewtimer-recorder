import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Paper,
  Checkbox,
  FormControlLabel,
  Slider,
  Stack,
  ButtonGroup,
  Menu,
  MenuItem,
  Select,
  TextField,
  Typography,
} from '@mui/material';
import {
  getRecordingProps,
  useFocusArea,
  useGuide,
  useGuideColor,
  GuideColor,
  useHorizon,
  useIsRecording,
  useRecordingProps,
  useRecordingPropsPending,
} from './RecorderData';
import { BaslerLimits, BaslerSettings, defaultBasler } from './RecorderTypes';
import { startPreview } from './RecorderApi';
import ExposurePreview from './ExposurePreview';
import type { HandlerResponse } from '../msgbus/MsgbusTypes';
import TimingLine from './TimingLine';
import { UseStoredDatum } from '../store/UseElectronDatum';
import { setToast } from '../components/Toast';
import type { RecordingProps } from './RecorderTypes';
import RotationSelector from './RotationSelector';

const Panel = ({
  label,
  children,
}: React.PropsWithChildren<{ label: string }>) => (
  <Paper variant="outlined" role="group" aria-label={label} sx={{ p: 1.5 }}>
    <Stack spacing={1}>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{
          fontWeight: 600,
          letterSpacing: '0.06em',
          textTransform: 'uppercase',
        }}
      >
        {label}
      </Typography>
      {children}
    </Stack>
  </Paper>
);

type Axis = keyof BaslerLimits;
type Preset = Pick<
  RecordingProps,
  'rotation' | 'cropArea' | 'showFinishGuide'
> & {
  settings: BaslerSettings;
  guide: ReturnType<typeof useGuide>[0];
  color: GuideColor;
  horizon: ReturnType<typeof useHorizon>[0];
  focus: ReturnType<typeof useFocusArea>[0];
};
const [usePresets] = UseStoredDatum<Record<string, Preset>>(
  'baslerPresets',
  {},
);
const BaslerPanel = ({
  limits,
  source = false,
}: {
  limits?: BaslerLimits;
  source?: boolean;
}) => {
  const [presets, setPresets] = usePresets();
  const [menu, setMenu] = useState<{
    anchor: HTMLElement;
    save: boolean;
  } | null>(null);
  const [color, setColor] = useGuideColor();
  const [config, setProps] = useRecordingProps();
  const [recording] = useIsRecording();
  const [, setPending] = useRecordingPropsPending();
  const [guide, setGuide] = useGuide();
  const [focus, setFocus] = useFocusArea();
  const [horizon, setHorizon] = useHorizon();
  const saved = { ...defaultBasler, ...config.basler };
  const [draft, setDraft] = useState<BaslerSettings>(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const camera = config.networkCamera;
  const preview = useMemo(
    () =>
      new ExposurePreview(async (basler) => {
        const reply = await window.msgbus.sendMessage<
          {
            op: 'basler-exposure';
            props: { networkCamera: string; basler: BaslerSettings };
          },
          HandlerResponse
        >('recorder', {
          op: 'basler-exposure',
          props: { networkCamera: camera, basler },
        });
        if (reply.status !== 'OK')
          throw Error(reply.error || 'Camera rejected exposure settings');
      }, setError),
    [camera],
  );
  useEffect(() => () => preview.cancel(), [preview, recording]);
  const rotated = Math.abs(config.rotation) === 90;
  const locked = recording || busy || !limits;
  const width = rotated ? 'height' : 'width';
  const height = rotated ? 'width' : 'height';

  const range = (key: Axis) => {
    const r = limits![key];
    const minimum = key === height ? 16 : key === width ? 8 : r.min;
    const min =
      r.min + Math.max(0, Math.ceil((minimum - r.min) / r.step)) * r.step;
    return { ...r, min };
  };
  const valid = (key: Axis, settings = draft) => {
    const { min, max, step } = range(key);
    const n = settings[key];
    return n >= min && n <= max && (n - min) % step === 0;
  };
  const adjust = (next: BaslerSettings) => {
    setDraft(next);
    if (source || locked) return;
    if (valid('gain', next) && valid('exposureUs', next)) preview.update(next);
    else preview.cancel();
  };
  const changed = (Object.keys(saved) as (keyof BaslerSettings)[]).some(
    (key) => draft[key] !== saved[key],
  );

  const apply = async (preset?: Preset) => {
    const settings = preset ? { ...defaultBasler, ...preset.settings } : draft;
    setBusy(true);
    setError('');
    try {
      if (source || preset) {
        const result = await startPreview(settings);
        if (result.status !== 'OK')
          throw new Error(result.error || 'Camera rejected settings');
      } else {
        await preview.confirm(settings);
      }
      if (getRecordingProps().networkCamera !== config.networkCamera) return;
      const resize =
        saved.width !== draft.width || saved.height !== draft.height;
      setProps({
        ...getRecordingProps(),
        basler: settings,
        ...(preset
          ? {
              rotation: preset.rotation,
              cropArea: preset.cropArea,
              showFinishGuide: preset.showFinishGuide,
            }
          : resize && { cropArea: { x: 0, y: 0, width: 1, height: 1 } }),
      });
      if (preset) {
        setDraft(settings);
        setGuide(preset.guide);
        setColor(preset.color);
        setFocus(preset.focus);
        setHorizon(preset.horizon);
        setToast({ severity: 'info', msg: 'Basler preset loaded' });
      } else if (resize) setGuide({ pt1: 0, pt2: 0 });
      setPending(true);
    } catch (err) {
      setError(String(err));
      if (
        (source || preset) &&
        getRecordingProps().networkCamera === config.networkCamera
      )
        await startPreview().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const field = (key: Axis, label: string, unit: string) => {
    const bounds = range(key);
    const value = draft[key];
    const change = (v: number) => adjust({ ...draft, [key]: v });
    return (
      <Box>
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: '55px minmax(50px,1fr) 98px',
            alignItems: 'center',
            gap: 1.6,
          }}
        >
          <Typography variant="body2">{label}</Typography>
          <Slider
            size="small"
            aria-label={label}
            min={bounds.min}
            max={bounds.max}
            step={bounds.step}
            disabled={locked || bounds.min === bounds.max}
            value={Number.isFinite(value) ? value : bounds.min}
            onChange={(_, v) => change(Number(v))}
          />
          <TextField
            size="small"
            type="number"
            disabled={locked}
            sx={{
              '& input': {
                textAlign: 'right',
                fontVariantNumeric: 'tabular-nums',
                px: 0.5,
                py: 0.75,
              },
              '& .MuiInputBase-root': { pr: 1 },
            }}
            InputProps={{
              inputProps: { ...bounds, 'aria-label': `${label} (${unit})` },
              endAdornment: (
                <Typography variant="caption" color="text.secondary">
                  {unit}
                </Typography>
              ),
            }}
            value={Number.isNaN(value) ? '' : value}
            onChange={(e) =>
              change(e.target.value === '' ? NaN : Number(e.target.value))
            }
            error={!valid(key)}
          />
        </Box>
        {!valid(key) && (
          <Typography variant="caption" color="error">
            {label} must be {bounds.min}–{bounds.max} {unit} in steps of{' '}
            {bounds.step}.
          </Typography>
        )}
      </Box>
    );
  };

  const actions = (
    <>
      {error && <Alert severity="error">{error}</Alert>}
      {changed && limits && (
        <Stack direction="row" spacing={1}>
          {source && (
            <Button
              disabled={busy}
              variant="outlined"
              onClick={() => {
                setDraft(saved);
                setError('');
              }}
            >
              Reset
            </Button>
          )}
          <Button
            fullWidth
            variant="contained"
            disabled={
              locked ||
              !(Object.keys(limits) as Axis[]).every((key) => valid(key))
            }
            onClick={() => apply()}
          >
            {source
              ? busy
                ? 'Applying…'
                : 'Apply changes'
              : busy
                ? 'Saving…'
                : 'Save'}
          </Button>
        </Stack>
      )}
      {recording && (
        <Typography variant="caption">
          Stop recording to change camera settings.
        </Typography>
      )}
    </>
  );

  if (source)
    return (
      <Stack spacing={1}>
        <Stack
          direction="row"
          justifyContent="space-between"
          alignItems="center"
        >
          <Typography variant="body2">Rotation</Typography>
          <RotationSelector disabled={recording || busy} />
        </Stack>
        {limits ? (
          <>
            {field(width, 'Width', 'px')}
            {field(height, 'Height', 'px')}
          </>
        ) : (
          <Typography variant="body2">Waiting for camera settings…</Typography>
        )}
        <Stack
          direction="row"
          justifyContent="space-between"
          alignItems="center"
        >
          <Typography variant="body2">Pixel format</Typography>
          <Select
            size="small"
            inputProps={{ 'aria-label': 'Pixel format' }}
            disabled={locked}
            value={draft.mono ? 'Mono8' : 'BayerRG8'}
            onChange={(e) =>
              setDraft({ ...draft, mono: e.target.value === 'Mono8' })
            }
          >
            <MenuItem value="BayerRG8">BayerRG8</MenuItem>
            <MenuItem value="Mono8">Mono8</MenuItem>
          </Select>
        </Stack>
        <Stack
          direction="row"
          justifyContent="space-between"
          alignItems="center"
        >
          <Typography variant="body2">Frame rate</Typography>
          <Select
            size="small"
            inputProps={{ 'aria-label': 'Frame rate' }}
            disabled={locked}
            value={draft.maxFps ? 'max' : '115'}
            onChange={(e) =>
              setDraft({ ...draft, maxFps: e.target.value === 'max' })
            }
          >
            <MenuItem value="max">Max</MenuItem>
            <MenuItem value="115">115 FPS</MenuItem>
          </Select>
        </Stack>
        <FormControlLabel
          sx={{ m: 0 }}
          label="Enable PTP"
          control={
            <Checkbox
              size="small"
              disabled={locked}
              checked={draft.enablePTP}
              onChange={(_, enablePTP) => setDraft({ ...draft, enablePTP })}
            />
          }
        />
        {draft.enablePTP && (
          <Typography variant="caption" color="text.secondary">
            Uses the camera clock after 60 seconds of stable PTP sync. Check
            Event log for lock status.
          </Typography>
        )}
        {actions}
      </Stack>
    );

  const slot = (i: number) => JSON.stringify([config.networkCamera, i]);
  const selectPreset = (i: number) => {
    setMenu(null);
    if (menu?.save) {
      setPresets({
        ...presets,
        [slot(i)]: {
          settings: saved,
          rotation: config.rotation,
          cropArea: config.cropArea,
          guide,
          showFinishGuide: config.showFinishGuide,
          color,
          horizon,
          focus,
        },
      });
      setToast({ severity: 'info', msg: `Preset ${i} saved` });
    } else {
      const preset = presets[slot(i)];
      if (preset) apply(preset);
    }
  };
  return (
    <Stack spacing={1.25}>
      <Panel label="Exposure">
        <Select
          size="small"
          inputProps={{ 'aria-label': 'Exposure mode' }}
          disabled={locked}
          value={draft.autoExposure ? 'auto' : 'manual'}
          sx={{ alignSelf: 'flex-start', minWidth: 168 }}
          onChange={(e) =>
            adjust({
              ...draft,
              autoExposure: e.target.value === 'auto',
              exposureUs: valid('exposureUs')
                ? draft.exposureUs
                : saved.exposureUs,
            })
          }
        >
          <MenuItem value="auto">Auto exposure</MenuItem>
          <MenuItem value="manual">Manual</MenuItem>
        </Select>
        {limits && (
          <>
            {!draft.autoExposure && field('exposureUs', 'Shutter', 'µs')}
            {!draft.autoExposure && valid('exposureUs') && (
              <Typography variant="caption" align="right">
                1/{Math.round(1000000 / draft.exposureUs)} s
              </Typography>
            )}
            {field('gain', 'Gain', 'dB')}
          </>
        )}
        {actions}
      </Panel>
      <Panel label="Focus">
        <FormControlLabel
          sx={{ m: 0 }}
          label="Focus assist"
          control={
            <Checkbox
              size="small"
              checked={focus.enabled}
              onChange={(_, enabled) => setFocus({ ...focus, enabled })}
            />
          }
        />
      </Panel>
      <Panel label="Alignment">
        <TimingLine />
        <FormControlLabel
          sx={{ m: 0 }}
          label="Show horizon"
          control={
            <Checkbox
              size="small"
              checked={horizon.enabled}
              onChange={(_, enabled) => setHorizon({ ...horizon, enabled })}
            />
          }
        />
      </Panel>
      <Panel label="Presets">
        <ButtonGroup
          size="small"
          disabled={locked || changed}
          sx={{ alignSelf: 'flex-start' }}
        >
          <Button
            onClick={(e) => setMenu({ anchor: e.currentTarget, save: false })}
          >
            Load
          </Button>
          <Button
            onClick={(e) => setMenu({ anchor: e.currentTarget, save: true })}
          >
            Save
          </Button>
        </ButtonGroup>
        <Menu
          anchorEl={menu?.anchor}
          open={!!menu}
          onClose={() => setMenu(null)}
        >
          {[0, 1, 2, 3, 4].map((i) => (
            <MenuItem
              key={i}
              disabled={locked || (!menu?.save && !presets[slot(i)])}
              onClick={() => selectPreset(i)}
            >
              Preset {i}
              {menu?.save && presets[slot(i)] ? ' (overwrite)' : ''}
            </MenuItem>
          ))}
        </Menu>
      </Panel>
    </Stack>
  );
};

export default BaslerPanel;
