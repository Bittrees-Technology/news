import assert from 'node:assert/strict';
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {deserialize, serialize} from 'node:v8';
import test, {after} from 'node:test';
import {bindPermalinkAuthority, canonical, createPublicationObserver, describeFile, digest, domains, publicationRoute} from '../../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {createObjectCallBudget, createSyntheticCustody, createSyntheticFenceStore, createWorkerRequestBudget, limits} from '../../lib/news-synthetic-do.mjs';

import {briefingReleaseFixture} from '../../tests/briefing-release-fixture.ts';
import {finalBriefingResponse} from '../../lib/briefing-final-response.ts';

const guard = globalThis.permalinkFixture;
const restoreSocket = guard.enableSocketGuard();
const oldFetch = globalThis.fetch;
let outbound = 0;
globalThis.fetch = () => {outbound++; throw Error('Fixture outbound fetch denied');};
after(() => {
  restoreSocket();
  globalThis.fetch = oldFetch;
  assert.equal(guard.sql + guard.external + guard.pending.length + outbound, 0);
});

const keys = generateKeyPairSync('ed25519');
const publicKeySpki = keys.publicKey.export({type: 'spki', format: 'der'});
const keyId = await digest(publicKeySpki);
const seal = (domain, value) => Buffer.from(canonical({keyId, value,
  signature: sign(null, Buffer.from(domain + canonical(value)), keys.privateKey).toString('base64')}));
const startAt = Date.parse('2026-12-27T14:30:00Z');
const window = {startAt, expiresAt: startAt + 60_000};
const revisions = ['1'.repeat(64), '2'.repeat(64)];

function sqlite(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value BLOB NOT NULL)');
  t.after(() => db.close());
  const get = db.prepare('SELECT value FROM kv WHERE key=?');
  const put = db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const faults = {unavailable: false, loseAck: false};
  return {faults, storage: {
    kv: {
      get(key) {
        if (faults.unavailable) throw Error('Synthetic SQLite object unavailable');
        const row = get.get(key);
        return row ? deserialize(row.value) : undefined;
      },
      put(key, value) {put.run(key, serialize(value));},
    },
    transactionSync(callback) {
      db.exec('BEGIN IMMEDIATE');
      let value;
      try { value = callback(); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      if (faults.loseAck) {faults.loseAck = false; throw Error('Committed SQLite transaction acknowledgment lost');}
      return value;
    },
  }};
}

