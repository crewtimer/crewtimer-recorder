#!/usr/bin/env python3
"""Measure recorder frame-timestamp offset against a GPS PPS LED calibrator.

The PPS calibrator (crewtimer-wisblock/src/pps) lights an 8-LED bar after
each GPS PPS edge. By default it is read in the 0.25 ms Gray mode: for 20 ms
QA-QG show the 0.25 ms state number in a 7-bit Gray code and QH stays lit.
With --ms it is read in the calibrator's power-on 1 ms mode: 16 states on
1 ms boundaries. For each recording this script:

  1. picks the whole UTC second nearest the middle of the video and finds the
     lit frame near it (frame time = com.crewtimer.first_utc_us + PTS),
  2. collects the same-phase lit frame every --step seconds through the file,
  3. fits the timestamp error = frame time - mid-exposure GPS time (ms): per
     frame in the Gray mode, per recording in the 1 ms mode,
  4. optionally combines neighbouring rows (--window, see below),
  5. writes  time, frame_ms, led, error  to a CSV and plots the results, with
     the error's offset (median), its midpoint ((min + max) / 2, the fixed
     correction with the smallest worst case) and its spread.

Why rows can be combined: the LEDs are overexposed, so an LED looks fully on
if it was lit for more than ~1/3 of the exposure, and one frame pins the
exposure only to about one state (0.25 ms Gray, 1 ms in the 1 ms mode). The
frame phase drifts slowly against the PPS, so fitting a straight-line
error(t) across the rows within --window minutes intersects their bands of
plausible errors and recovers finer resolution, at the cost of smoothing.
The 1 ms mode needs this (default 9 min); the Gray mode does not (default 0).

--offset-ms adds a fixed amount to every frame time, to see what a recording
would measure with a different frame-time correction. --center adds whatever
more makes the median error zero and prints the total: the change to the
recording's frame-time correction that would centre it.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import pickle
import re
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta, timezone
from fractions import Fraction
from pathlib import Path
from typing import NamedTuple

import numpy as np


class Geometry(NamedTuple):
    """LED bar position in the recorded frame.  The bar is vertical; LED 0 is
    the top LED (QA) at (x, y0) and LED 7 the bottom LED (QH)."""
    x: float
    y0: float
    pitch: float

    def crop(self) -> tuple[int, int, int, int]:
        # Even offsets and sizes so ffmpeg does not round the crop of 4:2:0 video.
        return (int(self.x) // 2 * 2 - 12, int(self.y0) // 2 * 2 - 10,
                24, (int(8 * self.pitch) + 20) // 2 * 2)


# State -> shift-register value (bit 0 = QA ... bit 7 = QH), README table.
# 1 ms mode (power-on default): 16 states of 1 ms.
STATE_VALUES = [0x80, 0xC0, 0xE0, 0xF0, 0xF8, 0xFC, 0xFE, 0xFF,
                0x7F, 0x3F, 0x1F, 0x0F, 0x07, 0x03, 0x01, 0x81]


def _gray_value(slot: int) -> int:
    """0.25 ms Gray mode: QA-QG = slot in 7-bit Gray code (QA most
    significant), QH lit throughout as a reference."""
    gray = slot ^ (slot >> 1)
    return sum(1 << b for b in range(7) if gray & (0x40 >> b)) | 0x80


# name -> (state length in ms, state values); the LEDs clear after the last.
MODES = {
    "ms": (1.0, STATE_VALUES),
    "gray": (0.25, [_gray_value(k) for k in range(80)]),
}


def valid_masks(mode: str) -> set[int]:
    """Lit-LED sets a frame can show: one state, or two neighbouring states
    when the exposure straddles a boundary."""
    _, values = MODES[mode]
    masks = set(values)
    masks.update(a | b for a, b in zip(values, values[1:]))
    return masks


def pattern_mask(pattern: str) -> int:
    return sum(1 << j for j, c in enumerate(pattern) if c == "#")


def gray_mismatches(rows: list[dict]) -> list[dict]:
    """Recordings where most sampled frames are not a 0.25 ms Gray pattern,
    e.g. after the calibrator reset into its power-on 1 ms mode."""
    ok = valid_masks("gray")
    bad = []
    for r in rows:
        masks = [pattern_mask("".join("#" if v >= LIT_THRESHOLD else "." for v in b))
                 for b in r["bright"]]
        if sum(m not in ok for m in masks) > len(masks) / 2:
            bad.append(r)
    return bad


def drop_invalid_gray(rows: list[dict]) -> tuple[list[dict], list[str]]:
    """Leave out sampled frames whose lit LEDs are not a Gray state (or two
    neighbouring ones), e.g. the all-lit flash at 05:56:36 on the 2026-11-29
    ColdGrayCloud run, probably the calibrator rebooting.  Returns the rows
    still holding frames and a note for each frame dropped."""
    ok = valid_masks("gray")
    kept, dropped = [], []
    for r in rows:
        keep = []
        for k, b in enumerate(r["bright"]):
            pattern = "".join("#" if v >= LIT_THRESHOLD else "." for v in b)
            if pattern_mask(pattern) in ok:
                keep.append(k)
            else:
                dropped.append(f"{r['file']} {_stamp(int(r['secs'][k]), r.get('tz'))[1][:8]} "
                               f"{pattern}"
                               if "secs" in r else f"{r['file']} {pattern}")
        if len(keep) < len(r["bright"]):
            r = dict(r, fms=r["fms"][keep], bright=r["bright"][keep],
                     **({"secs": r["secs"][keep]} if "secs" in r else {}))
        if keep:
            kept.append(r)
    return kept, dropped


ON_LEVEL = 245.0      # red channel of a saturated, lit LED
LIT_THRESHOLD = 0.5   # normalised brightness that counts as "lit"


# --------------------------------------------------------------------------
# LED model
# --------------------------------------------------------------------------

RES = 0.005                                     # ms
TIMES = np.arange(-10.0, 30.0, RES)             # window start times
_CUM = np.zeros((len(TIMES) + 1, 8))


def set_mode(mode: str) -> None:
    """Build the cumulative LED on-time table for a display mode."""
    global _CUM
    step, values = MODES[mode]
    on = np.zeros((len(TIMES), 8))
    for k, v in enumerate(values):
        m = (TIMES >= k * step - RES / 2) & (TIMES < (k + 1) * step - RES / 2)
        for led in range(8):
            if v & (1 << led):
                on[m, led] = 1.0
    _CUM = np.vstack([np.zeros((1, 8)), np.cumsum(on, axis=0)]) * RES


set_mode("ms")

# Common grid of candidate deltas (frame time - mid exposure), ms.
DELTAS = np.arange(-25.0, 25.0, RES)


def predicted(width_ms: float, gain: float) -> tuple[np.ndarray, float]:
    """pred[row, led] for a window of width_ms whose mid is t0 + row*RES."""
    w = int(round(width_ms / RES))
    n = len(TIMES)
    frac = (_CUM[w:n + 1] - _CUM[: n + 1 - w]) / width_ms
    return np.clip(frac * gain, 0.0, 1.0), TIMES[0] + width_ms / 2


def error_curve(fms: np.ndarray, bright: np.ndarray, width_ms: float,
                gain: float) -> np.ndarray:
    """Sum of squared LED errors over all samples, for each delta in DELTAS."""
    pred, t0 = predicted(width_ms, gain)
    total = np.zeros(len(DELTAS))
    for f, b in zip(fms, bright):
        e = ((pred - b) ** 2).sum(axis=1)            # error per mid row
        rows = np.rint((f - DELTAS - t0) / RES).astype(int)
        ok = (rows >= 0) & (rows < len(e))
        total += np.where(ok, e[np.clip(rows, 0, len(e) - 1)], 8.0)
    return total


def basin_candidates(curve: np.ndarray, tol: float, ambiguous: float) -> list[float]:
    """Basin centres whose error is within `ambiguous` of the best, best first.

    With saturated LEDs a straddling exposure can fit two deltas equally
    well, so the caller picks between them by continuity.
    """
    ok = curve <= curve.min() + ambiguous
    found = []
    i = 0
    while i < len(curve):
        if not ok[i]:
            i += 1
            continue
        j = i
        while j + 1 < len(curve) and ok[j + 1]:
            j += 1
        k = i + int(curve[i:j + 1].argmin())
        limit = curve[k] + tol
        lo, hi = k, k
        while lo > i and curve[lo - 1] <= limit:
            lo -= 1
        while hi < j and curve[hi + 1] <= limit:
            hi += 1
        found.append((float(curve[k]), float((DELTAS[lo] + DELTAS[hi]) / 2)))
        i = j + 1
    return [centre for _, centre in sorted(found)]


def _closest(candidates: list[float], ref: float) -> float:
    return min(candidates, key=lambda c: abs(c - ref))


# --------------------------------------------------------------------------
# Video access
# --------------------------------------------------------------------------

def frame_jitter(path: Path) -> tuple[float, int]:
    """(max |frame interval - nominal| in ms, dropped frames) over a recording,
    from every frame's timestamp (no decoding).  Nominal is the median
    interval; an interval of 1.5 or more nominal is a dropped frame, not
    jitter."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "packet=pts:stream=time_base", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True).stdout.split()
    tb = next((Fraction(v) for v in out if "/" in v), Fraction(1, 1_000_000))
    pts = np.sort(np.array([int(v.split(",")[0]) for v in out
                            if v and "/" not in v and v[0] in "-0123456789"]))
    if len(pts) < 3:
        return 0.0, 0
    ms = np.diff(pts) * float(tb) * 1000.0
    nominal = float(np.median(ms))
    drop = ms >= 1.5 * nominal
    dev = np.abs(ms[~drop] - nominal)
    return (float(dev.max()) if len(dev) else 0.0), int(drop.sum())


