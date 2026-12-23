const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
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

async function waitFor(read) {
  for (let i = 0; i < 100; ++i) {
    const value = read();
    if (value) return value;
    await sleep(150);
  }
  throw Error('Timed out waiting for ' + read);
}

async function run() {
  const camera = await waitFor(() =>
    addon
      .nativeVideoRecorder({ op: 'get-camera-list', scanBasler: true })
      .cameras?.find(
        (item) => item.basler && (!serial || item.address === serial),
      ),
  );
  const [width, height] = serial ? [1216, 900] : [640, 480];
  for (const rotation of [0, 90]) {
    const result = call('start-preview', {
      networkCamera: camera.name,
      protocol: 'BASLER',
      rotation,
    });
    assert.equal(result.status, 'OK', JSON.stringify(result));
    const first = await waitFor(() => {
      const frame = call('grab-frame');
      return frame.data?.length && frame;
    });
    assert.equal(first.width, rotation ? height : width);
    assert.equal(first.height, rotation ? width : height);
    assert.equal(first.data[0], 0xff);
    assert.equal(first.data[1], 0xd8);
    await waitFor(() => call('grab-frame').tsMilli > first.tsMilli);
    assert.ok(result.baslerLimits.width.max >= width);
    assert.ok(result.baslerLimits.height.max >= height);
    console.log(result.baslerLimits);
    const basler = {
      maxFps: true,
      width: 320,
      height: 160,
      autoExposure: false,
      gain: 0,
      exposureUs: 200,
    };
    const resized = call('start-preview', {
      networkCamera: camera.name,
      protocol: 'BASLER',
      rotation,
      basler,
    });
    assert.equal(resized.status, 'OK', JSON.stringify(resized));
    await waitFor(() => {
      const f = call('grab-frame');
      return (
        f.width === (rotation ? 160 : 320) &&
        f.height === (rotation ? 320 : 160)
      );
    });
    assert.equal(call('recording-status').ptpStatus, '');
    const sample = await waitFor(() => {
      const status = call('recording-status');
      assert.equal(status.healthSerial, camera.address);
      return status.captureSamples?.find((s) => s.frames && s.seconds >= 1);
    });
    assert.ok(sample.gapMs > 0 && sample.timeMs > 0 && sample.monoMs > 0);
    assert.equal(sample.disconnects, 0);
    if (!serial) assert.equal(sample.resends, -1);
    console.log('Capture health passed', sample);
    const preview = await waitFor(() => {
      const state = call('recording-status');
      assert.equal(state.recording, false);
      return state.preview?.measuredFps > 0 && state.preview;
    });
    assert.equal(preview.width, rotation ? 160 : 320);
    assert.equal(preview.height, rotation ? 320 : 160);
    assert.ok(preview.fps > 0);
    console.log('Preview rate passed', preview);
    const live = (exposureUs, gain = 0, networkCamera = camera.name) =>
      call('basler-exposure', {
        networkCamera,
        basler: { ...basler, exposureUs, gain },
      });
    const before = call('grab-frame').tsMilli;
    for (const us of [300, 1500, 10000, 200]) {
      const reply = await live(us);
      assert.equal(reply.status, 'OK', JSON.stringify(reply));
    }
    assert.equal((await live(200, 0, 'wrong camera')).status, 'Fail');
    assert.equal((await live(200, 100)).status, 'Fail');
    await waitFor(() => call('grab-frame').tsMilli > before);
    console.log('Live exposure passed', rotation);
    const capped = call('start-preview', {
      networkCamera: camera.name,
      protocol: 'BASLER',
      rotation,
      basler: { ...basler, maxFps: false },
    });
    assert.equal(capped.status, 'OK', JSON.stringify(capped));
    await waitFor(() => call('grab-frame').data?.length);
    call('stop-preview');
    assert.equal(call('recording-status').preview, undefined);
    console.log('Preview passed', camera.name, first.width, first.height);
  }
}

run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => addon.shutdownRecorder());
