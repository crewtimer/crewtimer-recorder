import {
  CaptureHistory,
  captureState,
  CaptureSample,
  healthCsv,
  healthWindow,
  scaleCeiling,
  summarize,
} from './CaptureHealth';

const row = (
  monoMs: number,
  extra: Partial<CaptureSample> = {},
): CaptureSample => ({
  monoMs,
  timeMs: monoMs,
  seconds: 1,
  targetFps: 47.2,
  frames: 46,
  missing: 1,
  incomplete: 1,
  underruns: 1,
  queueDrops: 2,
  resends: 300,
  gapMs: 42,
  disconnects: 0,
  ...extra,
});
test('overlapping causes never inflate camera loss', () => {
  const t = summarize([
    row(1000),
    row(2000, { frames: 94, seconds: 2, missing: 0, gapMs: 66 }),
  ]);
  expect(t.loss).toBeCloseTo(100 / 141);
  expect(t.fps).toBeCloseTo(140 / 3);
  expect(t.queueDrops).toBe(4);
  expect(t.gapMs).toBe(66);
  expect(t.resends).toBe(600);
});
test('late polls, repeated batches, wall clock changes and reconnects', () => {
  const h = new CaptureHistory();
  const a = row(1000);
  const b = row(2000, { timeMs: 500 });
  const d = row(2000, { frames: 0, seconds: 0, disconnects: 1, missing: 0 });
  h.append('a', [a]);
  h.append('a', [a, b, d]);
  h.append('a', [a, b, d]);
  expect(h.rows).toEqual([a, b, d]);
  expect(healthWindow(h.rows, 60).total.disconnects).toBe(1);
  h.append('a', [row(3602000)]);
  expect(h.rows).toHaveLength(1);
  h.append('b', [a]);
  expect(h.rows).toEqual([a]);
});
test.each([60, 300, 3600])(
  'bins %i seconds and exports only visible samples',
  (span) => {
    const data = Array.from({ length: span + 1 }, (_, i) => row(i * 1000));
    const { rows, bins } = healthWindow(data, span);
    expect(rows.length).toBe(span);
    expect(bins).toHaveLength(60);
    expect(bins.every((b) => b.missing === span / 60)).toBe(true);
    expect(healthCsv(rows).split('\r\n')).toHaveLength(span + 1);
  },
);
test('unavailable driver counters stay distinct from zero', () => {
  const r = row(4000, { underruns: -1, resends: -1 });
  expect(summarize([r]).resends).toBe(-1);
  expect(healthCsv([r])).toContain('1,1,,2,,42');
  expect(summarize([]).loss).toBeNull();
});

test.each([300, 3600])(
  'finished bars stay fixed between updates for %i seconds',
  (span) => {
    const width = (span * 1000) / 60;
    const data = [
      row(width - 900, { missing: 3 }),
      row(width, { missing: 7 }),
      row(width + 1000, { missing: 2 }),
    ];
    for (let tick = 0; tick < 8; tick += 1) {
      data.push(row(width * 2 + tick * 1000, { missing: 0 }));
      const { bins, total } = healthWindow(data, span);
      const burst = bins.find((b) => b.time === width);
      expect(burst?.missing).toBe(10);
      expect(bins.reduce((n, b) => n + b.missing, 0)).toBe(total.missing);
    }
  },
);
test('both partial edges count exactly once and the row scale changes in steps', () => {
  const data = [row(1000), row(2000), row(5000), row(300000), row(301000)];
  const { bins, total } = healthWindow(data, 300);
  expect(bins[0].missing).toBe(2);
  expect(bins.at(-1)?.missing).toBe(1);
  expect(total.missing).toBe(4);
  expect(scaleCeiling(0)).toBe(1);
  expect(scaleCeiling(9)).toBe(scaleCeiling(15));
  expect(scaleCeiling(17)).toBeGreaterThan(scaleCeiling(16));
});

test('live colour reflects recent health, staleness and reconnects independently of zoom', () => {
  const status = {
    readerRunning: true,
    queriedAtMilli: 10000,
    lastFrameArrivalMilli: 9990,
  };
  const clean = row(10000, {
    missing: 0,
    incomplete: 0,
    underruns: 0,
    queueDrops: 0,
    resends: 0,
  });
  expect(captureState([row(1000), clean], status).tone).toBe('success');
  expect(captureState([{ ...clean, resends: 100 }], status).tone).toBe(
    'warning',
  );
  expect(captureState([{ ...clean, missing: 2 }], status).tone).toBe('error');
  expect(
    captureState([clean], { ...status, lastFrameArrivalMilli: 5000 }).tone,
  ).toBe('error');
  expect(
    captureState([clean], { ...status, reconnecting: true }).label,
  ).toMatch(/Reconnecting/);
});
