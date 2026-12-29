import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindFeedAdmissionQueue } from '../edge/feed-admission-queue.mjs';
import { openFeedServeRetry } from '../lib/feed-serve-retry.mjs';
import { createServer, request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createFeedGateway, createFeedIngressGateway, createFeedSourceIngressGateway, createFeedSemanticArchiveGateway, feedPayloadCacheName, legacySemanticArchiveParams } from '../edge/feed-gateway.mjs';
import { feedUrls } from '../edge/feed-wire.mjs';
import {createSemanticWriterGate,semanticScopedIdentity} from '../lib/news-semantic-writer-gate.mjs';
import { createPublicationFence } from '../lib/news-publication-fence.mjs';
import { compileRecentSemanticOverview } from '../lib/news-semantic-recent-compiler.mjs';
import { packFeedHistory } from '../lib/news-publication-history.mjs';
import { semanticArchiveUrl, semanticRecentUrl } from '../lib/news-semantic-archive-scope.mjs';
import { canonical, createFeedSourcePublicationScope, describeFile, digest, domains, publicationRoute } from '../lib/news-publication-authority.mjs';

const keys = generateKeyPairSync('ed25519');
const otherKeys = generateKeyPairSync('ed25519');
const publicKeySpki = keys.publicKey.export({ type: 'spki', format: 'der' });
const keyId = await digest(publicKeySpki);
const mirrors = ['fixture-primary', 'fixture-offsite'];
const newsRss = 'https://news.bittrees.org/rss.xml';
const newsSitemap = 'https://news.bittrees.org/sitemap.xml';
const feedSitemap = 'https://feed.bittrees.org/sitemap.xml';

function seal(domain, value, signer = keys.privateKey) {
  const signature = sign(null, Buffer.from(domain + canonical(value)), signer).toString('base64');
  return Buffer.from(canonical({ value, keyId, signature }));
}

const semanticBody = readFileSync(new URL('./fixtures/feed-semantic-overview-v1.json', import.meta.url));
const bodies = {
  'semantic-archive-overview': semanticBody,
  wire: Buffer.from(readFileSync(new URL('./fixtures/feed-wire-v1.json', import.meta.url), 'utf8').trimEnd()),
  rss: Buffer.from(readFileSync(new URL('./fixtures/feed-rss-v1.xml', import.meta.url), 'utf8').trimEnd()),
};
const sourceCopies = new Map([
  [newsRss, ['news-rss-fixture', '<rss><channel><title>News origin fixture</title></channel></rss>']],
  [newsSitemap, ['news-sitemap-fixture', '<urlset><url><loc>https://news.bittrees.org/</loc></url></urlset>']],
  [feedSitemap, ['feed-sitemap-fixture', '<urlset><url><loc>https://feed.bittrees.org/</loc></url></urlset>']],
]);

function networkGuard(t, local = null) {
  let fetches = 0;
  let dials = 0;
  const realConnect = Socket.prototype.connect;
  t.mock.method(globalThis, 'fetch', () => { fetches++; throw Error('External fetch is forbidden'); });
  t.mock.method(Socket.prototype, 'connect', function (...args) {
    const [target] = Array.isArray(args[0]) ? args[0] : args;
    if (local?.port > 0 && target?.host === '127.0.0.1' && Number(target.port) === local.port && !target.path) {
      return Reflect.apply(realConnect, this, args);
    }
    dials++;
    throw Error('External and SQL sockets are forbidden');
  });
  t.after(() => {
    assert.equal(fetches, 0);
    assert.equal(dials, 0);
  });
}

async function setup(t, local, receiptHooks, sourcePublications, semanticArchiveEnabled = false, readRecentOverview) {
  networkGuard(t, local);
  const trace = [];
  const current = new Map();
  const fence = new Map();
  const manifestCopies = new Map(mirrors.map(id => [id, new Map()]));
  const payloadCopies = new Map(mirrors.map(id => [id, new Map()]));
  const cached = new Map();
  const tasks = [];
  const receipts = [];
  const previous = new Map();
  const semanticFences = new Map();
  const state = {
    now: Date.parse('2026-12-27T12:00:00Z'), currentOffline: false, fenceOffline: false,
    unavailable: new Set(), conflictingManifest: false, conflictingPrimary: false,
    domain: domains.current, signer: keys.privateKey, decisionChange: {},
    replay: false, untrusted: false, onMirror: null, onCache: null, onFence: null,
  };

  const feedScope = sourcePublications && createFeedSourcePublicationScope(sourcePublications);
  function scope(url) {
    return { version: 1, issuer: 'https://news.bittrees.org', ...publicationRoute(url, feedScope) };
  }

  async function stage(url, { manifestChange = {}, signer, selectedBody, generation = (current.get(url)?.generation ?? 0) + 1,
    epoch = current.get(url)?.epoch ?? 1, validThrough = state.now + 5_000 } = {}) {
    const route = scope(url);
    const identity = {
      incarnation: current.get(url)?.incarnation ?? randomUUID(),
      generation, epoch, policyDigest: 'a'.repeat(64), releaseId: randomUUID(),
      ...(['semantic-archive-overview', 'semantic-recent-overview', 'history'].includes(route.variant) ? { validThrough } : {}),
    };
    const body = selectedBody ?? bodies[route.variant];
    const multipart = route.variant === 'history' ? await packFeedHistory(body) : undefined;
    const artifact = multipart?.index ?? await describeFile(body);
    const bytes = seal(domains.manifest, { ...route, ...identity, kind: 'news-publication-manifest',
      artifact, custody: mirrors, ...manifestChange }, signer);
    const manifest = await describeFile(bytes);
    for (const id of mirrors) {
      manifestCopies.get(id).set(manifest.cid, Buffer.from(bytes));
      for (const file of multipart?.files ?? [{ ...artifact, body }]) {
        payloadCopies.get(id).set(file.cid, Buffer.from(file.body));
      }
    }
    return { ...identity, status: 'published', manifest };
  }

  function install(url, head, { source = true, independent = true } = {}) {
    if (source) current.set(url, structuredClone(head));
    if (independent) fence.set(url, structuredClone(head));
  }

  function withdrawal(url) {
    const old = current.get(url);
    return { ...old, generation: old.generation + 1, epoch: old.epoch + 1, status: 'withheld',
      releaseId: null, manifest: null, ...(Object.hasOwn(old, 'validThrough') ? { validThrough: null } : {}) };
  }

  for (const url of Object.values(feedUrls)) install(url, await stage(url));

  const authority = {
    publicKeySpki,
    async readCurrent({ url, nonce }) {
      trace.push('current');
      if (state.currentOffline) throw Error('Current source unavailable');
      if (state.replay) return previous.get(url);
      const head = current.get(url);
      const decision = { ...scope(url), ...head, kind: 'news-current-publication', nonce,
        issuedAt: state.now, expiresAt: Math.min(state.now + 1_000, head.validThrough ?? Infinity),
        availableMirrors: head.status === 'withheld' ? [] : mirrors.filter(id => !state.unavailable.has(id)),
        ...state.decisionChange };
      if (state.untrusted) return Buffer.from(canonical(decision));
      const bytes = seal(state.domain, decision, state.signer);
      previous.set(url, bytes);
      return bytes;
    },
    async readFence({ url, signal }) {
      trace.push('fence');
      if (state.fenceOffline) throw Error('Independent fence unavailable');
      state.onFence?.();
      return semanticFences.has(url)
        ? semanticFences.get(url).readFence({url,signal}) : structuredClone(fence.get(url));
    },
    async readManifest({ cid, availableMirrors }) {
      trace.push('manifest');
      if (state.conflictingManifest) return Buffer.from('Altered manifest bytes');
      for (const id of availableMirrors) {
        const bytes = manifestCopies.get(id)?.get(cid);
        if (!state.unavailable.has(id) && bytes) return Buffer.from(bytes);
      }
      return null;
    },
    async observe() { assert.fail('Injected normalized observer must never run'); },
    async verifyCurrent() { assert.fail('Injected verifier must never run'); },
  };
  const fetchCopy = id => async ({ cid }) => {
    trace.push('mirror:' + id);
    await state.onMirror?.();
    if (state.unavailable.has(id)) return new Response(null, { status: 503 });
    const body = payloadCopies.get(id)?.get(cid);
    if (!body) return new Response(null, { status: 404 });
    if (id === mirrors[0] && state.conflictingPrimary) return new Response(Buffer.alloc(body.length));
    return new Response(body);
  };
  const deps = {
    authority, mirrors: new Map(mirrors.map(id => [id, fetchCopy(id)])), clock: () => state.now,
    cacheStorage: { async open(name) {
      assert.equal(name, feedPayloadCacheName);
      return {
        async match(key) {
          trace.push('cache:match');
          state.onCache?.();
          return cached.get(key.url)?.clone();
        },
        async put(key, value) { trace.push('cache:put'); cached.set(key.url, value.clone()); },
      };
    } },
    async recordFirstServe(event) { receipts.push(event); },
    ...receiptHooks,
  };
  const context = { waitUntil(task) { tasks.push(task); } };
  let dispatch = createFeedGateway(deps);
  const semantic = createFeedSemanticArchiveGateway(deps);
  const buildSourceIngress = () => sourcePublications && createFeedSourceIngressGateway({
    ...deps, sourcePublications, semanticArchiveEnabled, readRecentOverview, originHostnames: ['origin.fixture.invalid'],
  });
  let sourceIngress = buildSourceIngress();
  const request = (url, init) => dispatch(new Request(url, init), context);
  async function entry(request) {
    const answer = await dispatch(request, context);
    if (answer) return answer;
    const source = sourceCopies.get(request.url);
    if (!source) return new Response(null, { status: 404 });
    const [id, bytes] = source;
    const etag = '"' + id + '"';
    const headers = { ETag: etag, 'X-Test-Source': id };
    return request.headers.get('If-None-Match') === etag
      ? new Response(null, { status: 304, headers }) : new Response(bytes, { headers });
  }
  return { state, trace, cached, receipts, entry, request, current, fence, stage, install, withdrawal,
    dispatch: req => dispatch(req, context),
    sourceIngress: sourcePublications ? (request, facts) => sourceIngress(request, facts, context) : undefined,
    semanticRequest: (url, original, init) => semantic(new Request(url, init), original, context),
    payloadCopies, manifestCopies,
    bindSemanticFence(url,controller) { semanticFences.set(url,controller); },
    async purge() { throw Error('Purge unavailable'); },
    restart() { dispatch = createFeedGateway(deps); },
    restartSourceIngress() { sourceIngress = buildSourceIngress(); },
    drain: () => Promise.all(tasks),
  };
}

