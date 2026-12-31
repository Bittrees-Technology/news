import { unavailableFeedRequest, withinFeedDeadline } from '../edge/feed-wire.mjs';
import { createFeedSourcePublicationScope } from './news-publication-authority.mjs';
import { selectSemanticArchiveRequest, semanticRecentUrl } from './news-semantic-archive-scope.mjs';

const artifactUrls = new Map([
  ['wire.json', 'https://feed.bittrees.org/wire.json'],
  ['rss.xml', 'https://feed.bittrees.org/rss.xml'],
]);

/**
 * @typedef {(request: Request, signal?: AbortSignal) => Promise<{
 *   originalUrl: string, targetUrl: string, method: string, expiresAt: number
 * } | null>} VerifyFeedOrigin
 */

async function verifiedOriginalUrl(request, url, target, verify, clock, signal) {
  if (!verify || url.protocol !== 'https:' || url.hash ||
      target !== url.origin + url.pathname || !['GET', 'HEAD'].includes(request.method)) return null;
  const host = request.headers.get('Host')?.toLowerCase();
  if (host && host !== url.host && host !== url.host + ':443') return null;

  try {
    const proof = await (signal ? verify(request, signal) : verify(request));
    if (!proof || proof.targetUrl !== request.url || proof.method !== request.method ||
        !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= clock()) return null;
    return proof.originalUrl;
  } catch {
    return null;
  }
}

// The installed caller supplies a durable enrollment read outside publisher restores.
// Missing or reverted state after installation cannot reopen the legacy reader.
export async function readRecentSemanticEnrollment(readRecentOverview, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(600)]);
  try {
    const value = await withinFeedDeadline(deadline, () => readRecentOverview(deadline));
    return value === 'enrolled' || value === 'withheld' ? value : null;
  } catch {
    return null;
  }
}

export async function selectFeedSemanticRoute(original, readRecentOverview, signal, routesToSemanticOrigin = false) {
  const options = { routesToSemanticOrigin };
  if (readRecentOverview === undefined) return selectSemanticArchiveRequest(original, options);
  const candidate = selectSemanticArchiveRequest(original, { ...options, recentOverview: 'enrolled' });
  if (candidate.kind !== 'publication' || candidate.url !== semanticRecentUrl) return candidate;
  const recentOverview = await readRecentSemanticEnrollment(readRecentOverview, signal);
  return selectSemanticArchiveRequest(original, { ...options, recentOverview });
}

export function legacySemanticArchiveParams(verifiedOriginalUrl) {
  const route = selectSemanticArchiveRequest(verifiedOriginalUrl, { routesToSemanticOrigin: true });
  return route.kind === 'legacy' ? new URL(verifiedOriginalUrl).searchParams : null;
}

/**
 * The trusted provider adapter verifies per-request provenance out of band.
 * Its receipt must preserve the external URL before normalization and bind it
 * to the exact origin request URL, method and expiry. Header text alone is
 * never a receipt. The configured target is the query-free HTTPS origin URL.
 * @param {{
 *   enabled?: boolean,
 *   target?: string,
 *   verify?: VerifyFeedOrigin,
 *   readRecentOverview?: (signal: AbortSignal) => Promise<'enrolled' | 'withheld' | null>,
 *   clock?: () => number
 * }} [options]
 */
export function createFeedSemanticOriginGate({ enabled = false, target, verify, readRecentOverview, clock = Date.now } = {}) {
  if (!enabled && readRecentOverview !== undefined) throw new TypeError('Recent enrollment requires the semantic origin gate');
  return async function semanticOriginParams(request) {
    const url = new URL(request.url);
    if (!enabled) return url.searchParams;
    if (request.signal.aborted || request.headers.has('Range')) return null;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(600)]);
    try {
      const original = await withinFeedDeadline(signal,
        () => verifiedOriginalUrl(request, url, target, verify, clock, signal));
      if (signal.aborted || original === null) return null;
      const route = await selectFeedSemanticRoute(original, readRecentOverview, request.signal, true);
      if (route.kind === 'deny' && route.status === 503) return unavailableFeedRequest();
      return route.kind === 'legacy' ? new URL(original).searchParams : null;
    } catch {
      return null;
    }
  };
}

