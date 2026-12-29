import assert from 'node:assert/strict';
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {canonical, createPublicationObserver, describeFile, digest, domains, publicationRoute} from '../../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {semanticArchiveUrl, semanticRecentUrl} from '../../lib/news-semantic-archive-scope.mjs';

const now = Date.parse('2026-12-28T15:00:00Z');
const mirrors = ['fixture-acer', 'fixture-offsite'];
const bytes = Buffer.from('{"window":"all","ready":true,"coverage":{"briefings":3,"words":2},"pairConnections":[]}');
const signal = () => new AbortController().signal;

async function fixture(t, url) {
  const scope = {version: 1, issuer: 'https://news.bittrees.org', ...publicationRoute(url)};
  const keys = generateKeyPairSync('ed25519');
  const publicKeySpki = keys.publicKey.export({type: 'spki', format: 'der'});
  const keyId = await digest(publicKeySpki);
  const seal = (domain, value) => Buffer.from(canonical({keyId, value,
    signature: sign(null, Buffer.from(domain + canonical(value)), keys.privateKey).toString('base64')}));
  const archive = new Map();
  const incarnation = randomUUID(), policyDigest = 'a'.repeat(64);
  async function published(generation, epoch, validThrough = now + 8000) {
    const identity = {incarnation, generation, epoch, policyDigest, releaseId: randomUUID(), validThrough};
    const payload = seal(domains.manifest, {...scope, ...identity, kind: 'news-publication-manifest',
      artifact: await describeFile(bytes), custody: mirrors});
    const manifest = await describeFile(payload);
    archive.set(manifest.cid, payload);
    return {...identity, manifest, status: 'published'};
  }
  const first = await published(41, 5);
  const state = {head: first, revision: '1'.repeat(64), installed: null, clock: now, manifests: 0, reads: 0,
    installAttempts: 0, transport: 'normal', failFence: false, duringManifest: null};
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE fence (id INTEGER PRIMARY KEY, rev INTEGER NOT NULL, value TEXT NOT NULL)');
  const current = {phase: 'current', sourceRevision: state.revision, heads: {[url]: first}};
  db.prepare('INSERT INTO fence VALUES (1, 1, ?)').run(JSON.stringify(current));
  const store = {
    async read() {
      state.reads++;
      if (state.failFence) return null;
      const row = db.prepare('SELECT rev, value FROM fence WHERE id=1').get();
      return {revision: row.rev, value: JSON.parse(row.value)};
    },
    async compareAndSwap({revision, next}) {
      return db.prepare('UPDATE fence SET rev=rev+1,value=? WHERE id=1 AND rev=?').run(JSON.stringify(next), revision).changes === 1;
    },
  };
  const source = {
    async readCurrentInstall({operationId}) {
      if (state.transport === 'partial' || state.transport === 'unknown') return state.installed ?? undefined;
      if (state.installed?.operationId === operationId) return structuredClone(state.installed);
      return state.installed ? undefined : null;
    },
    async installIfCurrent({plan}) {
      state.installAttempts++;
      if (state.revision !== plan.expectedSourceRevision || state.head.generation !== plan.expectedGeneration) return false;
      state.installed = {operationId: plan.operationId, sourceRevision: plan.sourceRevision, heads: plan.heads};
      state.revision = plan.sourceRevision;
      state.head = plan.heads[url];
      if (state.transport === 'lost-reply') throw Error('install acknowledgment lost');
      return true;
    },
  };
  const newFence = () => createPublicationFence({urls: [url], store, source});
  const fence = newFence();
  function plan(head, sourceRevision, expectedGeneration = state.head.generation) {
    return {operationId: randomUUID(), expectedSourceRevision: state.revision, expectedGeneration, sourceRevision, heads: {[url]: head}};
  }
  function hold(generation, epoch) {
    return {incarnation, generation, epoch, policyDigest, releaseId: null, manifest: null, validThrough: null, status: 'withheld'};
  }
  async function reader({signedScope = scope, readFence = fence.readFence} = {}) {
    return createPublicationObserver({url, publicKeySpki, mirrors, clock: () => state.clock, readFence,
      async readCurrent({url: target, nonce}) {
        assert.equal(target, url);
        const head = state.head;
        const expiresAt = Math.min(state.clock + 1000, head.validThrough ?? Infinity);
        return seal(domains.current, {...signedScope, ...head, kind: 'news-current-publication', nonce,
          issuedAt: state.clock, expiresAt, availableMirrors: head.status === 'published' ? [mirrors[1]] : []});
      },
      async readManifest({cid, availableMirrors}) {
        assert.deepEqual(availableMirrors, [mirrors[1]]);
        state.manifests++;
        const callback = state.duringManifest;
        if (callback) await callback();
        return archive.get(cid);
      },
    });
  }
  return {state, first, fence, newFence, plan, hold, published, reader};
}

