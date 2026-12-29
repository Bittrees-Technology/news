import { createFeedSourcePublicationScope, createPublicationObserver, publicationRoute } from '../lib/news-publication-authority.mjs';
import { createFeedHistoryResponse } from '../lib/news-publication-history.mjs';
import { selectSemanticArchiveRequest, semanticArchiveUrl, semanticRecentUrl } from '../lib/news-semantic-archive-scope.mjs';
import { readRecentSemanticEnrollment, selectFeedSemanticRoute } from '../lib/feed-semantic-origin.mjs';
import { createFeedRssHandler, createFeedSemanticArchiveHandler, createFeedSemanticRecentHandler, createFeedWireHandler, denyFeedRequest, feedNoStoreHeaders, feedUrls, hasNonPublicFeedHeaders, readApprovedFeedBytes, unavailableFeedRequest } from './feed-wire.mjs';

export const feedPayloadCacheName = 'bittrees-feed-payload-v1';
const artifactHandlers = {
  wire: createFeedWireHandler, rss: createFeedRssHandler, 'semantic-archive-overview': createFeedSemanticArchiveHandler,
  'semantic-recent-overview': createFeedSemanticRecentHandler,
};

function bindHistoryResponse(authority, mirrors) {
  let reader;
  return async request => {
    if (request.signal.aborted || hasNonPublicFeedHeaders(request)) return denyFeedRequest();
    reader ??= createFeedHistoryResponse({
      ...authority,
      readFile: ({ descriptor, identity, availableMirrors, signal }) =>
        readApprovedFeedBytes(mirrors, availableMirrors, { ...identity, ...descriptor, variant: 'history' }, signal),
    });
    const response = await (await reader)(request);
    const headers = new Headers(response.headers);
    for (const [header, value] of Object.entries(feedNoStoreHeaders)) headers.set(header, value);
    return new Response(response.body, { status: response.status, headers });
  };
}

function bindFeedReader({ authority = {}, mirrors, cacheStorage, recordFirstServe, shouldRetryFirstServe, clock = Date.now }, feedSourceScope) {
  const stores = new Map(mirrors);
  const mirrorIds = [...stores.keys()];
  const pendingReceipts = feedSourceScope ? new Set() : undefined;
  const pinnedKey = authority.publicKeySpki;
  const publicKeySpki = pinnedKey instanceof Uint8Array ? Uint8Array.from(pinnedKey) : undefined;
  // Only raw transport and the pinned key come from the binding. The production-shaped
  // gateway always obtains its observe callback from News's shared verifier.
  const readCurrent = authority.readCurrent?.bind(authority);
  const readFence = authority.readFence?.bind(authority);
  const readManifest = authority.readManifest?.bind(authority);
  const cache = {
    async match(key) { return (await cacheStorage.open(feedPayloadCacheName)).match(key); },
    async put(key, value) { await (await cacheStorage.open(feedPayloadCacheName)).put(key, value); },
  };
  return function reader(url, variant, confirmEnrollment) {
    const binding = { url, publicKeySpki, mirrors: mirrorIds, clock, readCurrent, readFence, readManifest, feedSourceScope };
    if (variant === 'history') return bindHistoryResponse(binding, stores);
    let observer;
    const observe = async request => {
      observer ??= createPublicationObserver(binding);
      return (await observer)(request);
    };
    return artifactHandlers[variant]({ observe, mirrors: stores, cache, recordFirstServe, shouldRetryFirstServe, clock, pendingReceipts, confirmEnrollment }, url);
  };
}

function matchesRequestHost(request) {
  const host = request.headers.get('Host')?.toLowerCase();
  const routedHost = new URL(request.url).host;
  return !host || host === routedHost || host === routedHost + ':443';
}

// Exact artifact dispatcher. Use the ingress guard before routing a null result
// to another handler. HTTP response caching must not run ahead of either gate.
export function createFeedGateway(dependencies) {
  return bindFeedGateway(dependencies);
}

