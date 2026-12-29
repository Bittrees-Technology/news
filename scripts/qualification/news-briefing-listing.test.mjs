import assert from 'node:assert/strict';
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import test from 'node:test';
import {briefingCursor, olderBriefingsPath} from '../../lib/briefing-cursor.ts';
import {briefingPath} from '../../lib/briefing-links.ts';
import {canonical, createPublicationObserver, describeFile, digest, domains, publicationRoute} from '../../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {briefingListingUrl as url, createBriefingListingResponse, listingContinuation, listingRequest} from '../../lib/news-briefing-listing.mjs';

const now = Date.parse('2026-12-27T18:00:00Z');
const snapshot = new Date(now).toISOString();
const at = '2026-12-27T17:59:59.999999Z';
const fixtureMirrors = ['fixture-acer', 'fixture-offsite'];
const pending = () => new AbortController().signal;
const fixtureAlphabet = 'abcdefghijklmnopqrstuvwxyz234567';

function sourceRows() {
  const rows = Array.from({length: 21}, (_, i) => ({
    id: (100 + i).toString(16).padStart(64, '0'),
    cid: i === 9 ? null : 'bafybei' + 'a'.repeat(49) + fixtureAlphabet[i] + 'aa',
    briefing_published_at: at, revision: 1, publicationId: randomUUID(), sourceRevision: 'b'.repeat(64),
    title: i === 10 ? 'Approved English title' : 'Synthetic title ' + i,
    permitted: i !== 0 && i !== 3 && i !== 5, reason: ({0: 'private', 3: 'held', 5: 'translation missing'})[i],
  }));
  rows[2].briefing_published_at = '2026-12-27T17:59:59.999998Z';
  return rows;
}

