export const semanticArchiveUrl = 'https://feed.bittrees.org/semantic.json?view=map&window=all';
const feedPath = 'https://feed.bittrees.org/semantic.json';
const dayUs = 86_400_000_000;
const baselineDays = 7;
const readinessMs = 600_000;
const integer = value => Number.isSafeInteger(value) && value >= 0;

function recognizableSemanticPath(rawUrl) {
  try {
    const url = new URL(rawUrl);
    // Detect common aliases for early denial. The origin handler's unconditional
    // guard covers aliases that a particular provider resolves differently.
    const decoded = decodeURIComponent(url.pathname).replaceAll('\\', '/').replace(/\/{2,}/g, '/');
    const normalized = new URL('https://feed.bittrees.org' + decoded).pathname.replace(/\/+$/, '');
    return normalized === '/semantic.json' || normalized === '/watch-wire/semantic.json';
  } catch {
    return false;
  }
}

// rawUrl must be the trusted external URL before an origin rewrite or path
// normalization. An origin caller marks that this is the resolved semantic
// handler even if the spelling does not match the early-denial recognizer.
// Neither parameter may be reconstructed from user-supplied forwarding headers.
export function selectSemanticArchiveRequest(rawUrl, {routesToSemanticOrigin = false} = {}) {
  const exactPath = typeof rawUrl === 'string' && !rawUrl.includes('#') && !/[\x00-\x20]/.test(rawUrl) &&
    (rawUrl === feedPath || rawUrl.startsWith(feedPath + '?'));
  if (!exactPath) {
    if (routesToSemanticOrigin || recognizableSemanticPath(rawUrl)) return {kind: 'deny', status: 404};
    return {kind: 'outside'};
  }

  const params = new URLSearchParams(rawUrl.slice(feedPath.length));
  const window = params.get('window');
  // Keep the original URL for legacy handling, including invalid source or
  // window validation and first-parameter precedence. Never delegate this kind
  // of request after a canonical publication decision is selected.
  if (params.has('source') || params.get('view') !== 'map' || (window !== null && window !== 'all')) return {kind: 'legacy'};
  return {kind: 'publication', url: semanticArchiveUrl};
}

// The existing scorer uses elapsed-second day buckets and a strict ten-minute
// readiness limit. All inputs must come from the same authorized source snapshot
// used to compute the body. `policyValidThrough` is an additional publisher bound.
// Round down microseconds so a wall-clock lease can never extend past a boundary.
export function semanticArchiveValidThrough({snapshotAtUs, policyValidThrough, ready, indexUpdatedAtMs, focusReports, focusPublishedAtUs}) {
  if (!integer(snapshotAtUs) || !integer(policyValidThrough) || typeof ready !== 'boolean' ||
      !integer(focusReports) || !focusPublishedAtUs || typeof focusPublishedAtUs[Symbol.iterator] !== 'function') return null;
  const snapshotAtMs = Math.floor(snapshotAtUs / 1000);
  let end = policyValidThrough;
  if (ready) {
    if (!integer(indexUpdatedAtMs) || indexUpdatedAtMs > snapshotAtMs || !integer(indexUpdatedAtMs + readinessMs)) return null;
    end = Math.min(end, indexUpdatedAtMs + readinessMs);
  }
  let observed = 0;
  for (const publishedAtUs of focusPublishedAtUs) {
    observed++;
    if (observed > focusReports || !integer(publishedAtUs)) return null;
    const bucket = Math.floor((snapshotAtUs - publishedAtUs) / dayUs);
    if (bucket > baselineDays) continue;
    const next = publishedAtUs + Math.max(0, bucket + 1) * dayUs;
    if (!integer(next)) return null;
    end = Math.min(end, Math.floor(next / 1000));
  }
  return observed === focusReports && end > snapshotAtMs ? end : null;
}
