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
  assert.throws(() => worker.cpuUsage({ user: -1, system: 0 }), { code: 'ERR_OUT_OF_RANGE' });
  // Interleave worker replies and samples as the gateway does while
  // initializing its databases. A single sample can miss handle reuse.
  for (let i = 0; i < 100; i++) {
    const reply = once(worker, 'message', { signal });
    worker.postMessage(i);
    const sample = worker.cpuUsage();
    if (process.platform === 'wasi') {
      await assert.rejects(sample, { code: 'ERR_OPERATION_FAILED' });
    } else {
      const { user, system } = await sample;
      assert.ok(Number.isFinite(user) && user >= 0);
      assert.ok(Number.isFinite(system) && system >= 0);
    }
    assert.deepEqual(await reply, [i]);
  }
  const reply = once(worker, 'message', { signal });
  worker.postMessage('still running');
  assert.deepEqual(await reply, ['still running']);
  console.log('PASS worker CPU sampling and subsequent messages');
} finally {
  await worker.terminate();
}
await assert.rejects(worker.cpuUsage(), { code: 'ERR_WORKER_NOT_RUNNING' });