async function fixture(initialGeneration = 1) {
  const route = publicationRoute(url);
  const scope = {version: 1, issuer: 'https://news.bittrees.org', ...route};
  const source = sourceRows();
  const files = new Map(), reads = [];
  const keys = generateKeyPairSync('ed25519');
  const publicKeySpki = keys.publicKey.export({format: 'der', type: 'spki'});
  const keyId = await digest(publicKeySpki);
  const seal = (domain, value) => Buffer.from(canonical({keyId, value,
    signature: sign(null, Buffer.from(domain + canonical(value)), keys.privateKey).toString('base64')}));
  const incarnation = randomUUID();
  let head, sourceRevision, record, installed, serial = 1, authorityOnline = true, fenceOnline = true;
  let available = fixtureMirrors.slice(), broken = new Set(), afterFile, currentCalls = 0;
  let retainedHead;
  const observedGenerations = [];
  async function pin(value, kind) {
    const body = Buffer.isBuffer(value) ? value : Buffer.from(canonical(value));
    const ref = await describeFile(body);
    files.set(ref.cid, {body, kind});
    return ref;
  }
  async function project(rows, {id = randomUUID(), withRsc = true, badOrder = false} = {}) {
    // Independent synthetic source controls stand in for the real snapshot gates.
    // The test checks the actual SQL cursor contract without connecting to a DB.
    const visible = rows.filter(row => row.permitted).sort((a, b) => briefingCursor(a) < briefingCursor(b) ? 1 : -1);
    const leaves = [];
    let following = null, first, firstBody;
    for (let start = Math.floor(Math.max(0, visible.length - 1) / 8) * 8; start >= 0; start -= 8) {
      const batch = visible.slice(start, start + 8);
      if (badOrder && start === 0) batch.reverse();
      const after = start ? briefingCursor(visible[start - 1]) : null;
      const next = following ? briefingCursor(batch.at(-1)) : null;
      const data = {snapshot, entries: batch.map(row => ({id: row.id, cid: row.cid, title: row.title, url: briefingPath(row)})), next,
        nextApi: next && listingContinuation(id, next, following.digest, true),
        nextHref: next && listingContinuation(id, next, following.digest)};
      const json = await pin(data, 'json');
      const html = await pin(Buffer.from('<main><h1>Briefings</h1>' +
        data.entries.map(row => '<a href="' + row.url + '">' + row.title + '</a>').join('') + '</main>'), 'html');
      // These bytes test the response boundary only. They are not a Next Flight bundle.
      const rsc = withRsc ? await pin(Buffer.from('fixture-flight:' + canonical(data)), 'rsc') : null;
      const metadata = batch.map(({permitted, reason, title, ...row}) => row);
      const page = await pin({version: 1, listing: id, snapshot, after, rows: metadata, next, files: {html, rsc, json}}, 'page');
      if (after) leaves.unshift({through: after, file: page});
      else { first = page; firstBody = data; }
      following = page;
    }
    const ordered = leaves.sort((a, b) => a.through < b.through ? -1 : 1);
    const subtrees = [];
    for (const leaf of ordered) {
      subtrees.push({through: leaf.through, file: await pin({version: 1, listing: id, leaf: true, entries: [leaf]}, 'leaf')});
    }
    const directory = subtrees.length ? await pin({version: 1, listing: id, leaf: false, entries: subtrees}, 'index') : null;
    return {entry: {id, snapshot, first, directory}, firstBody, ids: visible.map(row => row.id)};
  }
  const store = {
    async read() { if (!fenceOnline) throw Error('fixture fence offline'); return structuredClone(record); },
    async compareAndSwap({revision, next}) {
      if (record.revision !== revision) return false;
      record = {revision: String(++serial), value: structuredClone(next)};
      return true;
    },
  };
  const fence = createPublicationFence({urls: [url], store, source: {
    async readCurrentInstall({operationId}) { return installed?.operationId === operationId ? installed : null; },
    async installIfCurrent({plan}) {
      assert.equal(sourceRevision, plan.expectedSourceRevision);
      sourceRevision = plan.sourceRevision;
      head = plan.heads[url];
      installed = {operationId: plan.operationId, sourceRevision, heads: plan.heads};
    },
  }});
  async function set(versions, {epoch, hold = false, finish = true} = {}) {
    const generation = head ? head.generation + 1 : initialGeneration;
    const identity = {incarnation, generation, epoch: epoch ?? head?.epoch ?? 1, policyDigest: 'a'.repeat(64),
      releaseId: hold ? null : randomUUID()};
    const artifact = hold ? null : await pin({version: 1, listings: versions.map(v => v.entry)}, 'registry');
    const manifest = hold ? null : await pin(seal(domains.manifest, {...scope, ...identity, kind: 'news-publication-manifest',
      artifact, custody: fixtureMirrors}), 'manifest');
    const next = {...identity, status: hold ? 'withheld' : 'published', manifest};
    const revision = String(generation).padStart(64, '0');
    if (!head) {
      head = next;
      sourceRevision = revision;
      record = {revision: String(serial), value: {phase: 'current', sourceRevision, heads: {[url]: head}}};
      return;
    }
    const operationId = randomUUID();
    await fence.begin({operationId, expectedGeneration: head.generation, expectedSourceRevision: sourceRevision,
      sourceRevision: revision, heads: {[url]: next}}, pending());
    if (finish) await fence.reconcile(operationId, pending());
    return operationId;
  }
  const observe = await createPublicationObserver({url, publicKeySpki, mirrors: fixtureMirrors, clock: () => now,
    async readCurrent({nonce}) {
      currentCalls++;
      if (!authorityOnline) throw Error('fixture authority offline');
      const observed = retainedHead ?? head;
      observedGenerations.push(observed.generation);
      return seal(domains.current, {...scope, ...observed, kind: 'news-current-publication', nonce,
        issuedAt: now, expiresAt: now + 1000, availableMirrors: observed.status === 'withheld' ? [] : available});
    },
    readFence: fence.readFence,
    async readManifest({cid}) { return files.get(cid)?.body; },
  });
  const serve = createBriefingListingResponse({observe, async readPinned({file, availableMirrors, releaseId, epoch}) {
    const stored = files.get(file.cid);
    assert.equal(releaseId, head.releaseId);
    assert.equal(epoch, head.epoch);
    reads.push({kind: stored?.kind, mirror: availableMirrors.at(-1)});
    if (broken.has(stored?.kind)) return null;
    if (afterFile) await afterFile(stored?.kind);
    return stored?.body;
  }});
  const first = await project(source);
  await set([first]);
  return {source, first, reads, project, set, fence, observedGenerations, count: () => currentCalls,
    retainCurrent() { retainedHead = structuredClone(head); },
    readPrimary() { retainedHead = undefined; },
    serving: (kind, path = '/briefings', init) => serve(new Request(new URL(path, url), init), kind),
    useMirror() { available = ['fixture-offsite']; },
    breakFile(kind) { broken.add(kind); },
    failAuthority() { authorityOnline = false; },
    failFence() { fenceOnline = false; },
    afterRead(fn) { afterFile = fn; },
  };
}

