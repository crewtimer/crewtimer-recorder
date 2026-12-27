/** @jest-environment node */
import { assessTime, assessRepair } from './windows-time';

const healthy = {
  running: true,
  automatic: true,
  managed: false,
  timeSync: false,
  type: 'NTP',
  peers: 'ntp.example.org,0x8',
  enabled: true,
  min: 6,
  max: 8,
  phase: 1,
  status:
    'Leap Indicator: 0(no warning)\r\nSource: ntp.example.org,0x8 \r\nLast Sync Error: 0 (success)\r\nTime since Last Good Sync Time: 32.450s',
};
test('accepts adaptive polling with an independent local peer', () => {
  expect(assessTime(healthy)).toContain('Recorder settings match');
  expect(assessTime(healthy)).toContain('last sync 32 s ago');
});
test('checks standalone settings independently of current sync', () => {
  const message = assessTime({
    ...healthy,
    peers: 'time.windows.com,0x9',
    max: 15,
    min: 10,
    phase: 5,
  });
  expect(message).toMatch(/^Warning/);
  expect(message).toContain('0x8');
  expect(message).toContain('64–256');
  expect(message).toContain('threshold is 1 s');
});
test('skips standalone requirements on managed systems', () => {
  expect(
    assessTime({
      ...healthy,
      managed: true,
      automatic: false,
      type: 'NT5DS',
      peers: '',
      max: 15,
    }),
  ).toMatch(/^Domain/);
});
test('distinguishes alternative clients, conflicting services and stopped clocks', () => {
  expect(assessTime({ ...healthy, running: false, timeSync: true })).toMatch(
    /^Time-Sync/,
  );
  expect(assessTime({ ...healthy, timeSync: true })).toContain('both running');
  expect(assessTime({ ...healthy, running: false })).toMatch(/^Warning/);
});
test('fails unknown, stale and unsynchronized status without claiming success', () => {
  [
    '',
    'Quelle: server',
    healthy.status.replace('32.450', '514.20'),
    healthy.status.replace('Indicator: 0', 'Indicator: 3'),
    healthy.status.replace('Error: 0', 'Error: 5'),
  ].forEach((status) =>
    expect(assessTime({ ...healthy, status })).toMatch(/^Warning/),
  );
});

describe('Windows Time repair eligibility', () => {
  const defaults = {
    ...healthy,
    peers: 'time.windows.com,0x9',
    min: 10,
    max: 15,
  };
  test('offers the fix for the default Windows peer and for a stopped service', () => {
    expect(assessRepair({ ...defaults, pendingRepair: false }).canFix).toBe(
      true,
    );
    expect(assessRepair({ ...healthy, running: false }).canFix).toBe(true);
  });
  test.each([
    healthy,
    { ...healthy, status: '' },
    { ...defaults, managed: true },
    { ...defaults, timeSync: true },
    { ...defaults, otherConfigured: true },
    { ...defaults, pendingRepair: true },
  ])(
    'does not override a healthy, managed, interrupted or externally timed PC',
    (config) => {
      expect(assessRepair(config).canFix).toBe(false);
    },
  );
});
