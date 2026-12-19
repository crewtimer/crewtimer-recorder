/* eslint-disable no-await-in-loop */
/* eslint-disable no-bitwise */
// ViscaCommand.ts

import { sendViscaCommandToDevice } from '../recorder/ViscaTransport';
import { ViscaResponse } from '../recorder/ViscaTypes';
import { snooze } from '../util/Util';
import {
  ExposureMode,
  getViscaIP,
  getViscaPort,
  CameraState,
} from './ViscaState';

export const irisLabels = [
  'min',
  'f/11.0',
  'f/9.6',
  'f/8.0',
  'f/6.8',
  'f/5.6',
  'f/4.8',
  'f/4.0',
  'f/3.4',
  'f/2.8',
  'f/2.4',
  'f/2.0',
  'f/1.8',
  'f/1.55',
];

export const shutterLabels = [
  '1/1s",',
  '1/2s',
  '1/4s',
  '1/8s',
  '1/15s',
  '1/30s',
  '1/60s',
  '1/90s',
  '1/100s',
  '1/125s',
  '1/180s',
  '1/250s',
  '1/350s',
  '1/500s',
  '1/725s',
  '1/1000s',
  '1/1500s',
  '1/2000s',
  '1/3000s',
  '1/4000s',
  '1/6000s',
  '1/10000s',
];

export type ViscaCommand =
  | { type: 'AUTO_FOCUS'; value: boolean }
  | { type: 'FOCUS_FAR' }
  | { type: 'FOCUS_NEAR' }
  | { type: 'FOCUS_DRIVE'; near: boolean; speed: number }
  | { type: 'FOCUS_ONCE' }
  | { type: 'FOCUS_RESET' }
  | { type: 'ZOOM_IN' }
  | { type: 'ZOOM_OUT' }
  | { type: 'ZOOM_RESET' }
  | { type: 'EXPOSURE_MODE'; value: ExposureMode }
  | { type: 'IRIS_UP' }
  | { type: 'IRIS_DOWN' }
  | { type: 'IRIS_RESET' }
  | { type: 'SHUTTER_UP' }
  | { type: 'SHUTTER_DOWN' }
  | { type: 'SHUTTER_RESET' }
  | { type: 'GAIN_UP' }
  | { type: 'GAIN_DOWN' }
  | { type: 'GAIN_RESET' }
  | { type: 'SET_IRIS'; value: number }
  | { type: 'SET_SHUTTER'; value: number }
  | { type: 'SET_GAIN'; value: number }
  | { type: 'SET_ZOOM'; value: number }
  | { type: 'SET_FOCUS'; value: number }
  | { type: 'SET_BRIGHTNESS'; value: number }
  // Value queries
  | { type: 'AUTO_FOCUS_VALUE' }
  | { type: 'FOCUS_VALUE' }
  | { type: 'ZOOM_VALUE' }
  | { type: 'EXPOSURE_MODE_VALUE' }
  | { type: 'IRIS_VALUE' }
  | { type: 'SHUTTER_VALUE' }
  | { type: 'GAIN_VALUE' }
  | { type: 'BRIGHTNESS_VALUE' }
  | { type: 'VERSION_VALUE' };

export interface ViscaMessageProps {
  data: ViscaCommand;
}

/**
 * Builds a single VISCA packet for set-style commands (focus, iris, etc.).
 * For multi-command operations like SET_ALL_STATES or QUERY_ALL_STATES,
 * we handle them separately below.
 */
