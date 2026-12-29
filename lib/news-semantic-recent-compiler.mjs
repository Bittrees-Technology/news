import {describeFile, publicationRoute} from './news-publication-authority.mjs';
import {semanticRecentUrl, semanticRecentValidThrough} from './news-semantic-archive-scope.mjs';

const decoder = new TextDecoder('utf-8', {fatal: true});
const maxBodyBytes = 60_000;
const validRevision = /^[a-f0-9]{64}$/;
const unavailable = () => Error('Approved recent semantic projection is unavailable');

// Called by a dormant publisher only. The port must compile the existing
// overview and its exact approval/membership evidence in one source snapshot.
// Cached coverage and independently captured clocks cannot implement it.
export async function compileRecentSemanticOverview(readProjectionCut) {
  const scope = publicationRoute(semanticRecentUrl);
  const cut = await readProjectionCut(scope);
  if (cut?.url !== scope.url || typeof cut.sourceRevision !== 'string' || cut.sourceRevision.length !== 64 ||
      !validRevision.test(cut.sourceRevision) ||
      !(cut.body instanceof Uint8Array) || !cut.body.length || cut.body.length > maxBodyBytes) throw unavailable();

  const body = Uint8Array.from(cut.body);
  let value;
  try { value = JSON.parse(decoder.decode(body)); }
  catch { throw unavailable(); }
  if (value?.window !== '72h' || typeof value.ready !== 'boolean' || value.ready !== cut.ready ||
      !Number.isSafeInteger(value.coverage?.briefings) || value.coverage.briefings !== cut.membership?.count ||
      !(value.focus === null ? cut.focus?.reports === 0 : value.focus?.reports === cut.focus?.reports) ||
      !Array.isArray(value.connections) || !Array.isArray(value.pairConnections)) throw unavailable();

  const validThrough = semanticRecentValidThrough(cut);
  if (validThrough === null) throw unavailable();
  return {scope, sourceRevision: cut.sourceRevision, snapshotAtUs: cut.snapshotAtUs, validThrough,
    artifact: await describeFile(body), body};
}