/**
 * When an asset moves to the approved edge publication, the resolved legacy
 * handler may accept only a separately authenticated source-filtered hop.
 * Provider commitment and filtered-route coverage are activation prerequisites.
 * @param {{
 *   protectedAssets?: ReadonlyArray<'wire.json' | 'rss.xml'>,
 *   targets?: Readonly<Record<string, string>>,
 *   sourcePublications?: { publicSourceIds: string[], registeredSourceIds: string[] },
 *   verify?: VerifyFeedOrigin,
 *   clock?: () => number
 * }} [options]
 */
export function createFeedArtifactOriginGate({ protectedAssets = [], targets = {}, sourcePublications, verify, clock = Date.now } = {}) {
  const protectedTargets = new Map(protectedAssets.map(asset => [asset, targets[asset]]));
  if ([...protectedTargets.keys()].some(asset => !artifactUrls.has(asset))) {
    throw new TypeError('Unknown Feed artifact origin scope');
  }

  const sourceScope = sourcePublications === undefined ? undefined : createFeedSourcePublicationScope(sourcePublications);
  if (sourceScope && protectedTargets.size !== artifactUrls.size) {
    throw new TypeError('Feed source publication requires both artifact origin gates');
  }

  return async function artifactOriginParams(request, asset) {
    const url = new URL(request.url);
    if (!protectedTargets.has(asset)) return { params: url.searchParams, noStore: false };
    if (request.signal.aborted || request.headers.has('Range')) return null;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(600)]);
    let original;
    try {
      original = await withinFeedDeadline(signal,
        () => verifiedOriginalUrl(request, url, protectedTargets.get(asset), verify, clock, signal));
    } catch {
      return null;
    }
    const prefix = artifactUrls.get(asset) + '?';
    if (signal.aborted || typeof original !== 'string' ||
        /[\x00-\x20#]/.test(original) || !original.startsWith(prefix)) return null;

    if (sourceScope && sourceScope.select(original)?.kind !== 'unregistered') return null;
    const params = new URLSearchParams(original.slice(prefix.length));
    return params.get('source') ? { params, noStore: true } : null;
  };
}

export const feedArtifactOriginParams = createFeedArtifactOriginGate();

const historyUrl = 'https://feed.bittrees.org/history.json';

// This is the origin-side barrier for the exact, fixed History cohort.
// Its verifier supplies authenticated original URL facts independently of the edge reader.
export function createFeedHistoryOriginGate({ target, sourcePublications, verify, clock = Date.now } = {}) {
  const scope = sourcePublications === undefined ? undefined : createFeedSourcePublicationScope(sourcePublications);
  const enabled = scope && sourcePublications.registeredHistoryUrls?.length > 0;
  return async function historyOriginParams(request) {
    const url = new URL(request.url);
    if (!enabled) return { params: url.searchParams, noStore: false };
    if (request.signal.aborted || request.headers.has('Range')) return null;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(600)]);
    try {
      const original = await withinFeedDeadline(signal,
        () => verifiedOriginalUrl(request, url, target, verify, clock, signal));
      if (signal.aborted || typeof original !== 'string' ||
          (original !== historyUrl && !original.startsWith(historyUrl + '?'))) return null;
      const selection = scope.select(original);
      if (selection?.kind === 'invalid') return { status: selection.status, noStore: true };
      return selection?.kind === 'unregistered' ? { params: new URL(original).searchParams, noStore: true } : null;
    } catch {
      return null;
    }
  };
}

export const feedHistoryOriginParams = createFeedHistoryOriginGate();

// The origin keeps its existing behavior until the verified provider binding is installed.
export const feedSemanticOriginParams = createFeedSemanticOriginGate();
