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
  const signal = AbortSignal.timeout(30000);
  assert.deepEqual(await once(worker, 'message', { signal }), ['ready']);
  assert.throws(() => worker.cpuUsage({ user: -1, system: 0 }), { code: 'ERR_OUT_OF_RANGE' });
  // Interleave worker replies and samples as the gateway does while
  // initializing its databases. A single sample can miss handle reuse.
  for (let i = 0; i < 100; i++) {
    const reply = once(worker, 'message', { signal });
    worker.postMessage(i);
    // Unlike per-thread CPU usage, this must actually run on the worker
    // while a reply is in flight. Running it on the parent corrupts scopes.
    const heap = worker.getHeapStatistics();
    const sample = worker.cpuUsage();
    if (process.platform === 'wasi') {
      await assert.rejects(sample, { code: 'ERR_OPERATION_FAILED' });
    } else {
      const { user, system } = await sample;
      assert.ok(Number.isFinite(user) && user >= 0);
      assert.ok(Number.isFinite(system) && system >= 0);
    }
    const [stats, message] = await Promise.all([heap, reply]);
    assert.ok(Number.isFinite(stats.used_heap_size) && stats.used_heap_size > 0);
    assert.deepEqual(message, [i]);
  }
  const reply = once(worker, 'message', { signal });
  worker.postMessage('still running');
  assert.deepEqual(await reply, ['still running']);
} finally {
  await worker.terminate();
}
await assert.rejects(worker.cpuUsage(), { code: 'ERR_WORKER_NOT_RUNNING' });
console.log('PASS worker CPU and heap sampling during message delivery');