function bindFeedGateway(dependencies, feedSourceScope, semanticArchiveEnabled = false, readRecentOverview) {
  const reader = bindFeedReader(dependencies, feedSourceScope);
  const routes = new Map([
    [feedUrls.wire, reader(feedUrls.wire, 'wire')],
    [feedUrls.rss, reader(feedUrls.rss, 'rss')],
  ]);
  if (semanticArchiveEnabled) routes.set(semanticArchiveUrl, bindSemanticArchiveResponse(dependencies));
  if (readRecentOverview !== undefined) {
    const readSemantic = bindFeedReader({ ...dependencies, recordFirstServe: undefined });
    routes.set(semanticRecentUrl, readSemantic(semanticRecentUrl, 'semantic-recent-overview',
      signal => readRecentSemanticEnrollment(readRecentOverview, signal)));
  }
  return async function dispatch(request, context) {
    let handler = routes.get(request.url);
    if (!handler) {
      const selected = feedSourceScope?.select(request.url);
      if (selected?.kind !== 'registered' || selected.url !== request.url) return null;
      if (!matchesRequestHost(request)) return denyFeedRequest();
      // The shared selector bounds the number of registered routes per binding.
      const { variant } = publicationRoute(request.url, feedSourceScope);
      handler = reader(request.url, variant);
      routes.set(request.url, handler);
    }
    if (!matchesRequestHost(request)) return denyFeedRequest();
    return handler(request, context);
  };
}


// Explicit entry for a provider-identified semantic request. The router must
// supply the original external URL out of band, before normalization and cache.
// Missing provenance and any publication decision are terminal at this entry.
function bindSemanticArchiveResponse(dependencies) {
  return bindFeedReader({ ...dependencies, recordFirstServe: undefined })(semanticArchiveUrl, 'semantic-archive-overview');
}

export function createFeedSemanticArchiveGateway(dependencies) {
  const read = bindSemanticArchiveResponse(dependencies);
  return async function dispatchSemanticArchive(request, verifiedOriginalUrl, context) {
    const route = selectSemanticArchiveRequest(verifiedOriginalUrl, { routesToSemanticOrigin: true });
    if (route.kind === 'deny' || request.url !== new URL(verifiedOriginalUrl).href || !matchesRequestHost(request)) {
      return denyFeedRequest();
    }
    if (route.kind === 'legacy') return null;
    const canonical = new Request(route.url, { method: request.method, headers: request.headers, signal: request.signal });
    return await read(canonical, context) ?? denyFeedRequest();
  };
}

export { legacySemanticArchiveParams } from '../lib/feed-semantic-origin.mjs';

const feedHostname = 'feed.bittrees.org';
const feedPublications = new Set(Object.values(feedUrls));
const feedIngressStatuses = new Set([200, 304, 404, 405, 503]);
const artifactPath = /^\/(?:wire\.json|rss\.xml)(?:$|[\/;])/i;
const historyPath = /^\/history\.json(?:$|[\/;])/i;
const semanticPath = /^\/semantic\.json(?:$|[\/;])/i;
const historyUrl = 'https://feed.bittrees.org/history.json';
const internalPath = /^\/(?:__feed-byte-cache|watch-wire)(?:$|[\/;])/i;

function ingressUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 8192 || /[\x00-\x20#]/.test(raw)) return null;
  const target = /^https?:\/\/[^/\\?]+([/\\][^?]*)?/i.exec(raw);
  if (!target) return null;
  try {
    const url = new URL(raw);
    return { url, rawPath: target[1] || '/' };
  } catch {
    return null;
  }
}

function protectedFeedPath(ingress, origins, publicationPaths) {
  if (!ingress) return false;
  const host = ingress.url.hostname.replace(/\.+$/, '');
  const feedOrOrigin = host === feedHostname || origins.has(host);

  // This is a denial recognizer. Never use a decoded path to select content.
  // Provider target classification covers normalizations outside this recognizer.
  const paths = [ingress.rawPath, ingress.url.pathname];
  for (let depth = 0; depth < 3; depth++) {
    for (let index = 0; index < paths.length; index++) {
      const path = paths[index].replaceAll('\\', '/').replace(/\/{2,}/g, '/');
      const resolved = new URL('https://feed.bittrees.org' + path).pathname;
      if ([path, resolved].some(p => internalPath.test(p) ||
          (feedOrOrigin && publicationPaths.some(pattern => pattern.test(p))))) return true;
      try {
        paths[index] = decodeURIComponent(path);
      } catch {
        if (feedOrOrigin) return true;
      }
    }
  }
  return false;
}

