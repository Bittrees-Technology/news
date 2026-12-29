import { semanticArchiveUrl, semanticRecentUrl } from '../lib/news-semantic-archive-scope.mjs';

export const feedUrls = Object.freeze({ wire: 'https://feed.bittrees.org/wire.json', rss: 'https://feed.bittrees.org/rss.xml' });
const wire = { url: feedUrls.wire, variant: 'wire', contentType: 'application/json; charset=utf-8' };
const rss = { url: feedUrls.rss, variant: 'rss', contentType: 'application/rss+xml; charset=utf-8' };
const semantic = { url: semanticArchiveUrl, variant: 'semantic-archive-overview', contentType: 'application/json; charset=utf-8', semanticOverview: true };
const recent = { ...semantic, url: semanticRecentUrl, variant: 'semantic-recent-overview' };
export const maximumFeedFileBytes = 60_000;
const deadlineMs = 2_500;
const mirrorDeadlineMs = 600;
const receiptLimit = 32;
const privateRequestHeaders = ['authorization', 'cookie', 'rsc', 'range', 'next-router-state-tree', 'next-router-prefetch'];
export const hasNonPublicFeedHeaders = request => privateRequestHeaders.some(name => request.headers.has(name));
const hexDigest = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fileCid = /^bafybei[a-z2-7]{52}$/;
const encoder = new TextEncoder();
const noStore = Object.freeze({
  'Cache-Control': 'private, no-store, no-transform',
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
});

const unavailable = () => new Response(null, {
  status: 503, headers: { ...noStore, 'Retry-After': '10' },
});
export const denyFeedRequest = () => new Response(null, { status: 404, headers: noStore });
export { noStore as feedNoStoreHeaders, unavailable as unavailableFeedRequest, within as withinFeedDeadline };

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