def probe(path: Path) -> tuple[int, float, Fraction]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "format=duration:format_tags=com.crewtimer.first_utc_us"
         ":stream=time_base", "-of", "json", str(path)],
        capture_output=True, text=True, check=True).stdout
    data = json.loads(out)
    tag = data["format"].get("tags", {}).get("com.crewtimer.first_utc_us")
    if tag is None:
        raise ValueError("missing com.crewtimer.first_utc_us metadata")
    return (int(tag), float(data["format"]["duration"]),
            Fraction(data["streams"][0]["time_base"]))


def frame_size(path: Path) -> tuple[int, int]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True).stdout
    w, h = (int(v) for v in out.strip().split(",")[:2])
    return w, h


def decode_window(path: Path, start_s: float, dur_s: float,
                  crop: tuple[int, int, int, int] | None) -> tuple[list[int], np.ndarray]:
    """Decode frames in [start_s, start_s+dur_s) of the PTS timeline, cropped
    to crop=(x, y, w, h), or the whole frame when crop is None.  x and y must
    be even: ffmpeg rounds the crop of 4:2:0 video down to even offsets."""
    if crop is None:
        cw, ch = frame_size(path)
        vf = "showinfo"
    else:
        cx, cy, cw, ch = crop
        vf = f"crop={cw}:{ch}:{cx}:{cy},showinfo"
    r = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-copyts",
         "-ss", f"{max(0.0, start_s):.6f}", "-t", f"{dur_s:.6f}", "-i", str(path),
         "-vf", vf, "-fps_mode", "passthrough",
         "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
        capture_output=True)
    pts = [int(m) for m in re.findall(rb"\bpts:\s*(-?\d+)", r.stderr)]
    frames = np.frombuffer(r.stdout, np.uint8).reshape(-1, ch, cw, 3)
    n = min(len(pts), len(frames))
    return pts[:n], frames[:n]


def led_levels(frames: np.ndarray, geo: Geometry) -> np.ndarray:
    """Mean red level of a small box at each LED centre -> [n_frames, 8]."""
    out = np.zeros((len(frames), 8))
    cx, cy, _, _ = geo.crop()
    x = int(round(geo.x)) - cx
    for j in range(8):
        y = int(round(geo.y0 + j * geo.pitch)) - cy
        box = frames[:, y - 1:y + 2, x - 2:x + 2, 0].astype(float)
        out[:, j] = box.reshape(len(frames), -1).mean(axis=1)
    return out


def brightness(levels: np.ndarray, off: np.ndarray) -> np.ndarray:
    return np.clip((levels - off) / np.maximum(ON_LEVEL - off, 1.0), 0, 1)


def tz_for(path: Path) -> timezone | None:
    try:
        minutes = json.loads(path.with_suffix(".json").read_text())["file"]["tzOffset"]
        return timezone(timedelta(minutes=int(minutes)))
    except Exception:
        return None


# --------------------------------------------------------------------------
# Following the image as it moves
# --------------------------------------------------------------------------