async function fixture(t) {
  const inner = briefingReleaseFixture();
  const {transport} = inner.dependency;
  const url = `https://news.bittrees.org/briefings/${inner.shortId}`;
  const signal = AbortSignal.timeout(2_500);
  const legacyCurrent = JSON.parse(await transport.current({shortId: inner.shortId, nonce: randomUUID()}, signal)).value;
  const lease = {epoch: legacyCurrent.epoch, releaseId: legacyCurrent.releaseId};
  const legacyManifest = await transport.pinnedFile(legacyCurrent.manifestCid, lease, {maximumBytes: limits.blobBytes, signal});
  const {displayCid} = JSON.parse(legacyManifest).value.entry;
  const display = Uint8Array.from(await transport.pinnedFile(displayCid, lease, {maximumBytes: limits.blobBytes, signal}));
  const displayRef = await describeFile(display);
  const legacyRef = await describeFile(legacyManifest);
  const mirrors = ['fixture-acer', 'fixture-offsite'];
  const scope = {version: 1, issuer: 'https://news.bittrees.org', ...publicationRoute(url)};
  const identity = {incarnation: randomUUID(), generation: 41, epoch: lease.epoch, policyDigest: legacyCurrent.policyDigest, releaseId: lease.releaseId};
  const manifest = seal(domains.manifest, {...scope, ...identity, kind: 'news-publication-manifest', artifact: legacyRef, custody: mirrors});
  const head = {...identity, status: 'published', manifest: await describeFile(manifest)};
  const next = {...head, generation: 42, epoch: head.epoch + 1, status: 'withheld', releaseId: null, manifest: null};
  const plan = {operationId: randomUUID(), expectedGeneration: 41, expectedSourceRevision: revisions[0],
    sourceRevision: revisions[1], heads: {[url]: next}};

  const fenceDb = sqlite(t), fileDb = sqlite(t), budgetDb = sqlite(t);
  const clock = () => startAt;
  const store = createSyntheticFenceStore(fenceDb.storage, {url, window}, clock);
  const custody = createSyntheticCustody(fileDb.storage, {descriptor: displayRef, window}, clock);
  const budget = createWorkerRequestBudget(budgetDb.storage, window, clock);
  const run = randomUUID();
  budget.initialize(run);
  const usage = [];
  let installs = 0;
  let storedSource = null;
  let bodyReads = 0;
  const source = {
    async readCurrentInstall({operationId}) {return storedSource?.operationId === operationId ? structuredClone(storedSource) : null;},
    async installIfCurrent({plan: accepted}) {
      assert.equal(accepted.expectedSourceRevision, revisions[0]);
      assert.equal(storedSource, null);
      installs++;
      inner.state.withheld = true;
      inner.state.epoch++;
      storedSource = {operationId: accepted.operationId, heads: structuredClone(accepted.heads), sourceRevision: accepted.sourceRevision};
    },
  };

  async function dispatch(runOne) {
    budget.reserveBeforeRequest(run);
    const calls = createObjectCallBudget(window, clock);
    const requestSignal = AbortSignal.timeout(2_500);
    const read = ({signal}) => calls.invoke({signal}, () => store.read({signal}));
    const swap = input => calls.invoke({signal: input.signal, writes: true}, () => store.compareAndSwap(input));
    const fence = createPublicationFence({urls: [url], store: {read, compareAndSwap: swap}, source});
    try {return await runOne({calls, requestSignal, fence, read, swap});}
    finally {usage.push(calls.totals());}
  }

  await dispatch(({calls, requestSignal}) => calls.invoke({writes: true, signal: requestSignal}, () =>
    store.seed({phase: 'current', heads: {[url]: head}, sourceRevision: revisions[0]}, requestSignal)));
  await dispatch(({calls, requestSignal}) => calls.invoke({writes: true, signal: requestSignal}, () => custody.seed(display, requestSignal)));

  const serve = () => dispatch(async ({calls, fence}) => {
    const observe = await createPublicationObserver({url, publicKeySpki, mirrors, clock,
      async readCurrent({nonce}) {
        const current = storedSource?.heads[url] ?? head;
        return seal(domains.current, {...scope, ...current, kind: 'news-current-publication', nonce,
          issuedAt: startAt, expiresAt: startAt + 1_000,
          availableMirrors: current.status === 'withheld' ? [] : ['fixture-offsite']});
      }, readFence: fence.readFence,
      async readManifest({cid}) {assert.equal(cid, head.manifest.cid); return Buffer.from(manifest);},
    });
    const legacy = {...transport, async pinnedFile(cid, lease, options) {
      assert.deepEqual(options.availableMirrors, ['fixture-offsite']);
      if (cid === legacyRef.cid) return Buffer.from(legacyManifest);
      const replica = await calls.invoke({signal: options.signal}, () => custody.read({...options, cid}));
      bodyReads++;
      assert.deepEqual(replica, display);
      return Buffer.from(replica);
    }};
    return finalBriefingResponse(new Request(url, {headers: {'If-None-Match': '"old"'}}), inner.shortId,
      {...inner.dependency, transport: bindPermalinkAuthority(url, observe, legacy)}, true);
  });
  return {fenceDb, fileDb, dispatch, plan, serve, usage, head, get installs() {return installs;},
    get bodyReads() {return bodyReads;}};
}

test('one permalink uses an exact immutable SQLite mirror and rejects a warmed request when the separate fence is unavailable', async t => {
  const f = await fixture(t);
  const served = await f.serve();
  assert.equal(served.status, 200);
  assert.match(await served.text(), /Synthetic approved English briefing/);
  assert.equal(f.bodyReads, 1);
  f.fenceDb.faults.unavailable = true;
  const denied = await f.serve();
  assert.equal(denied.status, 503);
  assert.doesNotMatch(await denied.text(), /Synthetic approved English briefing/);
  assert.equal(f.bodyReads, 1, 'No fallback reads while fence is unavailable');
});