test('only bare anonymous listing and exact release continuations select the new lane', () => {
  const version = randomUUID(), anchor = briefingCursor(sourceRows()[0]), proof = 'c'.repeat(64);
  const path = listingContinuation(version, anchor, proof);
  assert.equal(listingRequest(url).kind, 'release');
  assert.equal(listingRequest(url, {nativeSession: true}).kind, 'legacy');
  assert.equal(listingRequest(url + '?story=' + 'd'.repeat(64)).kind, 'legacy');
  assert.equal(listingRequest(new URL(olderBriefingsPath(anchor, snapshot), url).href).kind, 'legacy');
  assert.equal(listingRequest(url + '/bbbbbbbbbbbb').kind, 'outside');
  assert.equal(listingRequest('https://feed.bittrees.org/briefings').kind, 'outside');
  assert.equal(listingRequest('https://news.bittrees.org/archive').kind, 'outside');
  assert.equal(listingRequest(new URL(path, url).href, {nativeSession: true}).anchor, anchor);
  assert.equal(listingRequest(new URL(path + '&story=other', url).href).kind, 'invalid');
  assert.equal(listingRequest(new URL(path + '&proof=' + proof, url).href).kind, 'invalid');
  assert.equal(listingRequest(url + '?listing=invalid').kind, 'invalid');
});

test('exact source ordering, English display, eight-item boundaries and stable HTML/JSON continuation', async () => {
  const f = await fixture();
  const first = await f.serving('html');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(f.reads.map(r => r.kind), ['registry', 'page', 'html']);
  const html = await first.text();
  assert.match(html, /Synthetic title 20/);
  assert.doesNotMatch(html, /Synthetic title 0</);
  let page = f.first.firstBody;
  const all = page.entries.slice(), sizes = [all.length];
  while (page.nextApi) {
    const samePage = await f.serving('html', page.nextHref);
    assert.equal(samePage.status, 200);
    const response = await f.serving('json', page.nextApi);
    assert.equal(response.status, 200);
    page = await response.json();
    assert.equal(page.snapshot, snapshot);
    assert.match(await samePage.text(), new RegExp(page.entries[0].title));
    sizes.push(page.entries.length);
    all.push(...page.entries);
  }
  const expected = f.source.filter(row => row.permitted).sort((a, b) =>
    b.briefing_published_at.localeCompare(a.briefing_published_at) || b.id.localeCompare(a.id));
  assert.deepEqual(all.map(item => item.id), expected.map(item => item.id));
  assert.deepEqual(sizes, [8, 8, 2]);
  assert.equal(new Set(all.map(item => item.id)).size, 18);
  assert.equal(all.find(item => item.title === 'Approved English title').url, briefingPath(expected.find(row => row.title === 'Approved English title')));
  const unpinned = all.find(item => item.cid === null);
  assert.equal(unpinned.url, '/story/' + unpinned.id);
  assert.equal(page.next, null);
  const counters = [f.count(), f.reads.length];
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([f.count(), f.reads.length], counters);
});

