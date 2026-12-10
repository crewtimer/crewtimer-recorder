# AIDA UHD-NDI3-X30 — camera internals

Reference notes on the AIDA UHD-NDI3-X30 camera: the silicon and sensor, the
on-device file/boot structure, and — in the most detail — how the SRT and NDI
outputs attach a wall-clock time to each frame. The timing sections are the ones
that matter for CrewTimer, because they decide how accurately a recorded frame
can be mapped back to real-world (race) time.

Findings here come from the stock v790 firmware (extracted rootfs + on-device
inspection). Addresses and offsets are from the stock `srt_server` build and will
drift between firmware versions.

**Firmware versions.** The vendor's beta **V889** (`UHD-NDI3-X30_NTP_beta2_V889.bin`,
built 2026-11-30) replaces the stepping `ntpclient` time setup with **chrony**; see
[V889: chrony time discipline](#v889-chrony-time-discipline). The SRT and NDI
timestamping analysis below was done on v790 and has not been re-checked on V889.

---

## SoC and image sensor

- **SoC:** Ambarella **CV22S98** (CV22S family). Ambarella SDK 3.0.11, Linux
  kernel 5.4.215 aarch64, GCC 10.2.1, BusyBox v1.34.1.
- **Image sensor:** Sony **IMX334** — 1/1.8", ~8.3 MP back-illuminated CMOS,
  native 4K (3840×2160). Frame rate tops out at **60 fps**; it does **not** do
  1080p120. (The 1080p120-class sibling in the AIDA line uses a different sensor.)
- **Shared platform:** the firmware is a multi-sensor build. Drivers for
  `imx334`, `imx678`, `imx415`, `imx307`, `imx327`, `imx290`, and `imx585` all
  ship in the image; this unit selects IMX334 at boot. The sensor is brought up
  by `imx334_33x_aida_run.sh` (4K linear mode, `cv22_vin0_4k_linear_aida`).

The sensor is clocked by a **local board crystal**. Nothing disciplines that
crystal to UTC, so frame cadence has a residual drift of roughly tens of ppm
regardless of how good the system clock is. This is the hard floor on
frame-to-frame timing accuracy and is independent of everything below.

---

## File and boot structure

**Firmware container.** The upgrade image is a single ~84.9 MB file. Offset `0`
holds a 32-bit little-endian one's-complement (end-around-carry) checksum over
the whole file that must fold to `1`. The payload is a **UBIFS** root filesystem;
nodes carry magic `31 18 10 06`, a per-node CRC, and LZO-compressed data.

**Boot chain.**

```
BusyBox init → /etc/inittab → rcS → S99autorun
      S99autorun:  cp /appfs/opt/ipnc  /opt  -r       # RAM copy, rebuilt every boot
      → run.sh (imx334_33x_aida_run.sh)               # sensor + pipeline bring-up
          → launches system_server, srt_server, ndi-daemon, … as daemons
```

Two consequences worth remembering:

- **`/opt/ipnc` is a writable RAM copy**, recreated from `/appfs` on every boot —
  including the web root `/opt/ipnc/www`. Anything written there at runtime
  (e.g. a page edit) is volatile and reverts on a real firmware update.
- **Persistent configuration lives in `/opt/params/system.ini`**, on a separate
  partition that is *not* part of the upgrade image. Sections include
  `[NTP Config]` (`server address`, `port`, `update interval`, `enable`) and
  `[SRT]` (`listen key`, the SRT passphrase). The Web UI edits this file. On
  V889, chrony also keeps its learned clock frequency here, in
  `/opt/params/chrony.drift`, so it survives reboots.

**Web UI.** Served by **lighttpd** from `/opt/ipnc/www`; the only dynamic path is
a FastCGI endpoint (`web.fcgi`). The displayed "App Version" (e.g.
`V790_2026-08-20`) is assembled at runtime by `system_server` and handed to the
web layer — it is not a static string in the image.

**Daemon map** (the user-visible outputs):

| Process          | Role                                             |
|------------------|--------------------------------------------------|
| `system_server`  | Orchestrator; builds config, spawns workers      |
| `srt_server`     | SRT sender — **builds its own MPEG-TS mux**      |
| `ndi-daemon`, `ndi` | NDI output                                    |
| `rtspServer`     | RTSP                                             |
| `webrtcServer`, `websocketserver` | WebRTC / web preview            |
| `onvifserver`    | ONVIF discovery/control                          |
| `smpte2022_server`, `multicast_ts` | New in V889; SMPTE 2022 and multicast MPEG-TS output, going by their names |

---

## Clocks on the device

Three distinct clocks are in play; keeping them separate is the key to the rest
of this document.

| Clock | Source | Role |
|---|---|---|
| **DSP / sensor frame clock** | board crystal (hardware) | sets *when* each frame is produced; never steps |
| **System / wall clock** (`CLOCK_REALTIME`) | software, settable; set by NTP | sampled per frame at frame-ready → the UTC timestamp on SRT and NDI frames |
| **Monotonic** (`CLOCK_MONOTONIC`) | board crystal, free-running | used only by the SRT transport library (packet delivery / TSBPD); **not** frame time |

There is **no battery-backed RTC**. At cold boot the system clock starts at a
built-in default — typically months away from true UTC — until something sets it.

---

## How SRT encodes time

`srt_server` reads encoded frames from the Ambarella encoder device (`/dev/iav`)
with a **blocking** `ioctl` — the call sleeps until the DSP has a finished frame
and returns on frame-ready — and runs **its own MPEG-TS muxer**. Each output frame
carries a standard 33-bit, 90 kHz MPEG-TS **PTS/PCR**, and that PTS is an
**absolute UTC timestamp**.

**The PTS is taken from the wall clock, per frame.** This is confirmed in the
binary: of the eight `gettimeofday` call sites in `srt_server`, six are logging;
the only two on the data path are the timebase helpers. On the per-frame feed path
(the function that hands each frame to the mux writer) the code calls, in order:

1. a **base check** — compares the wall clock against the running base, and
2. a **base (re)capture** — `gettimeofday()` → stores `{sec, usec}` as the base,

immediately before writing the frame. So each frame's timestamp is pinned to a
fresh wall-clock reading, and the 90 kHz PTS is just that value scaled:

```
PTS_utc = wall_clock_at_frame            # µs, sampled per frame via gettimeofday()
PTS_90k = PTS_utc * 9 / 100              # µs → 90 kHz ticks, 33-bit
```

Because the read **blocks until the DSP signals a frame** and the wall-clock sample
is taken right after, on the same path, the sample is tightly correlated to the
frame — **sub-millisecond**. The frame *spacing* comes from the DSP crystal (when
frames are produced); the wall clock supplies absolute time at each of those
instants.

**The monotonic clock is not used for frame time.** `CLOCK_MONOTONIC` is read in
~120 places, but every one is inside the SRT transport library (packet delivery /
TSBPD) — never on the mux's frame-timestamp path.

**Step guard (the `TIME BASE` machinery).** Alongside the per-frame capture, the
mux keeps a coarse check: it predicts "now" as `base + elapsed` and compares it to
a fresh `gettimeofday()` at ~one-second granularity, logging `TIME BASE` /
`NEW TIME BASE` (throttled to ~30 s) when it trips. This is a backstop for a
*gross* re-set (e.g. the giant cold-boot correction), not the per-frame path — a
few-millisecond move never reaches its one-second threshold, yet still appears in
the PTS because the per-frame capture already followed it.

**Receiver side (crewtimer-recorder, `SrtReader`).** The recorder treats the PTS
as absolute UTC: it unwraps the 33-bit value near its own wall-clock second and
reads a UTC time straight out (`approxUtcFromDts_lockedToRef`). It anchors **once
per segment**, measuring a fixed offset
`encodingDelay = receiver_utc − camera_utc` (the end-to-end latency plus any
residual camera↔PC clock offset), then maps each frame's PTS onto its own timeline:

```
frame_time = segment_start_wallclock
           + (pts − start_pts) * time_base
           − encodingDelay
```

SRT frame times are **smooth** because the camera's per-frame samples are taken at
the blocking frame-ready point (low jitter) and land on the 90 kHz grid (~11.1 µs).
A large backward PTS jump trips the recorder's discontinuity guard and forces a
fresh segment anchor.

---

## How NDI encodes time

The NDI path is much simpler — and noisier. `ndi-daemon` / `ndi` take a **single
`gettimeofday()` sample per frame, at the moment the frame is handed to the NDI
send library**, and write it as NDI's 100 ns UTC timestamp. There is no monotonic
cadence and no base/prediction machinery.

That sample is taken *after* a variable capture → encode → queue delay, so the
scheduling jitter of that path lands directly in the timestamp. In practice NDI
frame times wobble **±1–3 ms** frame-to-frame. The recorder (`NdiReader`) uses the
NDI timestamp verbatim and includes a `ClockStepDetector` that distinguishes a PC
clock step from a camera clock step by watching `wall − monotonic`.

Both outputs stamp frames from the **same wall clock, per frame** — the difference
is *where in the pipeline* the sample is taken:

- **SRT** samples at the blocking frame-ready read, on the mux feed path → tightly
  correlated to the frame, **sub-millisecond**, 90 kHz-quantized.
- **NDI** samples later, after a variable encode/queue delay, so that scheduling
  jitter lands in the timestamp → **±1–3 ms**.

So the jitter difference is the sampling point, not the clock source.

*(Additional: with a slewing time daemon (ntpd or chrony), the wall clock both outputs read stays monotonic
and on-time, so NDI's average accuracy is good; the per-frame sampling jitter is
inherent to NDI's late sampling point and is not something clock discipline
removes.)*

---

## Impact of simple `ntpclient` stepping on streaming

The **stock v790** time setup is the problem case. `system_server` generates an
`ntpTimeTask` that repeatedly runs `ntpclient -s`, which **hard-sets**
(step-adjusts) `CLOCK_REALTIME` on every interval. With no RTC, the first such
step at cold boot is huge (the clock can start ~3 months off), and subsequent
steps jump the clock whenever it has drifted.

Each step is a **discontinuity in the wall clock**, and both outputs read the wall
clock:

- **SRT.** Because the PTS is sampled from the wall clock per frame, a step appears
  **directly** in the PTS — a jump equal to the step size, at the `ntpclient`
  interval (in practice ~3–4 ms every 30 min, consistent with the crystal's ~2 ppm
  drift between corrections). A large or **backward** step breaks PTS monotonicity
  and forces the recorder to start a new segment; a backward jump is the worst case
  for timing, because frame N can appear to occur *before* frame N−1.
- **NDI.** Every frame's timestamp jumps with the clock. A backward step yields
  **duplicate or out-of-order** NDI timestamps and trips the recorder's
  clock-step / lost-frame heuristics.

Because the stepping is periodic and includes the giant initial correction, the
stream carries a built-in cadence of discontinuities. For race timing this is
unusable: the very corrections meant to keep the clock accurate are what inject
the backward jumps.

---

## Why `ntpd` works well for SRT (and adequately for NDI)

This is CrewTimer's interim patch for v790 (`scripts/aida-firmware` on the
`aida-firmware` branch). V889 does the same job with chrony; see the next section.

