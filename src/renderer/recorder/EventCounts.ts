import { UseDatum } from 'react-usedatum';

const WINDOW_MS = 5 * 60 * 1000;
const empty = { gapCount: 0, errorCount: 0, sessionGaps: 0, sessionErrors: 0 };
export const [useEventCounts, setCounts, getEventCounts] = UseDatum(empty);

// Keep at most one expiry per second, even during a burst of frame gaps.
const buckets = new Map<
  number,
  { gaps: number; errors: number; timer: ReturnType<typeof setTimeout> }
>();

export function countEvent(tsMilli: number, gaps: number, errors: number) {
  if (!gaps && !errors) return;
  const counts = getEventCounts();
  const expires = Math.ceil((tsMilli + WINDOW_MS) / 1000) * 1000;
  const delay = expires - Date.now();
  if (delay > 0) {
    let bucket = buckets.get(expires);
    if (!bucket) {
      const timer = setTimeout(() => {
        const expired = buckets.get(expires);
        if (!expired) return;
        buckets.delete(expires);
        const current = getEventCounts();
        setCounts({
          ...current,
          gapCount: current.gapCount - expired.gaps,
          errorCount: current.errorCount - expired.errors,
        });
      }, delay);
      bucket = { gaps: 0, errors: 0, timer };
      buckets.set(expires, bucket);
    }
    bucket.gaps += gaps;
    bucket.errors += errors;
  }
  setCounts({
    gapCount: counts.gapCount + (delay > 0 ? gaps : 0),
    errorCount: counts.errorCount + (delay > 0 ? errors : 0),
    sessionGaps: counts.sessionGaps + gaps,
    sessionErrors: counts.sessionErrors + errors,
  });
}

export function clearEventCounts() {
  buckets.forEach(({ timer }) => clearTimeout(timer));
  buckets.clear();
  setCounts(empty);
}