test('registered History assembles signed multipart bytes through Feed ingress', async t => {
  const base = 'https://feed.bittrees.org/history.json';
  const position = '2026-12-27T18:00:00.123900Z~' + 'a'.repeat(64);
  const next = '2026-12-27T18:00:00.123899Z~' + 'b'.repeat(64);
  const url = base + '?' + new URLSearchParams({ before: position, source: 'nasa' });
  const alias = base + '?ignored=1&%73ource=nasa&source=esa&%62efore=' + encodeURIComponent(position) + '&before=bad';
  const unmanaged = base + '?' + new URLSearchParams({ before: next, source: 'nasa' });
  const edge = await setup(t, undefined, undefined, {
    publicSourceIds: ['nasa', 'esa'], registeredSourceIds: ['nasa'], registeredHistoryUrls: [url],
  });
  const body = Buffer.from(JSON.stringify({ stories: [{
    id: 'b'.repeat(64), order: next, title: 'Pinned history fixture', summary: 'é'.repeat(38_500),
    published: '2026-12-27T18:00:00.123Z', url: 'https://news.bittrees.org/story/' + 'b'.repeat(64),
  }], next }));
  const files = (await packFeedHistory(body)).files;
  assert.equal(files.length, 3);
  const tag = '"' + await digest(body) + '"';
  const head = await edge.stage(url, { selectedBody: body });
  edge.install(url, head);
  const request = (target, init, facts = { originalUrl: target, targetsProtectedOrigin: false }) =>
    edge.sourceIngress(new Request(target, init), facts);
  const validator = { 'If-None-Match': 'W/' + tag };
  const expected = async (response, status) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cloudflare-cdn-cache-control'), 'no-store');
    assert.equal(response.headers.get('vercel-cdn-cache-control'), 'no-store');
    if (status === 200 || status === 304) assert.equal(response.headers.get('etag'), tag);
    else assert.equal(response.headers.get('etag'), null);
    return Buffer.from(await response.arrayBuffer());
  };

  assert.deepEqual(await expected(await request(alias, {headers: {'If-None-Match': '"old-identity"'}}), 200), body);
  assert.deepEqual(edge.trace, ['current', 'manifest', 'fence',
    ...files.map(() => 'mirror:' + mirrors[0]), 'current', 'fence']);
  edge.trace.length = 0;
  assert.equal((await expected(await request(url, {headers: validator}), 304)).length, 0);
  assert.deepEqual(edge.trace, ['current', 'fence', ...files.map(() => 'mirror:' + mirrors[0]), 'current', 'fence']);
  assert.equal((await expected(await request(url, {method: 'HEAD'}), 200)).length, 0);

  edge.trace.length = 0;
  assert.equal(await request(unmanaged, {headers: validator}), null);
  const deniedCases = [
    [base + '?before=&before=' + encodeURIComponent(position), {headers: validator}, undefined, 400],
    [base + '?before=bad&source=&source=nasa', {headers: validator}, undefined, 404],
    [base + '/?before=' + encodeURIComponent(position), {headers: validator}, undefined, 404],
    [url, {headers: {...validator, Range: 'bytes=0-8'}}, undefined, 404],
    [url, {headers: {...validator, Cookie: 'personal=fixture'}}, undefined, 404],
    [url, {headers: validator}, { originalUrl: alias, targetsProtectedOrigin: true }, 404],
    [url, {headers: validator}, { originalUrl: url }, 503],
    [unmanaged, {headers: validator}, { originalUrl: unmanaged, targetsProtectedOrigin: true }, 404],
    ['https://origin.fixture.invalid/watch-wire/history.json', {headers: validator},
      { originalUrl: url, targetsProtectedOrigin: true }, 404],
  ];
  for (const [target, init, facts, status] of deniedCases) {
    assert.equal((await expected(await request(target, init, facts), status)).length, 0);
  }
  assert.deepEqual(edge.trace, []);

  // A corrupt primary part falls back only to the independently approved copy.
  const part = files[2];
  edge.payloadCopies.get(mirrors[0]).set(part.cid, Buffer.alloc(part.bytes));
  assert.deepEqual(await expected(await request(url), 200), body);
  assert.ok(edge.trace.includes('mirror:' + mirrors[1]));
  edge.payloadCopies.get(mirrors[1]).delete(part.cid);
  assert.equal((await expected(await request(url, {headers: validator}), 503)).length, 0);
  assert.ok(edge.trace.every(event => !event.startsWith('cache:')));
  edge.payloadCopies.get(mirrors[0]).set(part.cid, part.body);
  edge.payloadCopies.get(mirrors[1]).set(part.cid, part.body);

  edge.trace.length = 0;
  edge.state.fenceOffline = true;
  assert.equal((await expected(await request(url, {headers: validator}), 503)).length, 0);
  assert.deepEqual(edge.trace, ['current','fence']);
  edge.state.fenceOffline = false;
  edge.state.now = head.validThrough;
  edge.trace.length = 0;
  assert.equal((await expected(await request(url, {headers: validator}), 503)).length, 0);
  assert.deepEqual(edge.trace, ['current']);
  edge.state.now = head.validThrough - 5_000;

  const withheld = edge.withdrawal(url);
  let onMirrorCalls = 0;
  edge.state.onMirror = () => {
    if (++onMirrorCalls === files.length) edge.install(url, withheld);
  };
  assert.equal((await expected(await request(url, {headers: validator}), 404)).length, 0);
  edge.state.onMirror = null;
  await assert.rejects(edge.purge());
  edge.trace.length = 0;
  assert.equal((await expected(await request(url, {headers: validator}), 404)).length, 0);
  assert.deepEqual(edge.trace, ['current','fence']);
  edge.install(url, head, {independent: false});
  assert.equal((await expected(await request(url, {headers: validator}), 503)).length, 0);
  await edge.drain();
  assert.deepEqual(edge.receipts, []);
});

test('filtered signed Wire/RSS stays scoped through the armed ingress', async t => {
  const edge = await setup(t, undefined, undefined, {
    publicSourceIds: ['nasa', 'esa', 'cisa-kev'], registeredSourceIds: ['nasa', 'cisa-kev'],
  });
  const request = (url, headers, facts = { originalUrl: url, targetsProtectedOrigin: false }) =>
    edge.sourceIngress(new Request(url, { headers }), facts);
  const oldHeads = new Map();
  for (const [variant, base] of Object.entries(feedUrls)) {
    const url = base + '?source=nasa';
    const alias = base + '?ignored=1&%73ource=%6Easa&source=esa';
    const body = variant === 'wire' ? Buffer.from('{"stories":[],"next":null}') : Buffer.from(
      bodies.rss.toString().replace('<title>', '<title>Filtered fixture '));
    const head = await edge.stage(url, { selectedBody: body });
    edge.install(url, head);
    const global = await request(base);
    const first = await request(alias, { 'If-None-Match': global.headers.get('etag') });
    assert.equal(first.status, 200);
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), body);
    const tag = first.headers.get('etag');
    assert.notEqual(tag, global.headers.get('etag'));
    await edge.drain();

    edge.trace.length = 0;
    const warm = await request(url, { 'If-None-Match': 'W/' + tag });
    assert.equal(warm.status, 304);
    assert.equal(await warm.text(), '');
    assert.deepEqual(edge.trace, ['current', 'fence', 'cache:match', 'current', 'fence']);
    await edge.drain();
    assert.equal(edge.receipts.filter(event => event.url === url).length, 1);
    oldHeads.set(url, { head, tag, body });

    edge.trace.length = 0;
    for (const query of ['source=&source=nasa', 'source=unknown&source=nasa', 'source=esa&source=nasa']) {
      const bad = await request(base + '?' + query, { 'If-None-Match': tag });
      assert.equal(bad.status, 404);
      assert.equal(bad.headers.get('etag'), null);
      assert.equal(await bad.text(), '');
    }
    const rewrote = await request(base, { 'If-None-Match': tag },
      { originalUrl: alias, targetsProtectedOrigin: true });
    assert.equal(rewrote.status, 404);
    const direct = await request('https://origin.fixture.invalid/watch-wire' + new URL(base).pathname,
      { 'If-None-Match': tag },
      { originalUrl: alias, targetsProtectedOrigin: true });
    assert.equal(direct.status, 404);
    const unknown = await request(alias, { 'If-None-Match': tag }, {});
    assert.equal(unknown.status, 404);
    const unclassified = await request(alias, { 'If-None-Match': tag }, { originalUrl: alias });
    assert.equal(unclassified.status, 503);
    assert.deepEqual(edge.trace, []);
  }

  const [wire, rss] = oldHeads.keys();
  const wireTag = oldHeads.get(wire).tag;
  assert.equal((await request(rss, { 'If-None-Match': wireTag })).status, 200);

  const secondSource = feedUrls.wire + '?source=cisa-kev';
  edge.install(secondSource, await edge.stage(secondSource, { selectedBody: oldHeads.get(wire).body }));
  const acrossSource = await request(secondSource, { 'If-None-Match': wireTag });
  assert.equal(acrossSource.status, 200);
  assert.notEqual(acrossSource.headers.get('etag'), wireTag);
  assert.deepEqual(Buffer.from(await acrossSource.arrayBuffer()), oldHeads.get(wire).body);

  // Only an independently approved mirror can replace a cold copy.
  edge.cached.clear();
  edge.trace.length = 0;
  edge.state.unavailable.add(mirrors[0]);
  const recovered = await request(wire);
  assert.equal(recovered.status, 200);
  assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), oldHeads.get(wire).body);
  assert.ok(edge.trace.includes('mirror:' + mirrors[1]));
  edge.state.unavailable.add(mirrors[1]);
  assert.equal((await request(wire, { 'If-None-Match': wireTag })).status, 503);
  edge.state.unavailable.clear();
  edge.state.fenceOffline = true;
  assert.equal((await request(wire, { 'If-None-Match': wireTag })).status, 503);
  edge.state.fenceOffline = false;
  assert.equal((await request(rss, { 'If-None-Match': oldHeads.get(rss).tag })).status, 304);

  await assert.rejects(edge.purge());
  for (const [url, { head, tag }] of oldHeads) {
    edge.install(url, edge.withdrawal(url));
    const gone = await request(url, { 'If-None-Match': tag });
    assert.equal(gone.status, 404);
    assert.equal(gone.headers.get('etag'), null);
    assert.equal(await gone.text(), '');
    edge.install(url, head, { independent: false });
    assert.equal((await request(url, { 'If-None-Match': tag })).status, 503);
  }
  await edge.drain();
});

test('an unbound gateway rejects Feed requests without accepting an injected observer', async t => {
  networkGuard(t);
  const dispatch = createFeedGateway({ authority: {
    observe() { assert.fail('Injected normalized observer must never run'); },
  } });
  assert.equal(await dispatch(new Request(newsRss)), null);
  const response = await dispatch(new Request(feedUrls.rss));
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '');
});

