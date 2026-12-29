import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import net from 'node:net';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { briefingReleaseFixture } from './briefing-release-fixture';
import { createPermalinkPublisher, digestApproval } from './briefing-permalink-publisher';
import { createReservedNewsCustodian, createNewsBinaryCustody, custodyFixtureSchema } from '../../lib/news-publication-custody.mjs';
import { describeFile } from '../../lib/news-publication-authority.mjs';
import { createBriefingReleaseReader } from './briefing-release-reader';
import { finalBriefingResponse } from './briefing-final-response';
import { observeBriefingPermalink } from './briefing-permalink-source';

const guard = (globalThis as any).permalinkFixture as { sql: number; external: number; pending: (() => Promise<void>)[]; enableSocketGuard(): () => void };
const restoreSocket = guard.enableSocketGuard();
const marker = 'Synthetic approved English briefing';
type Args = Parameters<typeof createPermalinkPublisher>[0];
type Installed = NonNullable<Awaited<ReturnType<Args['source']['observe']>>['installed']>;
type Approved = NonNullable<Awaited<ReturnType<Args['source']['readApprovedProjection']>>>;
function fixture() {
  const f = briefingReleaseFixture();
  const decision: Approved = { status: 'approved', epoch: 1, policyDigest: 'a'.repeat(64),
    publicationId: f.payload.publicationId, revision: 1, sourceRevision: f.payload.sourceRevision, display: f.payload.display };
  const state = { withheld: false, noAuthority: false, sourceTime: f.state.now, loseInstallAck: false, installed: null as Installed | null, onStage: () => {}, onRead: () => {} };
  const counters = { projections: 0, authority: 0, installs: 0, receipt: 0 };
  function store(id: string) {
    const bytes = new Map<string, Buffer>();
    const metrics = { staged: 0, reads: 0, offline: false, corrupt: false, stageCorrupt: false };
    const client: Args['primary'] = { id,
      async stage(files) {
        state.onStage();
        metrics.staged++;
        for (const { cid, body } of files) bytes.set(cid, Buffer.from(body));
        return { receipt: id + '-' + metrics.staged, read: async cid => metrics.stageCorrupt ? Buffer.from('bad') : bytes.get(cid) ?? null };
      },
      async readInstalled(releaseId, cid) {
        metrics.reads++;
        if (metrics.offline || releaseId !== state.installed?.releaseId) return null;
        state.onRead();
        return metrics.corrupt ? Buffer.from('corrupt') : bytes.get(cid) ?? null;
      },
    };
    return { client, metrics };
  }
  const primary = store('fixture-acer'), mirror = store('fixture-offsite');
  const source: Args['source'] = {
    async observe() {
      counters.authority++;
      if (state.noAuthority) throw Error('Fixture authority unavailable');
      const { epoch, policyDigest } = decision;
      return { decision: state.withheld ? { status: 'withheld', epoch, policyDigest } :
        { status: 'approved', epoch, policyDigest, approvalDigest: digestApproval(decision) }, installed: state.installed, observedAt: state.sourceTime };
    },
    async readApprovedProjection() { counters.projections++; return state.withheld ? null : structuredClone(decision); },
    async installIfCurrent(_alias, candidate, expectedReleaseId, receipts) {
      if (state.withheld || decision.epoch !== candidate.epoch || digestApproval(decision) !== candidate.approvalDigest || receipts.length !== 2 || expectedReleaseId !== (state.installed?.releaseId ?? null)) return false;
      counters.installs++;
      state.installed = candidate;
      if (state.loseInstallAck) throw Error("Synthetic lost install acknowledgment");
      return true;
    },
  };
  const signingKey = generateKeyPairSync('ed25519').privateKey;
  function makePublisher(first = primary.client, second = mirror.client) {
    return createPermalinkPublisher({ shortId: f.shortId, signingKey, primary: first, mirror: second,
      source, clock: () => f.state.now,
      recordServed: async receipt => { assert.equal(receipt.publicationId, decision.publicationId); counters.receipt++; } });
  }
  const publisher = makePublisher();
  const request = (etag?: string) => new Request('https://news.bittrees.org/briefings/' + f.shortId, { headers: etag ? { 'If-None-Match': etag } : {} });
  const serve = (etag?: string) => finalBriefingResponse(request(etag), f.shortId, publisher.dependency, true);
  return { f, decision, state, counters, primary, mirror, publisher, makePublisher, request, serve };
}

