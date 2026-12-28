import {canonical, createPublicationObserver, describeFile, digest, historyIndexLimit, publicationRoute} from './news-publication-authority.mjs';

const partLimit = 60_000;
const bodyLimit = partLimit * 4;
const cidPattern = /^bafybei[a-z2-7]{52}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const unavailable = () => Error('Approved Feed History is unavailable');
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const noStore = {'Cache-Control': 'private, no-store', 'CDN-Cache-Control': 'no-store', 'Vercel-CDN-Cache-Control': 'no-store'};
const valid = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const exact = (object, keys) => object && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
const same = (left, right) => canonical(left) === canonical(right);
const boundedLength = n => Number.isSafeInteger(n) && n > 0 && n <= bodyLimit;

function indexFor(value) {
  if (!exact(value, ['kind', 'version', 'bodyBytes', 'bodySha256', 'parts']) ||
      value.kind !== 'news-feed-history-parts' || value.version !== 1 || !boundedLength(value.bodyBytes) ||
      !valid(shaPattern, value.bodySha256) || !Array.isArray(value.parts) ||
      value.parts.length !== Math.ceil(value.bodyBytes / partLimit)) throw unavailable();
  const used = new Set();
  for (const [position, part] of value.parts.entries()) {
    const offset = position * partLimit;
    if (!exact(part, ['offset', 'cid', 'digest', 'bytes']) || part.offset !== offset ||
        !valid(cidPattern, part.cid) || !valid(shaPattern, part.digest) || used.has(part.cid) ||
        part.bytes !== Math.min(partLimit, value.bodyBytes - offset)) throw unavailable();
    used.add(part.cid);
  }
  return value;
}

// A deterministic custody plan for exact bytes already compiled by the
// approved publisher. The manifest must sign index metadata. All files here
// plus that signed manifest belong to the same existing stage reservation.
export async function packFeedHistory(bytes) {
  if (!(bytes instanceof Uint8Array) || !boundedLength(bytes.length)) throw unavailable();
  const body = Uint8Array.from(bytes);
  const parts = [];
  for (let offset = 0; offset < body.length; offset += partLimit) {
    const slice = body.slice(offset, offset + partLimit);
    const ref = await describeFile(slice);
    parts.push({offset, ref, body: slice});
  }
  const index = indexFor({kind: 'news-feed-history-parts', version: 1, bodyBytes: body.length,
    bodySha256: await digest(body), parts: parts.map(({offset, ref}) => ({offset, ...ref}))});
  const indexBytes = encoder.encode(canonical(index));
  if (indexBytes.length > historyIndexLimit) throw unavailable();
  const indexRef = await describeFile(indexBytes);
  const files = [{...indexRef, body: indexBytes}, ...parts.map(({ref, body}) => ({...ref, body}))];
  return {index: indexRef, files};
}

function decisionIdentity(value) {
  const {url, incarnation, generation, epoch, releaseId, policyDigest, manifestCid, manifestDigest, validThrough} = value;
  return {url, incarnation, generation, epoch, releaseId, policyDigest, manifestCid, manifestDigest, validThrough};
}

// Call only after an authenticated original ingress admits this exact
// registered URL. Aliases must be resolved at ingress, before any cache.
// There is intentionally no provider, mutable response cache, or fallback port.
export async function createFeedHistoryResponse({readFile, ...authority}) {
  const {url, feedSourceScope, clock = Date.now} = authority;
  if (publicationRoute(url, feedSourceScope).variant !== 'history') throw unavailable();
  const observe = await createPublicationObserver(authority);
  return async request => {
    if (request.url !== url) return new Response(null, {status: 404, headers: noStore});
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, {status: 405, headers: {...noStore, Allow: 'GET, HEAD'}});
    }
    const controller = new AbortController();
    const {signal} = controller;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, 1750);
    });
    const current = () => observe({url, nonce: crypto.randomUUID(), signal});
    const withheld = () => new Response(null, {status: 404, headers: noStore});
    async function prepare() {
      const before = await current();
      if (before.status === 'withheld') return withheld();
      const identity = decisionIdentity(before);
      const load = async descriptor => {
        signal.throwIfAborted();
        const raw = await readFile({descriptor: {...descriptor}, identity: {...identity},
          availableMirrors: before.availableMirrors.slice(), signal});
        signal.throwIfAborted();
        if (!(raw instanceof Uint8Array) || raw.length !== descriptor.bytes) throw unavailable();
        const copy = Uint8Array.from(raw);
        if (!same(await describeFile(copy), descriptor)) throw unavailable();
        return copy;
      };
      const {cid, digest: indexDigest, bytes} = before.artifact;
      const rawIndex = decoder.decode(await load({cid, digest: indexDigest, bytes}));
      const index = indexFor(JSON.parse(rawIndex));
      if (canonical(index) !== rawIndex) throw unavailable();
      const body = new Uint8Array(index.bodyBytes);
      for (const {offset, ...descriptor} of index.parts) body.set(await load(descriptor), offset);
      if (await digest(body) !== index.bodySha256) throw unavailable();
      const after = await current();
      if (after.status === 'withheld') return withheld();
      if (!same(decisionIdentity(after), identity) || clock() >= Math.min(before.expiresAt, after.expiresAt)) throw unavailable();
      const etag = '"' + index.bodySha256 + '"';
      const headers = {...noStore, 'Content-Type': 'application/json; charset=utf-8', ETag: etag};
      if (request.headers.get('if-none-match')?.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag)) {
        return new Response(null, {status: 304, headers});
      }
      return new Response(request.method === 'HEAD' ? null : body, {status: 200, headers});
    }
    try { return await Promise.race([prepare(), timeout]); }
    catch { return new Response(null, {status: 503, headers: {...noStore, 'Retry-After': '10'}}); }
    finally { clearTimeout(timer); controller.abort(); }
  };
}
