import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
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
const hash = input => createHash('sha256').update(input).digest('hex');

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
      if (state.replay) return state.last;

      // Unit-test the artifact reader with a normalized decision. The gateway
      // suite exercises the real signed envelope and independent fence.
      const published = state.status === 'published';
      const decision = {
        version: 1, url, nonce, incarnation: '02000000-0000-4000-8000-000000000001',
        generation: state.epoch, epoch: state.epoch, policyDigest: 'a'.repeat(64), status: state.status,
        releaseId: published ? '03000000-0000-4000-8000-000000000001' : null,
        manifestCid: published ? (state.badManifestCid ? 'invalid' : fixture.artifact.cid) : null,
        manifestDigest: published ? hash(JSON.stringify([url, state.epoch, state.artifact])) : null,
        artifact: published ? state.artifact : null, matchCount: state.tamper ? 2 : Number(published),
        issuedAt: state.now, expiresAt: state.now + 1_000,
        availableMirrors: published ? state.available.slice() : [],
      };
      state.last = decision;
      return decision;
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

test('replayed or malformed normalized authority and absent custody fail closed', async t => {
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
  const offered = [];
  const acknowledged = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const edge = setup(t, {
    recordFirstServe: async event => {
      offered.push(event.operationId);
      await held;
      acknowledged.push(event.operationId);
    },
  });
  for (let index = 0; index < 36; index++) {
    edge.state.now++;
    assert.equal((await edge.request()).status, 200);
  }
  assert.deepEqual(acknowledged, []);
  release();
  await edge.drain();
  assert.equal(offered.length, 32);
  assert.equal(new Set(offered).size, 32);
  assert.deepEqual(acknowledged, offered);
  edge.state.now++;
  assert.equal((await edge.request()).status, 200);
  await edge.drain();
  assert.equal(acknowledged.length, 33);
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

test('Wire and RSS reject expiry at the response decision, including HEAD and 304', async t => {
  const startedAt = Date.parse('2026-12-27T12:00:00Z');
  for (const variant of ['wire', 'rss']) {
    await t.test(variant, async group => {
      for (const [label, init] of [
        ['GET', {}], ['HEAD', { method: 'HEAD' }],
        ['304', { headers: { 'If-None-Match': '*' } }],
      ]) {
        await group.test(label, async leaf => {
          let reads = 0;
          const edge = setup(leaf, {
            clock: () => (++reads < 3 ? startedAt : startedAt + 1_000),
            recordFirstServe: () => assert.fail('Expired response cannot produce a receipt'),
            shouldRetryFirstServe: () => assert.fail('No receipt was delivered'),
          }, variant);
          const response = await edge.request(init);
          assert.equal(response.status, 503);
          assert.equal(response.headers.get('etag'), null);
          assert.equal(await response.text(), '');
          assert.equal(edge.counts.authority, 2);
          assert.equal(reads, 3);
          await edge.drain();
          assert.deepEqual(edge.events, []);
        });
      }
    });
  }
});

test('a disconnect at the final response decision queues no receipt', async t => {
  const startedAt = Date.parse('2026-12-27T12:00:00Z');
  const controller = new AbortController();
  let reads = 0;
  let queued = 0;
  const edge = setup(t, {
    clock: () => {
      if (++reads === 3) controller.abort();
      return startedAt;
    },
    recordFirstServe: () => { queued++; },
  });
  const result = await edge.request({ signal: controller.signal });
  assert.equal(result.status, 503);
  assert.equal(result.headers.get('etag'), null);
  assert.equal(await result.text(), '');
  await edge.drain();
  assert.equal(edge.counts.authority, 2);
  assert.equal(queued, 0);
});

test('a selected response without waitUntil offers no receipt', async t => {
  let offered = 0;
  const edge = setup(t, { recordFirstServe: async () => { offered++; } });
  const result = await edge.reader(new Request(wireUrl));
  assert.equal(result.status, 200);
  assert.equal(result.bodyUsed, false);
  await edge.drain();
  assert.equal(offered, 0);
});

test('same release in different serve windows keeps both pending receipt identities', { timeout: 5000 }, async t => {
  const offered = [];
  const acknowledged = [];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const firstOffered = Promise.withResolvers();
  const bothOffered = Promise.withResolvers();
  const newerAcknowledged = Promise.withResolvers();
  const edge = setup(t, {
    recordFirstServe: async event => {
      const index = offered.push(event) - 1;
      assert(index < gates.length);
      if (index === 0) firstOffered.resolve();
      if (index === 1) bothOffered.resolve();
      await gates[index].promise;
      acknowledged.push(event.operationId);
      if (index === 1) newerAcknowledged.resolve();
    },
  });
  t.after(() => gates.forEach(gate => gate.resolve()));
  const firstTime = edge.state.now;
  assert.equal((await edge.request()).status, 200);
  await firstOffered.promise;
  edge.state.now++;
  const sameWindow = await Promise.all(Array.from({ length: 4 }, () => edge.request()));
  assert(sameWindow.every(response => response.status === 200));
  await bothOffered.promise;
  assert.deepEqual(acknowledged, []);
  const [earlier, newer] = offered;
  const scope = ({ operationId, servedAt, ...identity }) => identity;
  assert.deepEqual(scope(earlier), scope(newer));
  assert.deepEqual(offered.map(event => event.servedAt), [firstTime, firstTime + 1]);
  assert.notEqual(earlier.operationId, newer.operationId);
  gates[1].resolve();
  await newerAcknowledged.promise;
  gates[0].resolve();
  await edge.drain();
  assert.deepEqual(acknowledged, [newer.operationId, earlier.operationId]);
  assert.equal(offered.length, 2);
});

const receiptWorker = new URL('data:text/javascript,' + encodeURIComponent(`
  import assert from 'node:assert/strict';
  import { Socket } from 'node:net';
  import { parentPort, workerData } from 'node:worker_threads';

  const unexpected = () => {
    parentPort.postMessage({ type: 'unexpected-network-attempt' });
    throw new Error('Public SQL and external I/O are forbidden in this fixture');
  };
  globalThis.fetch = unexpected;
  Socket.prototype.connect = unexpected;
  const { createFeedWireHandler } = await import(workerData.reader);
  const { url, body, artifact, at, manifestDigest } = workerData;
  const tasks = [];
  const handle = createFeedWireHandler({
    clock: () => at,
    mirrors: new Map([['approved', async () => new Response(body)]]),
    cache: { async match() { return null; }, async put() {} },
    async observe({ nonce }) {
      return {
        version: 1, url, nonce, status: 'published', incarnation: '02000000-0000-4000-8000-000000000001',
        generation: 1, epoch: 1, policyDigest: 'a'.repeat(64), releaseId: '03000000-0000-4000-8000-000000000001',
        manifestCid: artifact.cid, manifestDigest, artifact, matchCount: 1, issuedAt: at, expiresAt: at + 1000,
        availableMirrors: ['approved'],
      };
    },
    async recordFirstServe(receipt) {
      // The parent models whether the source has committed the observation.
      // Posting an attempt is neither a commit nor client-delivery evidence.
      const acknowledgment = new Promise(resolve => parentPort.once('message', resolve));
      parentPort.postMessage({ type: 'offered', receipt });
      const reply = await acknowledgment;
      assert.deepEqual(reply, { operationId: receipt.operationId, committed: true });
    },
  });
  const response = await handle(new Request(url), { waitUntil(task) { tasks.push(task); } });
  parentPort.postMessage({ type: 'selected', status: response.status, bodyUsed: response.bodyUsed });
  await Promise.all(tasks);
  parentPort.postMessage({ type: 'drained' });
`));

function observeReceiptWorker(t, at) {
  const worker = new Worker(receiptWorker, { workerData: {
    reader: new URL('../edge/feed-wire.mjs', import.meta.url).href,
    url: wireUrl, body, artifact, at, manifestDigest: hash(body),
  } });
  t.after(() => worker.terminate());
  const selected = Promise.withResolvers();
  const offered = Promise.withResolvers();
  const drained = Promise.withResolvers();
  for (const result of [selected, offered, drained]) void result.promise.catch(() => {});
  const failed = error => {
    selected.reject(error);
    offered.reject(error);
    drained.reject(error);
  };
  worker.once('error', failed);
  worker.once('exit', code => failed(new Error('Receipt fixture worker exited with code ' + code)));
  const signals = { selected, offered, drained };
  worker.on('message', message => {
    const signal = signals[message.type];
    if (signal) signal.resolve(message);
    else failed(new Error('Unexpected receipt fixture worker event: ' + message.type));
  });
  return { worker, selected: selected.promise, offered: offered.promise, drained: drained.promise };
}

test('termination before journal commit leaves timing unknown across a new worker', { timeout: 8000 }, async t => {
  const at = Date.parse('2026-12-27T12:00:00Z');
  const persisted = new Map();
  const first = observeReceiptWorker(t, at);
  assert.deepEqual(await first.selected, { type: 'selected', status: 200, bodyUsed: false });
  const { receipt: lost } = await first.offered;
  assert.equal(lost.servedAt, at);
  await first.worker.terminate();
  assert.equal(persisted.size, 0);

  const restarted = observeReceiptWorker(t, at + 1);
  assert.deepEqual(await restarted.selected, { type: 'selected', status: 200, bodyUsed: false });
  const { receipt: next } = await restarted.offered;
  assert.equal(next.releaseId, lost.releaseId);
  assert.equal(next.servedAt, at + 1);
  assert.notEqual(next.operationId, lost.operationId);
  const { operationId, ...envelope } = next;
  assert.equal(operationId, hash(JSON.stringify(envelope)));
  persisted.set(operationId, next);
  restarted.worker.postMessage({ operationId, committed: true });
  assert.deepEqual(await restarted.drained, { type: 'drained' });
  assert.deepEqual([...persisted.keys()], [operationId]);
  assert.equal(persisted.has(lost.operationId), false);
});