test('cold 200, HEAD and fresh conditional 304 use distinct HTML/RSC validators and current checks', async () => {
  const f = await fixture();
  const first = await f.serving('html');
  const etag = first.headers.get('etag');
  const rsc = await f.serving('rsc', '/briefings', {headers: {'if-none-match': etag}});
  assert.equal(rsc.status, 200);
  assert.match(await rsc.text(), /^fixture-flight:/);
  assert.notEqual(rsc.headers.get('etag'), etag);
  const head = await f.serving('html', '/briefings', {method: 'HEAD'});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('etag'), etag);
  assert.equal(await head.text(), '');
  const warm = await f.serving('html', '/briefings', {headers: {'if-none-match': etag}});
  assert.equal(warm.status, 304);
  assert.equal(f.count(), 8);
  assert.equal(await warm.text(), '');
});

test('a same-timestamp approval advances the live view while an expressly retained Next stays stable', async () => {
  const f = await fixture();
  const first = await f.serving('html');
  const earlier = await f.serving('json', f.first.firstBody.nextApi);
  const approved = { ...f.source[0], id: 'f'.repeat(64), title: 'Same timestamp approval', permitted: true };
  const current = await f.project([approved, ...f.source]);
  await f.set([current, f.first]);
  const refreshed = await f.serving('html', '/briefings', {headers: {'if-none-match': first.headers.get('etag')}});
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.headers.get('etag'), first.headers.get('etag'));
  assert.match(await refreshed.text(), /Same timestamp approval/);
  const continued = await f.serving('json', f.first.firstBody.nextApi);
  assert.equal(continued.status, 200);
  assert.deepEqual(await continued.json(), await earlier.json());
});

test('withdrawing the anchor removes the old edition from the current registry and old Next cannot leak', async () => {
  const f = await fixture();
  const path = f.first.firstBody.nextApi;
  const earlier = await f.serving('json', path);
  assert.equal(earlier.status, 200);
  const formerlyVisible = f.first.firstBody.entries.at(-1);
  const safe = await f.project(f.source.filter(row => row.id !== formerlyVisible.id));
  await f.set([safe], {epoch: 2});
  const start = f.reads.length;
  const blocked = await f.serving('json', path, {headers: {'if-none-match': earlier.headers.get('etag')}});
  assert.equal(blocked.status, 409);
  assert.deepEqual(f.reads.slice(start).map(r => r.kind), ['registry']);
  assert.equal(blocked.headers.get('etag'), null);
  assert.match(blocked.headers.get('link'), /rel="start"/);
  const latest = await f.serving('html');
  assert.equal(latest.status, 200);
  assert.doesNotMatch(await latest.text(), new RegExp(formerlyVisible.url));
});

test('a forged proof and repurposed version ID cannot read unrelated pinned bytes', async () => {
  const f = await fixture();
  const path = f.first.firstBody.nextApi;
  const target = new URL(path, url);
  target.searchParams.set('proof', 'f'.repeat(64));
  const forged = await f.serving('json', target.href);
  assert.equal(forged.status, 409);
  assert.equal(f.reads.some(r => r.kind === 'json'), false);
  const alteredSource = f.source.map(row => ({...row, title: row.title + ' changed'}));
  const changed = await f.project(alteredSource, {id: f.first.entry.id});
  await f.set([changed]);
  const mismatched = await f.serving('json', path);
  assert.equal(mismatched.status, 409);
  assert.equal(f.reads.some(r => r.kind === 'json'), false);
});

test('independent pin-only copy serves exact data; missing body prevents 304 even after a hit', async () => {
  const f = await fixture();
  f.useMirror();
  const page = await f.serving('html');
  assert.equal(page.status, 200);
  assert.ok(f.reads.every(r => r.mirror === 'fixture-offsite'));
  f.breakFile('html');
  const missing = await f.serving('html', '/briefings', {headers: {'if-none-match': page.headers.get('etag')}});
  assert.equal(missing.status, 503);
  assert.equal(missing.headers.get('retry-after'), '10');
  assert.doesNotMatch(await missing.text(), /Synthetic title/);
});