class BarTracker:
    """Measures how far the camera image has moved since a reference recording.

    A cold camera's image drifts as it warms up: on the 2026-11-29 ColdGrayCloud
    run it rose 7 px (about one LED pitch) over the first hour, so LED boxes
    placed from the first recordings read the neighbouring LEDs.  This matches
    the still scene around the bar (median of 1 s of frames, so the flashing
    LEDs drop out) against the reference recording's, and the caller moves the
    LED boxes by the result.  The search is limited to +-SEARCH_Y px around
    the previous recording's shift: the bar is periodic, so a wider search
    could lock on one LED pitch away.
    """
    HALF_W, HALF_H = 100, 120      # matched window around the bar centre, px
    SEARCH_X, SEARCH_Y = 4, 6      # px either side of the hint

    def __init__(self, path: Path, cx: float, cy: float):
        self.size = frame_size(path)
        w, h = self.size
        mx, my = self.SEARCH_X + 2, self.SEARCH_Y + 2
        x0 = max(mx, int(cx) - self.HALF_W) // 2 * 2
        y0 = max(my, int(cy) - self.HALF_H) // 2 * 2
        x1 = x0 + (min(w - mx, int(cx) + self.HALF_W) - x0) // 2 * 2
        y1 = y0 + (min(h - my, int(cy) + self.HALF_H) - y0) // 2 * 2
        self.rect = (x0, y0, x1 - x0, y1 - y0)
        ref = self._scene(path, (x0, y0, x1 - x0, y1 - y0))[1]
        self.ref = (ref - ref.mean()) / max(ref.std(), 1e-6)

    MIN_MATCH = 0.5                # below this the fit is not trusted

    @staticmethod
    def _scene(path: Path, crop: tuple[int, int, int, int]) -> tuple[tuple[int, int], np.ndarray]:
        """Median of 1 s of frames, from the middle of the recording if it has
        picture there.  Black frames (e.g. a dropped source the recorder
        filled with black, seen 2026-12-01 in T_20261201_115253) are left
        out, and if most of that second is black another one is tried."""
        duration = probe(path)[1]
        for at in (0.5, 0.3, 0.7, 0.15, 0.85):
            start = max(0.0, min(duration - 1.0, duration * at - 0.5))
            _, frames = decode_window(path, start, min(1.0, duration), crop)
            gray = frames.astype(np.float32).mean(axis=3)
            good = gray[gray.reshape(len(gray), -1).std(axis=1) > 2.0] if len(gray) else gray
            if len(good) >= 3 and len(good) >= 0.8 * len(gray):
                return (crop[0], crop[1]), np.median(good, axis=0)
        raise ValueError("too few frames with picture to follow the image")

    def shift(self, path: Path, hint: tuple[float, float] = (0.0, 0.0)
              ) -> tuple[float, float, float]:
        """(dx, dy, match) of this recording's image relative to the reference;
        match is the normalised correlation of the best fit (1 = identical)."""
        x0, y0, w, h = self.rect
        fw, fh = self.size
        hx, hy = int(round(hint[0])), int(round(hint[1]))
        cx0 = max(0, x0 + hx - self.SEARCH_X - 2) // 2 * 2
        cy0 = max(0, y0 + hy - self.SEARCH_Y - 2) // 2 * 2
        # Even sizes too: ffmpeg would round an odd crop of 4:2:0 video down.
        cw = (min(fw, x0 + hx + w + self.SEARCH_X + 3) - cx0) // 2 * 2
        ch = (min(fh, y0 + hy + h + self.SEARCH_Y + 3) - cy0) // 2 * 2
        (ox, oy), img = self._scene(path, (cx0, cy0, cw, ch))
        sx = range(hx - self.SEARCH_X, hx + self.SEARCH_X + 1)
        sy = range(hy - self.SEARCH_Y, hy + self.SEARCH_Y + 1)
        score = np.full((len(sy), len(sx)), -2.0)
        for i, dy in enumerate(sy):
            for j, dx in enumerate(sx):
                ty, tx = y0 + dy - oy, x0 + dx - ox
                if ty < 0 or tx < 0 or ty + h > img.shape[0] or tx + w > img.shape[1]:
                    continue
                p = img[ty:ty + h, tx:tx + w]
                score[i, j] = float((self.ref * (p - p.mean())).mean() / max(p.std(), 1e-6))
        i, j = np.unravel_index(int(score.argmax()), score.shape)

        def vertex(a: float, b: float, c: float) -> float:
            d = a - 2 * b + c
            return 0.0 if d >= 0 or min(a, c) < -1 else 0.5 * (a - c) / d
        fy = vertex(*score[i - 1:i + 2, j]) if 0 < i < len(sy) - 1 else 0.0
        fx = vertex(*score[i, j - 1:j + 2]) if 0 < j < len(sx) - 1 else 0.0
        if score[i, j] < self.MIN_MATCH:
            print(f"  {path.name}: warning: image does not match the reference "
                  f"(best {score[i, j]:.2f}); keeping the previous recording's "
                  f"position ({hint[0]:+.1f}, {hint[1]:+.1f} px)", file=sys.stderr)
            return hint[0], hint[1], float(score[i, j])
        if i in (0, len(sy) - 1) or j in (0, len(sx) - 1):
            print(f"  {path.name}: warning: image moved to the edge of the "
                  f"search window ({sx[j]:+d}, {sy[i]:+d} px); LED reading may be off",
                  file=sys.stderr)
        return sx[j] + fx, sy[i] + fy, float(score[i, j])


def shifted(geo: "Geometry", dx: float, dy: float) -> "Geometry":
    return Geometry(geo.x + dx, geo.y0 + dy, geo.pitch)


# --------------------------------------------------------------------------
# Locating the LED bar
# --------------------------------------------------------------------------

def lit_cores(path: Path) -> tuple[float, list[float]] | None:
    """Find the lit LEDs in ~2 s from the middle of a recording.

    The LEDs are the pixels whose red level jumps once a second.  In the lit
    frame each saturated LED has a white core, so the rise in the green
    channel down the bar's column peaks once per lit LED (red saturates across
    neighbouring LEDs and merges them).  Returns (x, [core y, ...]).
    """
    first_us, duration, _ = probe(path)
    dur = min(2.1, duration)
    _, a = decode_window(path, max(0.0, duration / 2 - dur / 2), dur, None)
    if len(a) < 3:
        return None
    a = a.astype(np.float32)
    base = np.median(a, axis=0)
    jump = a[..., 0] - base[..., 0]
    peak = jump.max(axis=0)
    if peak.max() < 60:
        return None
    region = peak > 0.5 * peak.max()
    i = int(jump[:, region].sum(axis=1).argmax())        # the lit frame
    ys, xs = np.nonzero(region)
    w = peak[region]
    x = float((xs * w).sum() / w.sum())
    xi = int(round(x))
    g = (a[i, :, xi - 1:xi + 2, 1] - base[:, xi - 1:xi + 2, 1]).mean(axis=1)
    g = np.convolve(g, np.ones(3) / 3, mode="same")
    lo, hi = max(ys.min() - 4, 2), min(ys.max() + 4, len(g) - 3)
    thresh = max(0.35 * g[lo:hi + 1].max(), 20.0)
    cores = []
    for y in range(lo, hi + 1):
        if g[y] >= thresh and g[y] >= g[y - 1] and g[y] > g[y + 1]:
            sl = slice(y - 2, y + 3)
            ww = g[sl] - g[sl].min()
            cy = float((np.arange(y - 2, y + 3) * ww).sum() / max(ww.sum(), 1e-6))
            # A partly lit LED can show two bright spots; cores closer than
            # any LED spacing seen (6.4 px and up) are one LED.
            if cores and cy - cores[-1] < 4.5:
                cores[-1] = (cores[-1] + cy) / 2
            else:
                cores.append(cy)
    return x, cores


def _bar_hypotheses(obs: list[list[float]],
                    masks: set[int]) -> list[tuple[float, float]]:
    """(pitch, top LED y) placements under which every observed set of lit
    LEDs is a state of the display mode (or two neighbouring states, for an
    exposure that straddles a boundary).  The shortest gap between lit LEDs is
    about n pitches for some n in 1..7: neighbouring lit LEDs blur together and
    read up to ~10% closer than the pitch, so pitches from 0.9 to 1.25 times
    the shortest gap / n are tried."""
    gaps = [d for c in obs for d in np.diff(c)]
    if not gaps:
        return []
    ref = obs[0][0]
    ys = np.concatenate([np.asarray(c, float) - ref for c in obs])
    out = []
    seen: set[tuple] = set()
    shortest = float(np.median([d for d in gaps if d < 1.5 * min(gaps)]))
    for n in range(1, 8):
        if shortest / n < 2.5:
            break
        trial = np.linspace(0.9, 1.25, 141) * shortest / n
        err = np.abs(ys[None, :] / trial[:, None] - np.round(ys[None, :] / trial[:, None]))
        pitch = float(trial[err.max(axis=1).argmin()])
        ks = [[(y - ref) / pitch for y in c] for c in obs]
        if any(abs(k - round(k)) > 0.3 for c in ks for k in c):
            continue
        ks = [[int(round(k)) for k in c] for c in ks]
        if (key := tuple(map(tuple, ks))) in seen:
            continue
        seen.add(key)
        lo = min(min(c) for c in ks)
        hi = max(max(c) for c in ks)
        for top in range(hi - 7, lo + 1):
            if all(sum(1 << (k - top) for k in c) in masks for c in ks):
                # Refine pitch and top-LED y with a line through every core.
                kk = np.concatenate([np.array(c) - top for c in ks])
                yy = np.concatenate(obs)
                if np.ptp(kk) > 0:
                    p, y0 = np.polyfit(kk, yy, 1)
                else:
                    p, y0 = pitch, float(np.mean(yy - kk * pitch))
                out.append((float(p), float(y0)))
    return out


