import {describeFile} from './news-publication-authority.mjs';

// The shared manifest reader accepts 60,000 bytes. The older permalink block
// codec can decode 60 KiB; that wider ceiling does not authorize staging here.
export const custodyFileLimit = 60_000;
const unavailable = () => Error('Verified News custody is unavailable');
const cidPattern = /^bafybei[a-z2-7]{52}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const integer = n => Number.isSafeInteger(n) && n >= 0;

export const custodyFixtureSchema = `CREATE TABLE news_exact_custody (
  cid TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL,
  body BLOB NOT NULL CHECK (bytes BETWEEN 1 AND 60000 AND length(body) = bytes)
) STRICT;`;

function identity({cid, digest, bytes} = {}) {
  if (typeof cid !== 'string' || cid.length !== 59 || !cidPattern.test(cid) ||
      typeof digest !== 'string' || digest.length !== 64 || !digestPattern.test(digest) ||
      !integer(bytes) || bytes < 1 || bytes > custodyFileLimit) throw unavailable();
  return {cid, digest, bytes};
}

function same(left, right) {
  return left.cid === right.cid && left.digest === right.digest && left.bytes === right.bytes;
}

async function verified(bytes, expected) {
  if (bytes.length !== expected.bytes || !same(await describeFile(bytes), expected)) throw unavailable();
  return bytes;
}

// Dormant storage-only adapter. The caller must enforce current withdrawal
// authority separately before reading or exposing any staged bytes.
export function createNewsBinaryCustody(database) {
  async function read(descriptor, signal) {
    const expected = identity(descriptor);
    signal.throwIfAborted();
    const row = await database.prepare(
      'SELECT cid, digest, bytes, body FROM news_exact_custody WHERE cid = ? AND bytes = ? AND length(body) = ?',
    ).bind(expected.cid, expected.bytes, expected.bytes).first();
    signal.throwIfAborted();
    if (!row || !same(row, expected) || !Array.isArray(row.body) || row.body.length !== expected.bytes) throw unavailable();
    const bytes = new Uint8Array(expected.bytes);
    for (let i = 0; i < bytes.length; i++) {
      const byte = row.body[i];
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw unavailable();
      bytes[i] = byte;
    }
    await verified(bytes, expected);
    signal.throwIfAborted();
    return bytes;
  }

  return {
    read,
    async stage(descriptor, bytes, signal) {
      const expected = identity(descriptor);
      signal.throwIfAborted();
      if (!(bytes instanceof Uint8Array) || bytes.length !== expected.bytes) throw unavailable();
      const copy = await verified(Uint8Array.from(bytes), expected);
      signal.throwIfAborted();
      const result = await database.prepare(
        'INSERT INTO news_exact_custody(cid,digest,bytes,body) VALUES(?,?,?,?) ON CONFLICT(cid) DO NOTHING',
      ).bind(expected.cid, expected.digest, expected.bytes, copy.buffer).run();
      if (result?.success !== true) throw unavailable();
      // Verify a replay or acknowledged write by exact readback, never by row count.
      await read(expected, signal);
    },
  };
}

// A per-store forecast, not an eviction instruction or a provider quota
// check. Include all retained manifests/artifacts and measured untracked
// occupancy. The caller must serialize concurrent reservations separately.
export function planNewsCustodyRetention({active, staged, lastSafe, limitBytes, occupiedOtherBytes, perFileOverheadBytes, reserveBytes}) {
  if (![limitBytes, occupiedOtherBytes, perFileOverheadBytes, reserveBytes].every(integer) ||
      limitBytes <= 0 || perFileOverheadBytes <= 0 || reserveBytes <= 0) throw unavailable();
  const retained = new Map();
  for (const refs of [active, staged, lastSafe]) {
    if (!Array.isArray(refs) || refs.length > 100_000) throw unavailable();
    for (const ref of refs) {
      const exact = identity(ref);
      const old = retained.get(exact.cid);
      if (old && !same(old, exact)) throw unavailable();
      retained.set(exact.cid, exact);
    }
  }
  let payloadBytes = 0;
  for (const {bytes} of retained.values()) payloadBytes += bytes;
  const fileOverheadBytes = retained.size * perFileOverheadBytes;
  const requiredBytes = payloadBytes + fileOverheadBytes + occupiedOtherBytes + reserveBytes;
  if (!integer(requiredBytes)) throw unavailable();
  return {distinctFiles: retained.size, payloadBytes, fileOverheadBytes, requiredBytes,
    remainingBytes: Math.max(0, limitBytes - requiredBytes), fits: requiredBytes <= limitBytes};
}
