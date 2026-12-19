import type { BaslerSettings } from './RecorderTypes';

// Allow at most one outstanding camera write. Coalesce pointer events to
// the newest complete shutter/gain pair and always send the trailing value.
export default class ExposurePreview {
  private pending?: BaslerSettings;

  private timer?: ReturnType<typeof setTimeout>;

  private writing?: Promise<void>;

  private readonly send: (value: BaslerSettings) => Promise<void>;

  private readonly report: (message: string) => void;

  constructor(
    send: (value: BaslerSettings) => Promise<void>,
    report: (message: string) => void,
  ) {
    this.send = send;
    this.report = report;
  }

  private schedule() {
    if (this.timer || this.writing || !this.pending) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const next = this.pending;
      this.pending = undefined;
      if (!next) return;
      this.writing = this.send(next)
        .then(() => this.report(''))
        .catch((error) => this.report(String(error)))
        .finally(() => {
          this.writing = undefined;
          this.schedule();
        });
    }, 50);
  }

  update(value: BaslerSettings) {
    this.pending = value;
    this.schedule();
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  async confirm(value: BaslerSettings) {
    this.cancel();
    await this.writing;
    await this.send(value);
  }
}
