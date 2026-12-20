import { ValidationHistory } from './ValidationHistory';
import { spread95 } from './SlateDecoder';

test('keeps an hour of summaries, with bounded chart and non-destructive partial export', () => {
  const h = new ValidationHistory();
  const add = (time: number) =>
    h.add(
      time - 1e6,
      { time, good: [{ us: time, offset: 80 }], moving: 12 },
      60,
      0,
      { pcUs: time + 300, cameraUs: time, ptpLocked: true },
    );
  for (let i = 1; i <= 3600; i += 1) add(i * 1e6);
  expect(h.chart).toHaveLength(60);
  expect(h.snapshot()).toHaveLength(3600);
  add(3600.5e6);
  expect(h.snapshot()[3600]).toMatchObject({
    count: 1,
    segment: 1,
    delta: 300,
    moving: 12,
  });
  add(3601e6);
  expect(h.snapshot()[3600].count).toBe(2);
  add(3601.2e6);
  h.discontinuity();
  h.discontinuity();
  expect(h.chart).toHaveLength(0);
  add(1000000);
  expect(h.snapshot()).toHaveLength(3603);
  expect(h.snapshot()[3602]).toMatchObject({ segment: 2, change: 0 });
});
test('estimates spread around a fixed bias only with enough frames', () => {
  expect(spread95([99], 99)).toBeUndefined();
  expect(spread95([...Array(18).fill(99), 95, 110], 99)).toBe(4);
});
