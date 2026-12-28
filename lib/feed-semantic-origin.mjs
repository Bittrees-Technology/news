import { selectSemanticArchiveRequest } from './news-semantic-archive-scope.mjs';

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
 *   verify?: (request: Request) => Promise<{
 *     originalUrl: string, targetUrl: string, method: string, expiresAt: number
 *   } | null>,
 *   clock?: () => number
 * }} [options]
 */
export function createFeedSemanticOriginGate({ enabled = false, target, verify, clock = Date.now } = {}) {
  return async function semanticOriginParams(request) {
    const url = new URL(request.url);
    if (!enabled) return url.searchParams;
    if (!verify || url.protocol !== 'https:' || url.hash ||
        target !== url.origin + url.pathname || !['GET', 'HEAD'].includes(request.method)) return null;
    const host = request.headers.get('Host')?.toLowerCase();
    if (host && host !== url.host && host !== url.host + ':443') return null;

    try {
      const proof = await verify(request);
      if (!proof || proof.targetUrl !== request.url || proof.method !== request.method ||
          !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= clock()) return null;
      return legacySemanticArchiveParams(proof.originalUrl);
    } catch {
      return null;
    }
  };
}

// The origin keeps its existing behavior until the verified provider binding is installed.
export const feedSemanticOriginParams = createFeedSemanticOriginGate();