function buildViscaPacket(cmd: ViscaCommand): Uint8Array {
  switch (cmd.type) {
    case 'AUTO_FOCUS':
      return cmd.value
        ? new Uint8Array([0x81, 0x01, 0x04, 0x38, 0x02, 0xff]) // AF on
        : new Uint8Array([0x81, 0x01, 0x04, 0x38, 0x03, 0xff]); // AF off

    case 'FOCUS_FAR':
      return new Uint8Array([0x81, 0x01, 0x04, 0x08, 0x22, 0xff]);
    case 'FOCUS_DRIVE':
      return new Uint8Array([
        0x81,
        0x01,
        0x04,
        0x08,
        (cmd.near ? 0x30 : 0x20) | cmd.speed,
        0xff,
      ]);
    case 'FOCUS_NEAR':
      return new Uint8Array([0x81, 0x01, 0x04, 0x08, 0x32, 0xff]);
    case 'FOCUS_RESET':
      return new Uint8Array([0x81, 0x01, 0x04, 0x08, 0x00, 0xff]);
    case 'FOCUS_ONCE':
      return new Uint8Array([0x81, 0x01, 0x04, 0x18, 0x01, 0xff]);
    case 'ZOOM_IN':
      return new Uint8Array([0x81, 0x01, 0x04, 0x07, 0x22, 0xff]);
    case 'ZOOM_OUT':
      return new Uint8Array([0x81, 0x01, 0x04, 0x07, 0x32, 0xff]);
    case 'ZOOM_RESET':
      return new Uint8Array([0x81, 0x01, 0x04, 0x07, 0x00, 0xff]);

    case 'EXPOSURE_MODE': {
      const mode = Number(cmd.value);
      return new Uint8Array([0x81, 0x01, 0x04, 0x39, mode, 0xff]);
    }

    case 'IRIS_UP':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0b, 0x02, 0xff]);
    case 'IRIS_DOWN':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0b, 0x03, 0xff]);
    case 'IRIS_RESET':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0b, 0x00, 0xff]);
    case 'SHUTTER_UP':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0a, 0x02, 0xff]);
    case 'SHUTTER_DOWN':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0a, 0x03, 0xff]);
    case 'SHUTTER_RESET':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0a, 0x00, 0xff]);
    case 'GAIN_UP':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0c, 0x02, 0xff]);
    case 'GAIN_DOWN':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0c, 0x03, 0xff]);
    case 'GAIN_RESET':
      return new Uint8Array([0x81, 0x01, 0x04, 0x0c, 0x00, 0xff]);

    case 'SET_IRIS':
      return new Uint8Array([
        0x81,
        0x01,
        0x04,
        0x4b,
        0x00,
        0x00,
        (cmd.value >> 4) & 0x0f,
        cmd.value & 0x0f,
        0xff,
      ]);
    case 'SET_SHUTTER':
      return new Uint8Array([
        0x81,
        0x01,
        0x04,
        0x4a,
        0x00,
        0x00,
        (cmd.value >> 4) & 0x0f,
        cmd.value & 0x0f,
        0xff,
      ]);
    case 'SET_GAIN':
      return new Uint8Array([
        0x81,
        0x01,
        0x04,
        0x4c,
        0x00,
        0x00,
        (cmd.value >> 4) & 0x0f,
        cmd.value & 0x0f,
        0xff,
      ]);
    case 'SET_BRIGHTNESS':
      return new Uint8Array([
        0x81,
        0x01,
        0x04,
        0x4d,
        0x00,
        0x00,
        (cmd.value >> 4) & 0x0f,
        cmd.value & 0x0f,
        0xff,
      ]);
    case 'SET_FOCUS':
      return new Uint8Array([
        0x81,
        0x01,
        0x04,
        0x48,
        (cmd.value >> 12) & 0x0f,
        (cmd.value >> 8) & 0x0f,
        (cmd.value >> 4) & 0x0f,
        cmd.value & 0x0f,
        0xff,
      ]);
    case 'SET_ZOOM':
      return new Uint8Array([
        0x81,
        0x01,
        0x04,
        0x47,
        (cmd.value >> 12) & 0x0f,
        (cmd.value >> 8) & 0x0f,
        (cmd.value >> 4) & 0x0f,
        cmd.value & 0x0f,
        0xff,
      ]);

    case 'AUTO_FOCUS_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x38, 0xff]);
    case 'FOCUS_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x48, 0xff]);
    case 'ZOOM_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x47, 0xff]);
    case 'EXPOSURE_MODE_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x39, 0xff]);
    case 'IRIS_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x4b, 0xff]);
    case 'SHUTTER_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x4a, 0xff]);
    case 'GAIN_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x4c, 0xff]);
    case 'BRIGHTNESS_VALUE':
      return new Uint8Array([0x81, 0x09, 0x04, 0x4d, 0xff]);
    case 'VERSION_VALUE':
      return new Uint8Array([0x81, 0x09, 0x00, 0x02, 0xff]);

    default:
      throw new Error(
        `buildViscaPacket() was called for ${JSON.stringify(cmd)}, which is unsupported.`,
      );
  }
}

