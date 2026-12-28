import assert from 'node:assert/strict';
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import test, {after} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {verifyReleaseFile} from '../../lib/briefing-release-block.ts';
import {createNewsBinaryCustody, custodyFixtureSchema, planNewsCustodyRetention} from '../../lib/news-publication-custody.mjs';
import {briefingReleaseFixture, inlineRelease} from '../../tests/briefing-release-fixture.ts';
import {finalBriefingResponse} from '../../lib/briefing-final-response.ts';
import {bindPermalinkAuthority, canonical, createFeedSourcePublicationScope, createPublicationObserver, describeFile, digest, domains, publicationRoute} from '../../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';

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

async function fixture(url, bytes, releaseId = randomUUID(), generation = 1, feedSourceScope, incarnation = randomUUID()) {
  const route = publicationRoute(url, feedSourceScope);
  const scope = {version: 1, issuer: 'https://news.bittrees.org', ...route};
  const artifact = await describeFile(bytes);
  assert.equal(artifact.cid, inlineRelease(bytes).cid);
  const identity = {incarnation, generation, epoch: 1, policyDigest, releaseId};
  const manifestBytes = seal(domains.manifest, {...scope, ...identity, kind: 'news-publication-manifest', artifact, custody: mirrors});
  const manifest = await describeFile(manifestBytes);
  const current = {...identity, status: 'published', manifest};
  const state = {current, fence: structuredClone(current), mutate: value => value, domain: domains.current,
    unavailable: new Set(), offsiteReads: 0, fenceChecks: 0, fenceUrls: [], currentUrls: [], readFence: undefined, readManifest: undefined, time};
  const observer = () => createPublicationObserver({url, publicKeySpki, mirrors, feedSourceScope, clock: () => state.time,
    async readCurrent({url: target, nonce}) {
      state.currentUrls.push(target);
      return seal(state.domain, state.mutate({...scope, ...state.current, kind: 'news-current-publication', nonce,
        issuedAt: state.time, expiresAt: state.time + 1_000,
        availableMirrors: state.current.status === 'withheld' ? [] : mirrors.filter(id => !state.unavailable.has(id))}));
    },
    async readFence(input) {
      state.fenceChecks++; state.fenceUrls.push(input.url);
      return state.readFence ? state.readFence(input) : structuredClone(state.fence);
    },
    async readManifest({cid, availableMirrors}) {
      if (state.readManifest) return state.readManifest(cid);
      assert.equal(cid, manifest.cid);
      for (const id of availableMirrors) {
        if (state.unavailable.has(id)) continue;
        if (id === mirrors[1]) state.offsiteReads++;
        return Buffer.from(manifestBytes);
      }
      return null;
    },
  });
  return {state, observer, artifact, manifest, manifestBytes, withdraw() {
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

test('a paused permalink with a stale session and warm offsite bytes is denied by the independent withdrawal fence', async t => {
  const inner = briefingReleaseFixture();
  const url = `https://news.bittrees.org/briefings/${inner.shortId}`;
  const {transport} = inner.dependency;
  const signal = new AbortController().signal;
  const ref = JSON.parse(await transport.current({shortId: inner.shortId, nonce: randomUUID()}, signal)).value;
  const manifest = await transport.pinnedFile(ref.manifestCid, {releaseId: ref.releaseId, epoch: ref.epoch},
    {maximumBytes: 8192, signal});
  const f = await fixture(url, manifest, ref.releaseId, 41);
  const {store} = binaryCustody(t);
  const entry = JSON.parse(manifest).value.entry;
  const display = await transport.pinnedFile(entry.displayCid, {releaseId: ref.releaseId, epoch: ref.epoch},
    {maximumBytes: entry.fileBytes, signal});
  const displayRef = await describeFile(display);
  await store.stage(displayRef, display, signal);
  f.state.unavailable.add(mirrors[0]);
  const observe = await f.observer();
  const mirrorRead = Promise.withResolvers(), resume = Promise.withResolvers();
  let hold = false, bodyReads = 0;
  const generations = [];
  const legacy = {...transport, async pinnedFile(cid, lease, options) {
    assert.deepEqual(options.availableMirrors, [mirrors[1]]);
    if (cid !== ref.manifestCid) {
      assert.equal(cid, displayRef.cid);
      assert.equal(options.maximumBytes, displayRef.bytes);
      const bytes = await store.read(displayRef, options.signal);
      bodyReads++;
      if (hold) { mirrorRead.resolve(); await resume.promise; }
      return Buffer.from(bytes);
    }
    return transport.pinnedFile(cid, lease, options);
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

function binaryCustody(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(custodyFixtureSchema);
  const stats = {writes: 0, reads: 0, rowsChanged: 0, mutate: row => row};
  const store = createNewsBinaryCustody({prepare(sql) {
    assert.ok(Buffer.byteLength(sql) < 200, 'No payload expansion inside the SQL statement');
    return {bind(...args) {
      return {
        async run() {
          stats.writes++;
          assert.ok(args[3] instanceof ArrayBuffer, 'D1 write BLOB parameter shape');
          const result = db.prepare(sql).run(...args.slice(0, 3), new Uint8Array(args[3]));
          stats.rowsChanged += result.changes;
          return {success: true};
        },
        async first() {
          stats.reads++;
          const row = db.prepare(sql).get(...args);
          return row ? stats.mutate({...row, body: Array.from(row.body)}) : null;
        },
      };
    }};
  }});
  return {store, db, stats};
}

test('binary custody round-trips NUL and non-ASCII at 60,000 bytes without a hex SQL literal', async t => {
  const {store, db, stats} = binaryCustody(t), signal = new AbortController().signal;
  const bytes = Uint8Array.from({length: 60_000}, (_, i) => i % 256);
  const expected = await describeFile(bytes);
  const block = inlineRelease(Buffer.from(bytes));
  assert.equal(block.cid, expected.cid);
  assert.equal(Buffer.byteLength("X''") + bytes.length * 2, 120_003);
  await store.stage(expected, bytes, signal);
  await store.stage(expected, bytes, signal);
  assert.equal(stats.rowsChanged, 1);
  assert.deepEqual(await store.read(expected, signal), bytes);
  assert.equal(db.prepare('SELECT typeof(body) AS encoding FROM news_exact_custody').get().encoding, 'blob');

  const legacy = inlineRelease(Buffer.alloc(61_440, 0xff));
  assert.equal(verifyReleaseFile(legacy.cid, legacy.body).length, 61_440);
  await assert.rejects(describeFile(legacy.body), /unavailable/);
  for (const length of [60_001, 61_440]) {
    const tooBig = {...expected, bytes: length};
    await assert.rejects(store.stage(tooBig, Buffer.alloc(length), signal), /unavailable/);
    await assert.rejects(store.read(tooBig, signal), /unavailable/);
  }
  assert.equal(stats.writes, 2);
  assert.equal(stats.reads, 3);
});

test('binary transport denies converted, malformed and corrupted BLOB responses and a mismatched CID', async t => {
  const {store, stats} = binaryCustody(t), signal = new AbortController().signal;
  const body = Uint8Array.of(0, 0xc3, 0xa9, 0xff);
  const ref = await describeFile(body);
  await store.stage(ref, body, signal);
  for (const mutate of [
    row => ({...row, body: '00c3a9ff'}),
    row => ({...row, body: [0, 0xc3, 0xa9]}),
    row => ({...row, body: [0, 0xc3, , 0xff]}),
    row => ({...row, body: [0, 0xc3, 256, 0xff]}),
    row => ({...row, body: [0, 0xc3, 0xa8, 0xff]}),
    row => ({...row, bytes: 5}),
    row => ({...row, digest: '0'.repeat(64)}),
    row => ({...row, cid: 'bafybei' + 'a'.repeat(52)}),
  ]) {
    stats.mutate = mutate;
    await assert.rejects(store.read(ref, signal), /unavailable/);
  }
  await assert.rejects(store.stage({...ref, cid: 'bafybei' + 'a'.repeat(52)}, body, signal), /unavailable/);
  assert.equal(stats.rowsChanged, 1);
});

test('retention includes shared and distinct active, staged and last-safe files plus disk headroom', async () => {
  const [a, b, c, d] = await Promise.all([10, 20, 30, 40].map(n => describeFile(new Uint8Array(n).fill(n))));
  const policy = {active: [a, b], staged: [b, c], lastSafe: [a, d], occupiedOtherBytes: 150,
    perFileOverheadBytes: 32, reserveBytes: 22};
  const exact = planNewsCustodyRetention({...policy, limitBytes: 400});
  assert.deepEqual(exact, {distinctFiles: 4, payloadBytes: 100, fileOverheadBytes: 128,
    requiredBytes: 400, remainingBytes: 0, fits: true});
  assert.equal(planNewsCustodyRetention({...policy, limitBytes: 399}).fits, false);
  assert.throws(() => planNewsCustodyRetention({...policy, limitBytes: 400, lastSafe: [{...a, bytes: 11}]}), /unavailable/);
  assert.throws(() => planNewsCustodyRetention({...policy, limitBytes: 400, occupiedOtherBytes: undefined}), /unavailable/);
});

const feedBase = 'https://feed.bittrees.org';
const feedScope = () => createFeedSourcePublicationScope({
  publicSourceIds: ['nasa', 'the-guardian-world', 'france24'],
  registeredSourceIds: ['nasa', 'the-guardian-world'],
});

test('the filtered selector preserves first decoded source and signing admits only the canonical registered scope', () => {
  const scope = feedScope();
  for (const [file, variant] of [['wire.json', 'wire'], ['rss.xml', 'rss']]) {
    const base = `${feedBase}/${file}`, canonical = base + '?source=nasa';
    assert.deepEqual(scope.select(canonical), {kind: 'registered', url: canonical});
    assert.deepEqual(publicationRoute(canonical, scope), {url: canonical, variant, audience: `news:feed-${variant}-reader`});
    assert.throws(() => publicationRoute(canonical), /unavailable/);
    for (const search of ['?%73ource=%6Easa', '?source=nasa&source=france24', '?ignore=1&source=nasa', '?source=nasa&source=']) {
      assert.deepEqual(scope.select(base + search), {kind: 'registered', url: canonical});
      assert.throws(() => publicationRoute(base + search, scope), /unavailable/);
    }
    for (const search of ['?source=', '?source=&source=nasa', '?source=unknown&source=nasa',
      '?source=private%3A1', '?source=retired', '?source=NASA', '?source=%ZZ']) {
      assert.deepEqual(scope.select(base + search), {kind: 'invalid'});
      assert.throws(() => publicationRoute(base + search, scope), /unavailable/);
    }
    assert.deepEqual(scope.select(base + '?source=france24&source=nasa'), {kind: 'unregistered'});
    assert.throws(() => publicationRoute(base + '?source=france24', scope), /unavailable/);
    assert.deepEqual(scope.select(base + '?ignored=1'), {kind: 'unfiltered', url: base});
    assert.throws(() => publicationRoute(base + '?ignored=1', scope), /unavailable/);
    for (const unsafe of [`https://news.bittrees.org/${file}?source=nasa`,
      `${feedBase}/watch-wire/${file}?source=nasa`,
      `${feedBase.replace('https:', 'http:')}/${file}?source=nasa`,
      canonical + '#bypass', base + '?source=nasa&x=' + 'x'.repeat(2048)]) {
      assert.equal(scope.select(unsafe), null);
      assert.throws(() => publicationRoute(unsafe, scope), /unavailable/);
    }
  }
  for (const registeredSourceIds of [['nasa','nasa'], ['retired'], ['private:1'], ['']]) {
    assert.throws(() => createFeedSourcePublicationScope({publicSourceIds: ['nasa'], registeredSourceIds}), /unavailable/);
  }
});

test('signed filtered artifacts require the matching canonical route, exact bytes and current independent fence', async () => {
  const sourceScope = feedScope();
  const wire = feedBase + '/wire.json?source=nasa';
  const rss = feedBase + '/rss.xml?source=nasa';
  const other = feedBase + '/wire.json?source=the-guardian-world';
  const bytes = Buffer.from('{"entries":[],"next":null}');
  const rssBytes = Buffer.from('<rss version="2.0"><channel><title>Synthetic source</title></channel></rss>');
  const incarnation = randomUUID(), releaseId = randomUUID();
  const wireFixture = await fixture(wire, bytes, releaseId, 41, sourceScope, incarnation);
  const rssFixture = await fixture(rss, rssBytes, releaseId, 41, sourceScope, incarnation);
  const otherFixture = await fixture(other, bytes, releaseId, 41, sourceScope, incarnation);
  const published = {[wire]:structuredClone(wireFixture.state.current), [rss]:structuredClone(rssFixture.state.current)};
  // Matching bytes may be shared across sources. The signed manifest still
  // names one exact scope, even when the artifact CID is identical.
  assert.deepEqual(wireFixture.artifact, otherFixture.artifact);
  assert.notDeepEqual(wireFixture.manifest, otherFixture.manifest);
  wireFixture.state.mutate = value => ({...value, manifest:otherFixture.manifest});
  wireFixture.state.readManifest = cid => {
    assert.equal(cid, otherFixture.manifest.cid);
    return otherFixture.manifestBytes;
  };
  await assert.rejects((await wireFixture.observer())({url:wire,nonce:randomUUID(),
    signal:new AbortController().signal}),/unavailable/);
  wireFixture.state.mutate = value => value;
  wireFixture.state.readManifest = undefined;
  assert.notDeepEqual(wireFixture.artifact, rssFixture.artifact);
  for (const [url, f, body, variant] of [[wire,wireFixture,bytes,'wire'],[rss,rssFixture,rssBytes,'rss']]) {
    let durable = structuredClone(f.state.fence), reads = 0;
    f.state.readFence = ({url: target}) => {
      assert.equal(target, url);
      reads++;
      return structuredClone(durable);
    };
    f.state.unavailable.add(mirrors[0]);
    const observe = await f.observer();
    const read = (target = url) => observe({url:target,nonce:randomUUID(),signal:new AbortController().signal});
    const live = await read();
    assert.deepEqual(live.artifact, {...await describeFile(body), variant});
    assert.deepEqual(live.availableMirrors, [mirrors[1]]);
    assert.equal(live.generation,41);
    await assert.rejects(read(other), /unavailable/);
    await assert.rejects(read(url.replace('?source=nasa','')), /unavailable/);
    await assert.rejects(read(url + '&source=nasa'), /unavailable/);
    f.state.mutate = value => ({...value, url:other});
    await assert.rejects(read(), /unavailable/, 'Signed different source cannot authorize this exact URL');
    f.state.mutate = value => value;
    assert.equal(reads, 1);
    const previous = structuredClone(f.state.current);
    f.withdraw();
    durable = structuredClone(f.state.fence);
    const withheld = await read();
    assert.equal(withheld.status,'withheld');
    assert.equal(withheld.generation,42);
    assert.equal(withheld.artifact,null);
    f.state.current = previous;
    await assert.rejects(read(), /unavailable/, 'Fresh signature for restored generation 41 cannot override the fence');
    durable = null;
    await assert.rejects(read(), /unavailable/);
    assert(f.state.fenceUrls.every(target=>target===url));
    assert(f.state.currentUrls.every(target=>target===url));
  }

  const options = {feedSourceScope:sourceScope, store:{}, source:{}};
  assert.ok(createPublicationFence({...options, urls:[wire,rss]}));
  for (const bad of [[wire,rss.replace('nasa','the-guardian-world')],[wire,rss.split('?')[0]], [wire,wire]]) {
    assert.throws(()=>createPublicationFence({...options,urls:bad}),/unavailable/);
  }
  // Also exercise a complete durable CAS for the registered pair.
  const sourceRevision = 'a'.repeat(64), nextRevision = 'b'.repeat(64);
  const withdrawn = Object.fromEntries(Object.entries(published).map(([url, head]) =>
    [url,{...head,generation:42,epoch:2,manifest:null,releaseId:null,status:'withheld'}]));
  let record = {revision:'1',value:{phase:'current',heads:published,sourceRevision}}, installed = null;
  const fence = createPublicationFence({...options, urls:[wire,rss],
    store:{async read(){return structuredClone(record);},async compareAndSwap({revision,next}) {
      if(revision !== record.revision)return false;
      record = {revision:String(Number(revision)+1),value:structuredClone(next)};
      return true;
    }},
    source:{async readCurrentInstall(){return installed;},async installIfCurrent({plan}){
      installed={heads:plan.heads,operationId:plan.operationId,sourceRevision:plan.sourceRevision};
    }},
  });
  const signal = new AbortController().signal;
  assert.equal((await fence.readFence({url:rss,signal})).generation,41);
  await assert.rejects(fence.readFence({url:other,signal}),/unavailable/);
  const operationId = randomUUID();
  await fence.begin({operationId,expectedGeneration:41,expectedSourceRevision:sourceRevision,sourceRevision:nextRevision,heads:withdrawn},signal);
  await assert.rejects(fence.readFence({url:wire,signal}),/unavailable/);
  await fence.reconcile(operationId,signal);
  for(const url of [wire,rss])assert.equal((await fence.readFence({url,signal})).status,'withheld');
});