Switching time discipline from stepping `ntpclient` to BusyBox **`ntpd`** removes
the discontinuities:

- `ntpd -nq` once at startup performs a single fast correction (before streaming
  is relied upon), bringing the cold-boot clock close to UTC.
- `ntpd -p` then runs as a resident daemon that **slews** — nudging the clock
  rate so it converges without ever stepping backward.

**SRT — works nicely.** The per-frame PTS is a wall-clock sample, and a slewed
clock moves smoothly and continuously, so consecutive samples advance by only the
tiny slew rate — the PTS stays accurate (absolute UTC) and jump-free. No step guard
fires, and the recorder's one-time segment anchor and `encodingDelay` stay valid
for the whole segment. This is the best-available timing source on the device.

**NDI — works adequately.** Slewing keeps the wall clock monotonic and on-time, so
NDI timestamps no longer step or go out of order, and their **average** accuracy is
good. What slewing cannot fix is NDI's **per-frame software sampling jitter**
(±1–3 ms) — that is a property of where and how NDI reads the clock, not of the
clock's discipline. So NDI is usable and correct on average, but inherently
noisier than SRT.

**Limit of BusyBox `ntpd`.** Once the offset is small, BusyBox `ntpd` lengthens
its poll interval toward 1024–4096 s and steers very gently, so on a crystal a few
ppm off the clock can wander a few milliseconds over hours. The v790 patch works
around this by restarting `ntpd` at each `update interval`, which keeps the learned
frequency and resets the poll to 32 s. It also relearns the frequency after every
reboot, which took about 9 hours on the test camera.

