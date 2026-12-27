import {
  createFeedRssHandler, createFeedWireHandler, denyFeedRequest, feedUrls, hasFeedManifest,
  isFreshFeedDecision, isWithheldFeedDecision, matchesFeedFile, maximumFeedFileBytes,
} from './feed-wire.mjs';

const variantByUrl = new Map([[feedUrls.wire, 'wire'], [feedUrls.rss, 'rss']]);
const identityFields = ['url', 'variant', 'incarnation', 'epoch', 'policyDigest', 'releaseId'];
export const feedPayloadCacheName = 'bittrees-feed-payload-v1';
const maximumDecisionBytes = 4_096;

function distinctApprovedMirrors(ids, approved) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= approved.size &&
    new Set(ids).size === ids.length && ids.every(id => approved.has(id));
}

// News supplies fixed transports and a verifier for the agreed envelope. The verifier
// must check the trusted signer, signature, issuer, audience and domain before yielding
// a normalized decision or manifest. The gateway never signs or discovers any release.
function createObserver({ readCurrent, readManifest, verifyCurrent, verifyManifest }, mirrors, clock) {
  const manifestByRequest = new WeakMap();
  return async ({ url, nonce, signal }) => {
    const variant = variantByUrl.get(url);
    const envelope = await readCurrent({ url, variant, nonce, maximumBytes: maximumDecisionBytes, signal });
    signal.throwIfAborted();
    if (!(envelope instanceof Uint8Array) || !envelope.length || envelope.length > maximumDecisionBytes) {
      throw Error('Feed decision size is invalid');
    }
    const decision = structuredClone(await verifyCurrent(envelope));
    signal.throwIfAborted();
    if (!isFreshFeedDecision(decision, url, nonce, clock()) || decision.variant !== variant) {
      throw Error('Feed decision is for a different request');
    }
    if (isWithheldFeedDecision(decision)) return { ...decision, artifact: null };
    if (!hasFeedManifest(decision) || !distinctApprovedMirrors(decision.availableMirrors, mirrors)) {
      throw Error('Feed reference or custody is unavailable');
    }

    const { manifestCid, manifestDigest, releaseId, incarnation, epoch } = decision;
    const prior = manifestByRequest.get(signal);
    let manifest;
    if (prior?.cid === manifestCid && prior.digest === manifestDigest) {
      manifest = prior.manifest;
    } else {
      const bytes = await readManifest({ cid: manifestCid, releaseId, incarnation, epoch,
        maximumBytes: maximumFeedFileBytes, signal });
      signal.throwIfAborted();
      if (!await matchesFeedFile(bytes, manifestCid, manifestDigest)) throw Error('Feed manifest bytes do not match');
      manifest = structuredClone(await verifyManifest(bytes));
      signal.throwIfAborted();
    }
    if (manifest?.version !== 1 || manifest.status !== 'approved' ||
        !identityFields.every(field => manifest[field] === decision[field]) || manifest.artifact?.variant !== variant ||
        !distinctApprovedMirrors(manifest.approvedMirrors, mirrors) || manifest.approvedMirrors.length < 2 ||
        !decision.availableMirrors.every(id => manifest.approvedMirrors.includes(id))) {
      throw Error('Feed manifest does not approve this representation and its custody');
    }
    manifestByRequest.set(signal, { cid: manifestCid, digest: manifestDigest, manifest });
    return { ...decision, artifact: manifest.artifact };
  };
}

// Standalone integration for trusted HTTP routing. An unowned URL returns null so the
// edge owner can route it separately. A selected URL never falls back to another origin.
// HTTP response caching must not run ahead of this gateway.
export function createFeedGateway({ authority, mirrors, cacheStorage, recordFirstServe, clock = Date.now }) {
  const stores = new Map(mirrors);
  const observe = createObserver(authority, stores, clock);
  const cache = {
    async match(key) { return (await cacheStorage.open(feedPayloadCacheName)).match(key); },
    async put(key, value) { await (await cacheStorage.open(feedPayloadCacheName)).put(key, value); },
  };
  const deps = { observe, mirrors: stores, cache, recordFirstServe, clock };
  const routes = new Map([
    [feedUrls.wire, createFeedWireHandler(deps)],
    [feedUrls.rss, createFeedRssHandler(deps)],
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
