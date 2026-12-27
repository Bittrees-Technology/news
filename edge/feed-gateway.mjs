import { createPublicationObserver } from '../lib/news-publication-authority.mjs';
import { selectSemanticArchiveRequest, semanticArchiveUrl } from '../lib/news-semantic-archive-scope.mjs';
import { createFeedRssHandler, createFeedSemanticArchiveHandler, createFeedWireHandler, denyFeedRequest, feedUrls } from './feed-wire.mjs';

export const feedPayloadCacheName = 'bittrees-feed-payload-v1';

function bindFeedReader({ authority = {}, mirrors, cacheStorage, recordFirstServe, clock = Date.now }) {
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
    return createHandler({ observe, mirrors: stores, cache, recordFirstServe, clock });
  };
}

function matchesRequestHost(request) {
  const host = request.headers.get('Host')?.toLowerCase();
  const routedHost = new URL(request.url).host;
  return !host || host === routedHost || host === routedHost + ':443';
}

// Standalone integration for trusted HTTP routing. An unowned URL returns null so the
// edge owner can route it separately. A selected URL never falls back to another origin.
// HTTP response caching must not run ahead of this gateway.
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

// A mounted origin must authenticate the external request before calling this
// seam and must consume these params instead of the rewritten request query.
export function legacySemanticArchiveParams(verifiedOriginalUrl) {
  const route = selectSemanticArchiveRequest(verifiedOriginalUrl, { routesToSemanticOrigin: true });
  return route.kind === 'legacy' ? new URL(verifiedOriginalUrl).searchParams : null;
}
