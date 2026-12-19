import {
  ExposureModel,
  locations,
  pattern,
  summarize,
  Validator,
} from './SlateDecoder';

import findSlate from './SlateAlignment';

test('finds both directions of the NTS strip and rejects incomplete patterns', () => {
  const pixels = new Uint8Array(16 * 1216);
  expect(findSlate(pixels, 16, 1216)).toBeUndefined();
  const points = locations('nts', [0.5, 1156 / 1216, 0.5, 112 / 1216]);
  points.forEach((v, i) => {
    if (i % 2 === 0) return;
    const y = Math.round(v * 1216);
    pixels.fill(90, 16 * (y - 6), 16 * (y + 6));
  });
  expect(findSlate(pixels, 16, 1216)).toEqual([
    0.5,
    1156 / 1216,
    0.5,
    112 / 1216,
  ]);
  expect(findSlate(pixels.reverse(), 16, 1216)).toEqual([
    0.5,
    60 / 1216,
    0.5,
    1104 / 1216,
  ]);
  pixels.fill(0, 0, 1216 * 16 - 600);
  expect(findSlate(pixels, 1216, 16)).toBeUndefined();
});
test('separates bright Mono8 LEDs above a raised background in either rotation', () => {
  const strip = new Uint8Array(16 * 1216).fill(85);
  const points = locations('nts', [0.5, 1156 / 1216, 0.5, 112 / 1216]);
  points.forEach((v, i) => {
    if (i % 2 === 0) return;
    const y = Math.round(v * 1216);
    strip.fill(255, (y - 12) * 16, (y + 12) * 16);
  });
  const result = findSlate(strip, 16, 1216);
  expect(result).toEqual([0.5, 1156 / 1216, 0.5, 112 / 1216]);
  const horizontal = Uint8Array.from(
    strip,
    (_, i) => strip[(i % 1216) * 16 + Math.floor(i / 1216)],
  );
  expect(findSlate(horizontal, 1216, 16)).toEqual([
    1156 / 1216,
    0.5,
    112 / 1216,
    0.5,
  ]);
  expect(findSlate(strip.fill(255), 16, 1216)).toBeUndefined();
});

const epoch = Date.UTC(2026, 11, 18, 15, 8, 0) * 1000;
const slate = (n: number, second: number) => {
  const seconds = Array.from(
    { length: 6 },
    (_, i) => Math.floor(second / 2 ** (5 - i)) % 2,
  );
  const gray = pattern('nts', n).map(
    (value, j) => (value + pattern('nts', n + 1)[j]) / 2,
  );
  return [1, 1, 1, ...seconds, ...gray, 1];
};

