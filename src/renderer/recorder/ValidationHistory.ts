import { Reading, Summary, summarize } from './SlateDecoder';

export type ClockPair = { cameraUs: number; pcUs: number; ptpLocked: boolean };
export type Row = Summary & {
  pair?: ClockPair;
  delta?: number;
  change?: number;
  segment: number;
  moving: number;
};

export class ValidationHistory {
  private completed: Row[] = [];

  private pending: Reading[] = [];

  private pair?: ClockPair;

  private baseline?: number;

  private since?: number;

  private last?: {
    time: number;
    total: number;
    missed: number;
    moving: number;
  };

  private segment = 1;

  chart: Row[] = [];

  add(
    first: number,
    batch: { time: number; good: Reading[]; moving: number },
    total: number,
    missed: number,
    pair: ClockPair,
  ) {
    const { time, good, moving } = batch;
    this.since ??= first;
    this.last = { time, total, missed, moving };
    if (
      pair.pcUs &&
      pair.cameraUs &&
      (!this.pair ||
        pair.pcUs - pair.cameraUs < this.pair.pcUs - this.pair.cameraUs)
    ) {
      const { pcUs, cameraUs, ptpLocked } = pair;
      this.pair = { pcUs, cameraUs, ptpLocked };
    }
    this.pending.push(...good);
    if (time - this.since >= 1e6) this.flush();
  }

  private current(): Row | undefined {
    if (!this.last) return undefined;
    const { pair, baseline } = this;
    const delta = pair?.ptpLocked ? pair.pcUs - pair.cameraUs : undefined;
    const change =
      delta === undefined ? undefined : delta - (baseline ?? delta);
    return {
      ...this.last,
      pair,
      delta,
      change,
      segment: this.segment,
      ...summarize(this.pending.map((r) => r.offset)),
      count: this.pending.length,
    };
  }

  private flush() {
    const row = this.current();
    if (!row) return;
    if (this.baseline === undefined || row.delta === undefined)
      this.baseline = row.delta;
    this.completed.push(row);
    this.chart = this.chart.filter((r) => r.time > row.time - 60e6).concat(row);
    this.since = row.time;
    this.last = undefined;
    this.pending = [];
    this.pair = undefined;
  }

  discontinuity() {
    this.flush();
    if (this.chart.length) this.segment += 1;
    this.chart = [];
    this.baseline = undefined;
    this.since = undefined;
  }

  get hasData() {
    return !!this.last || !!this.completed.length;
  }

  snapshot() {
    const tail = this.current();
    return tail ? this.completed.concat(tail) : this.completed.slice();
  }
}
