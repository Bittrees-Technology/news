import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import net from 'node:net';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { briefingReleaseFixture } from './briefing-release-fixture';
import { createPermalinkPublisher, digestApproval } from './briefing-permalink-publisher';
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
  const publisher = createPermalinkPublisher({ shortId: f.shortId, signingKey: generateKeyPairSync('ed25519').privateKey,
    primary: primary.client, mirror: mirror.client, source, clock: () => f.state.now,
    recordServed: async receipt => { assert.equal(receipt.publicationId, decision.publicationId); counters.receipt++; } });
  const request = (etag?: string) => new Request('https://news.bittrees.org/briefings/' + f.shortId, { headers: etag ? { 'If-None-Match': etag } : {} });
  const serve = (etag?: string) => finalBriefingResponse(request(etag), f.shortId, publisher.dependency, true);
  return { f, decision, state, counters, primary, mirror, publisher, request, serve };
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