test('the common verifier fences both Feed artifacts before byte cache and before a 200 or 304', async t => {
  const edge = await setup(t);
  for (const [variant, url] of Object.entries(feedUrls)) {
    edge.trace.length = 0;
    const cold = await edge.request(url);
    assert.equal(cold.status, 200);
    assert.deepEqual(Buffer.from(await cold.arrayBuffer()), bodies[variant]);
    assert.deepEqual(edge.trace, ['current', 'manifest', 'fence', 'cache:match', 'mirror:' + mirrors[0], 'cache:put', 'current', 'fence']);
    edge.trace.length = 0;
    const warm = await edge.request(url, { headers: { 'If-None-Match': cold.headers.get('ETag') } });
    assert.equal(warm.status, 304);
    assert.equal(await warm.text(), '');
    assert.deepEqual(edge.trace, ['current', 'fence', 'cache:match', 'current', 'fence']);
  }
  await edge.drain();
  assert.deepEqual(edge.receipts.map(receipt => receipt.variant).sort(), ['rss', 'wire']);
  assert.ok(edge.receipts.every(receipt => receipt.generation === 1));
  assert.equal(edge.cached.size, 2);
  assert.ok([...edge.cached.keys()].every(url => url.startsWith('https://feed.bittrees.org/__feed-byte-cache/')));
});

test('wrong host, audience, variant, nonce, key, domain, expiry or raw observer output fails before byte access', async t => {
  const edge = await setup(t);
  const warm = await edge.request(feedUrls.rss);
  assert.equal(warm.status, 200);
  const headers = { 'If-None-Match': warm.headers.get('ETag') };
  const reject = async () => {
    edge.trace.length = 0;
    assert.equal((await edge.request(feedUrls.rss, { headers })).status, 503);
    assert.deepEqual(edge.trace, ['current']);
  };
  for (const change of [{ url: newsRss }, { variant: 'wire' }, { nonce: randomUUID() },
    { expiresAt: edge.state.now }, { issuedAt: edge.state.now + 101 }, { audience: 'news:feed-wire-reader' },
    { availableMirrors: ['unregistered'] }]) {
    edge.state.decisionChange = change;
    await reject();
  }
  edge.state.decisionChange = {};
  edge.state.signer = otherKeys.privateKey;
  await reject();
  edge.state.signer = keys.privateKey;
  edge.state.domain = domains.manifest;
  await reject();
  edge.state.domain = domains.current;
  edge.state.untrusted = true;
  await reject();
  edge.state.untrusted = false;
  assert.equal((await edge.request(feedUrls.rss, { headers })).status, 304);
  edge.state.replay = true;
  await reject();
  edge.trace.length = 0;
  assert.equal((await edge.request(feedUrls.rss, { headers: { Host: 'news.bittrees.org' } })).status, 404);
  assert.deepEqual(edge.trace, []);
  await edge.drain();
  assert.equal(edge.receipts.length, 1);
});

test('manifest bytes, signer, route, generation and independent custody are verified before the byte cache', async t => {
  const edge = await setup(t);
  const url = feedUrls.rss;
  for (const manifestChange of [{ url: newsRss }, { variant: 'wire' }, { generation: 99 },
    { custody: [mirrors[0]] }, { custody: [mirrors[0], 'unregistered'] }]) {
    edge.install(url, await edge.stage(url, { manifestChange }));
    edge.trace.length = 0;
    assert.equal((await edge.request(url)).status, 503);
    assert.deepEqual(edge.trace, ['current', 'manifest']);
  }
  edge.install(url, await edge.stage(url, { signer: otherKeys.privateKey }));
  assert.equal((await edge.request(url)).status, 503);
  edge.install(url, await edge.stage(url));
  edge.state.conflictingManifest = true;
  assert.equal((await edge.request(url)).status, 503);
  edge.state.conflictingManifest = false;
  const { manifest } = edge.current.get(url);
  edge.state.decisionChange = { manifest: { ...manifest, digest: 'f'.repeat(64) } };
  assert.equal((await edge.request(url)).status, 503);
  assert.ok(edge.trace.every(label => label === 'current' || label === 'manifest'));
  assert.equal(edge.cached.size, 0);
  await edge.drain();
  assert.equal(edge.receipts.length, 0);
});

test('only signed exact custody is used on primary corruption or a known outage', async t => {
  const edge = await setup(t);
  edge.state.conflictingPrimary = true;
  const rss = await edge.request(feedUrls.rss);
  assert.equal(rss.status, 200);
  assert.deepEqual(Buffer.from(await rss.arrayBuffer()), bodies.rss);
  assert.deepEqual(edge.trace.filter(label => label.startsWith('mirror:')), mirrors.map(id => 'mirror:' + id));
  edge.trace.length = 0;
  edge.state.unavailable.add(mirrors[0]);
  const wire = await edge.request(feedUrls.wire);
  assert.equal(wire.status, 200);
  assert.deepEqual(Buffer.from(await wire.arrayBuffer()), bodies.wire);
  assert.deepEqual(edge.trace.filter(label => label.startsWith('mirror:')), ['mirror:' + mirrors[1]]);
  await edge.drain();
  assert.equal(edge.receipts.length, 2);
});

test('a warm Feed ETag fails closed on either partial update, unavailable fence or fresh signed rollback', async t => {
  const edge = await setup(t);
  const url = feedUrls.rss;
  const warm = await edge.request(url);
  assert.equal(warm.status, 200);
  const tag = warm.headers.get('ETag');
  const headers = { 'If-None-Match': tag };
  const old = structuredClone(edge.current.get(url));
  const withheld = edge.withdrawal(url);
  await assert.rejects(edge.purge(), /Purge unavailable/);
  const assertDenied = async status => {
    edge.trace.length = 0;
    const response = await edge.request(url, { headers });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('ETag'), null);
    assert.equal(await response.text(), '');
    assert.deepEqual(edge.trace, ['current', 'fence']);
  };

  edge.install(url, withheld, { independent: false });
  await assertDenied(503);
  edge.install(url, old);
  edge.install(url, withheld, { source: false });
  await assertDenied(503);
  edge.install(url, withheld);
  await assertDenied(404);
  edge.state.fenceOffline = true;
  await assertDenied(503);
  edge.state.fenceOffline = false;
  edge.install(url, old, { independent: false });
  edge.restart();
  edge.trace.length = 0;
  const replay = await edge.request(url, { headers });
  assert.equal(replay.status, 503);
  assert.equal(replay.headers.get('ETag'), null);
  assert.equal(await replay.text(), '');
  assert.deepEqual(edge.trace, ['current', 'manifest', 'fence']);
  assert.equal(edge.cached.size, 1);
  await edge.drain();
  assert.equal(edge.receipts.length, 1);
});

test('the final fence rejects a different approved generation with identical bytes or a concurrent withdrawal', async t => {
  const edge = await setup(t);
  const url = feedUrls.wire;
  const warm = await edge.request(url);
  const tag = warm.headers.get('ETag');
  const headers = { 'If-None-Match': tag };
  edge.state.onCache = () => { edge.state.fenceOffline = true; };
  assert.equal((await edge.request(url, { headers })).status, 503);
  edge.state.fenceOffline = false;
  const newer = await edge.stage(url);
  edge.state.onCache = () => edge.install(url, newer);
  const raced = await edge.request(url, { headers });
  assert.equal(raced.status, 503);
  assert.equal(raced.headers.get('ETag'), null);
  edge.state.onCache = null;
  const accepted = await edge.request(url, { headers });
  assert.equal(accepted.status, 200);
  assert.notEqual(accepted.headers.get('ETag'), tag);
  assert.deepEqual(Buffer.from(await accepted.arrayBuffer()), bodies.wire);

  edge.state.onMirror = () => edge.install(feedUrls.rss, edge.withdrawal(feedUrls.rss));
  assert.equal((await edge.request(feedUrls.rss)).status, 404);
  await edge.drain();
  assert.deepEqual(edge.receipts.map(receipt => receipt.generation), [1, 2]);
});

test('an otherwise matching fence cannot renew an expired signed decision', async t => {
  const edge = await setup(t);
  edge.state.onFence = () => { edge.state.now += 1_001; };
  assert.equal((await edge.request(feedUrls.wire)).status, 503);
  assert.deepEqual(edge.trace, ['current', 'manifest', 'fence']);
  await edge.drain();
  assert.equal(edge.receipts.length, 0);
});

test('a path-only outer response cache is a negative control for host isolation and withdrawal', async t => {
  const edge = await setup(t);
  const byPath = new Map();
  async function unsafeFixture(url) {
    const key = new URL(url).pathname;
    if (byPath.has(key)) return byPath.get(key).clone();
    const response = await edge.entry(new Request(url));
    byPath.set(key, response.clone());
    return response;
  }
  assert.match(await (await unsafeFixture(newsRss)).text(), /News origin fixture/);
  assert.match(await (await unsafeFixture(feedUrls.rss)).text(), /News origin fixture/);
  assert.match(await (await unsafeFixture(newsSitemap)).text(), /news\.bittrees\.org/);
  assert.match(await (await unsafeFixture(feedSitemap)).text(), /news\.bittrees\.org/);
  byPath.clear();
  assert.equal((await unsafeFixture(feedUrls.rss)).status, 200);
  edge.install(feedUrls.rss, edge.withdrawal(feedUrls.rss));
  assert.equal((await unsafeFixture(feedUrls.rss)).status, 200);
  assert.equal((await edge.entry(new Request(feedUrls.rss))).status, 404);
  await edge.drain();
});

