// Run with the recorder's DLLs on PATH. Defaults to the pylon emulator.
// Pass a serial explicitly to test a physical Basler. Output goes to a new folder.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const serial = process.argv[2];
if (!serial) {
  process.env.PYLON_CAMEMU = '1';
  process.env.CREWTIMER_BASLER_EMULATOR = '1';
} else {
  delete process.env.CREWTIMER_BASLER_EMULATOR;
}
const addon =
  process.env.TEST_INSTALLED_RECORDER === '1'
    ? require('../../../release/app/node_modules/crewtimer_video_recorder')
    : require('../build/Release/crewtimer_video_recorder.node');
const call = (op, props = {}) => addon.nativeVideoRecorder({ op, props });
const folder = fs.mkdtempSync(path.resolve(__dirname, '../build/strip-'));
async function run() {
  let camera;
  for (let i = 0; i < 25 && !camera; i++) {
    camera = addon
      .nativeVideoRecorder({ op: 'get-camera-list', scanBasler: true })
      .cameras.find((c) => c.basler && (!serial || c.address === serial));
    if (!camera) await wait(400);
  }
  assert.ok(camera, 'Camera not found');
  const [width, height] = serial
    ? (process.env.STRIP_TEST_SIZE || '1216x20').split('x').map(Number)
    : [640, 20];
  assert.ok(Number.isInteger(width) && Number.isInteger(height));
  console.log('Output', folder);
  const settings = {
    networkCamera: camera.name,
    protocol: 'BASLER',
    rotation: 90,
    basler: {
      width,
      height,
      mono: process.env.STRIP_TEST_MONO === '1',
      maxFps: !!serial,
      autoExposure: false,
      exposureUs: 200,
      gain: 0,
      enablePTP: false,
    },
    recordingFolder: folder,
    recordingDuration: 60,
    recordingPrefix: 'strip_',
    cropArea: { x: 0, y: 0, width: 1, height: 1 },
    guide: { pt1: 0, pt2: 0 },
    recordingQuality: 80,
    overlapRecording: true,
    // Force a visible difference between preview and recording in the emulator.
    timestampCorrection100ns: serial ? 0 : -79409,
  };
  assert.equal(call('start-preview', settings).status, 'OK');
  const points = Array.from({ length: 24 }, (_, i) => [
    0.5,
    (i + 1) / 25,
  ]).flat();
  const drain = () =>
    addon.nativeVideoRecorder({ op: 'slate-samples', points });
  drain();
  await wait(1200);
  const preview = drain();
  assert.ok(preview.samples.length);
  const result = call('start-recording', settings);
  const sampled = [];
  let recordingEpoch;
  async function collect(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await wait(200);
      const batch = drain();
      assert.notEqual(batch.epoch, preview.epoch);
      recordingEpoch = batch.epoch;
      if (!batch.samples.length) continue;
      const times = [];
      for (let i = 0; i < batch.samples.length; i += 25)
        times.push(batch.samples[i]);
      assert.ok(times.includes(batch.cameraUs));
      sampled.push(...times);
    }
  }
  assert.equal(result.status, 'OK', JSON.stringify(result));
  try {
    await collect(3300);
    console.log('Before split', JSON.stringify(call('recording-status')));
    console.log(
      'Split',
      JSON.stringify(call('split-video', { tsMilli: Date.now() })),
    );
    await collect(3200);
    console.log('After split', JSON.stringify(call('recording-status')));
  } finally {
    call('stop-recording');
    drain();
    await wait(350);
    const resumed = drain();
    call('stop-preview');
    assert.notEqual(resumed.epoch, recordingEpoch);
    assert.ok(resumed.samples.length);
  }
  const files = fs.readdirSync(folder).filter((name) => name.endsWith('.mp4'));
  assert.ok(files.length >= 2, JSON.stringify(files));
  const encoded = new Set();
  let previous;
  for (const name of files.sort()) {
    const args = [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,nb_read_frames:packet=pts_time,duration_time:format_tags=com.crewtimer.first_utc_us',
      '-count_frames',
      '-of',
      'json',
      path.join(folder, name),
    ];
    const {
      streams: [video],
      format,
      packets,
    } = JSON.parse(execFileSync('ffprobe', args, { maxBuffer: 8000000 }));
    assert.equal(video.width, height);
    assert.equal(video.height, width);
    assert.ok(packets.length > 1);
    assert.equal(Number(video.nb_read_frames), packets.length);
    for (let i = 1; i < packets.length; i++)
      assert.ok(+packets[i].pts_time > +packets[i - 1].pts_time);
    const metadata = JSON.parse(
      fs.readFileSync(
        path.join(folder, name.replace(/\.mp4$/, '.json')),
        'utf8',
      ),
    ).file;
    assert.equal(metadata.numFrames, packets.length);
    const epoch = Number(format.tags['com.crewtimer.first_utc_us']);
    assert.ok(
      Math.abs(epoch - Math.round(Number(metadata.startTs) * 1e6)) <= 1,
    );
    const times = packets.map(
      (p) => epoch + Math.round(Number(p.pts_time) * 1e6),
    );
    if (previous) {
      // Files share packets. Absolute times reconstructed from independently
      // rounded sidecars and microsecond PTS must agree to one MP4 tick.
      const first = previous.findIndex((ts) => Math.abs(ts - times[0]) <= 1);
      assert.ok(first >= 0, 'missing overlap at ' + name);
      const shared = previous.slice(first);
      assert.ok(shared.length > 1 && shared.length <= times.length);
      shared.forEach((ts, i) =>
        assert.ok(Math.abs(ts - times[i]) <= 1, 'overlap UTC mismatch at ' + i),
      );
      console.log('Verified overlap', shared.length);
    }
    times.forEach((t) => encoded.add(t));
    previous = times;
    console.log('Verified', name, video, 'last packet', packets.at(-1));
  }
  assert.ok(sampled.length > encoded.size * 0.8);
  assert.equal(new Set(sampled).size, sampled.length);
  for (const ts of sampled)
    assert.ok(encoded.has(ts), 'Missing slate UTC in MP4: ' + ts);
  console.log('Verified slate UTC', sampled.length, 'of', encoded.size);
}
run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => addon.shutdownRecorder());