---

## V889: chrony time discipline

V889 adds `/opt/ipnc/chronyd`, `chronyc` and `chrony.sh`. `system_server` now runs
`/opt/ipnc/chrony.sh '<server>' <port> <interval_s>` (logging to
`/tmp/ntpTimeTask.log`) in place of the `ntpclient` loop. If `chronyd` is missing
it falls back to an `ntpclient` task. What `chrony.sh` does depends on the Web UI's
NTP **update interval**:

- **30 min or more (1800 s and up): resident `chronyd`, which slews.**
  - Fixed 64 s poll (`minpoll` = `maxpoll` = 6), so it doesn't back off the way
    BusyBox `ntpd` does.
  - `makestep 0.0 1`: steps only on the first update after boot, which covers the
    cold-boot offset.
  - `maxslewrate 500` (ppm).
  - Learned frequency saved to `/opt/params/chrony.drift`, so it isn't relearned
    after each reboot.
  - At each interval it runs `chronyc makestep 0.1 1` plus a burst, so it steps
    only if the clock is more than 100 ms off.
- **Under 30 min (the new 1, 5, 10 and 20 min options): one-shot `chronyd -q` at
  every interval.** Each run **steps** the clock with no slewing, so these settings
  bring back the stepping problem described above.

**For CrewTimer, set the NTP update interval to 30 min or more on V889.**

