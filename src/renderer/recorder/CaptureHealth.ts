export interface CaptureSample {
  timeMs: number;
  monoMs: number;
  seconds: number;
  targetFps: number;
  gapMs: number;
  frames: number;
  missing: number;
  incomplete: number;
  queueDrops: number;
  disconnects: number;
  resends: number;
  underruns: number;
}

export const metrics = [
  'missing',
  'incomplete',
  'underruns',
  'queueDrops',
  'resends',
] as const;
export type Metric = (typeof metrics)[number];

// Keep history even while the Nerd panel is hidden. Camera clocks and PC
// wall-clock adjustments must not change the order of these samples.
export class CaptureHistory {
  serial = '';

  rows: CaptureSample[] = [];

  append(serial: string, batch: CaptureSample[]) {
    if (this.serial !== serial) {
      this.serial = serial;
      this.rows = [];
    }
    batch.forEach((row) => {
      const last = this.rows.at(-1);
      if (
        !last ||
        row.monoMs > last.monoMs ||
        (row.monoMs === last.monoMs && row.disconnects && !last.disconnects)
      )
        this.rows.push(row);
    });
    const end = this.rows.at(-1)?.monoMs ?? 0;
    while (this.rows.length && this.rows[0].monoMs <= end - 3600000)
      this.rows.shift();
  }
}
export const captureHistory = new CaptureHistory();

export function summarize(rows: CaptureSample[]) {
  const total = {
    missing: 0,
    incomplete: 0,
    underruns: 0,
    queueDrops: 0,
    resends: 0,
    frames: 0,
    seconds: 0,
    gapMs: 0,
    disconnects: 0,
  };
  let hasResends = false;
  let hasUnderruns = false;
  rows.forEach((r) => {
    metrics.forEach((m) => {
      if (r[m] >= 0) total[m] += r[m];
    });
    hasResends ||= r.resends >= 0;
    hasUnderruns ||= r.underruns >= 0;
    total.frames += r.frames;
    total.seconds += r.seconds;
    total.disconnects += r.disconnects;
    total.gapMs = Math.max(total.gapMs, r.gapMs);
  });
  if (!hasResends) total.resends = -1;
  if (!hasUnderruns) total.underruns = -1;
  // Failed grabs and underruns may already appear in block ID gaps.
  return {
    ...total,
    fps: total.seconds ? total.frames / total.seconds : null,
    loss:
      total.frames + total.missing
        ? (100 * total.missing) / (total.frames + total.missing)
        : null,
  };
}

// A changing peak within the same band should not resize every historical bar.
export const scaleCeiling = (peak: number) =>
  2 ** Math.ceil(Math.log2(Math.max(1, peak)));

export function healthWindow(history: CaptureSample[], span: number) {
  const end = history.at(-1)?.monoMs ?? 0;
  const rows = history.filter((r) => r.monoMs > end - span * 1000);
  const widthMs = (span * 1000) / 60;
  // Group by fixed monotonic intervals (start, end]. A rolling window can
  // intersect two partial edge intervals plus 59 full ones. Keep both edges
  // so the bars, totals and CSV always include exactly the same samples.
  // The 60s view already receives one individual sample per second.
  const bucket = (ms: number) =>
    Math.ceil((ms - (span === 60 ? end : 0)) / widthMs);
  const first =
    Math.floor(((span === 60 ? 0 : end) - span * 1000) / widthMs) + 1;
  const bins = Array.from(
    { length: bucket(end) - first + 1 },
    () => [] as CaptureSample[],
  );
  rows.forEach((r) => {
    bins[bucket(r.monoMs) - first].push(r);
  });
  return {
    rows,
    total: summarize(rows),
    bins: bins.map((b, i) => ({
      offset: ((bins.length - 1 - i) * span) / 60,
      ...summarize(b),
      time: b.at(-1)?.timeMs,
    })),
  };
}

// Live state is independent of the chart zoom. A recovered stream can be
// healthy even while the selected hour still contains an earlier outage.
export function captureState(
  rows: CaptureSample[],
  status: {
    readerRunning: boolean;
    reconnecting?: boolean;
    queriedAtMilli: number;
    lastFrameArrivalMilli: number;
  },
) {
  if (status.reconnecting) return { label: 'Reconnecting…', tone: 'error' };
  if (!status.readerRunning) return { label: 'Offline', tone: 'error' };
  const last = rows.at(-1);
  if (status.queriedAtMilli - status.lastFrameArrivalMilli >= 2500)
    return { label: 'No frames arriving', tone: 'error' };
  if (!last || last.disconnects || status.queriedAtMilli - last.timeMs >= 3000)
    return { label: 'Waiting for data', tone: 'warning' };
  const recent = summarize(
    rows.slice(-6).filter((r) => r.monoMs > last.monoMs - 5000),
  );
  if (
    !recent.frames ||
    recent.queueDrops ||
    recent.disconnects ||
    (recent.loss ?? 0) >= 1 ||
    (last.targetFps && (recent.fps ?? 0) < 0.9 * last.targetFps)
  )
    return { label: 'Degraded', tone: 'error' };
  if (
    recent.missing ||
    recent.incomplete ||
    recent.underruns > 0 ||
    recent.resends > 0
  )
    return { label: 'Warning', tone: 'warning' };
  return { label: 'Live', tone: 'success' };
}

export function healthCsv(rows: CaptureSample[]) {
  const keys = [
    'seconds',
    'targetFps',
    'frames',
    'missing',
    'incomplete',
    'underruns',
    'queueDrops',
    'resends',
    'gapMs',
    'disconnects',
  ] as const;
  return [
    `utc,${keys.join(',')}`,
    ...rows.map((r) =>
      [
        new Date(r.timeMs).toISOString(),
        ...keys.map((k) => (r[k] < 0 ? '' : r[k])),
      ].join(','),
    ),
  ].join('\r\n');
}
