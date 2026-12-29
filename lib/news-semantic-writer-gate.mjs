import {isDeepStrictEqual as same} from 'node:util';

export const semanticWriterScopes = [
  'https://feed.bittrees.org/semantic.json?view=map&window=all',
  'https://feed.bittrees.org/semantic.json?view=map&window=72h',
];
const unavailable = () => Error('Semantic source gate is unavailable');
async function bounded(signal, work) {
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(1500)]);
  let abort=()=>{};
  try {
    deadline.throwIfAborted();
    const timeout=new Promise((_,reject)=>{
      abort=()=>reject(unavailable());
      deadline.addEventListener('abort',abort,{once:true});
    });
    const value=await Promise.race([work(deadline),timeout]);
    deadline.throwIfAborted();
    return value;
  } finally { deadline.removeEventListener('abort',abort); }
}
const digest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const uuid = value => typeof value === 'string' && value.length === 36 && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
export const semanticScopedIdentity = (url, head) => ({
  url, incarnation: head.incarnation, generation: head.generation, epoch: head.epoch,
  releaseId: head.releaseId, policyDigest: head.policyDigest, manifestCid: head.manifest?.cid,
  manifestDigest: head.manifest?.digest, validThrough: head.validThrough,
});
const positiveHead = head => head?.status === 'published' && uuid(head.incarnation) && uuid(head.releaseId) &&
  positive(head.generation) && positive(head.epoch) && positive(head.validThrough) &&
  digest(head.policyDigest) && digest(head.manifest?.digest) && head.manifest?.cid?.length === 59 &&
  /^bafybei[a-z2-7]{52}$/.test(head.manifest.cid);

// Prototype for the additional negative gate. Each URL still needs its own
// current signed head. Store CAS and reads must be linearizable and outside
// the publisher restore domain. No route or writer is mounted.
export function createSemanticWriterGate({store, readCurrentCommit, readScopedInstall, clock = Date.now}) {
  async function read(signal) {
    signal.throwIfAborted();
    const row = await bounded(signal,deadline=>store.read(deadline));
    signal.throwIfAborted();
    if (!row?.revision || !positive(row.value?.epoch) || !uuid(row.value.incarnation)) throw unavailable();
    return row;
  }
  async function replace(row, next, signal) {
    signal.throwIfAborted();
    if (await bounded(signal,deadline=>store.compareAndSwap({revision:row.revision,next,signal:deadline})) !== true) throw unavailable();
    signal.throwIfAborted();
  }
  function isOpen(value) {
    return value.phase === 'open' && digest(value.sourceRevision) &&
      positive(value.validThrough) && value.validThrough > clock();
  }

  return {
    readControl:read,
    async requireClosed(intent,signal) {
      const row=await read(signal);
      if(row.value.phase!=='closed'||!same(row.value.intent,intent))throw unavailable();
      return row.value;
    },
    async close(command, signal) {
      const {operationId, intentDigest, expectedEpoch, expectedSourceRevision} = command;
      if (!uuid(operationId) || !digest(intentDigest) || !positive(expectedEpoch) || !digest(expectedSourceRevision)) throw unavailable();
      const intent = {operationId, intentDigest, expectedEpoch, expectedSourceRevision};
      const row = await read(signal);
      const value = row.value;
      if (value.phase === 'closed') {
        if (!same(value.intent, intent)) throw unavailable();
        return value;
      }
      if (value.phase !== 'open' || value.epoch !== expectedEpoch ||
          value.sourceRevision !== expectedSourceRevision || !positive(value.epoch + 1)) throw unavailable();
      const next = {phase: 'closed', incarnation: value.incarnation, epoch: value.epoch + 1, intent};
      await replace(row, next, signal);
      return next;
    },

    async install(operationId, signal) {
      const row = await read(signal);
      const closed = row.value;
      if (closed.phase === 'open' && closed.lastOperationId === operationId && isOpen(closed)) return closed;
      if (closed.phase !== 'closed' || closed.intent.operationId !== operationId) throw unavailable();
      const commit = await bounded(signal,deadline=>readCurrentCommit(closed,deadline));
      if (commit?.result !== 'committed' || commit.incarnation !== closed.incarnation || commit.epoch !== closed.epoch ||
          commit.operationId !== operationId || commit.intentDigest !== closed.intent.intentDigest ||
          commit.previousSourceRevision !== closed.intent.expectedSourceRevision ||
          commit.sourceRevision === commit.previousSourceRevision || !digest(commit.sourceRevision) ||
          !digest(commit.publicationRevision) || !positive(commit.validThrough) || commit.validThrough <= clock()) throw unavailable();
      const heads = [];
      for (const url of semanticWriterScopes) {
        const planned = commit.scopeInstalls?.[url];
        const installed = await bounded(signal,deadline=>readScopedInstall(url,deadline));
        if (installed?.sourceRevision !== commit.publicationRevision || installed.epoch !== closed.epoch ||
            installed.barrierIncarnation !== closed.incarnation || installed.mutationOperationId !== operationId ||
            installed.url !== url || !uuid(planned?.operationId) || installed.operationId !== planned.operationId ||
            !positiveHead(installed.head) || !same(semanticScopedIdentity(url, installed.head), planned.head)) throw unavailable();
        heads.push(semanticScopedIdentity(url, installed.head));
      }
      const validThrough = Math.min(commit.validThrough, ...heads.map(head => head.validThrough));
      if (validThrough <= clock() || !same(await bounded(signal,deadline=>readCurrentCommit(closed,deadline)), commit)) throw unavailable();
      if (validThrough <= clock()) throw unavailable();
      const current = {phase: 'open', lastOperationId: operationId, incarnation: closed.incarnation, epoch: closed.epoch,
        sourceRevision: commit.sourceRevision, validThrough, heads};
      await replace(row, current, signal);
      return current;
    },

    async readFence({url, signal}, readScopedFence) {
      if (!semanticWriterScopes.includes(url)) throw unavailable();
      const before = await read(signal);
      if (!isOpen(before.value)) throw unavailable();
      const head = await bounded(signal,deadline=>readScopedFence({url,signal:deadline}));
      if (!positiveHead(head) || !same(before.value.heads?.find(row => row.url === url), semanticScopedIdentity(url, head))) throw unavailable();
      const after = await read(signal);
      if (!isOpen(after.value) || after.revision !== before.revision) throw unavailable();
      return head;
    },
  };
}