test('loopback gateway keeps RSS and sitemap isolated in both host directions', {
  skip: process.env.FEED_EDGE_OFFLINE === '1',
}, async t => {
  const local = { port: 0 };
  const edge = await setup(t, local);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'https://' + req.headers.host);
      const answer = await edge.entry(new Request(url, { method: req.method, headers: req.headers }));
      const bytes = Buffer.from(await answer.arrayBuffer());
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(bytes);
    } catch { res.writeHead(500).end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  local.port = server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = (href, tag) => new Promise((resolve, reject) => {
    const { host, pathname } = new URL(href);
    const headers = { Host: host, ...(tag ? { 'If-None-Match': tag } : {}) };
    const request = httpRequest({ host: '127.0.0.1', port: local.port, path: pathname, headers, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode, tag: response.headers.etag,
        source: response.headers['x-test-source'], body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.once('error', reject);
    request.setTimeout(4_000, () => request.destroy(new Error('Loopback request timed out')));
    request.end();
  });

  const news = await get(newsRss);
  assert.equal(news.source, 'news-rss-fixture');
  assert.deepEqual(edge.trace, []);
  const feed = await get(feedUrls.rss, news.tag);
  assert.equal(feed.status, 200);
  assert.equal(feed.body, bodies.rss.toString('utf8'));
  assert.notEqual(feed.tag, news.tag);
  edge.trace.length = 0;
  const back = await get(newsRss, feed.tag);
  assert.equal(back.status, 200);
  assert.equal(back.body, news.body);
  assert.deepEqual(edge.trace, []);
  assert.equal((await get(newsRss, news.tag)).status, 304);
  assert.equal((await get(feedUrls.rss, feed.tag)).status, 304);
  assert.deepEqual(edge.trace, ['current', 'fence', 'cache:match', 'current', 'fence']);

  edge.trace.length = 0;
  const n = await get(newsSitemap);
  const f = await get(feedSitemap, n.tag);
  const nAgain = await get(newsSitemap, f.tag);
  assert.equal(f.status, 200);
  assert.equal(nAgain.status, 200);
  assert.match(f.body, /feed\.bittrees\.org/);
  assert.match(nAgain.body, /news\.bittrees\.org/);
  assert.deepEqual(edge.trace, []);

  await assert.rejects(edge.purge(), /Purge unavailable/);
  edge.state.currentOffline = true;
  assert.equal((await get(feedUrls.rss, feed.tag)).status, 503);
  edge.state.currentOffline = false;
  edge.install(feedUrls.rss, edge.withdrawal(feedUrls.rss));
  edge.restart();
  const deny = await get(feedUrls.rss, feed.tag);
  assert.equal(deny.status, 404);
  assert.equal(deny.body, '');
  assert.equal(deny.tag, undefined);
  assert.equal((await get(newsRss, feed.tag)).status, 200);
  assert.deepEqual(edge.trace, ['current', 'current', 'fence']);
  await edge.drain();
  assert.equal(edge.receipts.length, 1);
});


const semanticPath = 'https://feed.bittrees.org/semantic.json';
const semanticAliases = [
  '?window=all&view=map',
  '?view=map',
  '?view=map&window=all&q=ignored&term=ignored&before=invalid&after=ignored&related=ignored&unknown=x',
  '?view=map&view=vocabulary&window=all&window=72h',
  '?%76iew=m%61p&window=a%6Cl',
  '?view=map&window=all&',
].map(query => semanticPath + query);

function semanticFenceFixture(edge, initial, url = semanticArchiveUrl, initialRevision = '1'.repeat(64)) {
  let revision = initialRevision;
  let installed;
  let row = {revision: 1, value: {phase: 'current', sourceRevision: revision, heads: {[url]: initial}}};
  const swaps = [];
  const store = {
    async read() { return structuredClone(row); },
    async compareAndSwap({revision: expected, next}) {
      const matched = row.revision === expected;
      swaps.push({matched, phase: next.phase});
      if (matched) row = {revision: expected + 1, value: structuredClone(next)};
      return matched;
    },
  };
  const source = {
    async readCurrentInstall({operationId}) {
      return installed?.operationId === operationId ? structuredClone(installed) : null;
    },
    async installIfCurrent({plan}) {
      if (plan.expectedSourceRevision !== revision || edge.current.get(url).generation !== plan.expectedGeneration) return false;
      installed = {operationId: plan.operationId, sourceRevision: plan.sourceRevision, heads: structuredClone(plan.heads)};
      revision = plan.sourceRevision;
      edge.install(url, plan.heads[url], {independent:false});
      return true;
    },
  };
  const controller = createPublicationFence({urls:[url],store,source});
  edge.bindSemanticFence(url,controller);
  return {controller, swaps, plan(head, sourceRevision) {
    return { operationId: randomUUID(), expectedSourceRevision: revision,
      expectedGeneration: edge.current.get(url).generation, sourceRevision, heads: {[url]:head} };
  }};
}

test('trusted Feed ingress pins frozen rank through the shared singleton fence', async t => {
  const edge = await setup(t, undefined, undefined, {
    publicSourceIds: ['port-test'], registeredSourceIds: [],
  }, true);
  const initial = await edge.stage(semanticArchiveUrl);
  edge.install(semanticArchiveUrl, initial, {independent:false});
  const {controller,swaps,plan} = semanticFenceFixture(edge,initial);
  const signal = () => new AbortController().signal;
  const request = (url, headers, facts = { originalUrl:url, targetsProtectedOrigin:false }) =>
    edge.sourceIngress(new Request(url,{headers}),facts);
  const denied = async (response,status) => {
    assert.equal(response.status,status);
    assert.equal(response.headers.get('etag'),null);
    assert.equal(response.headers.get('cloudflare-cdn-cache-control'),'no-store');
    assert.equal(await response.text(),'');
  };

  const result = await request(semanticArchiveUrl);
  assert.equal(result.status,200);
  const bytes = Buffer.from(await result.arrayBuffer());
  assert.equal(await digest(bytes),'f709e760a7d070f76c811ef5054219d18f800637ac84e2662d2613aefb2a50b9');
  assert.deepEqual(bytes,semanticBody);
  const rank = JSON.parse(bytes.toString());
  assert.deepEqual([rank.coverage.briefings,rank.coverage.words,rank.focus.key],[8,6,'port']);
  assert.deepEqual(rank.connections.map(row=>[row.key,row.reports,row.origins]),[
    ['docks',3,2],['freight',3,2],['transport',3,2],['lançamento',2,1],['pilot',2,1],
  ]);
  assert.deepEqual(rank.pairConnections.map(row=>[row.left,row.right,row.reports,row.origins]),[
    ['docks','freight',3,3],['docks','transport',3,3],['freight','transport',3,3],
  ]);
  assert.equal(rank.connections[3].label,'Lançamento');
  assert.doesNotMatch(bytes.toString(),/held-only|translation-only|private-only/);
  const tag=result.headers.get('etag');
  assert.ok(tag);
  await edge.drain();
  assert.deepEqual(edge.trace,['current','fence','manifest','fence','cache:match','mirror:'+mirrors[0],
    'current','fence','fence','cache:put']);
  const validator={'If-None-Match':'W/'+tag};
  for (const alias of semanticAliases) {
    const conditional=await request(alias,validator);
    assert.equal(conditional.status,304,alias);
    assert.equal(conditional.headers.get('etag'),tag);
    assert.equal(await conditional.text(),'');
  }

  const cursor='2026-12-27T11:00:00.123456Z~'+'a'.repeat(64);
  edge.trace.length=0;
  for (const query of ['?view=map&window=72h&window=all','?view=map&source=port-test&source=',
    '?view=map&window=bad&window=all','?view=map&source=&source=port-test',
    '?view=vocabulary&view=map&q=port&after=pilot',
    '?term=docks&related=freight&window=72h&before='+encodeURIComponent(cursor)+'&before=bad']) {
    const outside=semanticPath+query;
    assert.equal(await request(outside,validator),null,outside);
    await denied(await request(outside,validator,{originalUrl:outside}),503);
    await denied(await request(outside,validator,{originalUrl:outside,targetsProtectedOrigin:true}),404);
  }
  for (const [effective,original,host] of [
    [semanticArchiveUrl,undefined],[semanticArchiveUrl,semanticAliases[1]],
    [semanticArchiveUrl,semanticArchiveUrl,'news.bittrees.org'],
    [semanticPath+'/?view=map',semanticPath+'/?view=map'],
    ['https://feed.bittrees.org/%2573emantic.json?view=map','https://feed.bittrees.org/%2573emantic.json?view=map'],
    ['https://origin.fixture.invalid/watch-wire/semantic.json',semanticArchiveUrl],
  ]) {
    await denied(await request(effective,{...validator,...(host?{Host:host}:{})},
      {originalUrl:original,targetsProtectedOrigin:false}),404);
  }
  assert.deepEqual(edge.trace,[]);

  const startedAt=edge.state.now;
  edge.state.now=initial.validThrough;
  await denied(await request(semanticArchiveUrl,validator),503);
  assert.deepEqual(edge.trace,['current']);
  edge.trace.length=0;
  edge.state.now=startedAt;
  edge.state.decisionChange={validThrough:initial.validThrough-1};
  await denied(await request(semanticArchiveUrl,validator),503);
  assert.deepEqual(edge.trace,['current','fence']);
  edge.state.decisionChange={};
  edge.trace.length=0;
  edge.state.onCache=()=>{edge.state.now=initial.validThrough;};
  await denied(await request(semanticArchiveUrl,validator),503);
  assert.deepEqual(edge.trace,['current','fence','fence','cache:match','current']);
  edge.state.onCache=null;
  edge.state.now=startedAt;

  const approvedEmpty=Buffer.from(JSON.stringify({window:'all',coverage:{
    briefings:0,words:0,counted_at:rank.coverage.counted_at,
  },focus:null,connections:[],pairConnections:[],ready:false}));
  const replacement=await edge.stage(semanticArchiveUrl,{selectedBody:approvedEmpty});
  const alternative=await edge.stage(semanticArchiveUrl,{selectedBody:approvedEmpty});
  await assert.rejects(controller.begin(plan({...replacement,validThrough:null},'2'.repeat(64)),signal()));
  assert.deepEqual(swaps,[]);
  const changes=[plan(replacement,'2'.repeat(64)),plan(alternative,'3'.repeat(64))];
  const starts=await Promise.allSettled(changes.map(change=>controller.begin(change,signal())));
  assert.equal(starts.filter(item=>item.status==='fulfilled').length,1);
  const accepted=changes[starts.findIndex(item=>item.status==='fulfilled')];
  assert.deepEqual(swaps,[{matched:true,phase:'pending'},{matched:false,phase:'pending'}]);
  edge.trace.length=0;
  await denied(await request(semanticAliases[1],validator),503);
  assert.deepEqual(edge.trace,['current','fence']);
  assert.equal(await controller.reconcile(accepted.operationId,signal()),'current');

  edge.state.conflictingPrimary=true;
  const empty=await request(semanticAliases[1],validator);
  assert.equal(empty.status,200);
  assert.deepEqual(Buffer.from(await empty.arrayBuffer()),approvedEmpty);
  assert.notEqual(empty.headers.get('etag'),tag);
  await edge.drain();
  assert.ok(edge.trace.includes('mirror:'+mirrors[1]));
  const warm=new Map(edge.cached);
  const emptyRef=await describeFile(approvedEmpty);
  edge.cached.clear();
  edge.trace.length=0;
  edge.payloadCopies.get(mirrors[1]).delete(emptyRef.cid);
  await denied(await request(semanticArchiveUrl,validator),503);
  assert.equal(edge.cached.size,0);
  assert.ok(!edge.trace.includes('cache:put'));
  edge.state.conflictingPrimary=false;

  const withdrawal=plan(edge.withdrawal(semanticArchiveUrl),'4'.repeat(64));
  let raced=false;
  edge.state.onMirror=async () => {
    assert.equal(raced,false);
    raced=true;
    assert.equal(await controller.begin(withdrawal,signal()),'pending');
    assert.equal(await controller.reconcile(withdrawal.operationId,signal()),'current');
  };
  edge.trace.length=0;
  await denied(await request(semanticArchiveUrl,{'If-None-Match':empty.headers.get('etag')}),404);
  edge.state.onMirror=null;
  await edge.drain();
  assert.equal(raced,true);
  assert.equal(edge.cached.size,0);
  assert.ok(!edge.trace.includes('cache:put'));

  for (const [key,response] of warm) edge.cached.set(key,response);
  await assert.rejects(edge.purge());
  edge.trace.length=0;
  await denied(await request(semanticAliases[5],{'If-None-Match':empty.headers.get('etag')}),404);
  assert.deepEqual(edge.trace,['current','fence']);
  edge.install(semanticArchiveUrl,initial,{independent:false});
  edge.restartSourceIngress();
  edge.trace.length=0;
  await denied(await request(semanticArchiveUrl,validator),503);
  assert.deepEqual(edge.trace,['current','fence']);
  assert.deepEqual(swaps,[
    {matched:true,phase:'pending'},{matched:false,phase:'pending'},{matched:true,phase:'current'},
    {matched:true,phase:'pending'},{matched:true,phase:'current'},
  ]);
  await edge.drain();
  assert.deepEqual(edge.receipts,[]);
});

test('signed 72-hour overview crosses Feed ingress only under exact current enrollment', async t => {
  let enrollment = 'enrolled';
  let enrollmentReads = 0;
  let enrollmentOffline = false;
  const edge = await setup(t, undefined, undefined, {
    publicSourceIds:['nasa','esa'], registeredSourceIds:[],
  }, true, async signal => {
    signal.throwIfAborted();
    enrollmentReads++;
    if (enrollmentOffline) throw Error('Enrollment unavailable');
    return enrollment;
  });
  const pin = edge.state.now * 1000;
  const day = 86_400_000_000;
  const roster = [pin-3*day+1,pin-50_000_000,pin-30_000_000,pin-20_000_000,pin-10_000_000,pin+1];
  const focusAt = [pin-30_000_000,pin-10_000_000];
  const focus = {key:'port',label:'Port',reports:2,publishers:1,recent:1,baseline:0,
    first_seen:new Date(focusAt[0]/1000).toISOString(),last_seen:new Date(focusAt[1]/1000).toISOString()};
  const body = Buffer.from(JSON.stringify({
    window:'72h',coverage:{briefings:5,words:3,counted_at:new Date(edge.state.now).toISOString()},
    focus,connections:[],pairConnections:[],ready:false,
  }));
  function cut(snapshotAtUs, sourceRevision, policyValidThrough) {
    const active = roster.filter(at => at > snapshotAtUs-3*day && at <= snapshotAtUs);
    return {
      url:semanticRecentUrl, sourceRevision, snapshotAtUs, policyValidThrough, body, ready:false,
      indexUpdatedAtMs:null, approvalValidThroughUs:null, translationValidThroughUs:null,
      membership:{snapshotAtUs,count:active.length,oldestPublishedAtUs:active[0],
        nextPublishedAtUs:roster.find(at=>at>snapshotAtUs)??null},
      focus:{snapshotAtUs,reports:2,publishedAtUs:focusAt},
    };
  }
  const earlier = cut(pin,'1'.repeat(64),edge.state.now+60000);
  const later = cut(pin+1,'2'.repeat(64),edge.state.now+60000);
  assert.equal(earlier.membership.count,later.membership.count);
  assert.notEqual(earlier.membership.oldestPublishedAtUs,later.membership.oldestPublishedAtUs);
  assert.deepEqual(earlier.body,later.body);
  await assert.rejects(compileRecentSemanticOverview(async()=>earlier));
  const compiled = await compileRecentSemanticOverview(async()=>later);
  assert.equal(compiled.snapshotAtUs,pin+1);
  assert.deepEqual(compiled.artifact,await describeFile(body));
  const originalNow = edge.state.now;
  const first = await edge.stage(semanticRecentUrl,{selectedBody:compiled.body,validThrough:compiled.validThrough});
  edge.install(semanticRecentUrl,first,{independent:false});
  const recentFence = semanticFenceFixture(edge,first,semanticRecentUrl,compiled.sourceRevision);
  const all = await edge.stage(semanticArchiveUrl);
  edge.install(semanticArchiveUrl,all,{independent:false});
  semanticFenceFixture(edge,all);

  const request = (url, headers, facts={originalUrl:url,targetsProtectedOrigin:false}) =>
    edge.sourceIngress(new Request(url,{headers}),facts);
  const denied = async (result,status) => {
    assert.equal(result.status,status);
    assert.equal(result.headers.get('etag'),null);
    assert.equal(result.headers.get('cloudflare-cdn-cache-control'),'no-store');
    assert.equal(await result.text(),'');
  };
  const allResponse = await request(semanticArchiveUrl);
  assert.equal(allResponse.status,200);
  assert.deepEqual(Buffer.from(await allResponse.arrayBuffer()),semanticBody);
  assert.equal(enrollmentReads,0);
  const recent = await request(semanticRecentUrl,{'If-None-Match':allResponse.headers.get('etag')});
  assert.equal(recent.status,200);
  assert.deepEqual(Buffer.from(await recent.arrayBuffer()),body);
  const tag=recent.headers.get('etag');
  assert.ok(tag);
  assert.notEqual(tag,allResponse.headers.get('etag'));
  assert.equal(enrollmentReads,2);

  const alias=semanticPath+'?window=72h&window=all&%76iew=%6Dap&view=vocabulary&before=ignored';
  const validator={'If-None-Match':'W/'+tag};
  const warm=await request(alias,validator);
  assert.equal(warm.status,304);
  assert.equal(warm.headers.get('etag'),tag);
  assert.equal(await warm.text(),'');
  const reversed=await request(semanticPath+'?view=map&window=all&window=72h',validator);
  assert.equal(reversed.status,200);
  assert.deepEqual(Buffer.from(await reversed.arrayBuffer()),semanticBody);
  await edge.drain();

  const cursor='2026-12-27T11:00:00.123456Z~'+'a'.repeat(64);
  const reads=enrollmentReads;
  edge.trace.length=0;
  for (const suffix of ['?view=map&window=72h&source=nasa','?view=map&window=72h&source=&source=nasa',
    '?view=map&window=invalid&window=72h','?view=vocabulary&view=map&window=72h',
    '?term=docks&related=freight&window=72h&before='+encodeURIComponent(cursor)+'&before=bad']) {
    assert.equal(await request(semanticPath+suffix,validator),null,suffix);
  }
  await denied(await request(semanticRecentUrl,validator,{originalUrl:semanticRecentUrl}),503);
  await denied(await request(semanticRecentUrl,validator,{originalUrl:alias,targetsProtectedOrigin:true}),404);
  await denied(await request('https://origin.fixture.invalid/watch-wire/semantic.json',validator,
    {originalUrl:semanticRecentUrl,targetsProtectedOrigin:true}),404);
  assert.equal(enrollmentReads,reads);
  assert.deepEqual(edge.trace,[]);

  enrollment = 'withheld';
  await denied(await request(alias,validator),404);
  enrollment = 'unmanaged'; // An installed reader may never reopen a legacy lane on restored state.
  await denied(await request(alias,validator),503);
  enrollment = 'enrolled';
  enrollmentOffline = true;
  await denied(await request(alias,validator),503);
  enrollmentOffline = false;
  assert.deepEqual(edge.trace,[]);

  edge.state.now = compiled.validThrough;
  await denied(await request(alias,validator),503);
  assert.deepEqual(edge.trace,['current']);
  edge.state.now=originalNow;

  // A new coherent source cut can approve identical body bytes. The old validator
  // cannot acknowledge the new generation, even when the payload CID is unchanged.
  edge.state.now=originalNow+1;
  const newerCut=cut(pin+1000,'3'.repeat(64),originalNow+30000);
  const newer=await compileRecentSemanticOverview(async()=>newerCut);
  assert.deepEqual(newer.artifact,compiled.artifact);
  const second=await edge.stage(semanticRecentUrl,{selectedBody:newer.body,validThrough:newer.validThrough});
  const renewal=recentFence.plan(second,newer.sourceRevision);
  const signal=()=>new AbortController().signal;
  assert.equal(await recentFence.controller.begin(renewal,signal()),'pending');
  assert.equal(await recentFence.controller.reconcile(renewal.operationId,signal()),'current');

  const copies=mirrors.map(id=>edge.manifestCopies.get(id).get(second.manifest.cid));
  for (const id of mirrors) edge.manifestCopies.get(id).delete(second.manifest.cid);
  edge.trace.length=0;
  await denied(await request(alias,validator),503);
  assert.deepEqual(edge.trace,['current','fence','manifest']);
  for (const [i,id] of mirrors.entries()) edge.manifestCopies.get(id).set(second.manifest.cid,copies[i]);
  const revived=await request(alias,validator);
  assert.equal(revived.status,200);
  assert.deepEqual(Buffer.from(await revived.arrayBuffer()),body);
  const secondTag=revived.headers.get('etag');
  assert.notEqual(secondTag,tag);
  await edge.drain();

  edge.cached.clear();
  edge.trace.length=0;
  edge.state.onMirror=()=>{enrollment='withheld';};
  await denied(await request(alias,{'If-None-Match':secondTag}),404);
  edge.state.onMirror=null;
  await edge.drain();
  assert.ok(!edge.trace.includes('cache:put'));
  assert.equal(edge.cached.size,0);

  enrollment='enrolled';
  const withdrawal=recentFence.plan(edge.withdrawal(semanticRecentUrl),'4'.repeat(64));
  assert.equal(await recentFence.controller.begin(withdrawal,signal()),'pending');
  assert.equal(await recentFence.controller.reconcile(withdrawal.operationId,signal()),'current');
  await denied(await request(alias,{'If-None-Match':secondTag}),404);
  edge.install(semanticRecentUrl,first,{independent:false});
  edge.restartSourceIngress();
  edge.trace.length=0;
  await denied(await request(alias,validator),503);
  assert.deepEqual(edge.trace,['current','fence']);
  await edge.drain();
  assert.deepEqual(edge.receipts,[]);
});

test('the dormant archive serves one signed body and ETag for the original URL and all six aliases', async t => {
  const edge = await setup(t);
  edge.install(semanticArchiveUrl, await edge.stage(semanticArchiveUrl));
  const first = await edge.semanticRequest(semanticArchiveUrl, semanticArchiveUrl);
  const etag = first.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(first.headers.get('Cloudflare-CDN-Cache-Control'), 'no-store');
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), semanticBody);
  await edge.drain();
  assert.deepEqual(edge.trace, ['current', 'fence', 'manifest', 'fence', 'cache:match', 'mirror:' + mirrors[0],
    'current', 'fence', 'fence', 'cache:put']);
  for (const alias of semanticAliases) {
    edge.trace.length = 0;
    const warm = await edge.semanticRequest(alias, alias, { headers: { 'If-None-Match': etag } });
    assert.equal(warm.status, 304, alias);
    assert.equal(warm.headers.get('etag'), etag);
    assert.equal(await warm.text(), '');
    const unconditional = await edge.semanticRequest(alias, alias, { headers: { 'If-None-Match': '"older"' } });
    assert.equal(unconditional.status, 200, alias);
    assert.equal(unconditional.headers.get('etag'), etag);
    assert.deepEqual(Buffer.from(await unconditional.arrayBuffer()), semanticBody);
    assert.deepEqual(edge.trace, ['current', 'fence', 'fence', 'cache:match', 'current', 'fence', 'fence',
      'current', 'fence', 'fence', 'cache:match', 'current', 'fence', 'fence']);
  }
  await edge.drain();
  assert.deepEqual(edge.receipts, [], 'Semantic reads do not invoke the appearance sink');
});

