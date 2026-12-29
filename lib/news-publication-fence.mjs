import {canonical, hasPublicationValidityBoundary, isSemanticOverviewVariant, publicationRoute} from './news-publication-authority.mjs';

const headKeys = ['incarnation', 'generation', 'epoch', 'policyDigest', 'status', 'releaseId', 'manifest'];
const planKeys = ['operationId', 'expectedSourceRevision', 'expectedGeneration', 'sourceRevision', 'heads'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const cid = /^bafybei[a-z2-7]{52}$/;
const matches = (expression, value) => typeof value === 'string' && expression.exec(value)?.[0] === value;
const integer = value => Number.isSafeInteger(value) && value > 0;
const equal = (a, b) => canonical(a) === canonical(b);
const unavailable = () => Error('Publication fence is unavailable');

function exact(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validManifest(file) {
  return exact(file, ['cid', 'digest', 'bytes']) && matches(cid, file.cid) && matches(digest, file.digest) &&
    integer(file.bytes) && file.bytes <= 8192;
}

// Store operations must be linearizable, authenticated, and outside publisher
// restores. CAS writes the entire cohort and advances its opaque revision once.
// Source install must condition on its prior revision and write the entire cohort
// in one transaction. Its readback must represent current state, not journal history.
export function createPublicationFence({urls, store, source, feedSourceScope = undefined}) {
  const routes = urls.map(url => publicationRoute(url, feedSourceScope));
  const variants = routes.map(route => route.variant).sort();
  if (!equal(variants, ['rss', 'wire']) && !equal(variants, ['permalink']) &&
      !equal(variants, ['briefing-list']) && !equal(variants, ['history']) &&
      !(variants.length === 1 && isSemanticOverviewVariant(variants[0]))) throw unavailable();
  if (routes.length === 2 && new URL(routes[0].url).search !== new URL(routes[1].url).search) throw unavailable();
  const members = routes.map(route => route.url);
  const hasValidityBoundary = hasPublicationValidityBoundary(variants[0]);
  const scopeHeadKeys = hasValidityBoundary ? [...headKeys, 'validThrough'] : headKeys;

  function cohort(heads) {
    if (!exact(heads, members)) throw unavailable();
    const first = heads[members[0]];
    for (const head of Object.values(heads)) {
      if (!exact(head, scopeHeadKeys) || !matches(uuid, head.incarnation) || !integer(head.generation) ||
          !integer(head.epoch) || !matches(digest, head.policyDigest) || head.incarnation !== first.incarnation ||
          head.generation !== first.generation || head.epoch !== first.epoch || head.policyDigest !== first.policyDigest ||
          head.status !== first.status) throw unavailable();
      if (head.status === 'published') {
        if (!matches(uuid, head.releaseId) || !validManifest(head.manifest) ||
            (hasValidityBoundary && !integer(head.validThrough))) throw unavailable();
      } else if (head.status !== 'withheld' || head.releaseId !== null || head.manifest !== null ||
                 (hasValidityBoundary && head.validThrough !== null)) throw unavailable();
    }
    return first;
  }

  async function snapshot(signal) {
    signal.throwIfAborted();
    const row = await store.read({signal});
    signal.throwIfAborted();
    if (!row?.revision || !['current', 'pending'].includes(row.value?.phase)) throw unavailable();
    return row;
  }

  async function replace(row, next, signal) {
    signal.throwIfAborted();
    if (await store.compareAndSwap({revision: row.revision, next, signal}) !== true) throw unavailable();
    signal.throwIfAborted();
  }

  return {
    async readFence({url, signal}) {
      const {value} = await snapshot(signal);
      if (value.phase !== 'current' || !members.includes(url)) throw unavailable();
      cohort(value.heads);
      return structuredClone(value.heads[url]);
    },

    // Close the public gate before any editorial or publisher source commit. The
    // caller must reconcile an uncertain begin and must not apply the source itself.
    async begin(input, signal) {
      const plan = structuredClone(input);
      if (!exact(plan, planKeys) || !matches(uuid, plan.operationId) || !integer(plan.expectedGeneration) ||
          !matches(digest, plan.expectedSourceRevision) || !matches(digest, plan.sourceRevision)) throw unavailable();
      const target = cohort(plan.heads);
      const row = await snapshot(signal);
      const {value} = row;
      if (value.operation?.operationId === plan.operationId) {
        if (!equal(value.operation, plan)) throw unavailable();
        return value.phase;
      }
      if (value.phase !== 'current') throw unavailable();
      const previous = cohort(value.heads);
      if (plan.expectedGeneration !== previous.generation || plan.expectedSourceRevision !== value.sourceRevision ||
          target.incarnation !== previous.incarnation || target.generation !== previous.generation + 1 ||
          target.epoch < previous.epoch || (target.status === 'withheld' && target.epoch <= previous.epoch) ||
          (target.status === 'published' && members.some(url => plan.heads[url].releaseId === value.heads[url].releaseId))) throw unavailable();
      await replace(row, {phase: 'pending', operation: plan}, signal);
      return 'pending';
    },

    // Resume exactly one operation. Unknown readback or a lost response leaves
    // the fence closed. A committed source operation is never blindly replayed.
    async reconcile(operationId, signal) {
      const row = await snapshot(signal);
      const {value} = row, plan = value.operation;
      if (!matches(uuid, operationId) || plan?.operationId !== operationId) throw unavailable();
      if (value.phase === 'current') return 'current';
      cohort(plan.heads);
      const readback = () => source.readCurrentInstall({operationId, signal});
      let installed = await readback();
      if (installed === null) {
        signal.throwIfAborted();
        await source.installIfCurrent({plan: structuredClone(plan), signal});
        installed = await readback();
      }
      if (!installed || !equal(installed, {operationId, sourceRevision: plan.sourceRevision, heads: plan.heads})) throw unavailable();
      await replace(row, {phase: 'current', operation: plan, sourceRevision: plan.sourceRevision, heads: plan.heads}, signal);
      return 'current';
    },
  };
}