def locate_leds(files: list[Path], max_files: int = 20) -> tuple[Geometry, BarTracker]:
    """Find the LED bar from the first recording(s).

    The lit LEDs give the column, and their spacing the pitch.  Which LEDs
    they are follows from the state tables of the two display modes: in the
    1 ms mode, for example, states 8-14 light a run down from the top LED and
    states 0-6 a run up from the bottom LED.  When the first recording fits
    more than one placement, later recordings (whose exposure phase differs)
    settle it.  The geometry is that of the first recording with lit LEDs,
    which is also the tracker's reference; later recordings' LEDs are moved
    back by their image shift before they are combined.
    """
    obs: list[list[float]] = []
    xs: list[float] = []
    tracker: BarTracker | None = None
    move = (0.0, 0.0)
    for path in files[:max_files]:
        try:
            found = lit_cores(path)
            if found and found[1]:
                if tracker is None:
                    tracker = BarTracker(path, found[0], float(np.mean(found[1])))
                else:
                    move = tracker.shift(path, move)[:2]
        except Exception:  # noqa: BLE001
            continue
        if not found or not found[1]:
            continue
        xs.append(found[0] - move[0])
        obs.append([y - move[1] for y in found[1]])
        print(f"  {path.name}: LED column x={found[0]:.1f}, lit at y="
              + ", ".join(f"{y:.1f}" for y in found[1])
              + (f"  (image moved {move[0]:+.1f}, {move[1]:+.1f} px)" if any(move) else ""))
        hyps: list[tuple[float, float]] = []
        for mode in MODES:
            for h in _bar_hypotheses(obs, valid_masks(mode)):
                if not any(abs(h[0] - p) < 0.3 and abs(h[1] - y) < 1.0 for p, y in hyps):
                    hyps.append(h)
        if len(hyps) == 1:
            pitch, y0 = hyps[0]
            return (Geometry(round(float(np.mean(xs)), 1), round(y0, 2), round(pitch, 3)),
                    tracker)
    raise SystemExit("Could not tell which LEDs are lit in the first recordings; "
                     "give the bar position with --led-geometry X,Y0,PITCH")


# --------------------------------------------------------------------------
# Per-video sample collection
# --------------------------------------------------------------------------

def collect(path: Path, geo: Geometry, step_s: float = 3.0, hint_ms: float = 0.0,
            tries: int = 3, tracker: BarTracker | None = None,
            move_hint: tuple[float, float] = (0.0, 0.0)) -> dict | None:
    """LED samples from one recording.

    With a tracker the LED boxes are first moved by how far the image has
    shifted since the reference recording (searched around move_hint, the
    previous recording's shift).

    hint_ms is where in the camera's second the lit frame is expected (0 when
    the camera clock is right; the previous recording's offset, carried on by
    its drift, otherwise).  The lit frame is looked for within ±45 ms of it,
    and if it is not there, anywhere in a whole second, so a camera whose
    clock drifts freely is still followed.  Offsets are kept within ±500 ms
    of hint_ms, so they grow smoothly past the whole second rather than
    wrapping.
    """
    move = (0.0, 0.0, 1.0)
    if tracker is not None:
        move = tracker.shift(path, move_hint)
        geo = shifted(geo, move[0], move[1])
    crop = geo.crop()
    first_us, duration, tb = probe(path)
    first_s = first_us / 1e6

    def abs_ms(pts: int) -> float:
        return first_us / 1000.0 + float(Fraction(pts) * tb * 1000)

    def stamp_ms(pts: int, second: int) -> float:
        frame_us = first_us + int(Fraction(pts) * tb * 1_000_000)
        return (frame_us - second * 1_000_000) / 1000.0

    def lit_frame(start_s: float, dur_s: float):
        pts, frames = decode_window(path, start_s, dur_s, crop)
        if len(frames) < 2:
            return None
        levels = led_levels(frames, geo)
        off = levels.min(axis=0)            # per-LED "off" level
        bright = brightness(levels, off)
        lit = [i for i in range(len(frames)) if bright[i].max() >= LIT_THRESHOLD]
        if not lit:
            return None
        i = max(lit, key=lambda n: bright[n].sum())
        t = abs_ms(pts[i])
        second = int(round((t - hint_ms) / 1000.0))
        return second, stamp_ms(pts[i], second), bright[i], off

    # 1. Reference: the lit frame near the expected point of the seconds
    # nearest mid-video, else anywhere in a whole second.
    ref = None
    scanned = False
    mid_second = round(first_s + duration / 2)
    for k in range(tries):
        second = mid_second + (k + 1) // 2 * (1 if k % 2 else -1)
        rel = second - first_s + hint_ms / 1000.0
        if rel < 0.1 or rel > duration - 0.1:
            continue
        if (ref := lit_frame(rel - 0.045, 0.09)) is not None:
            break
    else:
        rel = max(0.0, min(duration / 2 - 0.5, duration - 1.1))
        ref = lit_frame(rel, 1.05)
        scanned = True
    if ref is None:
        return None
    ref_second, ref_ms, ref_bright, off = ref

    # 2. A lit frame every step_s seconds through the file, near the phase of
    # the last one.  If the clock drifts the LEDs slide through the frames, so
    # the frame a frame-period away takes over when this one goes dark.
    samples_ms, samples_b, samples_s = [ref_ms], [ref_bright], [ref_second]
    seconds = [int(sec) for sec in np.arange(np.ceil(first_s + 0.5), first_s + duration - 0.5,
                                             step_s)] if step_s > 0 else []
    after = [sec for sec in seconds if sec > ref_second]
    before = [sec for sec in seconds if sec < ref_second][::-1]
    for run in (after, before):
        expect = ref_ms
        for second in run:
            pts, frames = decode_window(path, second - first_s + expect / 1000.0 - 0.020, 0.040,
                                        crop)
            if not len(frames):
                continue
            b = brightness(led_levels(frames, geo), off)
            ms = np.array([stamp_ms(p, second) for p in pts])
            ok = np.flatnonzero((b.max(axis=1) >= LIT_THRESHOLD) & (np.abs(ms - expect) <= 20.0))
            if not len(ok):
                continue
            i = int(ok[np.argmin(np.abs(ms[ok] - expect))])
            expect = float(ms[i])
            samples_ms.append(expect)
            samples_b.append(b[i])
            samples_s.append(second)
    order = np.argsort(samples_s)
    samples_ms = [samples_ms[i] for i in order]
    samples_b = [samples_b[i] for i in order]
    samples_s = [samples_s[i] for i in order]

    try:
        jitter = frame_jitter(path)
    except Exception:  # noqa: BLE001
        jitter = None
    tz = tz_for(path)
    dt = datetime.fromtimestamp(ref_second + ref_ms / 1000.0, tz=timezone.utc)
    dt = dt.astimezone(tz) if tz else dt.astimezone()
    return {
        "file": path.name,
        "datetime": dt,
        "epoch": ref_second + ref_ms / 1000.0,
        "time": dt.strftime("%H:%M:%S.") + f"{dt.microsecond // 1000:03d}",
        "frame_ms": ref_ms,
        "fms": np.array(samples_ms),
        "bright": np.array(samples_b),
        "secs": np.array(samples_s),
        "tz": tz,
        "pattern": "".join("#" if v >= LIT_THRESHOLD else "." for v in ref_bright),
        "scanned": scanned,
        "jitter": jitter,
        "move": move,
    }