test('semantic withdrawal, authority outage and deadline are terminal even with warm bytes and a matching ETag', async t => {
  const edge = await setup(t);
  const active = await edge.stage(semanticArchiveUrl);
  edge.install(semanticArchiveUrl, active);
  const ready = await edge.semanticRequest(semanticArchiveUrl, semanticArchiveUrl);
  assert.equal(ready.status, 200);
  const init = { headers: { 'If-None-Match': ready.headers.get('etag') } };
  const alias = semanticAliases[1];

  edge.state.fenceOffline = true;
  edge.trace.length = 0;
  assert.equal((await edge.semanticRequest(alias, alias, init)).status, 503);
  assert.deepEqual(edge.trace, ['current', 'fence']);

  edge.state.fenceOffline = false;
  edge.install(semanticArchiveUrl, edge.withdrawal(semanticArchiveUrl));
  edge.trace.length = 0;
  assert.equal((await edge.semanticRequest(alias, alias, init)).status, 404);
  assert.deepEqual(edge.trace, ['current', 'fence']);

  edge.install(semanticArchiveUrl, active);
  edge.state.now = active.validThrough - 1;
  edge.state.onCache = () => { edge.state.now = active.validThrough; };
  edge.trace.length = 0;
  const expiredDuringRead = await edge.semanticRequest(alias, alias, init);
  assert.equal(expiredDuringRead.status, 503);
  assert.equal(expiredDuringRead.headers.get('etag'), null);
  assert.deepEqual(edge.trace, ['current', 'fence', 'fence', 'cache:match', 'current']);
  edge.trace.length = 0;
  assert.equal((await edge.semanticRequest(alias, alias, init)).status, 503);
  assert.deepEqual(edge.trace, ['current']);
  await edge.drain();
  assert.deepEqual(edge.receipts, []);
});

