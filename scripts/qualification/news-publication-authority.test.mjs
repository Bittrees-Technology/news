import assert from 'node:assert/strict';
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import test, {after} from 'node:test';
import {briefingReleaseFixture, inlineRelease} from '../../tests/briefing-release-fixture.ts';
import {finalBriefingResponse} from '../../lib/briefing-final-response.ts';
import {bindPermalinkAuthority, canonical, createPublicationObserver, describeFile, digest, domains, publicationRoute} from '../../lib/news-publication-authority.mjs';

const guard = globalThis.permalinkFixture;
const restoreSocket = guard.enableSocketGuard();
after(() => {
  restoreSocket();
  assert.equal(guard.sql + guard.external + guard.pending.length, 0);
});

const mirrors = ['fixture-acer', 'fixture-offsite'];
const keys = generateKeyPairSync('ed25519');
const publicKeySpki = keys.publicKey.export({type: 'spki', format: 'der'});
const keyId = await digest(publicKeySpki);
const time = Date.parse('2026-12-27T12:00:00Z');
const policyDigest = '3'.repeat(64);
const seal = (domain, value) => Buffer.from(canonical({keyId, value,
  signature: sign(null, Buffer.from(domain + canonical(value)), keys.privateKey).toString('base64')}));

async function fixture(url, bytes, releaseId = randomUUID(), generation = 1) {
  const route = publicationRoute(url);
  const scope = {version: 1, issuer: 'https://news.bittrees.org', ...route};
  const artifact = await describeFile(bytes);
  assert.equal(artifact.cid, inlineRelease(bytes).cid);
  const identity = {incarnation: randomUUID(), generation, epoch: 1, policyDigest, releaseId};
  const manifestBytes = seal(domains.manifest, {...scope, ...identity, kind: 'news-publication-manifest', artifact, custody: mirrors});
  const manifest = await describeFile(manifestBytes);
  const current = {...identity, status: 'published', manifest};
  const state = {current, fence: structuredClone(current), mutate: value => value, domain: domains.current,
    unavailable: new Set(), offsiteReads: 0, fenceChecks: 0, time};
  const observer = () => createPublicationObserver({url, publicKeySpki, mirrors, clock: () => state.time,
    async readCurrent({nonce}) {
      return seal(state.domain, state.mutate({...scope, ...state.current, kind: 'news-current-publication', nonce,
        issuedAt: state.time, expiresAt: state.time + 1_000,
        availableMirrors: state.current.status === 'withheld' ? [] : mirrors.filter(id => !state.unavailable.has(id))}));
    },
    async readFence() {state.fenceChecks++; return structuredClone(state.fence);},
    async readManifest({cid, availableMirrors}) {
      assert.equal(cid, manifest.cid);
      for (const id of availableMirrors) {
        if (state.unavailable.has(id)) continue;
        if (id === mirrors[1]) state.offsiteReads++;
        return Buffer.from(manifestBytes);
      }
      return null;
    },
  });
  return {state, observer, artifact, manifest, withdraw() {
    state.current = {...state.current, generation: state.current.generation + 1,
      epoch: state.current.epoch + 1, status: 'withheld', releaseId: null, manifest: null};
    state.fence = structuredClone(state.current);
  }};
}

for (const [pathname, variant] of [['wire.json', 'wire'], ['rss.xml', 'rss']]) {
  test(`shared observer returns the ${variant} reader contract with independent custody and a live fence`, async () => {
    const url = `https://feed.bittrees.org/${pathname}`;
    const f = await fixture(url, Buffer.from(`Synthetic approved ${variant}`));
    const old = structuredClone(f.state.current);
    f.state.unavailable.add(mirrors[0]);
    const observe = await f.observer();
    const read = observer => observer({url, nonce: randomUUID(), signal: new AbortController().signal});
    const first = await read(observe);
    assert.deepEqual(first.artifact, {...f.artifact, variant});
    assert.deepEqual(first.availableMirrors, [mirrors[1]]);
    assert.equal(first.manifestDigest, f.manifest.digest);
    assert.equal(f.state.offsiteReads, 1);
    await read(observe);
    assert.equal(f.state.offsiteReads, 1, 'Only immutable manifest bytes are retained');
    assert.equal(f.state.fenceChecks, 2, 'Warm manifest still requires current authority');
    f.withdraw();
    assert.equal((await read(observe)).status, 'withheld');
    f.state.current = old;
    await assert.rejects(read(await f.observer()), /unavailable/, 'Newly signed rollback after restart');
    f.state.fence = null;
    await assert.rejects(read(observe), /unavailable/, 'Absent fence with warm manifest');
  });
}

test('shared authority rejects signed wrong-host, variant, audience, freshness, mirror, domain and nonce claims', async () => {
  const url = 'https://feed.bittrees.org/wire.json';
  const f = await fixture(url, Buffer.from('Synthetic approved Wire'));
  const observe = await f.observer();
  const request = {url, nonce: randomUUID(), signal: new AbortController().signal};
  for (const patch of [
    {url: 'https://news.bittrees.org/wire.json'}, {audience: 'news:feed-rss-reader'}, {variant: 'rss'},
    {nonce: randomUUID()}, {expiresAt: time}, {expiresAt: time + 2_001}, {availableMirrors: ['unregistered']},
    {availableMirrors: []}, {generation: 0}, {incarnation: randomUUID()}, {epoch: 2},
  ]) {
    f.state.mutate = value => ({...value, ...patch});
    await assert.rejects(observe(request), /unavailable/);
  }
  f.state.mutate = value => value;
  f.state.domain = domains.manifest;
  await assert.rejects(observe(request), /unavailable/);
  f.state.domain = domains.current;
  assert.equal((await observe(request)).status, 'published');
});