test('lost begin and finish ACKs leave 42 canonical, reject 41 with fresh CAS, and never reopen the warmed permalink', async t => {
  const f = await fixture(t);
  assert.equal((await f.serve()).status, 200);
  const reads = f.bodyReads;
  f.fenceDb.faults.loseAck = true;
  await assert.rejects(f.dispatch(({fence, requestSignal}) => fence.begin(f.plan, requestSignal)), /acknowledgment lost/);
  assert.equal(f.installs, 0);
  assert.equal((await f.serve()).status, 503);
  assert.equal(f.bodyReads, reads);
  await assert.rejects(f.dispatch(async ({read, swap, requestSignal}) => {
    const fresh = await read({signal: requestSignal});
    const older = {...f.plan, heads: Object.fromEntries(Object.keys(f.plan.heads).map(url => [url, f.head]))};
    return swap({revision: fresh.revision, next: {phase: 'current', operation: older, sourceRevision: older.sourceRevision, heads: older.heads}, signal: requestSignal});
  }), /unavailable/);
  f.fenceDb.faults.loseAck = true;
  await assert.rejects(f.dispatch(({fence, requestSignal}) => fence.reconcile(f.plan.operationId, requestSignal)), /acknowledgment lost/);
  assert.equal(f.installs, 1);
  assert.equal(await f.dispatch(({fence, requestSignal}) => fence.reconcile(f.plan.operationId, requestSignal)), 'current');
  assert.equal(f.installs, 1);
  const denied = await f.serve();
  assert.equal(denied.status, 404);
  assert.doesNotMatch(await denied.text(), /Synthetic approved English briefing/);
  assert.equal(f.bodyReads, reads);
  const verified = await f.dispatch(({read, requestSignal}) => read({signal: requestSignal}));
  assert.equal(Object.values(verified.value.heads)[0].generation, 42);
  await assert.rejects(f.dispatch(async ({read, swap, requestSignal}) => {
    const fresh = await read({signal: requestSignal});
    const restored = {...f.plan, expectedGeneration: 42, expectedSourceRevision: revisions[1],
      heads: Object.fromEntries(Object.keys(f.plan.heads).map(url => [url, f.head]))};
    return swap({revision: fresh.revision, next: {phase: 'pending', operation: restored}, signal: requestSignal});
  }), /unavailable/);
  assert.ok(f.usage.every(u => u.calls <= limits.callsPerRequest && u.reads <= limits.readsPerRequest && u.writes <= limits.writesPerRequest));
});

test('durable launcher consumes slots before dispatch and never emits a 101st request after reload or loss', t => {
  const sqliteQuota = sqlite(t), id = randomUUID();
  let now = startAt, requests = 0;
  const make = () => createWorkerRequestBudget(sqliteQuota.storage, window, () => now);
  let launcher = make();
  launcher.initialize(id);
  for (let n = 0; n < 99; n++) {
    launcher.reserveBeforeRequest(id);
    requests++;
  }
  sqliteQuota.faults.loseAck = true;
  assert.throws(() => launcher.reserveBeforeRequest(id), /acknowledgment lost/);
  launcher = make();
  assert.throws(() => launcher.initialize(id), /unavailable/);
  assert.throws(() => launcher.reserveBeforeRequest(id), /unavailable/);
  assert.equal(requests, 99);
  const other = createWorkerRequestBudget(sqlite(t).storage, window, () => now);
  other.initialize(id);
  for (let n = 1; n <= 100; n++) assert.equal(other.reserveBeforeRequest(id), n);
  assert.throws(() => other.reserveBeforeRequest(id), /unavailable/);
  const expiring = createWorkerRequestBudget(sqlite(t).storage, window, () => now);
  expiring.initialize(id);
  now = window.expiresAt;
  assert.throws(() => expiring.reserveBeforeRequest(id), /unavailable/);
});

test('one-file custody rejects substitution, reseeding, an unapproved CID and a read above its byte budget', async t => {
  const file = Buffer.from('One synthetic immutable display');
  const descriptor = await describeFile(file);
  const object = sqlite(t);
  const clock = () => startAt;
  const custody = createSyntheticCustody(object.storage, {descriptor, window}, clock);
  const signal = AbortSignal.timeout(2_500);
  await assert.rejects(custody.seed(Buffer.from('Substituted display'), signal), /unavailable/);
  await assert.rejects(custody.seed(Buffer.alloc(limits.blobBytes + 1), signal), /unavailable/);
  assert.equal(await custody.seed(file, signal), descriptor.cid);
  await assert.rejects(custody.seed(file, signal), /unavailable/);
  await assert.rejects(custody.read({cid: 'unknown', maximumBytes: file.length, signal}), /unavailable/);
  await assert.rejects(custody.read({cid: descriptor.cid, maximumBytes: file.length - 1, signal}), /unavailable/);
  assert.deepEqual(Buffer.from(await custody.read({cid: descriptor.cid, maximumBytes: file.length, signal})), file);
});

test('private dispatcher caps SQLite operations and time before dispatching more storage calls', () => {
  let now = startAt, calls = 0;
  const dispatcher = createObjectCallBudget(window, () => now);
  const run = () => ++calls;
  for (let n = 0; n < 6; n++) dispatcher.invoke({writes: true}, run);
  assert.throws(() => dispatcher.invoke({writes: true}, run), /unavailable/);
  for (let n = 0; n < 6; n++) dispatcher.invoke({}, run);
  assert.throws(() => dispatcher.invoke({}, run), /unavailable/);
  assert.deepEqual(dispatcher.totals(), {calls: 12, reads: 12, writes: 6});
  const another = createObjectCallBudget(window, () => now);
  now = window.expiresAt;
  assert.throws(() => another.invoke({}, run), /unavailable/);
  assert.equal(calls, 12);
});