**Measured.** A 2-hour run on 2026-12-01 (10:48–12:53) compared recorded SRT frame
times against a GPS PPS LED calibrator (`scripts/pps-led-offset.py`). The camera
was on V889 with a local NTP server, warming from 13 °C to 33 °C, and the recorder
applied the −9.9 ms correction:

| median | mean | min | max | frame jitter |
|---|---|---|---|---|
| +0.265 ms | +0.266 ms | −0.020 ms | +0.545 ms | 0.023 ms |

The error stayed within a 0.6 ms band for the whole run, with no steps or drift
as the temperature rose 20 °C. It follows a sawtooth about 0.5 ms peak to peak:
a slow fall, then a quick rise, every few minutes. For comparison, the v790
`ntpd` patch needed periodic restarts and about 9 hours of learning to hold
±0.4 ms.

The v790 patch builder does not apply to V889.

Other V889 changes: NDI SDK 6.3.2 → 6.4.0, a slimmed and hardened avahi/dbus,
`tcpdump`, new sensor drivers, a time zone list with half-hour offsets, and a
rebuilt kernel. `imx334_33x_aida_run.sh` is unchanged.

---

## Summary

| Time discipline | SRT | NDI |
|---|---|---|
| `ntpclient -s` (stock v790; stepping) | periodic PTS jumps; backward steps break monotonicity | per-frame jumps; duplicate/out-of-order stamps |
| `ntpd` (CrewTimer v790 patch; step once, then slew) | smooth, monotonic, absolute UTC | monotonic & on-time on average; ±1–3 ms jitter remains |
| `chronyd` (V889, interval ≥ 30 min; step once, then slew) | smooth, monotonic, absolute UTC; measured within 0.6 ms over 2 h (SRT) | as for `ntpd` |
| `chronyd -q` (V889, interval < 30 min; steps each interval) | as for `ntpclient -s` | as for `ntpclient -s` |

---

## Residual limits (both outputs)

- **Crystal drift.** Frames are produced on the board crystal (~tens of ppm), so
  between clock corrections the interval between successive per-frame wall-clock
  samples drifts slightly from true elapsed UTC. Over a multi-minute capture this
  is small but real; you cannot assume `frame_N = anchor + N/fps` exactly.
- **Quantization.** SRT PTS is on the 90 kHz grid (~11.1 µs). NDI is 100 ns
  nominal but dominated by the ±1–3 ms sampling jitter.
- **One anchor per segment (receiver).** The recorder fixes `encodingDelay` at
  segment start; a large mid-segment clock event forces a new segment rather than
  a continuous correction.
- **Fixed camera correction (receiver).** For this camera the recorder adds
  `timestampCorrectionMs` (in `src/renderer/visca/CameraFeatures.ts`) to every
  frame time: −9.52 ms on SRT and −8.15 ms on NDI (with the timecode), from GPS PPS
  LED runs (2026-12-10). It was −9.9 ms on both before. It applies only when the
  camera answers the VISCA model query at recording start.
- **NDI frame times from the timecode (receiver).** NDI gives each frame a
  `timestamp`, when the camera handed it to NDI, and a `timecode`, which on this
  camera is its capture time (equal to the H.264 PTS) on the same UTC clock. A
  4-minute capture with the vendor's NDI test tool (V889, 2026-12-10) found:

  | field | interval std dev | interval min–max |
  |---|---|---|
  | timecode / PTS | 0.0009 ms | 16.650–16.669 ms |
  | timestamp | 1.07 ms | 9.6–23.5 ms |

  The timestamp ran 20.4 ms after the timecode on average (never under 20.0 ms,
  up to 27.3 ms), with no drift between them. Recorded with the timestamp and the
  −9.9 ms correction, the 2026-12-01 NDI PPS run was +18.05 ms off, against
  +0.27 ms on SRT. For this camera the recorder now takes NDI frame times from the
  timecode (`useTimecode` in `CameraFeatures.ts`), falling back to the timestamp
  when the timecode is missing or more than 1 s from it. NDI then needs its own
  correction, −8.15 ms, against −9.52 ms on SRT.