def _stamp(epoch: float, tz: timezone | None) -> tuple[datetime, str]:
    dt = datetime.fromtimestamp(epoch, tz=timezone.utc)
    dt = dt.astimezone(tz) if tz else dt.astimezone()
    return dt, dt.strftime("%H:%M:%S.") + f"{dt.microsecond // 1000:03d}"


def per_frame_rows(rows: list[dict]) -> list[dict]:
    """Split recordings into one row per sampled frame, for fit_all().

    In the 0.25 ms Gray mode one frame pins the exposure to within a state
    or two (~0.06 ms scatter), which keeps the delta's drift and any steps
    within a recording visible; a --window pools neighbouring frames to
    ~0.01 ms.
    """
    out = []
    for r in rows:
        if "secs" not in r:
            raise SystemExit("The sample cache predates per-frame output; "
                             "delete it and run again")
        for f, b, sec in zip(r["fms"], r["bright"], r["secs"]):
            epoch = int(sec) + f / 1000.0
            dt, text = _stamp(epoch, r.get("tz"))
            out.append({
                "file": r["file"], "datetime": dt, "epoch": epoch, "time": text,
                "frame_ms": float(f), "fms": np.array([f]), "bright": np.array([b]),
                "pattern": "".join("#" if v >= LIT_THRESHOLD else "." for v in b),
                "move": r.get("move", (0.0, 0.0, 1.0)),
                "jitter": r.get("jitter"),
            })
    out.sort(key=lambda x: x["epoch"])
    return out


def predict_offset(rows: list[dict], path: Path) -> float:
    """Expected lit-frame offset (ms) for a recording: the last found one,
    moved on at its drift rate over up to the last 15 minutes.  (A different
    frame taking over shifts the offset by a frame period; over 15 minutes
    that skews the rate little, and a miss falls back to a whole-second
    scan.)"""
    if not rows:
        return 0.0
    last = rows[-1]
    try:
        t = probe(path)[0] / 1e6
    except Exception:  # noqa: BLE001
        return last["frame_ms"]
    rate = 0.0
    span = [r for r in rows[:-1] if 60.0 <= last["epoch"] - r["epoch"] <= 900.0]
    if span:
        prev = span[0]
        rate = (last["frame_ms"] - prev["frame_ms"]) / (last["epoch"] - prev["epoch"])
    # A frame-period jump between the two is the lit frame changing, not drift.
    if abs(rate) > 0.2:                      # 200 ppm
        rate = 0.0
    return last["frame_ms"] + rate * (t - last["epoch"])


def _collect_job(args: tuple[Path, Geometry, float, float, BarTracker | None,
                             tuple[float, float]]
                 ) -> tuple[Path, dict | None, str | None]:
    path, geo, step, hint, tracker, move_hint = args
    try:
        return path, collect(path, geo, step, hint, tracker=tracker,
                             move_hint=move_hint), None
    except Exception as exc:  # noqa: BLE001
        return path, None, str(exc)


# --------------------------------------------------------------------------
# Fitting
# --------------------------------------------------------------------------

def fit_all(rows: list[dict], width_ms: float, gain: float, window_min: float,
            mode: str = "ms", max_ppm: float = 15.0, ref_min: float = 10.0) -> None:
    """Add delta_file (this recording only) and delta (neighbour fit) to rows.

    Where a fit has two equally good deltas (see basin_candidates), the one
    closest to the median delta of the surrounding ref_min minutes wins.
    """
    # Each row's curve covers DELTAS around its own base, a whole ms ~10 ms
    # before its frame (the LED pattern runs 0-20 ms after the second), so
    # a camera clock that drifts far from the GPS second is still followed.
    for r in rows:
        r["base"] = float(np.round(r["frame_ms"]) - 10.0)
        r["curve"] = error_curve(r["fms"] - r["base"], r["bright"], width_ms, gain)
        n = len(r["fms"])
        r["file_cands"] = [r["base"] + c
                           for c in basin_candidates(r["curve"], 0.05 * n, 0.1 * n)]
        r["file_rms"] = float(np.sqrt(r["curve"].min() / (8 * n)))

    epochs = np.array([r["epoch"] for r in rows])
    # Deltas each row could plausibly have on its own; the neighbour fit only
    # searches near these, which is what keeps it fast.
    for r in rows:
        c = r["curve"] / len(r["fms"])
        r["plausible"] = c <= c.min() + 0.5
    coarse = np.arange(-max_ppm, max_ppm + 1e-9, 0.5) * 1e-3     # ms per s
    fine_steps = np.arange(-0.5, 0.5 + 1e-9, 0.05) * 1e-3
    big = 1e9
    for i, r in enumerate(rows):
        near = np.flatnonzero(np.abs(epochs - epochs[i]) <= window_min * 30.0)
        dts = epochs[near] - epochs[i]
        curves = np.stack([rows[j]["curve"] / len(rows[j]["fms"]) for j in near])
        # Index offset from this row's delta grid to each neighbour's.
        moved = np.array([int(round((r["base"] - rows[j]["base"]) / RES)) for j in near])
        reach = int(np.ceil((max_ppm * 1e-3 * np.abs(dts).max() + 0.3) / RES))
        plausible = np.zeros(len(DELTAS) + 1, dtype=int)
        for j, mv in zip(near, moved):
            idx = np.flatnonzero(rows[j]["plausible"]) - mv
            np.add.at(plausible, np.clip(idx - reach, 0, len(DELTAS)), 1)
            np.add.at(plausible, np.clip(idx + reach + 1, 0, len(DELTAS)), -1)
        x = np.flatnonzero(np.cumsum(plausible)[:-1] > 0)
        rows_ix = np.arange(len(near))[None, :, None]

        def totals(slopes: np.ndarray) -> np.ndarray:
            """total[slope, k] = sum_j curve_j[x_k + slope*dt_j]."""
            shift = np.rint(slopes[:, None] * dts[None, :] / RES).astype(int) + moved[None, :]
            idx = np.clip(x[None, None, :] + shift[:, :, None], 0, len(DELTAS) - 1)
            return curves[rows_ix, idx].sum(axis=1)

        # Coarse slopes first, then refine around the three best.
        t = totals(coarse)
        seeds = coarse[np.argsort(t.min(axis=1))[:3]]
        fine = np.unique(np.round((seeds[:, None] + fine_steps[None, :]).ravel(), 9))
        fine = fine[np.abs(fine) <= max_ppm * 1e-3 + 1e-12]
        t = totals(fine)
        k = int(t.min(axis=1).argmin())
        slope = fine[k]
        total = np.full(len(DELTAS), big)
        total[x] = t[k]
        r["cands"] = [r["base"] + c
                      for c in basin_candidates(total, 0.05 * len(near), 0.1 * len(near))]
        r["neighbours"] = len(near)
        r["slope_ppm"] = slope * 1e3

    # Resolve 1 ms ambiguities by continuity: pick the candidate nearest the
    # local median, twice so a wrong first guess cannot steer the median.
    first = np.array([r["cands"][0] for r in rows])
    for _ in range(2):
        chosen = []
        for i, r in enumerate(rows):
            near = np.abs(epochs - epochs[i]) <= ref_min * 30.0
            chosen.append(_closest(r["cands"], float(np.median(first[near]))))
        first = np.array(chosen)
    step, values = MODES[mode]
    for r, d in zip(rows, first):
        r["delta"] = float(d)
        r["delta_file"] = _closest(r["file_cands"], r["delta"])
        r["led"] = r["frame_ms"] - r["delta"]
        k = min(max(int(np.floor(r["led"] / step)), 0), len(values))
        r["led_state"] = f"{k * step:g}"


