import {canonical, describeFile, digest} from './news-publication-authority.mjs';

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
  async function readExisting(descriptor, signal) {
    const expected = identity(descriptor);
    signal.throwIfAborted();
    const row = await database.prepare(
      'SELECT cid, digest, bytes, CASE WHEN bytes = ? AND length(body) = ? THEN body END AS body FROM news_exact_custody WHERE cid = ?',
    ).bind(expected.bytes, expected.bytes, expected.cid).first();
    signal.throwIfAborted();
    if (row === null) return null;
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

  async function read(descriptor, signal) {
    const bytes = await readExisting(descriptor, signal);
    if (bytes === null) throw unavailable();
    return bytes;
  }

  return {
    read, readExisting,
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

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const equal = (left, right) => canonical(left) === canonical(right);

// One store's existing retention owner supplies a linearizable snapshot of
// the views, policy and outstanding reservations. CAS covers that entire
// snapshot and checks the same publisher authority while admitting the plan.
// This adapter never changes views, releases reservations, or installs a release.
export function createReservedNewsCustodian({id, store, policy, custody, readInstalled}) {
  const capacity = Object.freeze({...policy});
  function assertPolicy(row) {
    if (!row?.revision || !equal(row.policy, capacity) ||
        !Array.isArray(row.reservations) || row.reservations.length > 1024) throw unavailable();
  }

  return {id, readInstalled, async stage(files, attempt) {
    const {releaseId, epoch, approvalDigest, policyDigest, expectedPreviousReleaseId, assertCurrent} = attempt ?? {};
    if (typeof releaseId !== 'string' || releaseId.length !== 36 || !uuid.test(releaseId) ||
        !integer(epoch) || epoch < 1 || typeof approvalDigest !== 'string' || approvalDigest.length !== 64 ||
        !digestPattern.test(approvalDigest) || typeof policyDigest !== 'string' || policyDigest.length !== 64 ||
        !digestPattern.test(policyDigest) || (expectedPreviousReleaseId !== null &&
          (typeof expectedPreviousReleaseId !== 'string' || expectedPreviousReleaseId.length !== 36 ||
           !uuid.test(expectedPreviousReleaseId))) || typeof assertCurrent !== 'function' ||
        !Array.isArray(files) || !files.length || files.length > 128) throw unavailable();
    const signal = AbortSignal.timeout(10_000);
    const copies = await Promise.all(files.map(async file => {
      if (!(file.body instanceof Uint8Array) || file.body.length > custodyFileLimit) throw unavailable();
      const body = Uint8Array.from(file.body);
      const ref = await describeFile(body);
      if (ref.cid !== file.cid) throw unavailable();
      return {ref, body};
    }));
    const refs = copies.map(({ref}) => ref);
    // The existing publisher's deterministic release ID is also the operation ID.
    const authority = {releaseId, epoch, approvalDigest, policyDigest, expectedPreviousReleaseId};
    const plan = {...authority, refs};
    const receipt = await digest(new TextEncoder().encode(canonical([id, plan])));
    async function reserve() {
      for (let retry = 0; retry < 3; retry++) {
        signal.throwIfAborted();
        await assertCurrent(signal);
        const row = await store.read(signal);
        assertPolicy(row);
        const existing = row.reservations.find(entry => entry.plan.releaseId === releaseId);
        if (existing) {
          if (!equal(existing, {plan, receipt})) throw unavailable();
          return;
        }
        if (row.reservations.length >= 1024) throw unavailable();
        const staged = [...row.staged, ...row.reservations.flatMap(entry => entry.plan.refs), ...refs];
        if (!planNewsCustodyRetention({...capacity, active: row.active, staged, lastSafe: row.lastSafe}).fits) throw unavailable();
        if (await store.compareAndSwap({revision: row.revision, authority, reservations: [...row.reservations, {plan, receipt}], signal}) === true) return;
      }
      throw unavailable();
    }
    await reserve();
    for (const {ref, body} of copies) {
      await assertCurrent(signal);
      if (await custody.readExisting(ref, signal) === null) {
        await assertCurrent(signal);
        await custody.stage(ref, body, signal);
      }
    }
    await assertCurrent(signal);
    return {receipt, async read(cid, maximumBytes) {
      await assertCurrent(signal);
      const ref = refs.find(entry => entry.cid === cid);
      if (!ref || !integer(maximumBytes) || ref.bytes > maximumBytes) throw unavailable();
      const body = await custody.read(ref, signal);
      await assertCurrent(signal);
      return Buffer.from(body);
    }};
  }};
}