async function digest(bytes) {
  return Array.from(await sha256(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function varint(value) {
  const bytes = [];
  while (value > 127) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  bytes.push(value);
  return bytes;
}

// Match the News Feed prototype's single-block CIDv1 DAG-PB/UnixFS profile.
export async function feedFileCid(bytes) {
  const length = varint(bytes.length);
  const filePrefix = [8, 2, 18, ...length];
  const fileSuffix = [24, ...length];
  const prefix = [10, ...varint(filePrefix.length + bytes.length + fileSuffix.length), ...filePrefix];
  const block = new Uint8Array(prefix.length + bytes.length + 1 + length.length);
  block.set(prefix);
  block.set(bytes, prefix.length);
  block.set(fileSuffix, prefix.length + bytes.length);

  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const cid = [1, 112, 18, 32, ...await sha256(block)];
  let word = 0;
  let bits = 0;
  let output = 'b';
  for (const byte of cid) {
    word = (word << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += alphabet[(word >>> bits) & 31];
    }
    word &= (1 << bits) - 1;
  }
  return bits ? output + alphabet[word << (5 - bits)] : output;
}

export async function matchesFeedFile(bytes, cid, hash) {
  return bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= maximumFeedFileBytes &&
    await digest(bytes) === hash && await feedFileCid(bytes) === cid;
}

function within(signal, run) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function extend(context, task) {
  try { context?.waitUntil?.(task); } catch { /* The public response does not depend on deferred work. */ }
}

async function verifiedBytes(response, artifact, signal) {
  if (response?.status !== 200 || response.redirected || !response.body) return null;
  const stream = response.body.getReader();
  const bytes = new Uint8Array(artifact.bytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await within(signal, () => stream.read());
      if (done) break;
      if (!value.byteLength || length + value.byteLength > bytes.length) return null;
      bytes.set(value, length);
      length += value.byteLength;
    }
    return length === bytes.length && await matchesFeedFile(bytes, artifact.cid, artifact.digest) ? bytes : null;
  } finally {
    void stream.cancel().catch(() => {});
  }
}

export async function readApprovedFeedBytes(mirrors, available, identity, signal) {
  for (const id of available) {
    try {
      const mirrorSignal = AbortSignal.any([signal, AbortSignal.timeout(mirrorDeadlineMs)]);
      const copy = await within(mirrorSignal, () => mirrors.get(id)(identity, mirrorSignal));
      const bytes = await verifiedBytes(copy, identity, mirrorSignal);
      if (bytes) return bytes;
    } catch { /* Try the next approved mirror for this exact identity. */ }
  }
  return null;
}

export function isFreshFeedDecision(value, url, nonce, now) {
  return value?.version === 1 && value.url === url && value.nonce === nonce &&
    uuid.test(value.incarnation) && Number.isSafeInteger(value.generation) && value.generation > 0 &&
    Number.isSafeInteger(value.epoch) && value.epoch > 0 &&
    hexDigest.test(value.policyDigest) && Number.isSafeInteger(value.issuedAt) &&
    Number.isSafeInteger(value.expiresAt) && value.issuedAt <= now + 100 && value.expiresAt > now &&
    value.expiresAt > value.issuedAt && value.expiresAt - value.issuedAt <= 2_000;
}

export function isWithheldFeedDecision(value) {
  return value.status === 'withheld' && value.matchCount === 0 && value.releaseId === null &&
    value.manifestCid === null && value.manifestDigest === null;
}

export function hasFeedManifest(value) {
  return value.status === 'published' && value.matchCount === 1 && uuid.test(value.releaseId) &&
    fileCid.test(value.manifestCid) && hexDigest.test(value.manifestDigest);
}

function currentPublication(value, nonce, now, mirrorIds, representation) {
  if (!isFreshFeedDecision(value, representation.url, nonce, now)) return null;
  const { semanticOverview } = representation;
  if (isWithheldFeedDecision(value) && value.artifact === null) {
    return semanticOverview && value.validThrough !== null ? null : { status: 'withheld' };
  }
  if (semanticOverview && (!Number.isSafeInteger(value.validThrough) ||
      value.validThrough <= now || value.expiresAt > value.validThrough)) return null;

  const artifact = value.artifact;
  if (!hasFeedManifest(value) || !artifact || artifact.variant !== representation.variant ||
      !fileCid.test(artifact.cid) || !hexDigest.test(artifact.digest) || !Number.isSafeInteger(artifact.bytes) ||
      artifact.bytes < 1 || artifact.bytes > maximumFeedFileBytes ||
      !Array.isArray(value.availableMirrors) || value.availableMirrors.length < 1 ||
      value.availableMirrors.length > mirrorIds.size || new Set(value.availableMirrors).size !== value.availableMirrors.length ||
      !value.availableMirrors.every(id => mirrorIds.has(id))) return null;

  const identity = {
    version: 1, url: representation.url, incarnation: value.incarnation, generation: value.generation, epoch: value.epoch,
    policyDigest: value.policyDigest, releaseId: value.releaseId,
    manifestCid: value.manifestCid, manifestDigest: value.manifestDigest,
    variant: representation.variant, cid: artifact.cid, digest: artifact.digest, bytes: artifact.bytes,
    ...(semanticOverview ? { validThrough: value.validThrough } : {}),
  };
  return { status: 'published', identity, mirrors: value.availableMirrors.slice(), expiresAt: value.expiresAt };
}

// observe must verify News's signed, nonce-bound current decision and matching approved
// manifest, including custody availability. It has no reader database fallback. The
// supplied mirror functions are fixed by the deployment and must bound their streams.
// shouldRetryFirstServe is opt-in. The source-owned sink must be durable and
// replay-safe on operationId before classifying a failed delivery as retryable.
// Bind cache to a dedicated, named Cache that cannot answer the public URL directly.
function createFeedArtifactHandler({ observe, mirrors, cache, recordFirstServe, shouldRetryFirstServe, clock = Date.now, pendingReceipts = new Set(), confirmEnrollment }, representation) {
  const approvedMirrors = new Map(mirrors);
  let flight;

  async function current(signal) {
    const nonce = crypto.randomUUID();
    const value = await within(signal, () => observe({ url: representation.url, nonce, signal }));
    return currentPublication(value, nonce, clock(), approvedMirrors, representation);
  }

  async function cacheBytes(key, bytes, signal) {
    const immutable = new Response(bytes, { headers: { 'Cache-Control': 'public, max-age=31536000, immutable' } });
    const cacheSignal = AbortSignal.any([signal, AbortSignal.timeout(mirrorDeadlineMs)]);
    await within(cacheSignal, () => cache.put(key, immutable)).catch(() => {});
  }

  async function load(publication, key, signal) {
    const { identity, mirrors: available } = publication;
    try {
      const cacheSignal = AbortSignal.any([signal, AbortSignal.timeout(mirrorDeadlineMs)]);
      const hit = await within(cacheSignal, () => cache.match(key));
      const bytes = await verifiedBytes(hit, identity, cacheSignal);
      if (bytes) return { bytes };
    } catch { /* An unavailable or corrupt byte cache is a cache miss. */ }

    const bytes = await readApprovedFeedBytes(approvedMirrors, available, identity, signal);
    if (!bytes) return null;
    if (representation.semanticOverview) return { bytes, fillKey: key };
    await cacheBytes(key, bytes, signal);
    return { bytes };
  }

  async function bytesFor(publication, signal, context) {
    const { cid, digest: hash, bytes } = publication.identity;
    const key = new Request(`https://feed.bittrees.org/__feed-byte-cache/${cid}/${hash}/${bytes}`);
    const flightKey = JSON.stringify([key.url, publication.mirrors]);
    // At most one bounded cold read per isolate. Concurrent consumers of the same
    // representation join it; a different generation waits for the slot to clear.
    while (flight && flight.key !== flightKey) {
      const previous = flight.done;
      await within(signal, () => previous);
    }
    if (!flight) {
      const done = load(publication, key, AbortSignal.timeout(deadlineMs));
      flight = { key: flightKey, done };
      void done.finally(() => { flight = undefined; }).catch(() => {});
      // Keep that request's I/O alive if its client disconnects. Other callers only
      // receive the completed byte result, never a request, response or stream.
      extend(context, done);
    }
    const pending = flight.done;
    return within(signal, () => pending);
  }

  function record(identity, servedAt, context) {
    if (!recordFirstServe || typeof context?.waitUntil !== 'function' || pendingReceipts.size >= receiptLimit) return;
    const input = JSON.stringify({ ...identity, servedAt });
    if (pendingReceipts.has(input)) return;
    pendingReceipts.add(input);
    const task = (async () => {
      const operationId = await digest(encoder.encode(input));
      const receipt = Object.freeze({ ...identity, servedAt, operationId });
      const signal = AbortSignal.timeout(mirrorDeadlineMs);
      try {
        await within(signal, () => recordFirstServe(receipt, signal));
      } catch (error) {
        if (signal.aborted || shouldRetryFirstServe?.(error) !== true) return;
        await within(signal, () => recordFirstServe(receipt, signal));
      }
    })().catch(() => {}).finally(() => pendingReceipts.delete(input));
    extend(context, task);
  }

  return async function read(request, context) {
    if (request.url !== representation.url) return null;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { ...noStore, Allow: 'GET, HEAD' } });
    }
    if (hasNonPublicFeedHeaders(request)) return denyFeedRequest();

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(deadlineMs)]);
    try {
      const before = await current(signal);
      if (before?.status === 'withheld') return denyFeedRequest();
      if (!before) return unavailable();
      const loaded = await bytesFor(before, signal, context);
      const etag = '"' + await digest(encoder.encode(JSON.stringify(before.identity))) + '"';
      if (confirmEnrollment) {
        const enrollment = await confirmEnrollment(signal);
        if (enrollment === 'withheld') return denyFeedRequest();
        if (enrollment !== 'enrolled') return unavailable();
      }
      const after = await current(signal);
      if (after?.status === 'withheld') return denyFeedRequest();
      if (!loaded || !after || JSON.stringify(after.identity) !== JSON.stringify(before.identity)) return unavailable();

      const headers = { ...noStore, 'Cache-Control': 'private, no-cache, must-revalidate, no-transform',
        'Content-Type': representation.contentType, ETag: etag };
      if (!representation.semanticOverview) headers['Content-Language'] = 'en';
      const validators = request.headers.get('If-None-Match') ?? '';
      const matches = validators.length <= 1_024 && validators.split(',').some(value => {
        const tag = value.trim().replace(/^W\//, '');
        return tag === etag || tag === '*';
      });
      const servedAt = clock();
      if (signal.aborted || !Number.isSafeInteger(servedAt) || servedAt >= after.expiresAt ||
          (representation.semanticOverview && servedAt >= after.identity.validThrough)) return unavailable();
      // A stale or withdrawn semantic read must never fill the cache. Concurrent
      // callers sharing the same cold result schedule at most one approved fill.
      if (loaded.fillKey && !loaded.cacheFill) {
        loaded.cacheFill = cacheBytes(loaded.fillKey, loaded.bytes, AbortSignal.timeout(mirrorDeadlineMs));
        extend(context, loaded.cacheFill);
      }
      if (matches) return new Response(null, { status: 304, headers });
      if (request.method === 'HEAD') return new Response(null, { headers });
      const response = new Response(loaded.bytes, { headers });
      record(after.identity, servedAt, context);
      return response;
    } catch {
      return unavailable();
    }
  };
}

export function createFeedWireHandler(dependencies, url = wire.url) {
  return createFeedArtifactHandler(dependencies, { ...wire, url });
}

export function createFeedRssHandler(dependencies, url = rss.url) {
  return createFeedArtifactHandler(dependencies, { ...rss, url });
}

export function createFeedSemanticArchiveHandler(dependencies) {
  return createFeedArtifactHandler(dependencies, semantic);
}

export function createFeedSemanticRecentHandler(dependencies) {
  if (typeof dependencies.confirmEnrollment !== 'function') {
    throw new TypeError('Recent semantic reader requires enrollment confirmation');
  }
  return createFeedArtifactHandler(dependencies, recent);
}
