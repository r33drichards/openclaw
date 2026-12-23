import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  webcrypto,
  X509Certificate,
} from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { rootCertificates } from 'node:tls';
import { types } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';

assert.equal(process.version, 'v24.24.0');
assert.equal(process.versions.node, '24.24.0');

const events = channel('edgejs-test');
let observed;
const subscriber = (value) => { observed = value; };
events.subscribe(subscriber);
events.publish(7);
assert.equal(observed, 7);
assert.ok(events.unsubscribe(subscriber));
const storage = new AsyncLocalStorage();
storage.run(42, () => assert.equal(storage.getStore(), 42));
assert.equal(storage.getStore(), undefined);

const message = randomBytes(32);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
assert.ok(types.isKeyObject(privateKey));
assert.equal(types.isKeyObject({}), false);
assert.equal(types.isCryptoKey({}), false);
const signature = sign(null, message, privateKey);
const imported = createPublicKey(publicKey.export({ type: 'spki', format: 'pem' }));
assert.equal(verify(null, message, imported, signature), true);
assert.equal(verify(null, Buffer.concat([message, message]), imported, signature), false);
assert.deepEqual(Buffer.from(await webcrypto.subtle.digest('SHA-256', message)),
                 createHash('sha256').update(message).digest());
const root = new X509Certificate(rootCertificates[0]);
assert.ok(root.subject.length > 0);
assert.equal(root.ca, true);
assert.equal(root.publicKey.type, 'public');

// Exercise checkpoint compression across multiple zlib output buffers.
const checkpoint = Buffer.alloc(4 * 1024 * 1024);
randomBytes(88 * 1024).copy(checkpoint);
const compressed = gzipSync(checkpoint, { level: 1 });
const key = randomBytes(32);
const iv = randomBytes(12);
const cipher = createCipheriv('aes-256-gcm', key, iv);
cipher.setAAD(message);
const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
const decipher = createDecipheriv('aes-256-gcm', key, iv);
decipher.setAAD(message);
decipher.setAuthTag(cipher.getAuthTag());
const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
assert.ok(gunzipSync(decrypted, { maxOutputLength: checkpoint.length }).equals(checkpoint));
assert.throws(() => gunzipSync(decrypted, { maxOutputLength: 4096 }),
              { code: 'ERR_BUFFER_TOO_LARGE' });

console.log('PASS Node 24.24 diagnostics, async context, Ed25519, WebCrypto, X.509 and compressed checkpoints');