test('publishes approved bytes after both readbacks and idempotently reuses the exact install', async () => {
  const x = fixture();
  assert.equal((await x.serve()).status, 503);
  const installed = await x.publisher.publish(); assert(installed);
  assert.deepEqual(await x.publisher.publish(), installed);
  assert.equal(x.counters.projections, 1);
  assert.equal(x.primary.metrics.staged, 1);
  assert.equal(x.mirror.metrics.staged, 1);
  const readsBefore = x.counters.authority;
  const delivered = await x.serve();
  assert.equal(delivered.status, 200);
  assert.equal(x.counters.authority - readsBefore, 5);
  assert.equal(x.primary.metrics.reads, 2);
  assert.equal(x.counters.projections, 1);
  const html = await delivered.text();
  assert(html.includes(marker));
  assert(html.includes(x.f.shortId));
  assert.match(delivered.headers.get('cache-control')!, /no-store/);
});

test('validates public display before staging and withholds an unverified second copy', async () => {
  const x = fixture();
  (x.decision.display as any).owner_id = 'private';
  await assert.rejects(() => x.publisher.publish());
  assert.equal(x.primary.metrics.staged + x.mirror.metrics.staged, 0);
  const y = fixture();
  y.mirror.metrics.stageCorrupt = true;
  await assert.rejects(() => y.publisher.publish());
  assert.equal(y.counters.installs, 0);
  assert.equal((await y.serve()).status, 503);
});

test('retains the independent exact bytes on primary outage or corruption', async () => {
  const x = fixture(); await x.publisher.publish();
  x.primary.metrics.offline = true;
  assert.equal((await x.serve()).status, 200);
  assert.equal(x.mirror.metrics.reads, 2);
  x.primary.metrics.offline = false; x.primary.metrics.corrupt = true;
  assert.equal((await x.serve()).status, 200);
  x.mirror.metrics.offline = true;
  assert.equal((await x.serve()).status, 503);
});

test('prewarmed exact bytes and prior ETag cannot bypass withdrawal, unknown authority or rollback', async () => {
  const x = fixture(); const old = await x.publisher.publish();
  assert.equal((await x.serve()).status, 200);
  const reads = x.primary.metrics.reads + x.mirror.metrics.reads;
  x.state.withheld = true; x.decision.epoch++;
  const withheld = await x.serve('"legacy-etag"');
  assert.equal(withheld.status, 404); assert(!(await withheld.text()).includes(marker));
  assert.equal(x.primary.metrics.reads + x.mirror.metrics.reads, reads);
  x.state.noAuthority = true;
  assert.equal((await x.serve('"legacy-etag"')).status, 503);
  x.state.noAuthority = false; x.state.withheld = false;
  x.state.installed = old;
  assert.equal((await x.serve('"legacy-etag"')).status, 503);
});

test('atomic publish rejects a same-timestamp approval change and final read rejects concurrent withdrawal', async () => {
  const x = fixture(); x.state.onStage = () => { x.decision.epoch++; };
  assert.equal(await x.publisher.publish(), null);
  assert.equal(x.counters.installs, 0);
  const y = fixture(); await y.publisher.publish();
  y.state.onRead = () => { y.state.withheld = true; y.decision.epoch++; };
  const response = await y.serve(); assert.equal(response.status, 503);
  assert(!(await response.text()).includes(marker));
});

test('real #74 appearance callback drains without SQL or projection rereads and cookies/RSC stay outside this responder', async () => {
  const x = fixture(); await x.publisher.publish();
  const read = await createBriefingReleaseReader(x.publisher.dependency).read(x.f.shortId);
  observeBriefingPermalink({ source: 'release', ...read });
  assert.equal(guard.pending.length, 1);
  await Promise.all(guard.pending.splice(0).map(fn => fn()));
  assert.equal(x.counters.receipt, 1);
  assert.equal(x.counters.projections, 1);
  const calls = x.counters.authority;
  const variants: HeadersInit[] = [{ Cookie: 'news-session=fixture' }, { RSC: '1' }];
  for (const headers of variants) {
    const response = await finalBriefingResponse(new Request(x.request().url, { headers }), x.f.shortId, x.publisher.dependency, true);
    assert.equal(response.status, 503);
  }
  assert.equal(x.counters.authority, calls);
  assert.equal(guard.sql, 0);
});


test('lost install acknowledgment reconciles current release without restaging and stale source cannot renew', async () => {
  const x = fixture(); x.state.loseInstallAck = true;
  await assert.rejects(() => x.publisher.publish(), /lost install acknowledgment/);
  assert.deepEqual(await x.publisher.publish(), x.state.installed);
  assert.equal(x.counters.installs, 1);
  assert.equal(x.primary.metrics.staged + x.mirror.metrics.staged, 2);
  x.f.state.now += 1000;
  const served = await x.serve();
  assert.equal(served.status, 503);
  assert(!(await served.text()).includes(marker));
  assert.equal(x.primary.metrics.reads + x.mirror.metrics.reads, 0);
});


