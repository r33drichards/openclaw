// OpenClaw samples live workers during gateway startup. WASIX currently
// lacks per-thread CPU accounting, which must reject rather than abort.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

const worker = new Worker(`
  const { parentPort } = require('node:worker_threads');
  parentPort.on('message', value => parentPort.postMessage(value));
  parentPort.postMessage('ready');
`, { eval: true });

try {
  const signal = AbortSignal.timeout(15000);
  assert.deepEqual(await once(worker, 'message', { signal }), ['ready']);
  for (let i = 0; i < 2; i++) {
    try {
      const { user, system } = await worker.cpuUsage();
      assert.ok(Number.isFinite(user) && user >= 0);
      assert.ok(Number.isFinite(system) && system >= 0);
    } catch (error) {
      assert.equal(process.platform, 'wasi');
      assert.equal(error.code, 'ERR_WORKER_OPERATION_FAILED');
    }
  }
  const reply = once(worker, 'message', { signal });
  worker.postMessage('still running');
  assert.deepEqual(await reply, ['still running']);
  console.log('PASS worker CPU sampling and subsequent messages');
} finally {
  await worker.terminate();
}
