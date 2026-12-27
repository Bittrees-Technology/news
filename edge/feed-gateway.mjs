import { createPublicationObserver } from '../lib/news-publication-authority.mjs';
import { createFeedRssHandler, createFeedWireHandler, denyFeedRequest, feedUrls } from './feed-wire.mjs';

export const feedPayloadCacheName = 'bittrees-feed-payload-v1';

// Standalone integration for trusted HTTP routing. An unowned URL returns null so the
// edge owner can route it separately. A selected URL never falls back to another origin.
// HTTP response caching must not run ahead of this gateway.
export function createFeedGateway({ authority = {}, mirrors, cacheStorage, recordFirstServe, clock = Date.now }) {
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
  function reader(url, createHandler) {
    let observer;
    const observe = async request => {
      observer ??= createPublicationObserver({ url, publicKeySpki, mirrors: mirrorIds, clock,
        readCurrent, readFence, readManifest });
      return (await observer)(request);
    };
    return createHandler({ observe, mirrors: stores, cache, recordFirstServe, clock });
  }
  const routes = new Map([
    [feedUrls.wire, reader(feedUrls.wire, createFeedWireHandler)],
    [feedUrls.rss, reader(feedUrls.rss, createFeedRssHandler)],
  ]);
  return async function dispatch(request, context) {
    const handler = routes.get(request.url);
    if (!handler) return null;
    const host = request.headers.get('Host')?.toLowerCase();
    const routedHost = new URL(request.url).host;
    if (host && host !== routedHost && host !== routedHost + ':443') return denyFeedRequest();
    return handler(request, context);
  };
}