test('the buffered permalink requires the common decision before releasing bytes for a warmed URL', async () => {
  const inner = briefingReleaseFixture();
  const url = `https://news.bittrees.org/briefings/${inner.shortId}`;
  const {transport} = inner.dependency;
  const signal = new AbortController().signal;
  const raw = await transport.current({shortId: inner.shortId, nonce: randomUUID()}, signal);
  const ref = JSON.parse(raw).value;
  const file = await transport.pinnedFile(ref.manifestCid, {releaseId: ref.releaseId, epoch: ref.epoch}, {maximumBytes: 8192, signal});
  const f = await fixture(url, file, ref.releaseId);
  f.state.unavailable.add(mirrors[0]);
  const observe = await f.observer();
  const requests = [];
  const legacy = {...transport, async pinnedFile(cid, lease, options) {
    requests.push(options.availableMirrors);
    return transport.pinnedFile(cid, lease, options);
  }};
  const read = () => finalBriefingResponse(new Request(url, {headers: {'If-None-Match': '"old"'}}), inner.shortId,
    {...inner.dependency, transport: bindPermalinkAuthority(url, observe, legacy)}, true);
  const served = await read();
  assert.equal(served.status, 200);
  assert.match(await served.text(), /Synthetic approved English briefing/);
  assert.deepEqual(requests, [[mirrors[1]], [mirrors[1]]]);
  inner.state.bodyReadHook = () => {
    f.state.current = {...f.state.current, generation: f.state.current.generation + 1};
    f.state.fence = structuredClone(f.state.current);
  };
  const changed = await read();
  assert.equal(changed.status, 503);
  assert.doesNotMatch(await changed.text(), /Synthetic approved English briefing/);
  inner.state.bodyReadHook = undefined;
  f.withdraw();
  inner.state.withheld = true;
  inner.state.epoch++;
  const withdrawn = await read();
  assert.equal(withdrawn.status, 404);
  assert.doesNotMatch(await withdrawn.text(), /Synthetic approved English briefing/);
});

test('a paused permalink with a stale session and warm offsite bytes is denied by the independent withdrawal fence', async () => {
  const inner = briefingReleaseFixture();
  const url = `https://news.bittrees.org/briefings/${inner.shortId}`;
  const {transport} = inner.dependency;
  const signal = new AbortController().signal;
  const ref = JSON.parse(await transport.current({shortId: inner.shortId, nonce: randomUUID()}, signal)).value;
  const manifest = await transport.pinnedFile(ref.manifestCid, {releaseId: ref.releaseId, epoch: ref.epoch},
    {maximumBytes: 8192, signal});
  const f = await fixture(url, manifest, ref.releaseId, 41);
  f.state.unavailable.add(mirrors[0]);
  const observe = await f.observer();
  const mirrorRead = Promise.withResolvers(), resume = Promise.withResolvers();
  let hold = false, bodyReads = 0;
  const generations = [];
  const legacy = {...transport, async pinnedFile(cid, lease, options) {
    assert.deepEqual(options.availableMirrors, [mirrors[1]]);
    const bytes = await transport.pinnedFile(cid, lease, options);
    if (cid !== ref.manifestCid) {
      bodyReads++;
      if (hold) { mirrorRead.resolve(); await resume.promise; }
    }
    return bytes;
  }};
  const serve = () => finalBriefingResponse(new Request(url, {headers: {'If-None-Match': '"stale-41"'}}), inner.shortId,
    {...inner.dependency, transport: bindPermalinkAuthority(url, observe, legacy)}, true);

  const first = await serve();
  assert.equal(first.status, 200);
  assert.match(await first.text(), /Synthetic approved English briefing/);
  const old = structuredClone(f.state.current);
  f.state.mutate = value => { generations.push(value.generation); return value; };
  hold = true;
  const waiting = serve();
  try {
    await Promise.race([mirrorRead.promise, waiting.then(() => assert.fail('missing paused display read'))]);
    assert.equal(bodyReads, 2);
    f.withdraw();
    assert.equal(f.state.fence.generation, 42);
    const latest = f.state.current;
    f.state.current = old; // A freshly signed observation can still report old session data.
    resume.resolve();
    const blocked = await waiting;
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get('etag'), null);
    assert.doesNotMatch(await blocked.text(), /Synthetic approved English briefing/);
    assert.deepEqual(generations, [41, 41]);

    f.state.current = latest;
    inner.state.withheld = true;
    inner.state.epoch++;
    const withdrawn = await serve();
    assert.equal(generations.at(-1), 42);
    assert.equal(withdrawn.status, 404);
    assert.doesNotMatch(await withdrawn.text(), /Synthetic approved English briefing/);
    assert.equal(bodyReads, 2);
    assert.equal(inner.records.length, 0, 'No first-serve work scheduled by a withheld response');
  } finally { resume.resolve(); }
});