test('only authenticated original legacy scope can be handed to the dormant origin seam', async t => {
  const edge = await setup(t);
  const excluded = 'https://feed.bittrees.org/path/%2e%2e/semantic.json?view=map&window=all';
  const direct = 'https://news.bittrees.org/watch-wire/semantic.json?view=map';
  const forwarded = { 'X-Forwarded-Host': 'feed.bittrees.org', 'X-Original-URL': semanticArchiveUrl };
  for (const [url, original] of [
    [semanticArchiveUrl, undefined], [direct, undefined], [direct, direct],
    [direct, semanticArchiveUrl], [excluded, excluded], [semanticArchiveUrl, semanticAliases[0]],
  ]) {
    const response = await edge.semanticRequest(url, original, { headers: forwarded });
    assert.equal(response.status, 404, url);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store, no-transform');
    assert.equal(await response.text(), '');
  }
  assert.equal((await edge.semanticRequest(semanticArchiveUrl, semanticArchiveUrl,
    { headers: { Host: 'news.bittrees.org' } })).status, 404);
  for (const query of ['?view=map&source=port-test', '?view=map&window=72h&window=all',
    '?view=map&source=&source=port-test', '?view=map&window=invalid&window=all', '?view=vocabulary&view=map']) {
    const legacy = semanticPath + query;
    assert.equal(await edge.semanticRequest(legacy, legacy), null);
    assert.deepEqual([...legacySemanticArchiveParams(legacy)], [...new URL(legacy).searchParams]);
  }
  for (const raw of [undefined, direct, excluded, semanticArchiveUrl, ...semanticAliases]) {
    assert.equal(legacySemanticArchiveParams(raw), null);
  }
  assert.deepEqual(edge.trace, []);
  await edge.drain();
  assert.deepEqual(edge.receipts, []);
});

test('a replay-safe journal receives the identical receipt after a lost durable acknowledgment', async t => {
  const ackLost = new Error('Fixture lost the committed append acknowledgment');
  const attempts = [];
  const committed = new Map();
  let edge;
  edge = await setup(t, undefined, {
    async recordFirstServe(event, signal) {
      signal.throwIfAborted();
      attempts.push(event);
      assert(Object.isFrozen(event));
      const prior = committed.get(event.operationId);
      if (prior) {
        assert.deepEqual(event, prior);
        return;
      }
      const approved = edge.fence.get(feedUrls.rss);
      assert.equal(event.releaseId, approved.releaseId);
      assert.equal(event.generation, approved.generation);
      assert.equal(event.epoch, approved.epoch);
      assert.equal(event.manifestCid, approved.manifest.cid);
      assert.equal(event.servedAt, edge.state.now);
      committed.set(event.operationId, structuredClone(event));

      // The fixture separates the already-committed observation from later
      // authority. The acknowledgment retry cannot create a new served event.
      edge.state.now++;
      edge.install(feedUrls.rss, edge.withdrawal(feedUrls.rss));
      throw ackLost;
    },
    shouldRetryFirstServe: error => error === ackLost,
  });
  const servedAt = edge.state.now;
  const result = await edge.request(feedUrls.rss);
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bodies.rss);
  await edge.drain();
  assert.equal(attempts.length, 2);
  assert.strictEqual(attempts[0], attempts[1]);
  assert.equal(attempts[0].servedAt, servedAt);
  assert.equal(committed.size, 1);
  assert.equal(edge.state.now, servedAt + 1);
  assert.equal((await edge.request(feedUrls.rss, { headers: { 'If-None-Match': result.headers.get('ETag') } })).status, 404);
  await edge.drain();
  assert.equal(attempts.length, 2);
});

test('journal failures retry only on explicit replay-safe authorization and at most once', async t => {
  for (const [label, retry, expected] of [['without authorization', undefined, 1], ['terminal', () => false, 1],
    ['bounded retry', () => true, 2]]) {
    await t.test(label, async leaf => {
      const deliveries = [];
      const edge = await setup(leaf, undefined, {
        recordFirstServe: async event => { deliveries.push(event); throw Error('Fixture append rejected'); },
        shouldRetryFirstServe: retry,
      });
      const response = await edge.request(feedUrls.rss);
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bodies.rss);
      await edge.drain();
      assert.equal(deliveries.length, expected);
      assert.ok(deliveries.every(event => event === deliveries[0]));
    });
  }
});

test('trusted outer intake keeps unverified targets and internal paths terminal', async t => {
  const edge = await setup(t);
  const outer = createFeedIngressGateway({
    dispatch: edge.dispatch,
    originHostnames: ['feed-origin.fixture.invalid'],
  });
  const denied = [
    ['/wire.json', undefined],
    ['/rss.xml', { originalUrl: 'https://feed.bittrees.org/./rss.xml', targetsProtectedOrigin: false }],
    ['/wire.json', { originalUrl: 'https://feed.bittrees.org/wire.json?source=one&source=two', targetsProtectedOrigin: false }],
    ['/outside', { originalUrl: 'https://feed.bittrees.org/outside', targetsProtectedOrigin: true }],
    ['https://unlisted-deployment.fixture.invalid/watch-wire/rss.xml', {
      originalUrl: 'https://unlisted-deployment.fixture.invalid/watch-wire/rss.xml', targetsProtectedOrigin: false,
    }],
    ['https://unlisted-deployment.fixture.invalid/rss.xml', {
      originalUrl: 'https://unlisted-deployment.fixture.invalid/rss.xml', targetsProtectedOrigin: true,
    }],
    ['https://feed-origin.fixture.invalid/rss.xml', {
      originalUrl: 'https://feed-origin.fixture.invalid/rss.xml', targetsProtectedOrigin: false,
    }],
  ];
  for (const [url, facts] of denied) {
    const response = await outer(new Request(new URL(url, 'https://feed.bittrees.org'), {
      headers: { 'X-Original-URL': feedUrls.rss, 'X-Forwarded-Host': 'feed.bittrees.org' },
    }), facts);
    assert.equal(response?.status, 404, url);
    assert.equal(response.headers.get('Vercel-CDN-Cache-Control'), 'no-store');
    assert.equal(response.headers.get('etag'), null);
  }

  const unrelated = 'https://news.bittrees.org/rss.xml?source=one&source=two';
  assert.equal(await outer(new Request(unrelated), {
    originalUrl: unrelated,
    targetsProtectedOrigin: false,
  }), null);
  assert.equal((await outer(new Request(unrelated), { originalUrl: unrelated })).status, 503);
  assert.equal((await outer(new Request(unrelated), {
    originalUrl: unrelated.replace('source=one&source=two', 'source=two&source=one'),
    targetsProtectedOrigin: false,
  })).status, 503);
  assert.deepEqual(edge.trace, []);
  await edge.drain();
  assert.deepEqual(edge.receipts, []);
});

