/* eslint-disable no-bitwise, max-classes-per-file -- Gray-code conversion and its streaming calibrator */
// NTS LED positions and exposure model: nts_timing_validator/Analysis/slate_video.py.
// PPS state order: scripts/pps-led-offset.py (QA first, QH last).
export const ntsMaxExposure = 2000;
export type Mode = 'nts' | 'gray' | 'ms';
export const ledMM = [
  46.5, 53.5, 57.5, 64.5, 68.5, 72.5, 76.5, 80.5, 84.5, 91.5, 95.5, 99.5, 103.5,
  107.5, 111.5, 115.5, 122.5, 126.5, 130.5, 134.5, 138.5, 142.5, 146.5, 153.5,
];
export function locations(mode: Mode, [x, y, u, v]: number[]) {
  const positions =
    mode === 'nts'
      ? ledMM.map((m) => (m - 46.5) / 107)
      : Array.from({ length: 8 }, (_, i) => i / 7);
  return positions.flatMap((t) =>
    [x + (u - x) * t, y + (v - y) * t].map((n) => Math.max(0, Math.min(1, n))),
  );
}

export function median(numbers: number[]) {
  if (!numbers.length) return NaN;
  const sorted = [...numbers].sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return (sorted[i] + sorted[sorted.length - 1 - i]) / 2;
}

const states = [
  0x80, 0xc0, 0xe0, 0xf0, 0xf8, 0xfc, 0xfe, 0xff, 0x7f, 0x3f, 0x1f, 0xf, 7, 3,
  1, 0x81,
];
export function pattern(mode: Mode, n: number) {
  if (mode === 'ms')
    return Array.from({ length: 8 }, (_, i) => (states[n] >> i) & 1);
  const size = mode === 'nts' ? 14 : 7;
  const gray = n ^ (n >> 1);
  const bits = Array.from(
    { length: size },
    (_, i) => (gray >> (size - 1 - i)) & 1,
  );
  if (mode === 'gray') bits.push(1);
  return bits;
}

// Integrate each LED's on-time over the exposure. Between edges the
// predicted brightness is linear, so one projection gives the best fit.
export class ExposureModel {
  step: number;

  count: number;

  bits: number;

  integral: Float64Array;

  constructor(
    readonly mode: Mode,
    readonly exposure: number,
  ) {
    this.step = mode === 'nts' ? 100 : mode === 'gray' ? 250 : 1000;
    this.count = mode === 'nts' ? 10000 : mode === 'gray' ? 80 : 16;
    this.bits = mode === 'nts' ? 14 : 8;
    this.integral = new Float64Array((this.count + 1) * this.bits);
    for (let n = 0; n < this.count; n += 1) {
      const values = pattern(mode, n);
      for (let j = 0; j < this.bits; j += 1) {
        this.integral[(n + 1) * this.bits + j] =
          this.integral[n * this.bits + j] + values[j];
      }
    }
  }

  at(n: number, j: number) {
    const z = Math.max(0, Math.min(this.count, n));
    const i = Math.floor(z) * this.bits + j;
    const a = this.integral[i];
    return z % 1 === 0 ? a : a + (z % 1) * (this.integral[i + this.bits] - a);
  }

  fit(f: number[]) {
    const e = this.exposure / this.step;
    let lo = -e;
    let hi = this.count;
    if (this.mode === 'nts') {
      // Thresholded Gray bits give a nearby count even for partial LEDs.
      let code = 0;
      for (let i = 0; i < f.length; i += 1)
        code = (code << 1) | Number(f[i] > 0.5);
      for (let s = 1; s < 14; s *= 2) code ^= code >> s;
      lo = Math.max(0, code - 2 * e - 1);
      hi = Math.min(this.count - e, code + e + 1);
    } else if (Math.max(...f) < 0.45) return undefined;
    let best = Infinity;
    let start = 0;
    let last = 0;
    const pred = new Float64Array(this.bits);
    const delta = new Float64Array(this.bits);
    for (let t = lo; t < hi; ) {
      const next = Math.min(
        hi,
        Math.floor(t + 1e-8) + 1,
        Math.floor(t + e + 1e-8) + 1 - e,
      );
      let a = 0;
      let b = 0;
      let c = 0;
      for (let j = 0; j < this.bits; j += 1) {
        const y = (this.at(t + e, j) - this.at(t, j)) / e;
        pred[j] = y - f[j];
        delta[j] = (this.at(next + e, j) - this.at(next, j)) / e - y;
        a += delta[j] * delta[j];
        b += delta[j] * pred[j];
        c += pred[j] * pred[j];
      }
      const r = a < 1e-10 ? 0.5 : Math.max(0, Math.min(1, -b / a));
      const error = c + 2 * b * r + a * r * r;
      const loc = t + (next - t) * r;
      if (error < best - 1e-8) {
        best = error;
        start = loc;
        last = loc;
      } else if (Math.abs(error - best) < 1e-8) last = loc;
      t = next;
    }
    if (best > 0.5 || last - start > 1.05) return undefined;
    return ((start + last) * this.step) / 2;
  }

  decode(cameraUs: number, led: number[]) {
    if (this.mode !== 'nts') {
      const start = this.fit(led);
      if (start === undefined) return undefined;
      const d = cameraUs - start;
      return d - Math.round(d / 1e6) * 1e6;
    }
    if ([0, 1, 2, 23].some((i) => led[i] < 0.5)) return undefined;
    let sec = 0;
    for (let i = 3; i < 9; i += 1) {
      if (led[i] > 0.25 && led[i] < 0.75) return undefined;
      sec = 2 * sec + Number(led[i] > 0.5);
    }
    if (sec >= 60) return undefined;
    const start = this.fit(led.slice(9, 23));
    if (start === undefined) return undefined;
    const d = cameraUs - sec * 1e6 - start;
    return d - Math.round(d / 6e7) * 6e7;
  }
}

