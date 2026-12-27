import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createFeedRssHandler, createFeedWireHandler } from '../edge/feed-wire.mjs';

const wireUrl = 'https://feed.bittrees.org/wire.json';
const body = readFileSync(new URL('./fixtures/feed-wire-v1.json', import.meta.url), 'utf8').trimEnd();
const artifact = Object.freeze({
  variant: 'wire', bytes: 1239,
  digest: '4aff532cf4cbd1b4318552357706c6ee1bacdd890abe557f481185450483a4e8',
  cid: 'bafybeie7aoijbmzbzcway7y3pp73ttrjtykkmau24tvb3irgxnjsgkupea',
});
const rssUrl = 'https://feed.bittrees.org/rss.xml';
const rssBody = readFileSync(new URL('./fixtures/feed-rss-v1.xml', import.meta.url), 'utf8').trimEnd();
const rssArtifact = Object.freeze({
  variant: 'rss', bytes: 1331,
  digest: '9ddd027a72b64effd8fbe323de2b7288869bfd3b104c8ee6b299fa88b68a2ddf',
  cid: 'bafybeibdu6lgbfvu4ekvqowltobdclvikmohj7u6xdytfahski635zabb4',
});
const fixtures = {
  wire: { createHandler: createFeedWireHandler, url: wireUrl, artifact, body },
  rss: { createHandler: createFeedRssHandler, url: rssUrl, artifact: rssArtifact, body: rssBody },
};
const privateScope = 'Bittrees test fixture only';
const manifestDomain = 'Bittrees News Feed manifest fixture v1\n';
const currentDomain = 'Bittrees News Feed current fixture v1\n';
const keys = generateKeyPairSync('ed25519');
const hash = input => createHash('sha256').update(input).digest('hex');
const keyId = hash(keys.publicKey.export({ type: 'spki', format: 'der' }));

function canonical(input) {
  if (Array.isArray(input)) return '[' + input.map(canonical).join(',') + ']';
  if (input && typeof input === 'object') {
    return '{' + Object.keys(input).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(input[key])).join(',') + '}';
  }
  return JSON.stringify(input);
}

function seal(domain, value) {
  return { value, keyId, signature: sign(null, Buffer.from(domain + canonical(value)), keys.privateKey).toString('base64') };
}

function open(domain, envelope) {
  assert.equal(envelope.keyId, keyId);
  assert.ok(verify(null, Buffer.from(domain + canonical(envelope.value)), keys.publicKey,
    Buffer.from(envelope.signature, 'base64')));
  assert.equal(envelope.value.issuer, privateScope);
  assert.equal(envelope.value.audience, privateScope);
  return envelope.value;
}

function fixtureFileCid(bytes) {
  const length = [];
  for (let n = bytes.length; ; n >>>= 7) {
    length.push(n & 127 | (n > 127 ? 128 : 0));
    if (n <= 127) break;
  }
  const unix = Buffer.concat([Buffer.from([8, 2, 18, ...length]), bytes, Buffer.from([24, ...length])]);
  const header = [10];
  for (let n = unix.length; ; n >>>= 7) {
    header.push(n & 127 | (n > 127 ? 128 : 0));
    if (n <= 127) break;
  }
  const digest = Buffer.from(hash(Buffer.concat([Buffer.from(header), unix])), 'hex');
  const bits = [...Buffer.from([1, 112, 18, 32]), ...digest].map(n => n.toString(2).padStart(8, '0')).join('');
  return 'b' + bits.match(/.{1,5}/g).map(word => 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(word.padEnd(5, '0'), 2)]).join('');
}