test('a fence outage and pending install hold previously warm variants', async () => {
  for (const change of [f => f.failFence(), f => f.failAuthority(), f => f.set([f.first], {finish: false})]) {
    const f = await fixture();
    const page = await f.serving('rsc');
    assert.equal(page.status, 200);
    await change(f);
    const blocked = await f.serving('rsc', '/briefings', {headers: {'if-none-match': page.headers.get('etag')}});
    assert.equal(blocked.status, 503);
    assert.doesNotMatch(await blocked.text(), /fixture-flight:/);
  }
});

test('withdrawal after file selection returns a body-free HEAD 404 and blocks HTML/RSC byte release', async () => {
  for (const [representation, method] of [['html', 'GET'], ['html', 'HEAD'], ['rsc', 'GET']]) {
    const f = await fixture();
    const first = await f.serving(representation);
    f.afterRead(async kind => { if (kind === representation) await f.set([], {hold: true, epoch: 2}); });
    const blocked = await f.serving(representation, '/briefings', {method, headers: {'if-none-match': first.headers.get('etag')}});
    assert.equal(blocked.status, 404);
    assert.equal(blocked.headers.get('etag'), null);
    const text = await blocked.text();
    if (method === 'HEAD') assert.equal(text, '');
    assert.doesNotMatch(text, /Synthetic title|fixture-flight/);
  }
});

test('a lagging session cannot release warm listing bytes or acknowledge an old ETag after generation 42 commits', async () => {
  for (const representation of ['html', 'rsc', 'json']) {
    const f = await fixture(41);
    const path = representation === 'json' ? f.first.firstBody.nextApi : '/briefings';
    assert.ok(path);
    f.useMirror();
    const warmed = await f.serving(representation, path);
    assert.equal(warmed.status, 200);
    assert.match(await warmed.text(), /Synthetic title/);
    const headers = {'If-None-Match': warmed.headers.get('etag')};
    assert.equal((await f.serving(representation, path, {headers})).status, 304, 'same ETag matches before withdrawal');

    const mirrorRead = Promise.withResolvers(), resume = Promise.withResolvers();
    f.afterRead(async kind => {
      if (kind === representation) { mirrorRead.resolve(); await resume.promise; }
    });
    const waiting = f.serving(representation, path, {headers});
    try {
      await Promise.race([mirrorRead.promise, waiting.then(() => assert.fail('missing paused mirror read'))]);
      assert.deepEqual(f.reads.at(-1), {kind: representation, mirror:'fixture-offsite'});
      f.retainCurrent(); // The second statement in an old session can still read 41.
      await f.set([], {hold: true, epoch: 2});
      const fence = await f.fence.readFence({url, signal: pending()});
      assert.equal(fence.generation, 42);
      assert.equal(fence.status, 'withheld');
    } finally { resume.resolve(); }

    const blocked = await waiting;
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get('etag'), null);
    assert.doesNotMatch(await blocked.text(), /Synthetic title|fixture-flight:/);
    assert.deepEqual(f.observedGenerations.slice(-2), [41, 41]);
    f.readPrimary(); // A new primary observation sees 42 instead of the bookmark floor.
    const withdrawn = await f.serving(representation, path, {headers});
    assert.equal(f.observedGenerations.at(-1), 42);
    assert.equal(withdrawn.status, 404);
    assert.equal(withdrawn.headers.get('etag'), null);
    assert.doesNotMatch(await withdrawn.text(), /Synthetic title|fixture-flight:/);
  }
});

test('a malformed source window or unqualified RSC representation never emits the protected payload', async () => {
  const f = await fixture();
  await f.set([await f.project(f.source, {badOrder: true})]);
  assert.equal((await f.serving('html')).status, 503);
  await f.set([await f.project(f.source, {withRsc: false})]);
  assert.equal((await f.serving('html')).status, 200);
  assert.equal((await f.serving('rsc')).status, 503);
});