for (const url of [semanticArchiveUrl, semanticRecentUrl]) {
  const {variant} = publicationRoute(url);
  const observe = reader => reader({url, nonce: randomUUID(), signal: signal()});

  test(`${variant} rejects aliases and invalid boundaries before writing a pending operation`, async t => {
    const f = await fixture(t, url);
    for (const invalid of [url + '&view=map', url.replace(/window=.+/, 'window=day'), url.replace('/semantic', '/watch-wire/semantic')]) {
      assert.throws(() => createPublicationFence({urls: [invalid]}));
    }
    assert.throws(() => createPublicationFence({urls: [url, url === semanticArchiveUrl ? semanticRecentUrl : semanticArchiveUrl]}));
    for (const validThrough of [null, Infinity, NaN, 0, now + 0.5]) {
      await assert.rejects(f.fence.begin(f.plan({...await f.published(42, 5), validThrough}, '2'.repeat(64)), signal()));
    }
    await assert.rejects(f.fence.begin(f.plan({...f.hold(42, 6), validThrough: now + 1000}, '2'.repeat(64)), signal()));
    assert.equal(f.state.reads, 0);
    const reader = await f.reader();
    f.state.clock = f.first.validThrough;
    await assert.rejects(observe(reader));
    assert.equal(f.state.manifests, 0);
  });

  test(`${variant} denies stale, held and restored source generations before manifest custody`, async t => {
    const f = await fixture(t, url);
    const reader = await f.reader();
    const fresh = await observe(reader);
    assert.deepEqual(fresh.artifact, {...await describeFile(bytes), variant: variant});
    assert.equal(f.state.manifests, 1);
    f.state.failFence = true;
    await assert.rejects(observe(reader));
    assert.equal(f.state.manifests, 1);

    f.state.failFence = false;
    const withdrawal = f.plan(f.hold(42, 6), '2'.repeat(64));
    assert.equal(await f.fence.begin(withdrawal, signal()), 'pending');
    await assert.rejects(observe(reader));
    assert.equal(f.state.manifests, 1);
    assert.equal(await f.fence.reconcile(withdrawal.operationId, signal()), 'current');
    assert.equal((await observe(reader)).status, 'withheld');
    f.state.head = f.first;
    const restartedReader = await f.reader();
    await assert.rejects(observe(restartedReader));
    assert.equal(f.state.manifests, 1, 'A restored publisher cannot refill a cold manifest cache');
    await assert.rejects(f.fence.begin(f.plan(await f.published(42, 5), '3'.repeat(64)), signal()));
  });

  test(`${variant} same-byte translation changes and competing CAS operations require an exact committed source revision`, async t => {
    const f = await fixture(t, url);
    const translated = await f.published(42, 6);
    const otherHead = await f.published(42, 6);
    const translation = f.plan(translated, '2'.repeat(64));
    const other = f.plan(otherHead, '3'.repeat(64));
    const starts = await Promise.allSettled([
      f.fence.begin(translation, signal()),
      f.newFence().begin(other, signal()),
    ]);
    assert.equal(starts.filter(item => item.status === 'fulfilled').length, 1);
    const accepted = starts[0].status === 'fulfilled' ? translation : other;
    const reader = await f.reader();
    await assert.rejects(observe(reader));
    assert.equal(f.state.manifests, 0);

    f.state.transport = 'partial';
    f.state.installed = {operationId: accepted.operationId, sourceRevision: accepted.expectedSourceRevision, heads: accepted.heads};
    await assert.rejects(f.fence.reconcile(accepted.operationId, signal()));
    assert.equal(f.state.installAttempts, 0);
    await assert.rejects(observe(reader));

    f.state.transport = 'lost-reply';
    f.state.installed = null;
    await assert.rejects(f.fence.reconcile(accepted.operationId, signal()), /install acknowledgment lost/);
    assert.equal(f.state.installAttempts, 1);
    await assert.rejects(observe(reader), 'Signed current already advanced, but the CAS fence remains closed');
    assert.equal(f.state.manifests, 0);
    f.state.transport = 'normal';
    assert.equal(await f.newFence().reconcile(accepted.operationId, signal()), 'current');
    assert.equal(f.state.installAttempts, 1, 'Reconciliation does not replay a committed translation change');
    assert.equal((await observe(reader)).manifestCid, accepted.heads[url].manifest.cid);
    assert.equal(f.state.manifests, 1);
    await assert.rejects(f.fence.begin({...accepted, sourceRevision: '4'.repeat(64)}, signal()));
  });

  test(`${variant} withdrawal racing semantic manifest custody invalidates the response and expiry is checked again after read`, async t => {
    const f = await fixture(t, url);
    const reader = await f.reader();
    f.state.duringManifest = async () => { f.state.clock = f.first.validThrough; };
    await assert.rejects(observe(reader));
    assert.equal(f.state.manifests, 1);
    // A fresh earlier synthetic clock is solely a cache negative control.
    f.state.clock = now;
    f.state.duringManifest = async () => {
      const withdrawal = f.plan(f.hold(42, 6), '2'.repeat(64));
      await f.fence.begin(withdrawal, signal());
      await f.fence.reconcile(withdrawal.operationId, signal());
    };
    await assert.rejects(observe(reader));
    assert.equal(f.state.manifests, 2, 'An expired decision never caches the fetched manifest');
    f.state.duringManifest = null;
    assert.equal((await observe(reader)).status, 'withheld');
    assert.equal(f.state.manifests, 2);
  });
}

test('valid signatures and a warm authority for the other semantic scope cannot cross into recent', async t => {
  const recent = await fixture(t, semanticRecentUrl);
  const archive = await fixture(t, semanticArchiveUrl);
  const otherScope = {version: 1, issuer: 'https://news.bittrees.org', ...publicationRoute(semanticArchiveUrl)};
  const read = observer => observer({url: semanticRecentUrl, nonce: randomUUID(), signal: signal()});
  await assert.rejects(read(await recent.reader({signedScope: otherScope})));
  assert.equal(recent.state.reads, 0, 'A wrong URL or audience cannot call the fence');
  await assert.rejects(read(await recent.reader({readFence: archive.fence.readFence})));
  assert.equal(recent.state.manifests, 0, 'A separately current archive head cannot authorize recent bytes');
});