test('loopback outer intake never sends protected Wire or RSS to the legacy handler', {
  skip: process.env.FEED_EDGE_OFFLINE === '1',
}, async t => {
  const local = { port: 0 };
  const edge = await setup(t, local);
  const legacyHits = [];
  let workerInvocations = 0;
  let mode = 'normal';
  const options = { originHostnames: ['feed-origin.fixture.invalid'] };
  const uninvoked = createFeedIngressGateway(options);
  const active = createFeedIngressGateway({
    ...options,
    async dispatch(request) {
      workerInvocations++;
      if (mode === 'exception') throw Error('Fixture reader exception');
      if (mode === 'unowned') return null;
      if (mode === 'redirect') return Response.redirect('https://news.bittrees.org/watch-wire/rss.xml');
      return edge.dispatch(request);
    },
  });
  const server = createServer(async (req, res) => {
    try {
      // The loopback server models trusted ingress. No client header can supply
      // the original URL classification or toggle the fixture's quota state.
      const originalUrl = 'https://' + req.headers.host + req.url;
      const request = new Request(originalUrl, { method: req.method, headers: req.headers });
      const facts = { originalUrl, targetsProtectedOrigin: false };
      const response = await (['no-route', 'quota-denied'].includes(mode) ? uninvoked : active)(request, facts);
      const answer = response ?? (() => {
        legacyHits.push(originalUrl);
        return new Response('Existing unrelated handler');
      })();
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
    } catch { res.writeHead(500).end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  local.port = server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));
  function get(path, headers = {}, host = 'feed.bittrees.org') {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port: local.port, path, headers: { Host: host, ...headers },
        agent: false }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => resolve({
          status: response.statusCode, tag: response.headers.etag, cache: response.headers['cdn-cache-control'],
          redirect: response.headers.location, body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      request.once('error', reject);
      request.setTimeout(4000, () => request.destroy(new Error('Loopback request timed out')));
      request.end();
    });
  }

  const wireAnswer = await get('/wire.json');
  const rssAnswer = await get('/rss.xml');
  assert.equal(wireAnswer.status, 200);
  assert.equal(wireAnswer.body, bodies.wire.toString('utf8'));
  assert.equal(rssAnswer.status, 200);
  assert.equal(rssAnswer.body, bodies.rss.toString('utf8'));
  const validator = { 'If-None-Match': rssAnswer.tag };
  assert.equal((await get('/rss.xml', validator)).status, 304);

  const previous = workerInvocations;
  edge.trace.length = 0;
  for (const [path, host] of [
    ['/wire.json?source=first&source=second'],
    ['/rss.xml?'],
    ['/rss.xml/'],
    ['/rss.xml;fixture'],
    ['/x/%2e%2e/rss.xml'],
    ['/%72ss.xml'],
    ['/%2572ss.xml'],
    ['/%2fwatch-wire%2frss.xml'],
    ['/watch-wire/wire.json', 'news.bittrees.org'],
    ['/watch-wire/rss.xml', 'feed-origin.fixture.invalid'],
    ['/rss.xml', 'feed-origin.fixture.invalid'],
    ['/rss.xml', 'feed.bittrees.org:443'],
    ['/__feed-byte-cache/' + 'a'.repeat(64)],
  ]) {
    const response = await get(path, validator, host);
    assert.equal(response.status, 404, path);
    assert.equal(response.cache, 'no-store');
    assert.equal(response.tag, undefined);
    assert.equal(response.body, '');
  }
  assert.equal(workerInvocations, previous);
  assert.deepEqual(edge.trace, []);
  assert.equal((await get('/rss.xml', { ...validator, Range: 'bytes=0-8' })).status, 404);
  assert.deepEqual(edge.trace, []);

  edge.state.currentOffline = true;
  const offline = await get('/rss.xml', validator);
  assert.equal(offline.status, 503);
  assert.equal(offline.tag, undefined);
  assert.equal(offline.body, '');
  edge.state.currentOffline = false;
  edge.install(feedUrls.rss, edge.withdrawal(feedUrls.rss));
  const withdrawn = await get('/rss.xml', validator);
  assert.equal(withdrawn.status, 404);
  assert.equal(withdrawn.tag, undefined);
  assert.equal(withdrawn.body, '');
  assert.equal(edge.cached.size, 2);

  for (const outcome of ['no-route', 'quota-denied', 'exception', 'unowned', 'redirect']) {
    mode = outcome;
    const before = workerInvocations;
    const response = await get('/rss.xml', validator);
    assert.equal(response.status, 503, outcome);
    assert.equal(response.cache, 'no-store');
    assert.equal(response.tag, undefined);
    assert.equal(response.redirect, undefined);
    assert.equal(response.body, '');
    assert.equal(workerInvocations, before + Number(!['no-route', 'quota-denied'].includes(outcome)));
  }
  assert.deepEqual(legacyHits, []);
  mode = 'normal';
  assert.equal((await get('/rss.xml?source=first&source=second', validator, 'news.bittrees.org')).status, 200);
  assert.equal((await get('/sitemap.xml', validator)).status, 200);
  assert.deepEqual(legacyHits, ['https://news.bittrees.org/rss.xml?source=first&source=second',
    'https://feed.bittrees.org/sitemap.xml']);
  await edge.drain();
  assert.deepEqual(edge.receipts.map(receipt => receipt.variant).sort(), ['rss', 'wire']);
});

test('the real writer closure keeps both Feed overviews closed until both exact installs', async t => {
  const edge = await setup(t,undefined,undefined,{publicSourceIds:['nasa'],registeredSourceIds:[]},true,
    async ()=> 'enrolled');
  const urls=[semanticArchiveUrl,semanticRecentUrl];
  const clock=edge.state.now;
  const recentBytes=Buffer.from(JSON.stringify({...JSON.parse(semanticBody.toString()),window:'72h'}));
  const bodiesByUrl={[semanticArchiveUrl]:semanticBody,[semanticRecentUrl]:recentBytes};
  const sourceRevision='1'.repeat(64), changedSource='2'.repeat(64), publicationRevision='3'.repeat(64);
  const oldHeads={};
  const scopes={};
  for (const url of urls) {
    oldHeads[url]=await edge.stage(url,{selectedBody:bodiesByUrl[url],validThrough:clock+6_000});
    edge.install(url,oldHeads[url],{independent:false});
    scopes[url]=semanticFenceFixture(edge,oldHeads[url],url,sourceRevision);
  }
  const incarnation=randomUUID();
  let control={revision:1,value:{phase:'open',incarnation,epoch:1,sourceRevision,validThrough:clock+6_000,
    heads:urls.map(url=>semanticScopedIdentity(url,oldHeads[url]))}};
  let commit=null;
  const installed=new Map();
  const writer=createSemanticWriterGate({
    clock:()=>edge.state.now,
    store:{
      async read(signal){signal.throwIfAborted();return structuredClone(control);},
      async compareAndSwap({revision,next,signal}){
        signal.throwIfAborted();
        if (revision!==control.revision) return false;
        control={revision:revision+1,value:structuredClone(next)};
        return true;
      },
    },
    async readCurrentCommit(){return structuredClone(commit);},
    async readScopedInstall(url){return structuredClone(installed.get(url));},
  });
  for (const url of urls) edge.bindSemanticFence(url,{
    readFence: request=>writer.readFence(request,scopes[url].controller.readFence),
  });

  const signal=()=>new AbortController().signal;
  const request=(url,tag)=>edge.sourceIngress(new Request(url,{headers:tag?{'If-None-Match':tag}:{}}),
    {originalUrl:url,targetsProtectedOrigin:false});
  const assertClosed=async (url,tag)=>{
    edge.trace.length=0;
    const response=await request(url,tag);
    assert.equal(response.status,503);
    assert.equal(response.headers.get('etag'),null);
    assert.equal(response.headers.get('cloudflare-cdn-cache-control'),'no-store');
    assert.equal(await response.text(),'');
    assert.ok(edge.trace.every(event=>event==='current'||event==='fence'),edge.trace.join(', '));
  };
  const oldTags={};
  for (const url of urls) {
    const response=await request(url);
    assert.equal(response.status,200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),bodiesByUrl[url]);
    oldTags[url]=response.headers.get('etag');
  }
  await edge.drain();
  for (const url of urls) assert.equal((await request(url,oldTags[url])).status,304);

  const intent={operationId:randomUUID(),intentDigest:'a'.repeat(64),expectedEpoch:1,expectedSourceRevision:sourceRevision};
  const warmBytes=new Map(edge.cached);
  edge.cached.clear();
  edge.trace.length=0;
  let closed;
  edge.state.onMirror=async ()=>{
    assert.equal(closed,undefined);
    closed=await writer.close(intent,signal());
  };
  const racing=await request(semanticRecentUrl,oldTags[semanticRecentUrl]);
  edge.state.onMirror=null;
  assert.equal(racing.status,503);
  assert.equal(racing.headers.get('etag'),null);
  assert.equal(await racing.text(),'');
  await edge.drain();
  assert.ok(edge.trace.some(event=>event.startsWith('mirror:')));
  assert.ok(!edge.trace.includes('cache:put'));
  assert.equal(edge.cached.size,0);
  for (const [key,response] of warmBytes) edge.cached.set(key,response);
  assert.equal(closed.epoch,2);
  assert.equal((await writer.requireClosed(intent,signal())).phase,'closed');
  for (const url of urls) await assertClosed(url,oldTags[url]);
  await assert.rejects(writer.install(intent.operationId,signal()),'A rolled back or unknown source transaction cannot reopen');
  for (const url of urls) await assertClosed(url,oldTags[url]);

  const nextHeads={}, plans={};
  for (const url of urls) {
    nextHeads[url]=await edge.stage(url,{selectedBody:bodiesByUrl[url],epoch:2,
      validThrough:clock+(url===semanticRecentUrl?3_000:5_000)});
    plans[url]=scopes[url].plan(nextHeads[url],publicationRevision);
  }
  // This is the committed mutation readback stub. The hosted News fixture
  // separately performs the actual constrained PostgreSQL writer transactions.
  assert.equal((await writer.requireClosed(intent,signal())).epoch,2);
  commit={result:'committed',incarnation,epoch:2,operationId:intent.operationId,intentDigest:intent.intentDigest,
    previousSourceRevision:sourceRevision,sourceRevision:changedSource,publicationRevision,validThrough:clock+5_000,
    scopeInstalls:Object.fromEntries(urls.map(url=>[url,{operationId:plans[url].operationId,
      head:semanticScopedIdentity(url,nextHeads[url])}]))};
  async function installScope(url) {
    const {controller}=scopes[url], plan=plans[url];
    assert.equal(await controller.begin(plan,signal()),'pending');
    assert.equal(await controller.reconcile(plan.operationId,signal()),'current');
    installed.set(url,{sourceRevision:publicationRevision,epoch:2,barrierIncarnation:incarnation,
      mutationOperationId:intent.operationId,url,operationId:plan.operationId,head:nextHeads[url]});
  }
  await installScope(semanticArchiveUrl);
  await assert.rejects(writer.install(intent.operationId,signal()),'An exact archive install alone cannot reopen');
  for (const url of urls) await assertClosed(url,oldTags[url]);
  await installScope(semanticRecentUrl);
  assert.equal((await writer.install(intent.operationId,signal())).validThrough,clock+3_000);
  const freshTags={};
  for (const url of urls) {
    const response=await request(url,oldTags[url]);
    assert.equal(response.status,200,'Identical bytes require the new signed generation');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),bodiesByUrl[url]);
    freshTags[url]=response.headers.get('etag');
    assert.notEqual(freshTags[url],oldTags[url]);
  }

  edge.install(semanticRecentUrl,oldHeads[semanticRecentUrl],{independent:false});
  await assertClosed(semanticRecentUrl,oldTags[semanticRecentUrl]);
  edge.install(semanticRecentUrl,nextHeads[semanticRecentUrl],{independent:false});
  edge.state.now=clock+3_000;
  for (const url of urls) await assertClosed(url,freshTags[url]);
  await edge.drain();
  assert.deepEqual(edge.receipts,[]);
});