# --------------------------------------------------------------------------
# Output
# --------------------------------------------------------------------------

def jitter_summary(rows: list[dict]) -> tuple[float, str, int] | None:
    """(max frame-to-frame jitter ms, its file, dropped frames) over the
    recordings, or None if no row has it (an older --cache)."""
    per_file = {r["file"]: r["jitter"] for r in rows if r.get("jitter")}
    if not per_file:
        return None
    worst = max(per_file, key=lambda f: per_file[f][0])
    return per_file[worst][0], worst, sum(d for _, d in per_file.values())


def drop_spikes(rows: list[dict], jump_ms: float = 1.0, agree_ms: float = 0.5,
                max_s: float = 180.0) -> tuple[list[dict], list[dict]]:
    """Leave out short excursions: a row, or a run of rows lasting up to
    max_s, that jumps more than jump_ms away from the row before it and then
    comes back to within agree_ms of that row.  A frame blurred by the camera
    or bar moving, or someone standing in front of the bar for a minute
    (2026-12-01, T_20261201_114653: one LED read lit for 50 s, -5.7 ms), can
    still fit a valid Gray state far from the truth.  A real clock step
    persists, so it never comes back and stays."""
    keep, out = [], []
    i = 0
    while i < len(rows):
        if 0 < i:
            base = rows[i - 1]["delta"]
            if abs(rows[i]["delta"] - base) > jump_ms:
                k = i + 1
                while (k < len(rows)
                       and rows[k]["epoch"] - rows[i]["epoch"] <= max_s
                       and abs(rows[k]["delta"] - base) > agree_ms):
                    k += 1
                if (k < len(rows) and rows[k]["epoch"] - rows[i]["epoch"] <= max_s
                        and all(abs(r["delta"] - base) > jump_ms for r in rows[i:k])):
                    out.extend(rows[i:k])
                    i = k
                    continue
        keep.append(rows[i])
        i += 1
    return keep, out


def add_smooth(rows: list[dict], seconds: float) -> None:
    """smooth = mean timestamp error over a centred window of `seconds`.

    One frame places the exposure only within its 0.25 ms Gray slot (the
    position inside the slot is unknown), and the frame drifts across a slot
    in a minute or two, so the raw error has a fine staircase.  Averaging over
    a couple of minutes removes it but also rounds off real steps (an ntpd
    step shows as a ramp `seconds` wide).  Rows with no neighbours in the
    window keep their own value.
    """
    epochs = np.array([r["epoch"] for r in rows])
    deltas = np.array([r["delta"] for r in rows])
    if seconds <= 0:
        for r, d in zip(rows, deltas):
            r["smooth"] = float(d)
        return
    csum = np.concatenate([[0.0], np.cumsum(deltas)])
    lo = np.searchsorted(epochs, epochs - seconds / 2, side="left")
    hi = np.searchsorted(epochs, epochs + seconds / 2, side="right")
    for r, a, b in zip(rows, lo, hi):
        r["smooth"] = float((csum[b] - csum[a]) / (b - a))


def add_spread(rows: list[dict], hours: float = 1.0) -> None:
    """spread = max − min delta over the trailing `hours` (fewer rows early on).

    This is the worst timing error between two heats raced up to that long
    apart, if both were timed from this recorder.
    """
    epochs = np.array([r["epoch"] for r in rows])
    deltas = np.array([r["delta"] for r in rows])
    lo = 0
    for i, r in enumerate(rows):
        while epochs[lo] < epochs[i] - hours * 3600.0:
            lo += 1
        seg = deltas[lo:i + 1]
        r["spread"] = float(seg.max() - seg.min())


