import { focusFromDistance as aidaX30FocusFromDistance } from './cameras/aida_uhd_ndi3_x30_focus';

/** Subject distances, in meters, that Distance focus accepts. */
export const focusDistanceRange = { min: 10, max: 100 };

/** Features beyond the basics that only some camera models have. */
export interface CameraFeatures {
  /** The focus position that holds a subject this many meters away sharp at a zoom, or null where the model has no answer. */
  focusFromDistance?: (zoom: number, meters: number) => number | null;
  /** Offers Calibrate Zoom, which finds the column the lens zooms around (an AIDA zooms off center). */
  zoomCalibration?: boolean;
  /**
   * Milliseconds added to each frame time, by protocol (SRT, NDI); negative for latency the
   * camera's frame times leave out.
   */
  timestampCorrectionMs?: Partial<Record<string, number>>;
  /**
   * Frame times come from the NDI timecode, the camera's capture time, instead of the NDI
   * timestamp, when it handed the frame to NDI after a variable encode delay. The recorder
   * falls back to the timestamp if the timecode is missing or not on the same clock.
   */
  useTimecode?: boolean;
}

/**
 * Camera IDs name where the ID came from, since cameras identify themselves differently (a
 * Basler camera has no VISCA). A VISCA camera's ID is the vendor and model ID from the
 * version inquiry.
 */
export const viscaCameraId = (model: string | undefined) =>
  model === undefined ? undefined : `visca:${model}`;

/** The vendor and model ID in a VISCA version inquiry reply, or undefined if it isn't one. */
export const viscaModelFromVersion = (data: Uint8Array | undefined) =>
  data && data.length >= 6 && data[1] === 0x50
    ? Array.from(data.slice(2, 6), (b) => b.toString(16).padStart(2, '0')).join(
        '',
      )
    : undefined;

const featuresByCamera: Record<string, CameraFeatures> = {
  // AIDA UHD-NDI3-X30
  'visca:0005011f': {
    focusFromDistance: aidaX30FocusFromDistance,
    zoomCalibration: true,
    // The NDI timecode is the capture time: its intervals are 16.667 ms to within 0.001 ms,
    // where the NDI timestamp averages 20.4 ms later with about 1 ms of jitter (vendor NDI
    // test tool, V889, 2026-12-10). SRT has no timecode and keeps its PTS.
    useTimecode: true,
    // Measured against a GPS PPS LED; NDI with the timecode.
    timestampCorrectionMs: { SRT: -9.52, NDI: -8.15 },
  },
};

export const cameraFeatures = (cameraId: string | undefined): CameraFeatures =>
  (cameraId !== undefined && featuresByCamera[cameraId]) || {};

/** The milliseconds to add to each frame time when recording the camera over a protocol. */
export const timestampCorrectionMs = (
  features: CameraFeatures,
  protocol: string,
) => features.timestampCorrectionMs?.[protocol] ?? 0;