function openRetryFixture(t, dependencies) {
  const directory = mkdtempSync(join(tmpdir(), 'feed-admission-retry-'));
  const path = join(directory, 'pending.sqlite');
  let local = openFeedServeRetry({ ...dependencies, path });
  t.after(() => {
    local.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    path,
    enqueue: receipt => local.enqueue(receipt),
    readQueued: id => local.readQueued(id),
    flushOne: () => local.flushOne(),
    readRetryStatus: () => local.readRetryStatus(),
    restart() {
      local.close();
      local = openFeedServeRetry({ ...dependencies, path });
    },
  };
}

test('approved RSS admission survives lost queue acknowledgement and replays after withdrawal without delivery evidence', async t => {
  const sourcePublications = { publicSourceIds: ['nasa'], registeredSourceIds: ['nasa'] };
  const url = feedUrls.rss + '?source=nasa';
  const instant = Date.parse('2026-12-27T12:00:00Z');
  let now = instant;
  const attempts = [];
  const attemptsToQueue = [];
  const enqueues = [];
  const committed = new Map();
  let acceptanceVisible = true;
  let earlierAttempts = 0;
  let providerFirstAdmission;
  const queue = openRetryFixture(t, {
    clock: () => now,
    feedSourceScope: createFeedSourcePublicationScope(sourcePublications),
    async submit(receipt) {
      attempts.push(receipt);
      if (receipt.servedAt === instant) {
        earlierAttempts++;
        if (earlierAttempts === 1) return new Response(null, { status: 202 });
        if (earlierAttempts === 2) return new Response(null, { status: 503 });
      }
      // This fixture represents the News intake, which must verify historical
      // eligibility itself. The sender records no provider delivery here.
      committed.set(receipt.operationId, { status: 'committed-admission', receipt });
      providerFirstAdmission = Math.min(providerFirstAdmission ?? Infinity, receipt.servedAt);
      if (receipt.servedAt === instant) {
        acceptanceVisible = false;
        throw Error('News acknowledgement lost after commit');
      }
      return new Response(null, { status: 200 });
    },
    async readCommitted(operationId) {
      if (!acceptanceVisible) throw Error('News durable readback unavailable');
      return committed.get(operationId) ?? null;
    },
  });
  const edge = await setup(t, undefined, bindFeedAdmissionQueue({
    async send(event) {
      attemptsToQueue.push(event);
      if (attemptsToQueue.length === 1) return new Response(null, { status: 503 });
      enqueues.push({ event, queued: await queue.enqueue(event) });
      if (attemptsToQueue.length === 2) throw Error('Queue acknowledgement lost after append');
      // A raw queue acceptance is not a News receipt and does not prove delivery.
      return new Response(null, { status: 202 });
    },
    readQueued: queue.readQueued,
  }), sourcePublications);
  edge.install(url, await edge.stage(url));
  const read = headers => edge.sourceIngress(new Request(url, { headers }), {
    originalUrl: url, targetsProtectedOrigin: false,
  });
  const first = await read();
  assert.equal(first.status, 200);
  assert.equal(first.bodyUsed, false);
  await first.body.cancel();
  await edge.drain();
  assert.deepEqual(enqueues.map(entry => entry.queued), ['queued-admission']);
  assert.equal(attemptsToQueue.length, 2);
  assert.strictEqual(attemptsToQueue[0], attemptsToQueue[1]);
  assert.strictEqual(attemptsToQueue[1], enqueues[0].event);
  assert.equal(attempts.length, 0);
  assert.equal(committed.size, 0);

  now++;
  edge.state.now = now;
  const later = await read();
  assert.equal(later.status, 200);
  assert.deepEqual(Buffer.from(await later.arrayBuffer()), bodies.rss);
  await edge.drain();
  const early = enqueues[0].event;
  const late = enqueues[1].event;
  assert.notEqual(early.operationId, late.operationId);
  assert.equal(early.manifestDigest, late.manifestDigest);
  assert.equal(early.digest, late.digest);

  edge.install(url, edge.withdrawal(url));
  const withdrawn = await read({ 'If-None-Match': first.headers.get('etag') });
  assert.equal(withdrawn.status, 404);
  assert.equal(withdrawn.headers.get('etag'), null);
  await edge.drain();
  assert.equal(enqueues.length, 2);

  queue.restart();
  assert.equal(await queue.flushOne(), 'unconfirmed');
  assert.equal(committed.size, 0);
  assert.equal(await queue.flushOne(), 'acknowledged-admission');
  assert.equal(providerFirstAdmission, late.servedAt);
  assert.equal(await queue.flushOne(), 'idle');

  now += 15_000;
  queue.restart();
  assert.equal(await queue.flushOne(), 'unconfirmed');
  assert.equal(committed.size, 1);
  now += 15_000;
  assert.equal(await queue.flushOne(), 'unconfirmed');
  assert.equal(committed.size, 2);
  assert.equal(providerFirstAdmission, early.servedAt);

  now += 15_000;
  acceptanceVisible = true;
  queue.restart();
  assert.equal(await queue.flushOne(), 'acknowledged-admission');
  assert.equal(await queue.enqueue(early), 'acknowledged-admission');
  assert.equal(await queue.enqueue(late), 'acknowledged-admission');
  assert.equal(await queue.flushOne(), 'idle');
  assert.deepEqual(attempts, [early, late, early, early]);
  assert.ok([...committed.values()].every(value => !Object.hasOwn(value, 'deliveredAt')));
});

test('retry capacity, age, ambiguous replies and exact acknowledgement binding are bounded', async t => {
  const nowAt = Date.parse('2026-12-27T12:00:00Z');
  let now = nowAt;
  let submissions = 0;
  const observations = [];
  let readback = null;
  let useWrongCommit = true;
  const queue = openRetryFixture(t, {
    clock: () => now,
    async submit() {
      submissions++;
      return Response.json({ accepted: true }, { status: 200 });
    },
    async readCommitted() {
      if (readback === null) return null;
      return { status: 'committed-admission', receipt: useWrongCommit ? { ...readback, epoch: readback.epoch + 1 } : readback };
    },
  });
  const edge = await setup(t, undefined, {
    async recordFirstServe(event) { observations.push(event); },
  }, { publicSourceIds: [], registeredSourceIds: [] });
  const url = feedUrls.wire;
  assert.equal((await edge.sourceIngress(new Request(url), { originalUrl: url, targetsProtectedOrigin: false })).status, 200);
  await edge.drain();
  const template = observations[0];
  const { operationId, ...envelope } = template;
  assert.equal(operationId, await digest(Buffer.from(JSON.stringify(envelope))));
  const entry = async (servedAt) => {
    const event = { ...envelope, servedAt };
    return { ...event, operationId: await digest(Buffer.from(JSON.stringify(event))) };
  };
  await assert.rejects(queue.enqueue({ ...template, servedAt: now + 1 }), /identity mismatch/);
  await assert.rejects(queue.enqueue({ ...template, authorization: 'fixture-private' }), /Invalid Feed admission receipt/);

  for (let position = 0; position < 256; position++) {
    assert.equal(await queue.enqueue(await entry(nowAt - position)), 'queued-admission');
  }
  assert.equal(await queue.enqueue(await entry(nowAt - 256)), 'saturated');
  assert.equal(await queue.enqueue(template), 'queued-admission');
  assert.deepEqual(queue.readRetryStatus(), { pending: 256, exhausted: 0, acknowledged: 0, expiredUnconfirmed: 0 });
  assert.ok(statSync(queue.path).size <= 512 * 4096);

  readback = template;
  assert.equal(await queue.flushOne(), 'unconfirmed', 'Mismatched binding cannot acknowledge the receipt');
  assert.equal(submissions, 0);
  readback = null;
  // Retire the other fixtures because the work limit is per operation.
  now += 60 * 60 * 1000;
  assert.equal(await queue.flushOne(), 'idle');
  assert.equal(await queue.enqueue(template), 'expired');
  assert.deepEqual(queue.readRetryStatus(), { pending: 0, exhausted: 0, acknowledged: 0, expiredUnconfirmed: 256 });

  const pending = await entry(now);
  assert.equal(await queue.enqueue(pending), 'queued-admission');
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.equal(await queue.flushOne(), 'unconfirmed');
    now += 15_000;
  }
  readback = pending;
  useWrongCommit = false;
  queue.restart();
  assert.equal(await queue.flushOne(), 'acknowledged-admission');
  assert.equal(await queue.enqueue(pending), 'acknowledged-admission');
  assert.equal(submissions, 4, 'The final probe reads durable state without submitting again');

  readback = null;
  const exhausted = await entry(now);
  assert.equal(await queue.enqueue(exhausted), 'queued-admission');
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal(await queue.flushOne(), 'unconfirmed');
    now += 15_000;
  }
  assert.equal(await queue.enqueue(exhausted), 'exhausted-admission');
  assert.equal(await queue.flushOne(), 'idle');
  assert.equal(submissions, 8);
  assert.deepEqual(queue.readRetryStatus(), { pending: 0, exhausted: 1, acknowledged: 1, expiredUnconfirmed: 256 });
  now += 60 * 60 * 1000;
  assert.deepEqual(queue.readRetryStatus(), { pending: 0, exhausted: 0, acknowledged: 0, expiredUnconfirmed: 257 });
  queue.restart();
  assert.deepEqual(queue.readRetryStatus(), { pending: 0, exhausted: 0, acknowledged: 0, expiredUnconfirmed: 257 });
  assert.equal(await queue.enqueue(exhausted), 'expired');
});

test('a fulfilled 202 without a durable queue record cannot acknowledge the Feed callback', async t => {
  const events = [];
  const edge = await setup(t, undefined, bindFeedAdmissionQueue({
    async send(receipt) {
      events.push(receipt);
      return Response.json({ accepted: true }, { status: 202 });
    },
    async readQueued() { return null; },
  }), { publicSourceIds: [], registeredSourceIds: [] });
  const url = feedUrls.rss;
  const response = await edge.sourceIngress(new Request(url), { originalUrl: url, targetsProtectedOrigin: false });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bodies.rss);
  await edge.drain();
  assert.equal(events.length, 2);
  assert.strictEqual(events[0], events[1]);
});
