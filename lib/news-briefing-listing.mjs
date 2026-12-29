import {briefingCursor, parseBriefingCursor} from './briefing-cursor.ts';
import {canonical, describeFile} from './news-publication-authority.mjs';

export const briefingListingUrl = 'https://news.bittrees.org/briefings';
const api = 'https://news.bittrees.org/api/briefings';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const fileCid = /^bafybei[a-z2-7]{52}$/;
const originalCid = /^b[a-z2-7]{30,120}$/;
const maxBytes = 60_000;
const pageSize = 8;
const valid = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const equal = (left, right) => canonical(left) === canonical(right);
const unavailable = () => Error('Current briefing listing is unavailable');
const json = new TextDecoder('utf-8', {fatal: true});
const mediaTypes = {html: 'text/html; charset=utf-8', rsc: 'text/x-component', json: 'application/json'};

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function file(ref) {
  return exact(ref, ['cid', 'digest', 'bytes']) && valid(fileCid, ref.cid) && valid(sha, ref.digest) &&
    Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= maxBytes;
}

function validSnapshot(timestamp) {
  if (typeof timestamp !== 'string' || timestamp.length !== 24) return false;
  const parsed = new Date(timestamp);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString() === timestamp;
}

export function listingRequest(raw, {nativeSession = false} = {}) {
  if (typeof raw !== 'string' || /[\x00-\x20#]/.test(raw)) return {kind: 'outside'};
  const path = raw.split('?', 1)[0];
  if (path !== briefingListingUrl && path !== api) return {kind: 'outside'};
  const params = new URLSearchParams(raw.slice(path.length));
  const jsonRoute = path === api;
  if (!params.has('listing')) {
    if (jsonRoute || nativeSession || [...params].length) return {kind: 'legacy'};
    return {kind: 'release', jsonRoute, version: null, anchor: null, pageDigest: null, position: null};
  }
  const version = params.get('listing'), anchor = params.get('before'), pageDigest = params.get('proof');
  const rawPosition = params.get('position');
  const step = rawPosition !== null;
  if ([...params].length !== (step ? 4 : 3) || !valid(uuid, version) || !valid(sha, pageDigest) ||
      !anchor || (!parseBriefingCursor(anchor) && !(step && anchor === 'start')) ||
      (step && (!jsonRoute || !/^[0-7]$/.test(rawPosition)))) return {kind: 'invalid'};
  const position = step ? Number(rawPosition) : null;
  const before = anchor === 'start' ? null : anchor;
  if (step && raw !== 'https://news.bittrees.org' + stepLink(version, before, pageDigest, position)) return {kind: 'invalid'};
  // A release continuation always stays in the public lane, even after sign-in.
  return {kind: 'release', jsonRoute, version, anchor: before, pageDigest, position};
}

export function listingContinuation(version, anchor, pageDigest, jsonRoute = false) {
  if (!valid(uuid, version) || !parseBriefingCursor(anchor) || !valid(sha, pageDigest)) throw unavailable();
  return (jsonRoute ? '/api/briefings?' : '/briefings?') + new URLSearchParams({listing: version, before: anchor, proof: pageDigest});
}

function stepLink(listing, before, proof, position) {
  return '/api/briefings?' + new URLSearchParams({listing, before: before ?? 'start', proof, position: String(position)});
}

function listingRegistry(value) {
  if (!exact(value, ['version', 'listings']) || value.version !== 1 || !Array.isArray(value.listings) ||
      value.listings.length < 1 || value.listings.length > 16) throw unavailable();
  const versions = new Set();
  for (const entry of value.listings) {
    if (!exact(entry, ['id', 'snapshot', 'first', 'directory']) || !valid(uuid, entry.id) || versions.has(entry.id) ||
        !validSnapshot(entry.snapshot) || !file(entry.first) ||
        (entry.directory !== null && !file(entry.directory))) throw unavailable();
    versions.add(entry.id);
  }
  return value.listings;
}

async function pageAt(read, version, anchor) {
  if (anchor === null) return version.first;
  let node = version.directory, lower = null, upper = null;
  for (let depth = 0; node && depth < 4; depth++) {
    const index = await read(node);
    if (!exact(index, ['version', 'listing', 'leaf', 'entries']) || index.version !== 1 ||
        index.listing !== version.id || typeof index.leaf !== 'boolean' || !Array.isArray(index.entries) ||
        index.entries.length < 1 || index.entries.length > 64) throw unavailable();
    let previous = lower;
    for (const entry of index.entries) {
      if (!exact(entry, ['through', 'file']) || !parseBriefingCursor(entry.through) || !file(entry.file) ||
          (previous !== null && entry.through <= previous) || (upper !== null && entry.through > upper)) throw unavailable();
      previous = entry.through;
    }
    if (upper !== null && previous !== upper) throw unavailable();
    const position = index.entries.findIndex(entry => entry.through >= anchor);
    if (position === -1) return null;
    const selected = index.entries[position];
    if (index.leaf) return selected.through === anchor ? selected.file : null;
    lower = position === 0 ? lower : index.entries[position - 1].through;
    upper = selected.through;
    node = selected.file;
  }
  if (node) throw unavailable();
  return null;
}

function pageFiles(page, version, anchor) {
  const keys = ['version', 'listing', 'snapshot', 'after', 'rows', 'next', 'files'];
  if (page && Object.hasOwn(page, 'steps')) keys.push('steps');
  if (!exact(page, keys) || page.version !== 1 ||
      page.listing !== version.id || page.snapshot !== version.snapshot || page.after !== anchor ||
      !Array.isArray(page.rows) || page.rows.length > pageSize) throw unavailable();
  let previous = anchor;
  const items = new Set();
  for (const row of page.rows) {
    if (!exact(row, ['id', 'cid', 'briefing_published_at', 'revision', 'publicationId', 'sourceRevision']) ||
        !valid(sha, row.id) || (row.cid !== null && !valid(originalCid, row.cid)) ||
        !Number.isSafeInteger(row.revision) || row.revision < 1 || !valid(uuid, row.publicationId) ||
        !valid(sha, row.sourceRevision) || !parseBriefingCursor(briefingCursor(row)) || items.has(row.id)) throw unavailable();
    const cursor = briefingCursor(row);
    if ((previous !== null && cursor >= previous) ||
        row.briefing_published_at > version.snapshot.replace('Z', '000Z')) throw unavailable();
    items.add(row.id);
    previous = cursor;
  }
  if (page.next !== null && (page.rows.length !== pageSize || page.next !== previous || !version.directory)) throw unavailable();
  if (!exact(page.files, ['html', 'json', 'rsc']) || !file(page.files.html) || !file(page.files.json) ||
      (page.files.rsc !== null && !file(page.files.rsc))) throw unavailable();
  if (Object.hasOwn(page, 'steps') && (!Array.isArray(page.steps) || page.steps.length !== page.rows.length || !page.steps.every(file))) throw unavailable();
  return page.files;
}

function response(status, method, body, headers = {}) {
  return new Response(method === 'HEAD' || status === 304 ? null : body, {status, headers: {
    'Cache-Control': 'private, no-store', 'Vercel-CDN-Cache-Control': 'no-store', ...headers,
  }});
}

const ready = value => Object.fromEntries(['incarnation', 'generation', 'epoch', 'policyDigest', 'status', 'releaseId',
  'manifestCid', 'manifestDigest', 'artifact'].map(field => [field, value[field]]));

// An unmounted response owner. Only a trusted ingress may choose the representation.
// Neither cached bytes nor a request validator can authorize a response.
export function createBriefingListingResponse({observe, readPinned, parseDisplay}) {
  return async function serve(request, representation, options) {
    const method = request.method;
    const scope = listingRequest(request.url, options);
    // The step client uses status and headers for denials and does not read a body.
    const denied = (status, message, headers = {}) => representation === 'step' ?
      response(status, method, null, {'Content-Length': '0', ...headers}) :
      response(status, method, message, headers);
    if (!['GET', 'HEAD'].includes(method)) return denied(405, null, {Allow: 'GET, HEAD'});
    if (scope.kind === 'invalid') return denied(400, 'Invalid briefing continuation');
    if (scope.kind !== 'release') return denied(404, 'Briefing listing not found', {'X-Robots-Tag': 'noindex'});
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, 1750);
    });
    const {signal} = controller;
    const readCurrent = () => observe({url: briefingListingUrl, nonce: crypto.randomUUID(), signal});
    async function prepare() {
      const current = await readCurrent();
      if (current.status === 'withheld') return denied(404, 'Briefing listing not found', {'X-Robots-Tag': 'noindex'});
      const step = representation === 'step';
      const hasStep = scope.position !== null;
      if (current.status !== 'published' || current.artifact?.variant !== 'briefing-list' ||
          !current.availableMirrors?.length ||
          (step ? hasStep !== scope.jsonRoute || (!hasStep && scope.version !== null) :
            hasStep || !Object.hasOwn(mediaTypes, representation) || scope.jsonRoute !== (representation === 'json'))) throw unavailable();
      const confirm = async () => {
        const after = await readCurrent();
        if (after.status === 'withheld') return 404;
        if (!equal(ready(current), ready(after)) || !after.availableMirrors?.length) throw unavailable();
        return 200;
      };
      const load = async ref => {
        const descriptor = {cid: ref.cid, digest: ref.digest, bytes: ref.bytes};
        if (!file(descriptor)) throw unavailable();
        signal.throwIfAborted();
        const bytes = await readPinned({file: descriptor, availableMirrors: current.availableMirrors.slice(),
          releaseId: current.releaseId, epoch: current.epoch, signal});
        signal.throwIfAborted();
        if (!(bytes instanceof Uint8Array) || bytes.length !== descriptor.bytes) throw unavailable();
        const copy = Uint8Array.from(bytes);
        if (!equal(await describeFile(copy), descriptor)) throw unavailable();
        return copy;
      };
      const read = async ref => JSON.parse(json.decode(await load(ref)));
      const versions = listingRegistry(await read(current.artifact));
      const selected = scope.version ? versions.find(entry => entry.id === scope.version) : versions[0];
      const pageRef = selected && await pageAt(read, selected, scope.anchor);
      if (!pageRef || (scope.pageDigest !== null && pageRef.digest !== scope.pageDigest)) {
        if (await confirm() === 404) return denied(404, 'Briefing listing not found', {'X-Robots-Tag': 'noindex'});
        return denied(409, 'This briefing continuation is no longer available. Open /briefings to restart.',
          {'X-Robots-Tag': 'noindex', Link: '</briefings>; rel="start"'});
      }
      const page = await read(pageRef);
      const files = pageFiles(page, selected, scope.anchor);
      if (step) {
        const position = scope.position ?? 0;
        const row = page.rows[position];
        let item = null, next = null;
        if (!page.steps || (!row && (hasStep || page.next !== null))) throw unavailable();
        if (row) {
          const payload = await read(page.steps[position]);
          if (!exact(payload, ['identity', 'display']) || !equal(payload.identity, row)) throw unavailable();
          item = parseDisplay(payload.display, row);
          if (!item) throw unavailable();
          if (position + 1 < page.rows.length) {
            next = stepLink(selected.id, scope.anchor, pageRef.digest, position + 1);
          } else if (page.next !== null) {
            const nextPage = await pageAt(read, selected, page.next);
            if (!nextPage) throw unavailable();
            next = stepLink(selected.id, page.next, nextPage.digest, 0);
          }
        }
        const path = new URL(request.url);
        const body = JSON.stringify({item, next, listing: selected.id, snapshot: selected.snapshot, request: path.pathname + path.search});
        if (await confirm() === 404) return denied(404, 'Briefing listing not found', {'X-Robots-Tag': 'noindex'});
        return response(200, method, body, {'Content-Type': mediaTypes.json});
      }
      const ref = files[representation];
      if (!ref) throw unavailable();
      const body = await load(ref);
      if (await confirm() === 404) return denied(404, 'Briefing listing not found', {'X-Robots-Tag': 'noindex'});
      const etag = `"${current.incarnation}.${current.generation}.${current.epoch}.${current.releaseId}.${representation}.${ref.digest}"`;
      const headers = {ETag: etag, 'Content-Type': mediaTypes[representation]};
      return request.headers.get('if-none-match') === etag ?
        response(304, method, null, headers) : response(200, method, body, headers);
    }
    try { return await Promise.race([prepare(), timeout]); }
    catch { return denied(503, 'Approved briefing listing temporarily unavailable', {'Retry-After': '10'}); }
    finally { clearTimeout(timer); controller.abort(); }
  };
}
