// Run in a fresh WASIX guest without a volume mounted at /edge-private.
// wasmer run --stack-size 8388608 --env EDGE_WASIX_PRIVATE_FS=1 \
//   --volume "$PWD/quickjs-wasm:/tests" quickjs-wasm -- /tests/test-private-fs.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const root = '/edge-private';
const dir = `${root}/state`;
const file = `${dir}/original`;
const renamed = `${dir}/renamed`;
const mode = (stat) => stat.mode & 0o7777;
const denied = (err) => err.code === 'EACCES' || err.code === 'EPERM';

async function checkWorker() {
  const path = workerData.path;
  assert.equal(mode(await fsp.stat(path)), 0o400);
  assert.equal(fs.readFileSync(path, 'utf8'), 'original');
  await assert.rejects(fsp.open(path, 'r+'), denied);
  await fsp.chmod(path, 0o600);
  await fsp.writeFile(path, 'worker');
  parentPort.postMessage('updated');
}

async function checkMain() {
  assert.equal(process.platform, 'wasi');
  assert.equal(process.env.EDGE_WASIX_PRIVATE_FS, '1');
  const rootStat = fs.lstatSync(root);
  assert.ok(rootStat.isDirectory());
  assert.equal(mode(rootStat), 0o700);

  fs.mkdirSync(dir, { mode: 0o700 });
  assert.equal(mode(fs.statSync(dir)), 0o700);
  await fsp.writeFile(file, 'original', { mode: 0o600, flag: 'wx' });
  assert.equal(mode(await fsp.stat(file)), 0o600);

  // Read and search are allowed with 0500, creating a child is not.
  fs.chmodSync(dir, 0o500);
  assert.equal(mode(await fsp.lstat(dir)), 0o500);
  assert.equal(await fsp.readFile(file, 'utf8'), 'original');
  assert.throws(() => fs.openSync(`${dir}/new`, 'wx'), denied);
  await assert.rejects(fsp.rename(file, renamed), denied);
  await fsp.chmod(dir, 0o700);
  assert.equal(mode(fs.statSync(dir)), 0o700);
  assert.equal(fs.existsSync(`${dir}/new`), false);

  // Dropping search permission prevents traversal even for a readable child.
  await fsp.chmod(dir, 0o400);
  assert.throws(() => fs.statSync(file), denied);
  await assert.rejects(fsp.readFile(file), denied);
  fs.chmodSync(dir, 0o700);

  const fd = fs.openSync(file, 'r+');
  try {
    assert.equal(mode(fs.fstatSync(fd)), 0o600);
    fs.fchmodSync(fd, 0o755);
    assert.equal(mode(fs.statSync(file)), 0o755);
    fs.fchmodSync(fd, 0o055);
    assert.throws(() => fs.openSync(file, 'r'), denied);
    fs.fchmodSync(fd, 0o200);
    assert.equal(mode(fs.fstatSync(fd)), 0o200);
    assert.equal(mode(await fsp.stat(file)), 0o200);
    assert.throws(() => fs.openSync(file, 'r'), denied);
    fs.fchmodSync(fd, 0o400);
    assert.equal(mode(fs.fstatSync(fd)), 0o400);
  } finally {
    fs.closeSync(fd);
  }
  await assert.rejects(fsp.writeFile(file, 'must not truncate'), denied);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  await fsp.rename(file, renamed);
  assert.throws(() => fs.statSync(file), { code: 'ENOENT' });
  assert.equal(mode(fs.statSync(renamed)), 0o400);
  assert.throws(() => fs.openSync(renamed, 'w'), denied);
  assert.throws(() => fs.openSync(renamed, 'wx'), { code: 'EEXIST' });

  const link = `${dir}/link`;
  assert.throws(() => fs.linkSync(renamed, link), { code: 'ENOTSUP' });
  await assert.rejects(fsp.symlink('/tmp', link),
                       (err) => err.code === 'ENOTSUP' || denied(err));
  assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' });
  assert.equal(fs.statSync(renamed).nlink, 1);

  // The worker must see the parent's restrictions, and the parent must see
  // mode changes made by the worker as well as the actual file contents.
  const worker = new Worker(new URL(import.meta.url), { workerData: { path: renamed } });
  const update = await new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', resolve);
    worker.once('exit', (code) => reject(new Error(`Worker exited before reply (${code})`)));
  });
  assert.equal(update, 'updated');
  assert.equal(mode(fs.statSync(renamed)), 0o600);
  assert.equal(fs.readFileSync(renamed, 'utf8'), 'worker');
  fs.writeFileSync(renamed, 'parent');
  assert.equal(await fsp.readFile(renamed, 'utf8'), 'parent');

  // Publishing a new config must replace the destination while readers of
  // the old descriptor retain their original file and permissions.
  fs.writeFileSync(file, 'new config', { mode: 0o400 });
  const published = fs.statSync(file, { bigint: true });
  const previous = fs.openSync(renamed, 'r');
  try {
    await fsp.rename(file, renamed);
    assert.equal(fs.readFileSync(renamed, 'utf8'), 'new config');
    assert.equal(fs.readFileSync(previous, 'utf8'), 'parent');
    assert.equal(fs.lstatSync(renamed, { bigint: true }).ino, published.ino);
    assert.notEqual(fs.fstatSync(previous, { bigint: true }).ino, published.ino);
    assert.equal(mode(fs.statSync(renamed)), 0o400);
    fs.writeFileSync(file, 'reuse', { flag: 'wx' });
    assert.notEqual(fs.statSync(file, { bigint: true }).ino, published.ino);
    fs.unlinkSync(file);
  } finally {
    fs.closeSync(previous);
  }

  // WASIX can reuse an inode after rmSync. The old handle must not acquire
  // authority over a replacement at the same name.
  const old = fs.openSync(renamed, 'r');
  try {
    fs.rmSync(renamed);
    fs.writeFileSync(renamed, 'replacement', { flag: 'wx', mode: 0o600 });
    fs.fchmodSync(old, 0o400);
    assert.equal(mode(fs.statSync(renamed)), 0o600);
  } finally {
    fs.closeSync(old);
  }

  const outside = `/tmp/edge-private-test-${process.pid}`;
  fs.writeFileSync(outside, 'ordinary', { flag: 'wx' });
  try {
    assert.throws(() => fs.chmodSync(outside, 0o600), { code: 'ENOTSUP' });
    await assert.rejects(fsp.chmod(outside, 0o600), { code: 'ENOTSUP' });
  } finally {
    fs.unlinkSync(outside);
  }
  fs.unlinkSync(renamed);
  fs.rmdirSync(dir);
  console.log('PASS WASIX private filesystem permissions and workers');
}

if (isMainThread) await checkMain();
else await checkWorker();