/**
 * The main function that dispatches commands.
 * Returns `CameraState` when querying, or `void` for set operations.
 */
/** Where a VISCA camera listens. */
export interface ViscaAddress {
  ip: string;
  port: number;
}

/** Sends to the selected camera, or to `to` for work that must stay on one camera. */
export const sendViscaCommand = async (
  cmd: ViscaCommand,
  to?: ViscaAddress,
): Promise<ViscaResponse> => {
  // Normal single set command
  const port = to?.port ?? getViscaPort();
  if (port === 0) {
    return { status: 'OK' };
  }
  const packet = buildViscaPacket(cmd);
  const ip = to?.ip ?? getViscaIP();
  if (ip) {
    return sendViscaCommandToDevice({ ip, port, data: packet });
  }
  return { status: 'Fail', msg: 'Visca IP Address not set' };
};

const extractViscaValue = (
  visca: ViscaResponse | undefined,
  numBytes: 1 | 2 | 4,
  defaultValue: number,
): number => {
  if (visca === undefined || !visca.data) {
    return defaultValue;
  }
  // console.log(JSON.stringify(visca));
  const start = visca.data.length - 1 - numBytes;
  if (start < 2) {
    return defaultValue;
  }
  switch (numBytes) {
    case 1:
      return visca.data[start];
    case 2:
      return (visca.data[start] << 4) | visca.data[start + 1];
    case 4:
      return (
        (visca.data[start] << 12) |
        (visca.data[start + 1] << 8) |
        (visca.data[start + 2] << 4) |
        visca.data[start + 3]
      );
    default:
      return defaultValue;
  }
};

/** Reads the zoom or focus position, throwing if the camera doesn't answer with one. */
export const getLensPosition = async (
  axis: 'zoom' | 'focus',
  to?: ViscaAddress,
): Promise<number> => {
  const reply = await sendViscaCommand(
    { type: axis === 'zoom' ? 'ZOOM_VALUE' : 'FOCUS_VALUE' },
    to,
  );
  if (reply.data?.[1] !== 0x50) {
    throw new Error(
      `No ${axis} position from camera (${reply.msg ?? reply.status})`,
    );
  }
  return extractViscaValue(reply, 4, 0);
};

/** Waits for the position to stop changing: at the commanded target or at the end of travel. */
export const settleLens = async (axis: 'zoom' | 'focus') => {
  // A full zoom or focus run at the default speed takes about a minute.
  const deadline = Date.now() + 120000;
  let last = -1;
  for (;;) {
    await snooze(500);
    const pos = await getLensPosition(axis);
    if (pos === last) return pos;
    if (Date.now() > deadline) throw new Error(`${axis} never stopped moving`);
    last = pos;
  }
};

/** How close a direct focus move must land to count as reaching its position. */
const FOCUS_TOLERANCE = 2;
/** How far above inf the near-edge search looks. */
const FOCUS_WINDOW = 7000;

/**
 * The focus window found at each zoom, keyed by camera and zoom reading. inf (the far edge) is
 * where a refused position sends the lens; near, the highest position accepted, once searched.
 */
