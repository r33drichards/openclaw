import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { nativePortIsOpen } from "./worker-native-port.mjs";
import {
  cancelWorkerNativeSections,
  createWorkerNativeSectionState,
  createWorkerTaskControl,
  observeWorkerTaskCancellation,
  waitForWorkerNativeSections,
} from "./worker-task-native-sections.mjs";

const { port1, port2 } = new MessageChannel();
try {
  port1.unref();
  assert.ok(nativePortIsOpen(port1));
  assert.equal(port1.hasRef(), false);
  port1.ref();
  assert.ok(nativePortIsOpen(port1));
  assert.equal(port1.hasRef(), true);
  port1.postMessage("live");
  assert.equal(receiveMessageOnPort(port2)?.message, "live");
  port1.close();
  assert.equal(nativePortIsOpen(port1), false);
} finally {
  port1.close();
  port2.close();
}

const state = createWorkerNativeSectionState();
const cancellation = Promise.withResolvers();
const stop = observeWorkerTaskCancellation(state, () => true, cancellation.resolve);
const release = Promise.withResolvers();
const task = createWorkerTaskControl(state, () => true);
const pending = task.runNativeSection(() => release.promise);
let drained = false;
const drain = waitForWorkerNativeSections(state).then(() => {
  drained = true;
});
cancelWorkerNativeSections(state);
await cancellation.promise;
await delay(10);
assert.equal(drained, false);
release.resolve();
await assert.rejects(pending, /cancelled/);
await drain;
assert.ok(drained);
await stop();
const stopEarly = observeWorkerTaskCancellation(
  createWorkerNativeSectionState(),
  () => true,
  () => assert.fail("Unexpected cancellation"),
);
await stopEarly();
console.log("Message port, cancellation and worker drain checks passed.");
