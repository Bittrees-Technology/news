import {parseBriefingCursor} from './briefing-cursor.ts';
import {semanticArchiveUrl, semanticRecentUrl} from './news-semantic-archive-scope.mjs';

// Portable verifier for the source-owned News publication contract. No runtime binding.
export const domains = Object.freeze({
  current: 'Bittrees News current publication v1\n',
  manifest: 'Bittrees News publication manifest v1\n',
});
const issuer = 'https://news.bittrees.org';
const hex = /^[a-f0-9]{64}$/;
const cid = /^bafybei[a-z2-7]{52}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const mirrorId = /^[a-z0-9-]{1,32}$/;
const signature = /^[A-Za-z0-9+/]{86}==$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const headKeys = ['incarnation', 'generation', 'epoch', 'policyDigest', 'status', 'releaseId', 'manifest'];
const scopeKeys = ['version', 'kind', 'issuer', 'audience', 'url', 'variant'];
const identityKeys = ['incarnation', 'generation', 'epoch', 'policyDigest', 'releaseId'];
const integer = n => Number.isSafeInteger(n) && n > 0;
const has = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const invalid = () => Error('Current News publication is unavailable');

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw invalid();
  return encoded;
}

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function pick(value, keys) {
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

const same = (left, right) => canonical(left) === canonical(right);

const feedOrigin = 'https://feed.bittrees.org';
const feedSourceId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const feedScopes = new WeakSet();

// Called by the route owner with the active public catalog and the explicitly
// approved subset. Authorization never selects a scope from request headers.
const historyBase = feedOrigin + '/history.json';
const eligibleOriginal = url => typeof url === 'string' && url.length <= 2048 && !/[\x00-\x20#]/.test(url);

function historySelection(original, catalog, registered) {
  const values = new URLSearchParams(original.slice(historyBase.length));
  const source = values.get('source');
  if (source !== null && !catalog.has(source)) return {kind: 'invalid', status: 404};
  const before = values.get('before');
  if (!before || !parseBriefingCursor(before)) return {kind: 'invalid', status: 400};
  if (source !== null && !registered.has(source)) return {kind: 'unregistered'};
  return {kind: 'registered', url: historyBase + '?' + new URLSearchParams(source === null ? {before} : {before, source})};
}

export const historyIndexLimit = 4096;
export const isSemanticOverviewVariant = variant => variant === 'semantic-archive-overview' || variant === 'semantic-recent-overview';
export const hasPublicationValidityBoundary = variant => isSemanticOverviewVariant(variant) || variant === 'history';

export function createFeedSourcePublicationScope({publicSourceIds, registeredSourceIds, registeredHistoryUrls = []}) {
  if (!Array.isArray(publicSourceIds) || publicSourceIds.length > 4096 ||
      !Array.isArray(registeredSourceIds) || registeredSourceIds.length > 64 ||
      !publicSourceIds.every(id => has(feedSourceId, id)) ||
      !registeredSourceIds.every(id => has(feedSourceId, id))) throw invalid();
  const catalog = new Set(publicSourceIds);
  const registered = new Set(registeredSourceIds);
  if (publicSourceIds.length !== catalog.size || registeredSourceIds.length !== registered.size ||
      [...registered].some(id => !catalog.has(id))) throw invalid();
  if (!Array.isArray(registeredHistoryUrls) || registeredHistoryUrls.length > 8) throw invalid();
  const history = new Set(registeredHistoryUrls);
  if (history.size !== registeredHistoryUrls.length || !registeredHistoryUrls.every(url =>
    eligibleOriginal(url) && url.startsWith(historyBase + '?') &&
    historySelection(url, catalog, registered).url === url)) throw invalid();

  const scope = Object.freeze({select(originalUrl) {
    if (!eligibleOriginal(originalUrl)) return null;
    if (originalUrl === historyBase || originalUrl.startsWith(historyBase + '?')) {
      const match = historySelection(originalUrl, catalog, registered);
      if (match.kind !== 'registered') return match;
      return history.has(match.url) ? match : {kind: 'unregistered'};
    }
    const prefix = [`${feedOrigin}/wire.json`, `${feedOrigin}/rss.xml`]
      .find(url => originalUrl === url || originalUrl.startsWith(url + '?'));
    if (!prefix) return null;
    // Legacy selection uses the first decoded key. Later repeated values
    // cannot rescue an empty or unknown first value.
    const first = new URLSearchParams(originalUrl.slice(prefix.length)).get('source');
    if (first === null) return {kind: 'unfiltered', url: prefix};
    if (!catalog.has(first)) return {kind: 'invalid'};
    if (!registered.has(first)) return {kind: 'unregistered'};
    return {kind: 'registered', url: prefix + '?source=' + encodeURIComponent(first)};
  }});
  feedScopes.add(scope);
  return scope;
}

export function publicationRoute(url, feedSourceScope = undefined) {
  let variant;
  if (url === 'https://feed.bittrees.org/wire.json') variant = 'wire';
  else if (url === 'https://feed.bittrees.org/rss.xml') variant = 'rss';
  else if (url === 'https://news.bittrees.org/briefings') variant = 'briefing-list';
  else if (url === semanticArchiveUrl) variant = 'semantic-archive-overview';
  else if (url === semanticRecentUrl) variant = 'semantic-recent-overview';
  else if (has(/^https:\/\/news\.bittrees\.org\/briefings\/(?:[a-z2-7]{12}|[a-z2-7]{20})$/, url)) variant = 'permalink';
  else {
    const selection = feedScopes.has(feedSourceScope) ? feedSourceScope.select(url) : null;
    if (selection?.kind !== 'registered' || selection.url !== url) throw invalid();
    variant = url.startsWith(historyBase + '?') ? 'history' :
      url.startsWith(feedOrigin + '/wire.json?') ? 'wire' : 'rss';
  }
  const audience = variant === 'permalink' ? 'news:anonymous-briefing-reader' :
    variant === 'briefing-list' ? 'news:anonymous-briefing-list-reader' : `news:feed-${variant}-reader`;
  return {url, variant, audience};
}

async function hash(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export async function digest(bytes) {
  return Array.from(await hash(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function varint(value) {
  const bytes = [];
  for (; value > 127; value >>>= 7) bytes.push((value & 127) | 128);
  return [...bytes, value];
}

export async function describeFile(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 60_000) throw invalid();
  const length = varint(bytes.length);
  const prefix = [10, ...varint(4 + 2 * length.length + bytes.length), 8, 2, 18, ...length];
  const block = new Uint8Array(prefix.length + bytes.length + 1 + length.length);
  block.set(prefix);
  block.set(bytes, prefix.length);
  block.set([24, ...length], prefix.length + bytes.length);
  const binary = [1, 112, 18, 32, ...await hash(block)];
  const bits = binary.map(byte => byte.toString(2).padStart(8, '0')).join('');
  const base32 = 'abcdefghijklmnopqrstuvwxyz234567';
  const address = 'b' + bits.match(/.{1,5}/g).map(word => base32[parseInt(word.padEnd(5, '0'), 2)]).join('');
  return { cid: address, digest: await digest(bytes), bytes: bytes.length };
}

function file(value, limit) {
  return exact(value, ['cid', 'digest', 'bytes']) && has(cid, value.cid) && has(hex, value.digest) &&
    integer(value.bytes) && value.bytes <= limit;
}

function scoped(value, route, kind) {
  return value.version === 1 && value.kind === kind && value.issuer === issuer &&
    value.audience === route.audience && value.variant === route.variant && value.url === route.url;
}

function fresh(value, now) {
  return Number.isSafeInteger(now) && integer(value.issuedAt) && integer(value.expiresAt) &&
    value.issuedAt <= now + 100 && value.expiresAt > now && value.expiresAt > value.issuedAt &&
    value.expiresAt - value.issuedAt <= 2_000;
}

// The binding supplies a pinned issuer key, current source, exact private custody,
// and a strongly consistent fence outside the publisher's restore domain.
export async function createPublicationObserver({ url, publicKeySpki, mirrors, readCurrent, readFence, readManifest, feedSourceScope = undefined, clock = Date.now }) {
  const route = publicationRoute(url, feedSourceScope);
  const hasValidityBoundary = hasPublicationValidityBoundary(route.variant);
  const artifactLimit = route.variant === 'history' ? historyIndexLimit : route.variant === 'permalink' ? 8_192 : 60_000;
  const routeHeads = hasValidityBoundary ? [...headKeys, 'validThrough'] : headKeys;
  const routeIdentity = hasValidityBoundary ? [...identityKeys, 'validThrough'] : identityKeys;
  if (!(publicKeySpki instanceof Uint8Array) || publicKeySpki.length !== 44 ||
      !Array.isArray(mirrors) || mirrors.length !== 2 || new Set(mirrors).size !== mirrors.length ||
      !mirrors.every(id => has(mirrorId, id))) throw invalid();
  const allowedMirrors = new Set(mirrors);
  const keyId = await digest(publicKeySpki);
  const key = await crypto.subtle.importKey('spki', publicKeySpki, 'Ed25519', false, ['verify']);
  let lastManifest;

  async function open(bytes, domain, limit) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > limit) throw invalid();
    const raw = decoder.decode(bytes);
    const envelope = JSON.parse(raw);
    if (!exact(envelope, ['keyId', 'signature', 'value']) || envelope.keyId !== keyId ||
        !has(signature, envelope.signature) || canonical(envelope) !== raw) throw invalid();
    const proof = atob(envelope.signature);
    if (btoa(proof) !== envelope.signature ||
        !await crypto.subtle.verify('Ed25519', key, Uint8Array.from(proof, ch => ch.charCodeAt(0)),
          encoder.encode(domain + canonical(envelope.value)))) throw invalid();
    return envelope.value;
  }

  function validMirrors(ids) {
    return Array.isArray(ids) && ids.length <= allowedMirrors.size &&
      new Set(ids).size === ids.length && ids.every(id => allowedMirrors.has(id));
  }

  function currentAt(value, now) {
    if (!fresh(value, now)) return false;
    if (!hasValidityBoundary) return true;
    return value.status === 'withheld' ? value.validThrough === null :
      integer(value.validThrough) && value.validThrough > now && value.expiresAt <= value.validThrough;
  }

  async function manifestFor(value, signal) {
    const identity = pick(value, routeIdentity);
    if (lastManifest && same(lastManifest.file, value.manifest) && same(lastManifest.identity, identity)) {
      return lastManifest;
    }
    const fetched = await readManifest({ ...value.manifest, availableMirrors: value.availableMirrors.slice(), signal });
    if (!(fetched instanceof Uint8Array) || fetched.length !== value.manifest.bytes) throw invalid();
    const bytes = Uint8Array.from(fetched);
    if (!same(await describeFile(bytes), value.manifest)) throw invalid();
    const manifest = await open(bytes, domains.manifest, 8_192);
    if (!exact(manifest, [...scopeKeys, ...routeIdentity, 'artifact', 'custody']) ||
        !scoped(manifest, route, 'news-publication-manifest') || !same(pick(manifest, routeIdentity), identity) ||
        !file(manifest.artifact, artifactLimit) ||
        !validMirrors(manifest.custody) || manifest.custody.length !== allowedMirrors.size) throw invalid();
    return { file: value.manifest, identity, value: manifest };
  }

  return async function observe({ url: target, nonce, signal }) {
    if (target !== route.url || !has(uuid, nonce)) throw invalid();
    signal.throwIfAborted();
    const current = await open(await readCurrent({ url: target, nonce, signal }), domains.current, 4_096);
    if (!exact(current, [...scopeKeys, ...routeHeads, 'nonce', 'issuedAt', 'expiresAt', 'availableMirrors']) ||
        !scoped(current, route, 'news-current-publication') || current.nonce !== nonce ||
        !currentAt(current, clock()) || !has(uuid, current.incarnation) || !integer(current.generation) ||
        !integer(current.epoch) || !has(hex, current.policyDigest) || !validMirrors(current.availableMirrors)) throw invalid();
    async function checkFence() {
      const fence = await readFence({ url: target, signal });
      signal.throwIfAborted();
      if (!exact(fence, routeHeads) || !same(fence, pick(current, routeHeads)) || !currentAt(current, clock())) throw invalid();
    }

    let validatedManifest;
    if (current.status === 'withheld') {
      if (current.releaseId !== null || current.manifest !== null || current.availableMirrors.length !== 0) throw invalid();
    } else {
      if (current.status !== 'published' || !has(uuid, current.releaseId) || !file(current.manifest, 8_192) ||
          current.availableMirrors.length < 1) throw invalid();
      // A stale publisher must not read or leave bytes in semantic manifest cache.
      if (isSemanticOverviewVariant(route.variant)) await checkFence();
      validatedManifest = await manifestFor(current, signal);
    }
    // Must run even for a warm manifest or a withheld response. A restarted
    // reader cannot treat a newly signed replay from a restored database as live.
    await checkFence();
    if (validatedManifest) lastManifest = validatedManifest;
    const artifact = validatedManifest ? { ...validatedManifest.value.artifact, variant: route.variant } : null;
    return { version: 1, url: target, nonce, incarnation: current.incarnation, generation: current.generation,
      epoch: current.epoch, policyDigest: current.policyDigest, status: current.status, releaseId: current.releaseId,
      manifestCid: current.manifest?.cid ?? null, manifestDigest: current.manifest?.digest ?? null,
      issuedAt: current.issuedAt, expiresAt: current.expiresAt, availableMirrors: current.availableMirrors.slice(),
      artifact, matchCount: artifact ? 1 : 0, ...(hasValidityBoundary ? {validThrough: current.validThrough} : {}) };
  };
}

// Create one transport per HTTP request. A shared observer may cache immutable
// manifests. The transport must never span requests or reuse a positive decision.
export function bindPermalinkAuthority(url, observe, legacy) {
  const route = publicationRoute(url);
  if (route.variant !== 'permalink') throw invalid();
  const shortId = new URL(url).pathname.split('/').at(-1);
  let firstIdentity;
  let lastDecision;
  return {
    ...legacy,
    async current(request, signal) {
      if (request.shortId !== shortId) throw invalid();
      const raw = await legacy.current(request, signal);
      if (!(raw instanceof Uint8Array) || raw.length > 4_096) throw invalid();
      const inner = JSON.parse(decoder.decode(raw)).value;
      const outer = await observe({ url, nonce: request.nonce, signal });
      if (inner.shortId !== shortId || inner.nonce !== request.nonce || inner.status !== outer.status ||
          inner.releaseId !== outer.releaseId || inner.epoch !== outer.epoch || inner.policyDigest !== outer.policyDigest ||
          inner.manifestCid !== (outer.artifact?.cid ?? null) || inner.manifestDigest !== (outer.artifact?.digest ?? null)) throw invalid();
      const identity = pick(outer, [...identityKeys, 'status', 'manifestCid', 'manifestDigest']);
      if (firstIdentity && !same(identity, firstIdentity)) throw invalid();
      firstIdentity = identity;
      lastDecision = outer;
      return raw;
    },
    async pinnedFile(cid, lease, options) {
      if (lastDecision?.status !== 'published' || lease.releaseId !== lastDecision.releaseId || lease.epoch !== lastDecision.epoch) throw invalid();
      return legacy.pinnedFile(cid, lease, { ...options, availableMirrors: lastDecision.availableMirrors.slice() });
    },
  };
}