def plot(rows: list[dict], png: Path, show: bool,
         delta_label: str = "timestamp error", title: str | None = None,
         phases: bool = False, spread: bool = False, smooth_s: float = 0.0,
         autoscale: bool = False) -> None:
    import matplotlib
    if not show:
        matplotlib.use("Agg")
    import matplotlib.dates as mdates
    import matplotlib.pyplot as plt

    t = [r["datetime"] for r in rows]
    n = 1 + phases + spread
    fig, axes = plt.subplots(n, 1, figsize=(12, 4.5 + 2.5 * (n - 1)), sharex=True,
                             squeeze=False)
    axes = list(axes[:, 0])
    ax1 = axes.pop(0) if phases else None
    ax2 = axes.pop(0)
    ax3 = axes.pop(0) if spread else None
    if ax1 is not None:
        ax1.plot(t, [r["frame_ms"] for r in rows], "-", lw=0.8,
                 label="frame ms offset")
        ax1.plot(t, [r["led"] for r in rows], "-", lw=0.8,
                 label="GPS LED (mid-exposure ms)")
        ax1.set_ylabel("ms after whole second")
        ax1.legend(loc="lower left", bbox_to_anchor=(0.0, 1.0), ncol=4, frameon=False, fontsize=9, borderaxespad=0.2)
        ax1.grid(alpha=0.3)

    if smooth_s > 0:
        ax2.plot(t, [r["delta"] for r in rows], "-", lw=0.8, color="tab:blue",
                 alpha=0.45, label=delta_label)
        ax2.plot(t, [r["smooth"] for r in rows], "-", lw=1.8, color="navy",
                 label=f"smoothed ({smooth_s / 60:g} min mean)")
    else:
        ax2.plot(t, [r["delta"] for r in rows], "-", lw=1.4, color="tab:blue",
                 label=delta_label)
    ax2.axhline(0, color="k", lw=0.6)
    e = np.array([r["delta"] for r in rows])
    ax2.axhline(np.median(e), color="tab:green", lw=0.9, ls="--", label="median")
    d = [r["delta"] for r in rows]
    if autoscale:
        # Zoom in on the data wherever it sits (e.g. +20 ms over NDI), at
        # least 2 ms tall so the 0.25 ms LED steps don't look large.
        lo, hi = min(d), max(d)
        half = max(1.0, (hi - lo) / 2 * 1.05 + 0.1)
        mid = (lo + hi) / 2
        ax2.set_ylim(mid - half, mid + half)
    else:
        # At least ±2 ms around zero, so small wobbles don't look large;
        # wider if needed.
        ax2.set_ylim(min(-2.0, min(d) - 0.1), max(2.0, max(d) + 0.1))
    a = np.array(d)
    # Legend, then one line of stats below it, both above the data.
    j = jitter_summary(rows)
    ax2.annotate(
        f"median {np.median(a):+.3f} ms   mean {a.mean():+.3f}   min {a.min():+.3f}   "
        f"max {a.max():+.3f}   midpoint {(a.min() + a.max()) / 2:+.3f} "
        f"(±{np.ptp(a) / 2:.3f})"
        + (f"   frame jitter {j[0]:.3f}" + (f"   dropped frames {j[2]}" if j[2] else "")
           if j else ""),
        xy=(0.0, 1.0), xycoords="axes fraction", xytext=(4, 3), textcoords="offset points",
        va="bottom", ha="left", family="monospace", fontsize=9)
    ax2.set_ylabel("timestamp error\n= frame − GPS (ms)")
    from matplotlib.transforms import offset_copy
    ax2.legend(loc="lower left", bbox_to_anchor=(0.0, 1.0), ncol=4, frameon=False, fontsize=9,
               borderaxespad=0.2,
               bbox_transform=offset_copy(ax2.transAxes, fig=fig, y=14, units="points"))
    ax2.grid(alpha=0.3)

    if ax3 is not None:
        ax3.plot(t, [r["spread"] for r in rows], "-", lw=1.4, color="tab:red",
                 label="max − min timestamp error over the previous hour")
        ax3.set_ylim(0, max(2.0, max(r["spread"] for r in rows) * 1.05))
        ax3.set_ylabel("1 h spread (ms)")
        ax3.legend(loc="lower left", bbox_to_anchor=(0.0, 1.0), ncol=4, frameon=False, fontsize=9, borderaxespad=0.2)
        ax3.grid(alpha=0.3)
    span_s = (t[-1] - t[0]).total_seconds()
    (ax3 or ax2).xaxis.set_major_formatter(mdates.DateFormatter(
        "%m-%d %H:%M:%S" if span_s < 3600 else "%m-%d %H:%M", tz=t[0].tzinfo))
    span = f"{t[0]:%Y-%m-%d %H:%M} – {t[-1]:%H:%M}" if t[0].date() == t[-1].date() \
        else f"{t[0]:%Y-%m-%d %H:%M} – {t[-1]:%Y-%m-%d %H:%M}"
    if title:
        fig.suptitle(f"{title}\nRecorder frame time vs GPS PPS LED, {span}", fontsize=12)
    else:
        fig.suptitle(f"Recorder frame time vs GPS PPS LED, {span}")
    fig.autofmt_xdate()
    fig.tight_layout()
    fig.savefig(png, dpi=120)
    print(f"Wrote {png}")
    if not show:
        plt.close(fig)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("inputs", nargs="+", type=Path,
                    help="video files or directories of .mp4 recordings")
    ap.add_argument("-o", "--csv", type=Path, default=Path("pps-led-offset.csv"),
                    help="CSV output; a relative path is in the videos' folder "
                         "(default pps-led-offset.csv there)")
    ap.add_argument("--png", type=Path, default=None,
                    help="graph image, relative paths in the videos' folder "
                         "(default: CSV name with .png).  Without "
                         "--spread or --phases three are written: NAME.png (error "
                         "only), NAME-spread.png (+ 1 h spread) and NAME-all.png "
                         "(+ phases)")
    ap.add_argument("--show", action="store_true", help="also open the graph window")
    ap.add_argument("--phases", action="store_true",
                    help="also graph where in the second the frame stamp and "
                         "the GPS LED fell (given, only the one "
                         "chosen graph is written instead of three)")
    ap.add_argument("--smooth", type=float, default=0.0, metavar="SECONDS",
                    help="draw a mean of the timestamp error over this centred "
                         "window on top of the raw error, removing the 0.25 ms "
                         "LED staircase, e.g. 120 (default 0 = off).  Real steps show "
                         "as ramps this wide")
    ap.add_argument("--autoscale", action="store_true",
                    help="zoom the timestamp error graph in on the data (at "
                         "least 2 ms tall) instead of showing at least ±2 ms "
                         "around zero; useful when the error sits far from "
                         "zero, e.g. about +20 ms over NDI")
    ap.add_argument("--spread", action="store_true",
                    help="also graph the max - min timestamp error over the "
                         "previous hour (given, only the one "
                         "chosen graph is written instead of three)")
    ap.add_argument("--title", default=None,
                    help='graph title describing the setup, e.g. "Stock firmware '
                         'with local ntp server"')
    ap.add_argument("--ms", action="store_true",
                    help="the calibrator showed its 1 ms pattern (16 states of "
                         "1 ms) instead of the default 0.25 ms Gray code")
    ap.add_argument("--exposure-ms", type=float, default=None,
                    help="camera exposure time (default 1.0 = 1/1000 s in the "
                         "ms mode, 0.25 = 1/4000 s in the gray mode, which "
                         "fitted the 2026-11-28 GrayTest run best)")
    ap.add_argument("--gain", type=float, default=3.0,
                    help="LED overexposure gain: an LED lit for 1/gain of the "
                         "exposure saturates (default 3; 2-4 gave the smoothest "
                         "error on the 2026-11-25 overnight run)")
    ap.add_argument("--per-frame", action=argparse.BooleanOptionalAction, default=None,
                    help="one CSV row per sampled frame instead of per recording "
                         "(default: on in the gray mode)")
    ap.add_argument("--step", type=float, default=3.0,
                    help="seconds between samples within a recording (default 3)")
    ap.add_argument("--window", type=float, default=None,
                    help="minutes of neighbouring recordings (or frames, with "
                         "--per-frame) combined around each row (default 9 per "
                         "recording, 0 per frame; 0 = each row fitted on its "
                         "own). A window smooths frame noise out of the 1 h "
                         "spread, e.g. 1 = ±30 s")
    ap.add_argument("--led-geometry", default=None, metavar="X,Y0,PITCH",
                    help="LED bar position: column x, top LED y, LED spacing in "
                         "pixels (default: found from the first recordings)")
    ap.add_argument("--follow", action=argparse.BooleanOptionalAction, default=True,
                    help="move the LED boxes with the camera image, measured per "
                         "recording against the first one (default on; a cold "
                         "camera's image drifts while it warms up)")
    ap.add_argument("--offset-ms", type=float, default=0.0, metavar="MS",
                    help="milliseconds added to every recorded frame time before "
                         "fitting, to try a frame-time correction without "
                         "re-recording; the timestamp error moves by the same "
                         "amount. Applied after --cache, so a cache can be "
                         "re-fitted with any offset")
    ap.add_argument("--center", action="store_true",
                    help="also add whatever offset makes the median timestamp "
                         "error zero, and print the total offset: the change to "
                         "the recording's frame-time correction that centres it")
    ap.add_argument("-j", "--jobs", type=int, default=os.cpu_count() or 4)
    ap.add_argument("--cache", type=Path, default=None,
                    help="pickle of collected LED samples; reused if present, "
                         "so the fit can be re-run without decoding video")
    args = ap.parse_args()

    files: list[Path] = []
    for p in args.inputs:
        if p.is_dir():
            files += sorted(f for f in p.glob("*.mp4")
                            if not f.name.startswith(("._", "tmp-")))
        else:
            files.append(p)

    # Relative output paths go beside the videos (the first input's folder).
    first = args.inputs[0]
    video_dir = first if first.is_dir() else first.parent
    if not args.csv.is_absolute():
        args.csv = video_dir / args.csv
    if args.png and not args.png.is_absolute():
        args.png = video_dir / args.png

    rows: list[dict] = []
    if args.cache and args.cache.exists():
        with args.cache.open("rb") as fh:
            rows = pickle.load(fh)
        print(f"Loaded {len(rows)} recordings from {args.cache}")
    else:
        tracker: BarTracker | None = None
        if args.led_geometry:
            geo = Geometry(*(float(v) for v in args.led_geometry.split(",")))
            if args.follow:
                tracker = BarTracker(files[0], geo.x, geo.y0 + 3.5 * geo.pitch)
        else:
            print("Locating the LED bar:")
            geo, tracker = locate_leds(files)
            if not args.follow:
                tracker = None
        print(f"LED bar: x={geo.x:g}, top LED y={geo.y0:g}, pitch {geo.pitch:g} px "
              f"(--led-geometry {geo.x:g},{geo.y0:g},{geo.pitch:g})"
              + ("; following the image" if tracker else ""))
        # Files go in batches of one per worker, each looking where the last
        # found recording's lit frame was, carried on at its drift rate.
        with ProcessPoolExecutor(max_workers=args.jobs) as pool:
            n = 0
            for b in range(0, len(files), args.jobs):
                batch = files[b:b + args.jobs]
                hints = [predict_offset(rows, f) for f in batch]
                move = tuple(rows[-1]["move"][:2]) if rows else (0.0, 0.0)
                for f, r, err in pool.map(_collect_job,
                                          [(f, geo, args.step, h, tracker, move)
                                           for f, h in zip(batch, hints)]):
                    n += 1
                    if err:
                        print(f"[{n}/{len(files)}] {f.name}: error: {err}", file=sys.stderr)
                    elif r is None:
                        print(f"[{n}/{len(files)}] {f.name}: no lit PPS LEDs found, skipped")
                    else:
                        print(f"[{n}/{len(files)}] {f.name}: {r['time']} frame "
                              f"{r['frame_ms']:+7.3f} ms  {len(r['fms'])} samples  "
                              f"{r['pattern']}"
                              + (f"  image {r['move'][0]:+.1f},{r['move'][1]:+.1f} px"
                                 f" (match {r['move'][2]:.3f})" if tracker else "")
                              + ("  (whole-second scan)" if r["scanned"] else ""))
                        rows.append(r)
        if args.cache:
            with args.cache.open("wb") as fh:
                pickle.dump(rows, fh)
    if not rows:
        print("No measurements.", file=sys.stderr)
        return 1
    if args.offset_ms:
        # Frame times are relative to the GPS second, and the fit works relative
        # to each row's frame_ms, so shifting both moves the error by offset_ms.
        rows = [{**r, "frame_ms": r["frame_ms"] + args.offset_ms,
                 "fms": r["fms"] + args.offset_ms,
                 "epoch": r["epoch"] + args.offset_ms / 1000.0} for r in rows]
        print(f"Added {args.offset_ms:+g} ms to every frame time")
    rows.sort(key=lambda r: r["epoch"])

    mode = "ms" if args.ms else "gray"
    if mode == "gray":
        bad = gray_mismatches(rows)
        if bad:
            print(f"Warning: {len(bad)} of {len(rows)} recordings mostly show LED "
                  f"patterns that are not the Gray code, first {bad[0]['file']} "
                  f"({bad[0]['time']}); their rows will be wrong. Was the "
                  f"calibrator reset into its 1 ms mode? (--ms reads that "
                  f"pattern)", file=sys.stderr)
        rows, dropped = drop_invalid_gray(rows)
        if dropped:
            print(f"Left out {len(dropped)} frames whose LEDs are not a Gray state:")
            for d in dropped[:10]:
                print(f"  {d}")
            if len(dropped) > 10:
                print(f"  ... and {len(dropped) - 10} more")
        if not rows:
            print("No Gray-code frames left.", file=sys.stderr)
            return 1
    exposure = args.exposure_ms or (1.0 if mode == "ms" else 0.25)
    per_frame = args.per_frame if args.per_frame is not None else mode != "ms"
    window = args.window if args.window is not None else (0.0 if per_frame else 9.0)
    set_mode(mode)
    unit = "frame" if per_frame else "recording"
    print(f"Display mode {mode}, LED gain {args.gain:g}, {exposure:g} ms exposure, "
          f"{window:g} min window, one row per {unit}")
    if per_frame:
        rows = per_frame_rows(rows)
    fit_all(rows, exposure, args.gain, window, mode)
    rows, spikes = drop_spikes(rows)
    if spikes:
        runs: list[list[dict]] = []
        for r in spikes:
            if runs and r["epoch"] - runs[-1][-1]["epoch"] <= 15:
                runs[-1].append(r)
            else:
                runs.append([r])
        print(f"Left out {len(spikes)} rows in {len(runs)} short excursions (jumped "
              f"more than 1 ms and came back within 3 min, e.g. movement or "
              f"something in front of the LEDs):")
        for run in runs[:10]:
            d = [r["delta"] for r in run]
            print(f"  {run[0]['file']} {run[0]['time']}"
                  + (f" - {run[-1]['time']} ({len(run)} rows)" if len(run) > 1 else "")
                  + f" {max(d, key=abs):+.3f} ms {run[0]['pattern']}")
        if len(runs) > 10:
            print(f"  ... and {len(runs) - 10} more")
    if args.center:
        # Shift frame times after the fit (the LED reading, led, stays put), so
        # the excursions above are left out of the median.
        shift = -float(np.median([r["delta"] for r in rows]))
        for r in rows:
            for key in ("frame_ms", "delta", "delta_file", "base"):
                r[key] += shift
            r["fms"] = r["fms"] + shift
            r["epoch"] += shift / 1000.0
            r["cands"] = [c + shift for c in r["cands"]]
            r["file_cands"] = [c + shift for c in r["file_cands"]]
        args.offset_ms += shift
        print(f"Centred: added {shift:+.3f} ms more; total offset "
              f"{args.offset_ms:+.3f} ms (add this to the correction the recording was made with)")
    add_spread(rows)
    add_smooth(rows, args.smooth)

    with args.csv.open("w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["time", "frame_ms", "led", "error", "file", "led_state",
                    "error_file", "samples", "neighbours", "slope_ppm", "file_rms",
                    "pattern", "spread_1h", "image_dx", "image_dy", "error_smooth"])
        for r in rows:
            w.writerow([r["time"], f"{r['frame_ms']:.3f}", f"{r['led']:.3f}",
                        f"{r['delta']:.3f}", r["file"], r["led_state"],
                        f"{r['delta_file']:.3f}", len(r["fms"]), r["neighbours"],
                        f"{r['slope_ppm']:.2f}", f"{r['file_rms']:.3f}", r["pattern"],
                        f"{r['spread']:.3f}", f"{r.get('move', (0, 0))[0]:.2f}",
                        f"{r.get('move', (0, 0))[1]:.2f}", f"{r['smooth']:.3f}"])
    print(f"Wrote {args.csv} ({len(rows)} rows)")

    d = np.array([r["delta"] for r in rows])
    print(f"timestamp error: median {np.median(d):+.3f} ms  mean {d.mean():+.3f}  "
          f"sd {d.std():.3f}  min {d.min():+.3f}  max {d.max():+.3f}  "
          f"midpoint {(d.min() + d.max()) / 2:+.3f} (±{np.ptp(d) / 2:.3f})")
    sp = max(rows, key=lambda r: r["spread"])
    print(f"largest 1 h spread: {sp['spread']:.3f} ms (hour ending {sp['time']})")
    if j := jitter_summary(rows):
        print(f"frame jitter (max): {j[0]:.3f} ms ({j[1]})"
              + (f", {j[2]} dropped frames" if j[2] else ""))
    else:
        print("frame jitter: not in the --cache; delete it and run again")
    label = (
         "timestamp error" if window == 0 else
         f"timestamp error, fitted from frames ±{window * 30:g} s around each point"
         if per_frame else
         f"timestamp error, fitted from recordings ±{window / 2:g} min around each point")
    if args.offset_ms:
        label += f" (frame times {args.offset_ms:+.3f} ms" + (", centred)" if args.center else ")")
    png = args.png or args.csv.with_suffix(".png")
    if args.phases or args.spread:
        views = [(png, args.phases, args.spread)]
    else:
        views = [(png, False, False),
                 (png.with_name(png.stem + "-spread.png"), False, True),
                 (png.with_name(png.stem + "-all.png"), True, True)]
    for path, phases, spread in views:
        plot(rows, path, args.show, label, args.title, phases, spread, args.smooth,
             args.autoscale)
    if args.show:
        import matplotlib.pyplot as plt
        plt.show()
    return 0


if __name__ == "__main__":
    sys.exit(main())