function setup(t, overrides = {}, variant = 'wire', local = null) {
  const fixture = fixtures[variant];
  let outbound = 0;
  let dials = 0;
  t.mock.method(globalThis, 'fetch', () => {
    outbound++;
    throw new Error('Public origin or external network access is forbidden in this fixture');
  });
  const realConnect = Socket.prototype.connect;
  t.mock.method(Socket.prototype, 'connect', function (...args) {
    const [target] = Array.isArray(args[0]) ? args[0] : args;
    if (local?.port > 0 && target?.host === '127.0.0.1' && Number(target.port) === local.port && !target.path) {
      return Reflect.apply(realConnect, this, args);
    }
    dials++;
    throw new Error('Public SQL or other external sockets are forbidden in this fixture');
  });
  const counts = { authority: 0, hits: 0, misses: 0, puts: 0, primary: 0, replica: 0, other: 0 };
  const state = {
    now: Date.parse('2026-12-27T12:00:00Z'), epoch: 1, status: 'published', available: ['primary', 'replica'],
    primary: async () => new Response(fixture.body), replica: async () => new Response(fixture.body),
    putFails: false, tamper: false, replay: false, last: null,
    artifact: fixture.artifact, badManifestCid: false,
  };
  const signedManifest = () => seal(manifestDomain, {
    version: 1, kind: 'news-feed-manifest-fixture', issuer: privateScope, audience: privateScope,
    incarnation: '02000000-0000-4000-8000-000000000001', releaseId: '03000000-0000-4000-8000-000000000001',
    epoch: state.epoch, policyDigest: 'a'.repeat(64), url: fixture.url, artifact: state.artifact,
  });
  const cacheEntries = new Map();
  const cache = {
    async match(key) {
      const hit = cacheEntries.get(key.url);
      if (hit) counts.hits++;
      else counts.misses++;
      return hit?.clone();
    },
    async put(key, result) {
      if (state.putFails) throw Error('Cache store unavailable');
      counts.puts++;
      cacheEntries.set(key.url, result.clone());
    },
    async delete() { throw Error('Purge unavailable'); },
  };
  const tasks = [];
  const events = [];
  const binding = {
    cache, clock: () => state.now,
    mirrors: new Map([
      ['primary', (id, signal) => { counts.primary++; return state.primary(id, signal); }],
      ['replica', (id, signal) => { counts.replica++; return state.replica(id, signal); }],
      ['other', async () => { counts.other++; return new Response(fixture.body); }],
    ]),
    async observe({ nonce, url }) {
      counts.authority++;
      if (state.status === 'offline') throw Error('Authority unavailable');
      const manifestEnvelope = signedManifest();
      const manifestFile = Buffer.from(canonical(manifestEnvelope));
      const { artifact: _artifact, ...manifestIdentity } = manifestEnvelope.value;
      const now = state.now;
      const published = state.status === 'published';
      const fresh = seal(currentDomain, {
        ...manifestIdentity, kind: 'news-feed-current-fixture', nonce, status: state.status,
        releaseId: published ? manifestIdentity.releaseId : null,
        manifestCid: published ? (state.badManifestCid ? fixture.artifact.cid : fixtureFileCid(manifestFile)) : null,
        manifestDigest: published ? hash(manifestFile) : null, matchCount: published ? 1 : 0,
        issuedAt: now, expiresAt: now + 1_000, availableMirrors: published ? state.available.slice() : [],
      });
      const envelope = state.replay ? state.last : fresh;
      state.last = envelope;
      if (state.tamper) envelope.value.epoch++;
      const current = open(currentDomain, envelope);
      assert.equal(current.kind, 'news-feed-current-fixture');
      assert.equal(current.url, url);
      if (current.status === 'withheld') return { ...current, artifact: null };

      const manifest = open(manifestDomain, manifestEnvelope);
      assert.equal(manifest.kind, 'news-feed-manifest-fixture');
      assert.equal(current.manifestCid, fixtureFileCid(manifestFile));
      assert.equal(current.manifestDigest, hash(manifestFile));
      for (const field of ['url', 'incarnation', 'releaseId', 'epoch', 'policyDigest']) {
        assert.equal(current[field], manifest[field]);
      }
      return { ...current, artifact: manifest.artifact };
    },
    recordFirstServe: async event => { events.push(event); },
    ...overrides,
  };
  const reader = fixture.createHandler(binding);
  const context = { waitUntil(task) { tasks.push(task); } };
  t.after(() => {
    assert.equal(outbound, 0);
    assert.equal(dials, 0);
  });
  return {
    state, counts, cache, cacheEntries, tasks, events, reader, context,
    restarted: () => fixture.createHandler(binding),
    request: (init, url = fixture.url) => reader(new Request(url, init), context),
    drain: () => Promise.all(tasks),
  };
}

