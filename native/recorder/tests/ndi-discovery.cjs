const assert = require('node:assert/strict');
const os = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');

const addon =
  process.env.TEST_INSTALLED_RECORDER === '1'
    ? require('../../../release/app/node_modules/crewtimer_video_recorder')
    : require('../build/Release/crewtimer_video_recorder.node');

// A fresh mDNS scanner is created each time. Its teardown must leave the
// process's other Winsock users (including Node's hostname lookup) intact.
async function run() {
  const host = os.hostname();
  const list = (rescan = false) =>
    addon.nativeVideoRecorder({
      op: 'get-camera-list',
      scanBasler: false,
      rescan,
    });
  for (let i = 0; i < 10; i++) {
    let result = list(true);
    for (let poll = 0; result.rescanInProgress && poll < 100; poll++) {
      await sleep(100);
      result = list();
    }
    assert.equal(result.status, 'OK');
    assert.equal(result.rescanInProgress, false);
    assert.equal(os.hostname(), host);
    console.log(
      'Scan',
      i + 1,
      result.cameras.map((c) => c.address),
    );
  }
}
run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => addon.shutdownRecorder());
