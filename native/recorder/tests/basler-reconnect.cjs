// Test recovery on the pylon emulator only. No physical camera is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
process.env.PYLON_CAMEMU = '1';
process.env.CREWTIMER_BASLER_EMULATOR = '1';
process.env.CREWTIMER_TEST_OUTAGE = '1';
const addon = require('../build/Release/crewtimer_video_recorder.node');
const call = (op, props = {}) => addon.nativeVideoRecorder({ op, props });
const status = () => call('recording-status');
async function until(check) {
  for (let n = 0; n < 120; n++) {
    const value = check();
    if (value) return value;
    await sleep(100);
  }
  throw Error('Timeout waiting for ' + check);
}

async function run() {
  const camera = await until(() =>
    addon
      .nativeVideoRecorder({ op: 'get-camera-list', scanBasler: true })
      .cameras?.find((c) => c.basler),
  );
  for (const cancel of [false, true]) {
    const folder = fs.mkdtempSync(
      path.resolve(__dirname, '../build/reconnect-'),
    );
    const reply = call('start-recording', {
      networkCamera: camera.name,
      protocol: 'BASLER',
      rotation: 0,
      basler: {
        width: 640,
        height: 480,
        autoExposure: false,
        exposureUs: 200,
        gain: 0,
      },
      recordingFolder: folder,
      recordingDuration: 60,
      recordingPrefix: 'test_',
      cropArea: { x: 0, y: 0, width: 1, height: 1 },
      guide: { pt1: 0, pt2: 0 },
      recordingQuality: 80,
      overlapRecording: true,
    });
    assert.equal(reply.status, 'OK', JSON.stringify(reply));
    try {
      const before = status().captureSamples.filter(
        (s) => s.disconnects,
      ).length;
      await until(() => status().reconnecting);
      assert.equal(status().readerRunning, false);
      if (!cancel) {
        await until(() => status().readerRunning && !status().reconnecting);
        await sleep(1600);
        assert.equal(status().recording, true);
        assert.equal(
          status().captureSamples.filter((s) => s.disconnects).length,
          before + 1,
        );
      }
    } finally {
      call('stop-recording');
    }
    assert.equal(status().recording, false);
    if (cancel) {
      await sleep(2400);
      assert.equal(status().readerRunning, false);
      assert.equal(status().reconnecting, false);
    }
    const files = fs
      .readdirSync(folder)
      .filter((f) => f.endsWith('.json'))
      .sort();
    assert.equal(files.length, cancel ? 1 : 2, JSON.stringify(files));
    const segments = files.map(
      (f) => JSON.parse(fs.readFileSync(path.join(folder, f))).file,
    );
    assert.ok(segments.every((s) => s.numFrames > 0));
    if (!cancel)
      assert.ok(Number(segments[1].startTs) > Number(segments[0].stopTs));
    console.log(
      'PASS',
      cancel ? 'stop during outage' : 'automatic resume',
      folder,
    );
  }
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => addon.shutdownRecorder());