test('cold and warm responses preserve the approved Wire bytes and avoid upstream reads on hits', async t => {
  const edge = setup(t);
  assert.equal(Buffer.byteLength(body), artifact.bytes);
  assert.equal(hash(body), artifact.digest);
  const cold = await edge.request({ headers: { 'Accept-Encoding': 'gzip, br' } });
  assert.equal(cold.status, 200);
  assert.equal(cold.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(cold.headers.get('Content-Language'), 'en');
  assert.equal(cold.headers.get('CDN-Cache-Control'), 'no-store');
  assert.match(cold.headers.get('Cache-Control'), /private, no-cache/);
  assert.equal(await cold.text(), body);
  edge.state.now++;
  const warm = await edge.request();
  assert.equal(warm.status, 200);
  assert.equal(await warm.text(), body);
  assert.deepEqual(edge.counts, { authority: 4, hits: 1, misses: 1, puts: 1, primary: 1, replica: 0, other: 0 });
  await edge.drain();
  assert.equal(edge.events.length, 2);
  assert.equal(edge.events[0].cid, artifact.cid);
  assert.equal(edge.events[0].servedAt + 1, edge.events[1].servedAt);
  for (const event of edge.events) {
    const { operationId, ...identity } = event;
    assert.equal(operationId, hash(JSON.stringify(identity)));
  }
  const { stories, next } = JSON.parse(body);
  assert.equal(next, stories[1].order);
  assert.ok(stories[0].order > stories[1].order);
  assert.equal(stories[0].thread, stories[1].thread);
});

test('matching, nonmatching and stale-generation validators, plus HEAD', async t => {
  const edge = setup(t);
  const initial = await edge.request();
  const tag = initial.headers.get('ETag');
  assert.match(tag, /^"[a-f0-9]{64}"$/);
  const conditional = validator => edge.request({ headers: { 'If-None-Match': validator } });
  const matching = await conditional('"different", W/' + tag);
  assert.equal(matching.status, 304);
  assert.equal(await matching.text(), '');
  assert.equal(matching.headers.get('ETag'), tag);
  await edge.drain();
  assert.equal(edge.events.length, 1);
  edge.state.now++;
  assert.equal((await conditional('"different"')).status, 200);
  await edge.drain();
  assert.equal(edge.events.length, 2);
  const head = await edge.request({ method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('ETag'), tag);
  edge.state.epoch++;
  const newRelease = await conditional(tag);
  assert.equal(newRelease.status, 200);
  assert.notEqual(newRelease.headers.get('ETag'), tag);
  assert.equal(await newRelease.text(), body);
  assert.equal(edge.counts.primary, 1);
  await edge.drain();
  assert.equal(edge.events.length, 3);
});

test('cold primary failure uses only an approved exact copy', async t => {
  const edge = setup(t);
  edge.state.primary = async () => new Response(null, { status: 404 });
  const result = await edge.request();
  assert.equal(result.status, 200);
  assert.equal(await result.text(), body);
  assert.equal(edge.counts.primary, 1);
  assert.equal(edge.counts.replica, 1);
  assert.equal(edge.counts.other, 0);
  await edge.drain();
});

test('missing or invalid approved mirrors fail closed with no origin fallback', async t => {
  const edge = setup(t);
  edge.state.primary = async () => new Response(body.replace('Public fixture', 'Forged sample'));
  edge.state.replica = async () => new Response(body + 'extra');
  const result = await edge.request();
  assert.equal(result.status, 503);
  assert.equal(result.headers.get('Retry-After'), '10');
  assert.match(result.headers.get('Cache-Control'), /no-store/);
  assert.equal(edge.counts.primary, 1);
  assert.equal(edge.counts.replica, 1);
  assert.equal(edge.counts.other, 0);
  await edge.drain();
  assert.equal(edge.events.length, 0);
  assert.equal(edge.cacheEntries.size, 0);
});

test('a timed-out primary leaves enough of the request budget for the replica', async t => {
  const edge = setup(t);
  const keepAlive = setTimeout(() => {}, 1_500);
  t.after(() => clearTimeout(keepAlive));
  edge.state.primary = () => new Promise(() => {});
  assert.equal((await edge.request()).status, 200);
  assert.equal(edge.counts.primary, 1);
  assert.equal(edge.counts.replica, 1);
  await edge.drain();
});

test('withdrawal and authority outage precede warm cache and old validators even when purge fails', async t => {
  const edge = setup(t);
  const old = await edge.request();
  const tag = old.headers.get('ETag');
  await assert.rejects(edge.cache.delete(), /Purge unavailable/);
  assert.equal(edge.cacheEntries.size, 1);
  edge.state.status = 'offline';
  const validator = { headers: { 'If-None-Match': tag } };
  assert.equal((await edge.request(validator)).status, 503);
  edge.state.status = 'withheld';
  const denial = await edge.request(validator);
  assert.equal(denial.status, 404);
  assert.equal(denial.headers.get('ETag'), null);
  assert.equal(await denial.text(), '');
  assert.equal(edge.counts.hits, 0);
  assert.equal(edge.counts.primary, 1);
  await edge.drain();
  assert.equal(edge.events.length, 1);
});

test('withdrawal while loading cold bytes denies the original request', async t => {
  const edge = setup(t);
  edge.state.primary = async () => {
    edge.state.status = 'withheld';
    return new Response(body);
  };
  assert.equal((await edge.request()).status, 404);
  await edge.drain();
  assert.equal(edge.events.length, 0);
  assert.equal(edge.counts.authority, 2);
  assert.equal(edge.cacheEntries.size, 1);
  assert.equal((await edge.request()).status, 404);
  assert.equal(edge.counts.hits, 0);
});

test('replayed or tampered signed authority and absent custody fail closed', async t => {
  const edge = setup(t);
  const initial = await edge.request();
  const init = { headers: { 'If-None-Match': initial.headers.get('ETag') } };
  edge.state.replay = true;
  assert.equal((await edge.request(init)).status, 503);
  edge.state.replay = false;
  edge.state.tamper = true;
  assert.equal((await edge.request(init)).status, 503);
  edge.state.tamper = false;
  edge.state.badManifestCid = true;
  assert.equal((await edge.request(init)).status, 503);
  edge.state.badManifestCid = false;
  edge.state.available = [];
  assert.equal((await edge.request(init)).status, 503);
  assert.equal(edge.counts.hits, 0);
  await edge.drain();
  assert.equal(edge.events.length, 1);
});

test('concurrent cold requests coalesce bytes without dropping eligible callers', async t => {
  const edge = setup(t);
  const requests = Array.from({ length: 12 }, () => edge.request());
  const results = await Promise.all(requests);
  assert.ok(results.every(response => response.status === 200));
  assert.ok((await Promise.all(results.map(response => response.text()))).every(text => text === body));
  assert.equal(edge.counts.primary, 1);
  assert.equal(edge.counts.puts, 1);
  assert.equal(edge.counts.authority, 24);
  await edge.drain();
  assert.equal(new Set(edge.events.map(event => event.operationId)).size, 1);
});

test('an aborted caller cannot cancel another caller’s shared mirror read', async t => {
  const edge = setup(t);
  const controller = new AbortController();
  let startMirror;
  let finishMirror;
  const started = new Promise(resolve => { startMirror = resolve; });
  const finish = new Promise(resolve => { finishMirror = resolve; });
  edge.state.primary = async () => {
    startMirror();
    await finish;
    return new Response(body);
  };
  const aborted = edge.request({ signal: controller.signal });
  await started;
  const valid = edge.request();
  controller.abort();
  assert.equal((await aborted).status, 503);
  finishMirror();
  assert.equal((await valid).status, 200);
  assert.equal(edge.counts.primary, 1);
  await edge.drain();
});

test('cache failure never sends a request to Vercel or interferes with valid bytes', async t => {
  const edge = setup(t);
  edge.state.putFails = true;
  assert.equal((await edge.request()).status, 200);
  assert.equal(edge.cacheEntries.size, 0);
  assert.equal(edge.counts.primary, 1);
  await edge.drain();
});

test('corrupt cached bytes are replaced only from a currently approved copy', async t => {
  const edge = setup(t);
  assert.equal((await edge.request()).status, 200);
  const [key] = edge.cacheEntries.keys();
  edge.cacheEntries.set(key, new Response(body.replace('Public fixture', 'Forged sample')));
  edge.state.available = ['replica'];
  const result = await edge.request();
  assert.equal(result.status, 200);
  assert.equal(await result.text(), body);
  assert.equal(edge.counts.primary, 1);
  assert.equal(edge.counts.replica, 1);
  assert.equal(edge.counts.other, 0);
  await edge.drain();
});

test('pending first-serve work is bounded and saturation leaves Wire available', async t => {
  const admitted = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const edge = setup(t, {
    recordFirstServe: async event => {
      admitted.push(event.operationId);
      await held;
    },
  });
  for (let index = 0; index < 36; index++) {
    edge.state.now++;
    assert.equal((await edge.request()).status, 200);
  }
  release();
  await edge.drain();
  assert.equal(admitted.length, 32);
  assert.equal(new Set(admitted).size, 32);
  edge.state.now++;
  assert.equal((await edge.request()).status, 200);
  await edge.drain();
  assert.equal(admitted.length, 33);
});

test('scope excludes News RSS, Feed RSS, filtered Wire, history, semantic and private requests', async t => {
  const edge = setup(t);
  for (const path of ['https://news.bittrees.org/rss.xml', 'https://feed.bittrees.org/rss.xml',
    wireUrl + '?source=example', 'https://feed.bittrees.org/history.json?before=example',
    'https://feed.bittrees.org/semantic.json?window=72h', 'https://feed.bittrees.org/observed-72h-wire.json',
    'https://news.bittrees.org/watch-wire/wire.json', 'https://feed.bittrees.org/__feed-byte-cache/test']) {
    assert.equal(await edge.request(undefined, path), null);
  }
  assert.equal((await edge.request({ headers: { Cookie: 'private=1' } })).status, 404);
  assert.equal((await edge.request({ headers: { Authorization: 'Bearer fixture-private' } })).status, 404);
  assert.equal((await edge.request({ method: 'POST' })).status, 405);
  assert.equal(edge.counts.authority, 0);
  assert.equal(edge.tasks.length, 0);
});

test('Feed RSS serves the existing renderer bytes, links, language, GUIDs and ordering', async t => {
  const edge = setup(t, {}, 'rss');
  const first = await edge.request({ headers: { 'Accept-Encoding': 'gzip, br' } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Content-Type'), 'application/rss+xml; charset=utf-8');
  assert.equal(first.headers.get('Content-Language'), 'en');
  assert.equal(Buffer.byteLength(rssBody), rssArtifact.bytes);
  assert.equal(hash(rssBody), rssArtifact.digest);
  const xml = await first.text();
  assert.equal(xml, rssBody);
  assert.match(xml, /<atom:link href="https:\/\/feed\.bittrees\.org\/rss\.xml" rel="self"/);
  assert.match(xml, /<language>en<\/language>/);
  const { stories } = JSON.parse(body);
  const items = [...xml.matchAll(/<item>(.*?)<\/item>/g)].map(match => match[1]);
  assert.equal(items.length, stories.length);
  for (const [index, story] of stories.entries()) {
    assert.ok(items[index].includes(`<guid isPermaLink="false">tbn:${story.id}</guid>`));
    assert.ok(items[index].includes(`<link>${story.url}</link>`));
    assert.ok(items[index].includes(`<pubDate>${new Date(story.published).toUTCString()}</pubDate>`));
  }
  const tag = first.headers.get('ETag');
  const warm = await edge.request({ headers: { 'If-None-Match': 'W/' + tag } });
  assert.equal(warm.status, 304);
  assert.equal(await warm.text(), '');
  const different = await edge.request({ headers: { 'If-None-Match': '"different-wire-tag"' } });
  assert.equal(different.status, 200);
  assert.equal(await different.text(), rssBody);
  assert.equal(edge.counts.primary, 1);
  assert.equal(edge.counts.hits, 2);
  await edge.drain();
  assert.ok(edge.events.length > 0);
  assert.ok(edge.events.every(event => event.variant === 'rss' && event.cid === rssArtifact.cid));
});

test('Feed RSS retains independent failover, withdrawal and route fences', async t => {
  const edge = setup(t, {}, 'rss');
  for (const url of [wireUrl, 'https://news.bittrees.org/rss.xml', rssUrl + '?source=example',
    'https://feed.bittrees.org/history.json?before=example', 'https://feed.bittrees.org/semantic.json?window=72h']) {
    assert.equal(await edge.request(undefined, url), null);
  }
  edge.state.artifact = artifact;
  assert.equal((await edge.request()).status, 503);
  assert.equal(edge.counts.misses, 0);
  edge.state.artifact = rssArtifact;
  edge.state.primary = async () => new Response(null, { status: 503 });
  const live = await edge.request();
  assert.equal(live.status, 200);
  assert.equal(await live.text(), rssBody);
  assert.equal(edge.counts.primary, 1);
  assert.equal(edge.counts.replica, 1);
  const sentinel = { headers: { 'If-None-Match': live.headers.get('ETag') } };
  await assert.rejects(edge.cache.delete(), /Purge unavailable/);
  edge.state.status = 'offline';
  assert.equal((await edge.request(sentinel)).status, 503);
  edge.state.status = 'withheld';
  assert.equal((await edge.request(sentinel)).status, 404);
  assert.equal(edge.counts.hits, 0);
  assert.equal(edge.counts.other, 0);
  await edge.drain();
  assert.equal(edge.events.length, 1);
});

test('a different approval at the same timestamp cannot release bytes read under the old decision', async t => {
  const edge = setup(t);
  edge.state.primary = async () => {
    edge.state.epoch++;
    return new Response(body);
  };
  const result = await edge.request({ headers: { 'If-None-Match': '*' } });
  assert.equal(result.status, 503);
  assert.equal(await result.text(), '');
  assert.equal(edge.counts.authority, 2);
  await edge.drain();
  assert.equal(edge.events.length, 0);
});

test('loopback HTTP exercises the real Feed Fetch handlers at the public Wire and RSS paths', {
  skip: process.env.FEED_EDGE_OFFLINE === '1',
}, async t => {
  for (const [variant, fixture] of Object.entries(fixtures)) {
    await t.test(variant, async subtest => {
      const local = { port: 0 };
      const edge = setup(subtest, {}, variant, local);
      const url = new URL(fixture.url);
      let handler = edge.reader;
      const server = createServer(async (req, res) => {
        try {
          const target = new URL(req.url, 'https://' + req.headers.host);
          const result = await handler(new Request(target, { method: req.method, headers: req.headers }), edge.context);
          if (!result) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(result.status, Object.fromEntries(result.headers));
          res.end(Buffer.from(await result.arrayBuffer()));
        } catch { res.writeHead(500).end(); }
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      local.port = server.address().port;
      subtest.after(() => new Promise(resolve => server.close(resolve)));
      const get = ({ etag, host = url.host, path = url.pathname } = {}) => new Promise((resolve, reject) => {
        const headers = { Host: host, ...(etag ? { 'If-None-Match': etag } : {}) };
        const request = httpRequest({ host: '127.0.0.1', port: local.port, path, headers, agent: false }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.once('error', reject);
          response.once('end', () => resolve({ status: response.statusCode, headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8') }));
        });
        request.once('error', reject);
        request.setTimeout(4_000, () => request.destroy(new Error('Loopback request timed out')));
        request.end();
      });

      const cold = await get();
      assert.equal(cold.status, 200);
      assert.equal(cold.body, fixture.body);
      const etag = cold.headers.etag;
      const warm = await get({ etag });
      assert.equal(warm.status, 304);
      assert.equal(warm.body, '');
      assert.equal(edge.counts.primary, 1);
      assert.equal(edge.counts.hits, 1);
      assert.equal((await get({ host: 'news.bittrees.org' })).status, 404);
      assert.equal((await get({ path: url.pathname + '?source=example' })).status, 404);

      await assert.rejects(edge.cache.delete(), /Purge unavailable/);
      edge.state.status = 'offline';
      assert.equal((await get({ etag })).status, 503);
      edge.state.status = 'withheld';
      handler = edge.restarted();
      const withdrawn = await get({ etag });
      assert.equal(withdrawn.status, 404);
      assert.equal(withdrawn.body, '');
      assert.equal(withdrawn.headers.etag, undefined);
      assert.equal(edge.counts.hits, 1);
      assert.equal(edge.cacheEntries.size, 1);
      await edge.drain();
      assert.equal(edge.events.length, 1);
    });
  }
});
