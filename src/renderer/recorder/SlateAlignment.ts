import { ledMM } from './SlateDecoder';

function matchLights(
  pixels: Uint8Array,
  width: number,
  height: number,
  threshold: number,
  seen: Uint8Array,
) {
  seen.fill(0);
  const dots: { x: number; y: number; power: number }[] = [];
  pixels.forEach((value, index) => {
    if (value < threshold || seen[index]) return;
    const stack = [index];
    seen[index] = 1;
    let power = 0;
    let x = 0;
    let y = 0;
    let n = 0;
    while (stack.length) {
      const i = stack.pop()!;
      const col = i % width;
      x += pixels[i] * (col + 0.5);
      y += pixels[i] * (Math.floor(i / width) + 0.5);
      power += pixels[i];
      n += 1;
      const add = (k: number) => {
        if (!seen[k] && pixels[k] >= threshold) {
          seen[k] = 1;
          stack.push(k);
        }
      };
      if (col) add(i - 1);
      if (col < width - 1) add(i + 1);
      add(i - width);
      add(i + width);
    }
    if (n >= 4) dots.push({ x: x / power, y: y / power, power });
  });
  const peaks = dots.sort((a, b) => b.power - a.power).slice(0, 48);
  let best = 0;
  let ends: number[] | undefined;
  peaks.forEach((a) =>
    peaks.forEach((b) => {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const unit = Math.hypot(dx, dy) / 107;
      if (unit < 1) return;
      let score = 0;
      let markerPower = 0;
      for (let i = 0; i < ledMM.length; i += 1) {
        const t = (ledMM[i] - 46.5) / 107;
        const x = a.x + t * dx;
        const y = a.y + t * dy;
        let distance = Infinity;
        let power = 0;
        peaks.forEach((p) => {
          const d = (x - p.x) ** 2 + (y - p.y) ** 2;
          if (d < distance) {
            distance = d;
            power = p.power;
          }
        });
        // The two inner markers at the VALID end are usually much
        // brighter than the red timing LEDs on a colour camera.
        if (i === 1 || i === 2) markerPower += power;
        const error = distance / (unit * unit);
        if (error > 1.44 && i < 3) return;
        score += Math.max(0, 1 - error / 1.44);
      }
      if (score < 13) return;
      score += markerPower / peaks[0].power;
      if (score > best) {
        best = score;
        ends = [a.x / width, a.y / height, b.x / width, b.y / height];
      }
    }),
  );
  return ends;
}

// Find bright regions in a short maximum-intensity projection. The slate
// has three steady lights at one end and a single ALIGN at the other.
export default function findSlate(
  pixels: Uint8Array,
  width: number,
  height: number,
) {
  let max = 0;
  pixels.forEach((v) => {
    max = Math.max(max, v);
  });
  if (max < 20) return undefined;
  // In bright Mono8 previews, adjacent LED halos can form one connected
  // region. Retry at progressively brighter cores, keeping the geometry test.
  const seen = new Uint8Array(pixels.length);
  const fractions = [0.23, 0.5, 0.7, 0.86, 0.12];
  for (let i = 0; i < fractions.length; i += 1) {
    const result = matchLights(
      pixels,
      width,
      height,
      Math.max(12, max * fractions[i]),
      seen,
    );
    if (result) return result;
  }
  return undefined;
}