export type Reading = { us: number; offset: number };
export type Summary = {
  time: number;
  offset: number;
  sd: number;
  count: number;
  total: number;
  missed: number;
};
export function summarize(values: number[]) {
  const center = median(values);
  const spread =
    values.reduce((s, x) => s + (x - center) ** 2, 0) / values.length;
  const mean = values.reduce((s, x) => s + x, 0) / values.length;
  return {
    offset: center,
    sd: Math.sqrt(Math.max(0, spread - (mean - center) ** 2)),
  };
}

// Empirical repeatability of accepted frames, including camera jitter.
export function spread95(values: number[], center: number) {
  if (values.length < 20) return undefined;
  const errors = values.map((x) => Math.abs(x - center)).sort((a, b) => a - b);
  return errors[Math.ceil(errors.length * 0.95) - 1];
}

export class Validator {
  private recent: { time: number; lo: number[]; hi: number[] }[] = [];

  private baseline = NaN;

  private lastPulse = 0;

  private lastGood = 0;

  readonly model: ExposureModel;

  constructor(
    readonly mode: Mode,
    exposure: number,
  ) {
    this.model = new ExposureModel(mode, exposure);
  }

  ingest(samples: Float64Array) {
    const nts = this.mode === 'nts';
    const count = nts ? 24 : 8;
    const stride = count + 1;
    const total = samples.length / stride;
    const time = samples[samples.length - stride];
    const low = Array(count).fill(255) as number[];
    const high = Array(count).fill(0) as number[];
    for (let i = 0; i < samples.length; i += stride) {
      for (let j = 0; j < count; j += 1) {
        const v = samples[i + j + 1];
        low[j] = Math.min(low[j], v);
        high[j] = Math.max(high[j], v);
      }
    }
    this.recent = this.recent.filter((r) => time - r.time < 4000000);
    this.recent.push({ time, lo: low, hi: high });
    const lo = low.map((_, j) => Math.min(...this.recent.map((r) => r.lo[j])));
    const hi = high.map((_, j) => Math.max(...this.recent.map((r) => r.hi[j])));
    const first = nts ? 9 : 0;
    const end = nts ? 23 : 8;
    const moving = hi
      .slice(first, end)
      .filter((v, j) => v - lo[j + first] >= 10);
    const black = nts ? Math.min(...lo.slice(3, 23)) : median(lo);
    const white = median(moving);
    // A 2 ms shutter integrates 20 NTS slots. Fast Gray bits may
    // remain half lit, even when all slower bits are resolved.
    const minMoving = this.model.exposure > 1000 ? 9 : 11;
    const ready = moving.length >= (nts ? minMoving : 4) && white - black >= 10;
    const scale = (v: number, j: number) => {
      const changes =
        hi[j] - lo[j] >= 10 &&
        (!nts || (j >= 3 && j < 23 && lo[j] < black + (white - black) * 0.25));
      const off = changes ? lo[j] : black;
      const on = changes ? hi[j] : Math.max(hi[j], white);
      return Math.max(0, Math.min(1, (v - off) / Math.max(1, on - off)));
    };
    const readings: Reading[] = [];
    let leds = high.map((v) => v / 255);
    let valid = 0;
    let aligned = 0;
    if (ready) {
      for (let i = 0; i < samples.length; i += stride) {
        const us = samples[i];
        const vals = low.map((_, j) => scale(samples[i + j + 1], j));
        if (nts) {
          // Track common brightness changes using the slower (rarely partial) bits.
          const gain = median(vals.slice(3, 18).filter((a) => a > 0.4));
          if (gain > 0.5)
            for (let j = 3; j < 23; j += 1)
              vals[j] = Math.min(1, vals[j] / gain);
          if (vals[0] > 0.5 && vals[2] > 0.5 && vals[23] > 0.5) aligned += 1;
          if (vals[1] > 0.5) valid += 1;
        }
        if (nts || Math.max(...vals) > 0.45) leds = vals;
        const offset = this.model.decode(us, vals);
        if (offset !== undefined) readings.push({ us, offset });
      }
    }
    // Reject isolated bad seconds without concealing an actual clock jump.
    const center = median(readings.map((r) => r.offset));
    const tolerance = nts ? 1000 : Math.max(1500, this.model.exposure);
    const good = readings.filter(
      (r) => Math.abs(r.offset - center) <= tolerance,
    );
    const consistent =
      good.length >= readings.length * 0.6 &&
      (!nts || good.length >= total * 0.25);
    if (!consistent) good.length = 0;
    const jump =
      good.length > 0 && Math.abs(center - this.baseline) > tolerance;
    if (good.length) {
      this.baseline = center;
      this.lastGood = time;
      if (!nts) this.lastPulse = time;
    }
    let status = 'Reading slate';
    if (!ready) status = 'Waiting for LED contrast';
    else if (nts && aligned < total / 2) status = 'Check alignment';
    else if (nts && valid < total / 2) status = 'Slate VALID is off';
    else if (!nts && time - this.lastPulse > 2100000)
      status = 'Waiting for PPS flash';
    else if (nts && !good.length) status = 'No reliable code';
    else if (!nts) status = 'PPS · nearest second';
    return {
      good,
      total,
      time,
      leds,
      moving: moving.length,
      ranges: lo.map((v, j) => `${Math.round(v)}–${Math.round(hi[j])}`),
      status,
      jump,
      fresh: nts
        ? !!good.length
        : !!this.lastGood && time - this.lastGood < 2100000,
    };
  }
}
