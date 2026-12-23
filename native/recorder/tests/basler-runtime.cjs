const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const addonName = 'crewtimer_video_recorder.node';
const adapterName = 'crewtimer_basler.dll';
const [folder, mode] = process.argv.slice(2);

async function check() {
  const addon = require(path.join(folder, addonName));
  try {
    const call = (op) => addon.nativeVideoRecorder({ op, props: {} });
    const expected = {
      installed: 'ok',
      adapter: 'incompatible',
      runtime: 'no-runtime',
    }[mode];
    const network = call('get-camera-list');
    assert.equal(network.baslerStatus, expected);
    assert.ok(!network.cameras.some((c) => c.basler));
    for (let i = 0; i < 100; ++i) {
      const result = addon.nativeVideoRecorder({
        op: 'get-camera-list',
        scanBasler: true,
      });
      assert.equal(result.baslerStatus, expected);
      assert.equal(result.status, 'OK');
      if (result.initialScanComplete) {
        assert.equal(
          result.cameras.some((c) => c.basler),
          mode === 'installed',
        );
        if (mode === 'installed') assert.equal(result.baslerError, undefined);
        else
          assert.match(
            result.baslerError,
            mode === 'adapter' ? /adapter missing/ : /pylon runtime/,
          );
        assert.equal(call('recording-status').status, 'OK');
        assert.ok(!call('get-camera-list').cameras.some((c) => c.basler));
        console.log('PASS', mode, result.baslerError || 'emulator discovered');
        return;
      }
      await sleep(150);
    }
    assert.fail('Discovery timed out');
  } finally {
    addon.shutdownRecorder();
  }
}

if (folder) {
  check().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
} else {
  assert.equal(process.platform, 'win32');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewtimer-runtime-'));
  const empty = path.join(temp, 'empty');
  try {
    fs.mkdirSync(empty);
    for (const scenario of ['adapter', 'runtime', 'installed']) {
      const dir = path.join(temp, scenario);
      fs.mkdirSync(dir);
      for (const name of scenario === 'adapter'
        ? [addonName]
        : [addonName, adapterName]) {
        fs.copyFileSync(
          path.join(__dirname, '../build/Release', name),
          path.join(dir, name),
        );
      }
      const env = {
        ...process.env,
        PYLON_CAMEMU: '1',
        CREWTIMER_BASLER_EMULATOR: '1',
      };
      for (const key of Object.keys(env))
        if (key.toLowerCase() === 'path') delete env[key];
      env.PATH = [
        path.join(__dirname, '../lib'),
        path.join(env.SystemRoot, 'System32'),
        env.SystemRoot,
      ].join(';');
      if (scenario === 'runtime') env.CREWTIMER_PYLON_RUNTIME = empty;
      execFileSync(process.execPath, [__filename, dir, scenario], {
        cwd: dir,
        env,
        stdio: 'inherit',
        timeout: 30000,
      });
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