test('fits 200 µs across counts, at minute rollover and during fallback', () => {
  const model = new ExposureModel('nts', 200);
  [0, 31, 59].forEach((second) => {
    [-64, 5, 521520].forEach((error) => {
      const camera = epoch + second * 1e6 + 123400 + error;
      expect(model.decode(camera, slate(1234, second))).toBeCloseTo(error);
    });
  });
});
test('rejects a dark marker, invalid clock and changing seconds', () => {
  const model = new ExposureModel('nts', 200);
  [0, 1, 2, 3, 23].forEach((led) => {
    const levels = slate(100, 0);
    levels[led] = led === 3 ? 0.5 : 0;
    expect(model.decode(epoch, levels)).toBeUndefined();
  });
});
test('WisBlock power-on sequence uses QA first and QH last', () => {
  const model = new ExposureModel('ms', 200);
  expect(model.decode(epoch + 400, [0, 0, 0, 0, 0, 0, 0, 1])).toBeCloseTo(0);
  expect(model.decode(epoch + 15400, [1, 0, 0, 0, 0, 0, 0, 1])).toBeCloseTo(0);
  expect(model.decode(epoch, Array(8).fill(0))).toBeUndefined();
});
test('Glenn Gray slot 2 is 0000011 plus QH, supports partially lit edges', () => {
  const model = new ExposureModel('gray', 200);
  expect(model.decode(epoch + 525, [0, 0, 0, 0, 0, 1, 1, 1])).toBeCloseTo(0);
  expect(model.decode(epoch + 650 + 5, [0, 0, 0, 0, 0, 1, 0.5, 1])).toBeCloseTo(
    5,
  );
});
test.each(['ms', 'gray'] as const)(
  'reads a full %s PPS burst and ignores darkness',
  (mode) => {
    const validator = new Validator(mode, 200);
    const step = mode === 'ms' ? 1000 : 250;
    const frames = [
      ...Array.from({ length: 60 }, (_, i) => [
        epoch - 60000 + i * 1000,
        ...Array(8).fill(16),
      ]),
      ...Array.from({ length: mode === 'ms' ? 16 : 80 }, (_, i) => [
        epoch + i * step + (step - 200) / 2 + 57,
        ...pattern(mode, i).map((n) => 16 + n * 120),
      ]),
    ];
    const result = validator.ingest(Float64Array.from(frames.flat()));
    expect(result.good.length).toBeGreaterThan(12);
    expect(summarize(result.good.map((r) => r.offset)).offset).toBeCloseTo(57);
  },
);
test('handles a static scene and both LED orders', () => {
  const v = new Validator('nts', 200);
  expect(v.ingest(new Float64Array(2500).fill(200)).good).toHaveLength(0);
  const points = locations('nts', [0.5, 0.935, 0.5, 0.081]);
  expect(points[1]).toBeCloseTo(0.935);
  expect(points[47]).toBeCloseTo(0.081);
  expect(locations('gray', [0, 0.5, 1, 0.5])).toHaveLength(16);
});

// A 60 Hz source only contributes about 18 frames to a validation poll.
test.each([200, 500, 1000, 2000])(
  'decodes NTS at 60 FPS with %i µs exposure',
  (exposure) => {
    const v = new Validator('nts', exposure);
    const offsets: number[] = [];
    for (let batch = 0; batch < 20; batch += 1) {
      const samples: number[] = [];
      for (let i = 0; i < 18; i += 1) {
        const t = Math.round(((batch * 18 + i) * 1e6) / 60) + 2375;
        const sec = Math.floor(t / 1e6);
        const start = (t % 1e6) / 100;
        const slots = exposure / 100;
        const leds = slate(0, sec);
        for (let j = 0; j < 14; j += 1) {
          leds[j + 9] =
            (v.model.at(start + slots, j) - v.model.at(start, j)) / slots;
        }
        samples.push(
          epoch + t + 37500,
          ...leds.map((x, k) => 12 + x * (k < 3 || k === 23 ? 160 : 65)),
        );
      }
      const b = v.ingest(Float64Array.from(samples));
      offsets.push(...b.good.map((r) => r.offset));
    }
    expect(offsets.length).toBeGreaterThan(250);
    expect(Math.abs(summarize(offsets).offset - 37500)).toBeLessThan(100);
  },
);

test.each(['ms', 'gray'] as const)(
  'decodes sparse %s bursts at 60.04 FPS',
  (mode) => {
    const v = new Validator(mode, 200);
    const readings: number[] = [];
    for (let i = 0; i < 600; i += 18) {
      const samples: number[] = [];
      for (let j = 0; j < 18; j += 1) {
        const t = Math.round(((i + j) * 1e6) / 60.04) + 10300;
        const slot = Math.floor((t % 1e6) / v.model.step);
        const code =
          slot < v.model.count ? pattern(mode, slot) : Array(8).fill(0);
        samples.push(
          epoch + t + 3000,
          ...code.map((x: number) => 10 + 100 * x),
        );
      }
      readings.push(
        ...v.ingest(Float64Array.from(samples)).good.map((r) => r.offset),
      );
    }
    expect(readings.length).toBeGreaterThan(3);
    expect(Math.abs(summarize(readings).offset - 3000)).toBeLessThan(
      v.model.step,
    );
  },
);
