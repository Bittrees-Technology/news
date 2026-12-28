import { createPublicationObserver } from '../lib/news-publication-authority.mjs';
import { selectSemanticArchiveRequest, semanticArchiveUrl } from '../lib/news-semantic-archive-scope.mjs';
import { createFeedRssHandler, createFeedSemanticArchiveHandler, createFeedWireHandler, denyFeedRequest, feedUrls, unavailableFeedRequest } from './feed-wire.mjs';

export const feedPayloadCacheName = 'bittrees-feed-payload-v1';

function bindFeedReader({ authority = {}, mirrors, cacheStorage, recordFirstServe, shouldRetryFirstServe, clock = Date.now }) {
  const stores = new Map(mirrors);
  const mirrorIds = [...stores.keys()];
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
  return function reader(url, createHandler) {
    let observer;
    const observe = async request => {
      observer ??= createPublicationObserver({ url, publicKeySpki, mirrors: mirrorIds, clock,
        readCurrent, readFence, readManifest });
      return (await observer)(request);
    };
    return createHandler({ observe, mirrors: stores, cache, recordFirstServe, shouldRetryFirstServe, clock });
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
  const reader = bindFeedReader(dependencies);
  const routes = new Map([
    [feedUrls.wire, reader(feedUrls.wire, createFeedWireHandler)],
    [feedUrls.rss, reader(feedUrls.rss, createFeedRssHandler)],
  ]);
  return async function dispatch(request, context) {
    const handler = routes.get(request.url);
    if (!handler) return null;
    if (!matchesRequestHost(request)) return denyFeedRequest();
    return handler(request, context);
  };
}


// Explicit entry for a provider-identified semantic request. The router must
// supply the original external URL out of band, before normalization and cache.
// Missing provenance and any publication decision are terminal at this entry.
export function createFeedSemanticArchiveGateway(dependencies) {
  const read = bindFeedReader({ ...dependencies, recordFirstServe: undefined })(semanticArchiveUrl, createFeedSemanticArchiveHandler);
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

function protectedFeedPath(ingress, origins) {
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
      if ([path, resolved].some(p => internalPath.test(p) || (feedOrOrigin && artifactPath.test(p)))) return true;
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
export function createFeedIngressGateway({ dispatch, originHostnames = [] } = {}) {
  const origins = new Set(originHostnames.map(host => host.toLowerCase().replace(/\.+$/, '')));
  return async function select(request, facts, context) {
    const original = ingressUrl(facts?.originalUrl);
    const effective = ingressUrl(request.url);
    const classified = typeof facts?.targetsProtectedOrigin === 'boolean';
    const protectedRoute = feedPublications.has(request.url) || facts?.targetsProtectedOrigin === true ||
      protectedFeedPath(original, origins) || protectedFeedPath(effective, origins);
    if (!protectedRoute) {
      return classified && original && effective && original.url.href === effective.url.href
        ? null : unavailableFeedRequest();
    }

    if (!original || !feedPublications.has(facts.originalUrl) || request.url !== facts.originalUrl ||
        !matchesRequestHost(request)) return denyFeedRequest();
    if (!classified || typeof dispatch !== 'function') return unavailableFeedRequest();
    try {
      const result = await dispatch(request, context);
      // The exact dispatcher has no approved redirect or origin-fallback outcome.
      return result instanceof Response && feedIngressStatuses.has(result.status) ? result : unavailableFeedRequest();
    } catch {
      return unavailableFeedRequest();
    }
  };
}