const focusEdges = new Map<string, { inf: number; near?: number }>();

const edgeKey = (zoom: number, to?: ViscaAddress) =>
  `${to?.ip ?? getViscaIP()}:${to?.port ?? getViscaPort()}:${zoom}`;

/** Forgets every focus window found; for tests. */
export const resetFocusEdges = () => focusEdges.clear();

/** Polls a lens position until it stops changing, or until cancelled, and returns it. */
const settle = async (
  axis: 'zoom' | 'focus',
  readings: number,
  cancelled?: () => boolean,
  to?: ViscaAddress,
): Promise<number> => {
  const deadline = Date.now() + 15000;
  let pos = await getLensPosition(axis, to);
  let still = 0;
  while (still < readings && Date.now() < deadline && !cancelled?.()) {
    await snooze(100);
    const next = await getLensPosition(axis, to);
    still = next === pos ? still + 1 : 0;
    pos = next;
  }
  return pos;
};

/**
 * Moves focus to a position and returns where it ends up: at the position, or as close as
 * the lens can get at this zoom. The X30 takes any position inside a window that depends on
 * the zoom; sent one outside it, it goes to the far edge (inf) instead. So the position is
 * tried as sent, and if refused, where the lens landed is inf. Below inf, inf is the closest.
 * Above, the near edge is found by binary search (about 13 visible moves, then cached for
 * the zoom) and the lens sent just inside it.
 * The move stops early once cancelled() is true, without starting if it already is. All of
 * it goes to `to` when given, so a move ends on the camera it started on.
 */
export const driveFocus = async (
  target: number,
  cancelled?: () => boolean,
  to?: ViscaAddress,
): Promise<number> => {
  let pos = await getLensPosition('focus', to);
  if (cancelled?.() || Math.abs(pos - target) <= FOCUS_TOLERANCE) return pos;
  const seek = async (value: number) => {
    await sendViscaCommand({ type: 'SET_FOCUS', value }, to);
    return settle('focus', 3, cancelled, to);
  };
  const reached = (at: number, value: number) =>
    Math.abs(at - value) <= FOCUS_TOLERANCE;
  try {
    pos = await seek(target);
    if (cancelled?.() || reached(pos, target)) return pos;

    // Refused, so the lens is at inf. The window depends on the zoom, so let it finish.
    const inf = pos;
    const zoom = await settle('zoom', 1, cancelled, to);
    if (cancelled?.()) return pos;
    const key = edgeKey(zoom, to);
    const cached = focusEdges.get(key);
    // A different inf means the zoom moved since the near edge was found.
    let near = cached && reached(cached.inf, inf) ? cached.near : undefined;
    focusEdges.set(key, { inf, near });
    if (target <= inf) return pos;

    if (near === undefined) {
      let low = inf; // accepted
      let high = inf + FOCUS_WINDOW; // taken as refused
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        pos = await seek(mid);
        if (cancelled?.()) return pos;
        if (reached(pos, mid)) low = mid;
        else high = mid;
      }
      near = low;
      focusEdges.set(key, { inf, near });
    }
    const inside = Math.min(target, near - 2);
    return reached(pos, inside) ? pos : await seek(inside);
  } finally {
    // Stops the lens if the move was cancelled part way.
    await sendViscaCommand({ type: 'FOCUS_RESET' }, to);
  }
};

/**
 * Steps focus by a few units with a direct position when the window found at this zoom shows
 * it is in range. Returns false, sending nothing, when that isn't known, so the caller can
 * step another way. Goes to the selected camera.
 */
export const stepFocus = async (units: number): Promise<boolean> => {
  const focus = await getLensPosition('focus');
  const zoom = await getLensPosition('zoom');
  const edges = focusEdges.get(edgeKey(zoom));
  const target = focus + units;
  // The lens's own position is inside the window, so moving toward inf needs only inf.
  const inRange =
    edges !== undefined &&
    target >= edges.inf &&
    (target <= focus || (edges.near !== undefined && target <= edges.near - 2));
  if (!inRange) return false;
  await sendViscaCommand({ type: 'SET_FOCUS', value: target });
  return true;
};