// Bind at trusted ingress before cache, normalization or any origin fallback.
// originalUrl and targetsProtectedOrigin are provider facts for this request,
// never derived from Host, Forwarded or an application header. The latter is
// the provider's classification of the resolved target, including aliases.
// A null result delegates only an affirmatively unrelated, unchanged request.
export function createFeedIngressGateway(options) {
  return bindFeedIngress(options);
}

// Dormant entry for a route owner who has installed both sides of the source scope.
export function createFeedSourceIngressGateway({
  sourcePublications, originHostnames, semanticArchiveEnabled = false, readRecentOverview, ...dependencies
}) {
  if (!semanticArchiveEnabled && readRecentOverview !== undefined) {
    throw new TypeError('Recent enrollment requires protected semantic ingress');
  }
  const scope = createFeedSourcePublicationScope(sourcePublications);
  const historyEnabled = (sourcePublications.registeredHistoryUrls?.length ?? 0) > 0;
  return bindFeedIngress({
    dispatch: bindFeedGateway(dependencies, scope, semanticArchiveEnabled, readRecentOverview), originHostnames,
  }, scope, { historyEnabled, semanticArchiveEnabled, readRecentOverview });
}

function bindFeedIngress({ dispatch, originHostnames = [] } = {}, feedSourceScope,
  { historyEnabled = false, semanticArchiveEnabled = false, readRecentOverview } = {}) {
  const origins = new Set(originHostnames.map(host => host.toLowerCase().replace(/\.+$/, '')));
  const publicationPaths = [artifactPath];
  if (historyEnabled) publicationPaths.push(historyPath);
  if (semanticArchiveEnabled) publicationPaths.push(semanticPath);
  return async function select(request, facts, context) {
    const original = ingressUrl(facts?.originalUrl);
    const effective = ingressUrl(request.url);
    const classified = typeof facts?.targetsProtectedOrigin === 'boolean';
    const protectedRoute = feedPublications.has(request.url) || facts?.targetsProtectedOrigin === true ||
      protectedFeedPath(original, origins, publicationPaths) || protectedFeedPath(effective, origins, publicationPaths);
    if (!protectedRoute) {
      return classified && original && effective && original.url.href === effective.url.href
        ? null : unavailableFeedRequest();
    }

    if (!original || request.url !== facts.originalUrl || !matchesRequestHost(request)) return denyFeedRequest();
    const selected = feedSourceScope?.select(facts.originalUrl);
    if (historyEnabled && original.url.origin + original.url.pathname === historyUrl && selected) {
      if (!classified) return unavailableFeedRequest();
      if (selected.kind === 'invalid') {
        return new Response(null, { status: selected.status, headers: feedNoStoreHeaders });
      }
      // Only a positively classified unchanged out-of-cohort URL may use the
      // separately authenticated legacy origin. A selected publication never may.
      if (selected.kind === 'unregistered' && facts.targetsProtectedOrigin === false) return null;
    }
    if (semanticArchiveEnabled && semanticPath.test(original.url.pathname) && !classified) return unavailableFeedRequest();
    const semantic = semanticArchiveEnabled
      ? await selectFeedSemanticRoute(facts.originalUrl, readRecentOverview, request.signal) : null;
    if (semantic?.kind === 'deny') return semantic.status === 503 ? unavailableFeedRequest() : denyFeedRequest();
    if (semantic?.kind === 'legacy') {
      if (!classified) return unavailableFeedRequest();
      return facts.targetsProtectedOrigin === false ? null : denyFeedRequest();
    }
    const canonicalUrl = semantic?.kind === 'publication' ? semantic.url
      : selected?.url ?? (feedPublications.has(facts.originalUrl) ? facts.originalUrl : null);
    if (!canonicalUrl) return denyFeedRequest();
    if (!classified || typeof dispatch !== 'function') return unavailableFeedRequest();
    try {
      const selectedRequest = canonicalUrl === request.url ? request
        : new Request(canonicalUrl, { method: request.method, headers: request.headers, signal: request.signal });
      const result = await dispatch(selectedRequest, context);
      // The exact dispatcher has no approved redirect or origin-fallback outcome.
      return result instanceof Response && feedIngressStatuses.has(result.status) ? result : unavailableFeedRequest();
    } catch {
      return unavailableFeedRequest();
    }
  };
}
