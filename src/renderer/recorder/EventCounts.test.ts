import { clearEventCounts, countEvent, getEventCounts } from './EventCounts';

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1000000);
});
afterEach(() => {
  clearEventCounts();
  jest.useRealTimers();
});

test('repeated messages age out separately even when the log is quiet', () => {
  countEvent(Date.now(), 1, 0);
  jest.advanceTimersByTime(60000);
  countEvent(Date.now(), 1, 0);
  countEvent(Date.now(), 0, 2);
  jest.advanceTimersByTime(239999);
  expect(getEventCounts()).toMatchObject({ gapCount: 2, errorCount: 2 });
  jest.advanceTimersByTime(1);
  expect(getEventCounts()).toEqual({
    gapCount: 1,
    errorCount: 2,
    sessionGaps: 2,
    sessionErrors: 2,
  });
  jest.advanceTimersByTime(60000);
  expect(getEventCounts()).toEqual({
    gapCount: 0,
    errorCount: 0,
    sessionGaps: 2,
    sessionErrors: 2,
  });
});
test('clearing the log cancels pending expiries and resets totals', () => {
  countEvent(Date.now(), 1, 1);
  clearEventCounts();
  expect(jest.getTimerCount()).toBe(0);
  expect(getEventCounts()).toEqual({
    gapCount: 0,
    errorCount: 0,
    sessionGaps: 0,
    sessionErrors: 0,
  });
});
test('late reports count only toward session totals', () => {
  countEvent(Date.now() - 310000, 2, 1);
  expect(getEventCounts()).toEqual({
    gapCount: 0,
    errorCount: 0,
    sessionGaps: 2,
    sessionErrors: 1,
  });
});