export const getCameraState = async (): Promise<CameraState> => {
  const autoFocus =
    extractViscaValue(
      await sendViscaCommand({ type: 'AUTO_FOCUS_VALUE' }),
      1,
      2,
    ) === 2;

  const exposureMode = extractViscaValue(
    await sendViscaCommand({ type: 'EXPOSURE_MODE_VALUE' }),
    1,
    0,
  ) as ExposureMode;
  const iris = extractViscaValue(
    await sendViscaCommand({ type: 'IRIS_VALUE' }),
    2,
    8,
  );
  const shutter = extractViscaValue(
    await sendViscaCommand({ type: 'SHUTTER_VALUE' }),
    2,
    8,
  );
  const gain = extractViscaValue(
    await sendViscaCommand({ type: 'GAIN_VALUE' }),
    2,
    8,
  );
  const brightness = extractViscaValue(
    await sendViscaCommand({ type: 'BRIGHTNESS_VALUE' }),
    2,
    8,
  );
  const focus = extractViscaValue(
    await sendViscaCommand({ type: 'FOCUS_VALUE' }),
    4,
    8,
  );
  const zoom = extractViscaValue(
    await sendViscaCommand({ type: 'ZOOM_VALUE' }),
    4,
    8,
  );
  return {
    autoFocus,
    exposureMode,
    iris,
    shutter,
    gain,
    brightness,
    focus,
    zoom,
  };
};

export const updateCameraState = async (
  states: Partial<CameraState>,
): Promise<void> => {
  /**
   * We sequentially send the relevant “set” commands for each property that
   * is actually specified in `states`.
   */

  if (typeof states.exposureMode === 'number') {
    await snooze(50);
    await sendViscaCommand({
      type: 'EXPOSURE_MODE',
      value: states.exposureMode,
    });
  }

  if (typeof states.iris === 'number') {
    await snooze(50);
    await sendViscaCommand({
      type: 'SET_IRIS',
      value: states.iris,
    });
  }

  if (typeof states.shutter === 'number') {
    await snooze(50);
    await sendViscaCommand({
      type: 'SET_SHUTTER',
      value: states.shutter,
    });
  }

  if (typeof states.gain === 'number') {
    await snooze(50);
    await sendViscaCommand({
      type: 'SET_GAIN',
      value: states.gain,
    });
  }
  if (typeof states.brightness === 'number') {
    await snooze(50);
    await sendViscaCommand({
      type: 'SET_BRIGHTNESS',
      value: states.brightness,
    });
  }
  if (typeof states.autoFocus === 'boolean') {
    await snooze(50);
    await sendViscaCommand({
      type: 'AUTO_FOCUS',
      value: states.autoFocus,
    });
  }

  if (typeof states.zoom === 'number') {
    // Zoom needs to be finished before we set focus.
    // Poll zoom value until we reach specififed zoom then move on
    await sendViscaCommand({
      type: 'SET_ZOOM',
      value: states.zoom,
    });

    let zoom = 0;
    const startTime = Date.now();
    do {
      await snooze(1000);

      // Break if we've been looping for 10 seconds (10000 ms).
      if (Date.now() - startTime >= 10000) {
        console.warn(
          `Zoom operation timed out. current=${zoom}, target=${states.zoom}`,
        );
        break;
      }
      zoom = await extractViscaValue(
        await sendViscaCommand({ type: 'ZOOM_VALUE' }),
        4,
        8,
      );
    } while (Math.abs(zoom - states.zoom) > 100);
  }

  if (typeof states.focus === 'number') {
    // Note zoom must be stablized before applying focus
    await sendViscaCommand({
      type: 'SET_FOCUS',
      value: states.focus,
    });
  }
};
