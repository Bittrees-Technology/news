import {canonical, describeFile, publicationRoute} from './news-publication-authority.mjs';

export const limits = Object.freeze({worker: 100, milliseconds: 300_000, blobBytes: 4096,
  callsPerRequest: 12, readsPerRequest: 12, writesPerRequest: 6});
const unavailable = () => Error('Private synthetic qualification unavailable');
const utf8 = new TextEncoder();
const initialGeneration = 41;
const finalGeneration = 42;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const same = (left, right) => canonical(left) === canonical(right);

function expiry({startAt, expiresAt}, clock) {
  if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= startAt ||
      expiresAt - startAt > limits.milliseconds) throw unavailable();
  return signal => {
    signal?.throwIfAborted();
    const now = clock();
    if (!Number.isSafeInteger(now) || now < startAt || now >= expiresAt) throw unavailable();
  };
}

function bounded(value) {
  if (utf8.encode(canonical(value)).length > limits.blobBytes) throw unavailable();
  return value;
}

// Used by the trusted launcher before any network call. The launcher must use
// durable storage separate from the Worker; the allowance is never refunded.
export function createWorkerRequestBudget(storage, window, clock = Date.now) {
  const alive = expiry(window, clock);
  return {
    initialize(runId) {
      alive();
      if (!matches(uuid, runId)) throw unavailable();
      storage.transactionSync(() => {
        if (storage.kv.get('quota') !== undefined) throw unavailable();
        storage.kv.put('quota', {runId, ...window, used: 0});
      });
    },
    reserveBeforeRequest(runId) {
      alive();
      return storage.transactionSync(() => {
        const quota = storage.kv.get('quota');
        if (!quota || quota.runId !== runId || quota.startAt !== window.startAt || quota.expiresAt !== window.expiresAt ||
            !Number.isSafeInteger(quota.used) || quota.used < 0 || quota.used >= limits.worker) throw unavailable();
        const {used} = quota;
        storage.kv.put('quota', {...quota, used: used + 1});
        return used + 1;
      });
    },
  };
}

// One private dispatch allocates a fixed budget before touching either object.
// Each admitted RPC below uses at most one row read and one row write.
export function createObjectCallBudget(window, clock = Date.now) {
  const alive = expiry(window, clock);
  let calls = 0, reads = 0, writes = 0;
  return {
    invoke({writes: mayWrite = false, signal}, run) {
      alive(signal);
      if (calls >= limits.callsPerRequest || reads >= limits.readsPerRequest ||
          (mayWrite && writes >= limits.writesPerRequest)) throw unavailable();
      calls++;
      reads++;
      if (mayWrite) writes++;
      return run();
    },
    totals: () => ({calls, reads, writes}),
  };
}

// One SQLite-backed Durable Object identity. It owns exactly one immutable
// display artifact. The authorized launcher supplies a fixture descriptor.
export function createSyntheticCustody(storage, {descriptor, window}, clock = Date.now) {
  const alive = expiry(window, clock);
  const exact = structuredClone(descriptor);
  async function check(bytes, signal) {
    alive(signal);
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > limits.blobBytes) throw unavailable();
    const copy = Uint8Array.from(bytes);
    if (!same(await describeFile(copy), exact)) throw unavailable();
    alive(signal);
    return copy;
  }
  return {
    async seed(bytes, signal) {
      const copy = await check(bytes, signal);
      return storage.transactionSync(() => {
        if (storage.kv.get('file') !== undefined) throw unavailable();
        storage.kv.put('file', copy);
        return exact.cid;
      });
    },
    async read({cid, maximumBytes, signal}) {
      alive(signal);
      if (cid !== exact.cid || !Number.isSafeInteger(maximumBytes) || maximumBytes < exact.bytes) throw unavailable();
      return check(storage.kv.get('file'), signal);
    },
  };
}

// A distinct SQLite-backed Durable Object identity. Incoming CAS revisions do
// not grant the caller authority to cross the one-way 41 -> pending -> 42 path.
export function createSyntheticFenceStore(storage, {url, window}, clock = Date.now) {
  if (publicationRoute(url).variant !== 'permalink') throw unavailable();
  const alive = expiry(window, clock);
  const oneHead = heads => {
    if (!heads || Object.keys(heads).length !== 1 || !Object.hasOwn(heads, url)) throw unavailable();
    return heads[url];
  };
  return {
    seed(value, signal) {
      alive(signal);
      const head = oneHead(value.heads);
      if (value.phase !== 'current' || value.operation !== undefined || head.generation !== initialGeneration ||
          head.status !== 'published' || !Number.isSafeInteger(head.epoch) || head.epoch < 1 ||
          !matches(uuid, head.incarnation) || !matches(uuid, head.releaseId) || !head.manifest ||
          !matches(digest, head.policyDigest) || !matches(digest, value.sourceRevision)) throw unavailable();
      storage.transactionSync(() => {
        if (storage.kv.get('fence') !== undefined) throw unavailable();
        storage.kv.put('fence', bounded({revision: 1, generation: initialGeneration, value}));
      });
    },
    async read({signal}) {
      alive(signal);
      const row = storage.kv.get('fence');
      if (!row) throw unavailable();
      return {revision: row.revision, value: row.value};
    },
    async compareAndSwap({revision, next, signal}) {
      alive(signal);
      return storage.transactionSync(() => {
        const row = storage.kv.get('fence');
        if (!row || row.revision !== revision) return false;
        const operation = next.operation;
        if (!matches(uuid, operation?.operationId)) throw unavailable();
        const head = oneHead(operation.heads);
        if (row.generation === initialGeneration && row.value.phase === 'current' && next.phase === 'pending') {
          const previous = oneHead(row.value.heads);
          if (operation.expectedGeneration !== row.generation || operation.expectedSourceRevision !== row.value.sourceRevision ||
              !matches(digest, operation.sourceRevision) || operation.sourceRevision === row.value.sourceRevision ||
              head.generation !== finalGeneration || head.incarnation !== previous.incarnation || head.epoch !== previous.epoch + 1 ||
              head.policyDigest !== previous.policyDigest || head.status !== 'withheld' || head.releaseId !== null || head.manifest !== null ||
              !same(next, {phase: 'pending', operation})) throw unavailable();
        } else if (row.generation === finalGeneration && row.value.phase === 'pending' && next.phase === 'current') {
          const reserved = row.value.operation;
          if (!same(next, {phase: 'current', operation: reserved, sourceRevision: reserved.sourceRevision, heads: reserved.heads})) throw unavailable();
        } else throw unavailable();
        storage.kv.put('fence', bounded({revision: row.revision + 1, generation: finalGeneration, value: next}));
        return true;
      });
    },
  };
}