test('loopback HTTP protects new admissions after withdrawal and exposes the already-admitted handoff boundary', async () => {
  const x = fixture(); await x.publisher.publish();
  const readyToWrite = Promise.withResolvers<number>(), finishWrite = Promise.withResolvers<void>();
  let pauseBeforeWrite = false;
  const server = createServer(async (req, res) => {
    const response = await finalBriefingResponse(new Request('https://news.bittrees.org' + req.url,
      { method: req.method, headers: req.headers as Record<string, string> }), x.f.shortId, x.publisher.dependency, true);
    if (pauseBeforeWrite) {
      pauseBeforeWrite = false;
      readyToWrite.resolve(response.status);
      await finishWrite.promise;
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/briefings/${x.f.shortId}`;
  try {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert(body.includes(marker));
    x.primary.metrics.offline = true;
    const mirror = await fetch(url, { headers: { 'If-None-Match': '"old"' } });
    assert.equal(mirror.status, 200);
    assert.equal(await mirror.text(), body);
    pauseBeforeWrite = true;
    const previouslyAdmitted = fetch(url, {signal: AbortSignal.timeout(3000)});
    assert.equal(await Promise.race([readyToWrite.promise,
      previouslyAdmitted.then(() => assert.fail('response escaped the handoff barrier'))]), 200);
    x.state.withheld = true; x.decision.epoch++;
    const withheld = await fetch(url, { headers: { 'If-None-Match': '"old"' } });
    assert.equal(withheld.status, 404);
    assert(!(await withheld.text()).includes(marker));
    finishWrite.resolve();
    const admitted = await previouslyAdmitted;
    assert.equal(admitted.status, 200);
    assert.equal(await admitted.text(), body, 'Admission does not close an already-admitted HTTP handoff');
    assert.equal(x.counters.receipt, 0);
    x.state.noAuthority = true;
    const unknown = await fetch(url, { headers: { 'If-None-Match': '"old"' } });
    assert.equal(unknown.status, 503);
    assert(!(await unknown.text()).includes(marker));
    assert.equal(guard.sql, 0);
  } finally {
    finishWrite.resolve();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});


test('external guard is active without opening an external connection', () => {
  assert.throws(() => net.connect({ host: 'blocked.fixture.invalid', port: 443 }), /External connection denied/);
  assert.equal(guard.external, 1);
  guard.external = 0;
});
after(() => {
  assert.equal(guard.sql, 0);
  assert.equal(guard.external, 0);
  assert.equal(guard.pending.length, 0);
  restoreSocket();
});

type Attempt = Parameters<Args['primary']['stage']>[1];

function reservationFixture(t: TestContext, policy: any, views: any = {active: [], staged: [], lastSafe: []}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(custodyFixtureSchema + `
    CREATE TABLE limits (revision INTEGER NOT NULL, plan TEXT NOT NULL);
  `);
  db.prepare('INSERT INTO limits VALUES(?,?)').run(1, JSON.stringify({policy, ...views, reservations: []}));
  const fault = {onCompare: async () => {}, onReadBlob: () => {}, current: true, loseReserveAck: false, loseWriteAck: false};
  const counts = {copies: 0, won: 0, lost: 0};
  const readRow = () => {
    const row = db.prepare('SELECT revision, plan FROM limits').get()!;
    return {revision: String(row.revision), ...JSON.parse(String(row.plan))};
  };
  const store = {
    async read() { return readRow(); },
    async compareAndSwap(input: any) {
      await fault.onCompare();
      // This synchronous fixture couples the source authority check to CAS.
      if (!fault.current) return false;
      const {revision: _old, ...prior} = readRow();
      const result = db.prepare('UPDATE limits SET revision=revision+1, plan=? WHERE revision=?')
        .run(JSON.stringify({...prior,reservations:input.reservations}), Number(input.revision));
      if (!result.changes) { counts.lost++; return false; }
      counts.won++;
      if (fault.loseReserveAck) { fault.loseReserveAck = false; throw Error('Lost reservation acknowledgment'); }
      return true;
    },
  };
  const custody = createNewsBinaryCustody({prepare(sql: string) {
    return {bind(...args: any[]) {
      return {
        async first() {
          fault.onReadBlob();
          const row = db.prepare(sql).get(...args);
          return row ? {...row, body: row.body === null ? null : Array.from(row.body as Uint8Array)} : null;
        },
        async run() {
          assert.ok(args[3] instanceof ArrayBuffer);
          db.prepare(sql).run(...args.slice(0, 3), new Uint8Array(args[3]));
          counts.copies++;
          if (fault.loseWriteAck) { fault.loseWriteAck = false; throw Error('Lost private BLOB acknowledgment'); }
          return {success: true};
        },
      };
    }};
  }});
  function client(id: string, capacity = policy): Args['primary'] {
    return createReservedNewsCustodian({id, store, policy:capacity, custody,
      async readInstalled(_releaseId: string, cid: string, maximumBytes: number, signal: AbortSignal) {
        const row = db.prepare('SELECT cid, digest, bytes FROM news_exact_custody WHERE cid=?').get(cid);
        if (!row || Number(row.bytes)>maximumBytes) return null;
        return Buffer.from(await custody.read(row, signal));
      }});
  }
  return {client, counts, fault, readRow};
}

test('two valid stages sharing one store cannot both spend the same headroom', async t => {
  const file = (length: number, fill: number) => inlineFixture(length, fill);
  const a = await file(50, 1), b = await file(50, 2), staged = await file(10, 3), rollback = await file(20, 4);
  const {client, fault, counts, readRow} = reservationFixture(t,
    {limitBytes: 146, occupiedOtherBytes: 13, reserveBytes: 40, perFileOverheadBytes: 4},
    {active: [staged.ref], staged: [staged.ref], lastSafe: [rollback.ref]});
  const ready = Promise.withResolvers<void>();
  let compareCount = 0;
  fault.onCompare = () => { if (++compareCount === 2) ready.resolve(); return ready.promise; };
  const make = ():Attempt => ({releaseId:randomUUID(), epoch:5, approvalDigest:'a'.repeat(64),
    policyDigest:'b'.repeat(64), expectedPreviousReleaseId:null, assertCurrent:async()=>{}});
  const store = client('one-store');
  const results = await Promise.allSettled([store.stage([a],make()),store.stage([b],make())]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(counts.lost,1,'Both plans reached CAS on the same initial capacity');
  assert.equal(counts.won,1);
  assert.equal(counts.copies,1);
  assert.equal(readRow().reservations.length,1);
  await assert.rejects(client('one-store',{...readRow().policy,reserveBytes:1}).stage([b],make()),/unavailable/);
  assert.equal(counts.copies,1);
});

async function inlineFixture(length: number, fill: number) {
  const body = Buffer.alloc(length, fill), ref = await describeFile(body);
  return {cid:ref.cid, body, ref};
}

test('the real publisher reopens the exact reservation after lost CAS and partial BLOB acknowledgments', async t => {
  const x = fixture();
  const cap = {limitBytes: 100_000, reserveBytes: 1000, occupiedOtherBytes: 100, perFileOverheadBytes: 32};
  const a = reservationFixture(t,cap), b = reservationFixture(t,cap);
  const restart = () => x.makePublisher(a.client('reserved-primary'), b.client('reserved-mirror'));
  a.fault.loseReserveAck = true;
  await assert.rejects(restart().publish(), /Lost reservation acknowledgment/);
  const operation = a.readRow().reservations[0];
  assert.equal(a.counts.copies,0);
  assert.equal(x.counters.installs,0);
  a.fault.loseWriteAck = true;
  await assert.rejects(restart().publish(), /Lost private BLOB acknowledgment/);
  assert.equal(a.counts.copies,1);
  assert.equal(x.counters.installs,0);
  assert.equal((await finalBriefingResponse(x.request(),x.f.shortId,restart().dependency,true)).status,503);
  const result = await restart().publish();
  assert.ok(result);
  assert.equal(result.releaseId,operation.plan.releaseId);
  assert.deepEqual(a.readRow().reservations,[operation]);
  assert.equal(a.counts.won,1);
  assert.equal(a.counts.copies,2,'A restart copies the missing display only');
  assert.equal(b.counts.copies,2);
  assert.equal(x.counters.installs,1);
  const served = await finalBriefingResponse(x.request(),x.f.shortId,restart().dependency,true);
  assert.equal(served.status,200);
  assert.match(await served.text(),new RegExp(marker));
});

test('a concurrent withdrawal freezes the reservation and denies new bytes, altered replay and public serving', async t => {
  const x = fixture(), cap = {limitBytes: 100_000, reserveBytes: 1000, occupiedOtherBytes: 100, perFileOverheadBytes: 32};
  const a = reservationFixture(t,cap), b = reservationFixture(t,cap);
  const first = a.client('reserved-primary'), second = b.client('reserved-mirror');
  a.fault.onReadBlob = () => { x.state.withheld = true; x.decision.epoch++; a.fault.current = false; };
  const publisher = x.makePublisher(first,second);
  await assert.rejects(publisher.publish(),/Custody source changed/);
  assert.equal(a.counts.copies,0);
  assert.equal(b.counts.copies,0);
  assert.equal(a.readRow().reservations.length,1);
  assert.equal(x.counters.installs,0);
  const denied = await finalBriefingResponse(x.request('"old"'),x.f.shortId,publisher.dependency,true);
  assert.equal(denied.status,404);
  assert.doesNotMatch(await denied.text(),new RegExp(marker));
  const {plan} = a.readRow().reservations[0];
  await assert.rejects(first.stage([await inlineFixture(10,7)],{...plan,assertCurrent:async()=>{}}),/unavailable/);
  assert.equal(a.readRow().reservations.length,1,'No automatic prune on denial');
});
