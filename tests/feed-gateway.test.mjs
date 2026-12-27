import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { createFeedGateway, feedPayloadCacheName } from '../edge/feed-gateway.mjs';
import { feedFileCid, feedUrls } from '../edge/feed-wire.mjs';

const keys = generateKeyPairSync('ed25519');
const otherKeys = generateKeyPairSync('ed25519');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const keyId = hash(keys.publicKey.export({ type: 'spki', format: 'der' }));
const issuer = 'https://news.bittrees.org';
const audience = 'news-feed-edge-test-only';
const currentDomain = 'News Feed gateway current fixture v1\n';
const manifestDomain = 'News Feed gateway manifest fixture v1\n';
const newsRss = 'https://news.bittrees.org/rss.xml';
const newsSitemap = 'https://news.bittrees.org/sitemap.xml';
const feedSitemap = 'https://feed.bittrees.org/sitemap.xml';

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function seal(domain, value, key = keys.privateKey) {
  return Buffer.from(canonical({ value, keyId,
    signature: sign(null, Buffer.from(domain + canonical(value)), key).toString('base64') }));
}

function authenticate(domain, envelope) {
  const { value, signature, keyId: presentedKey } = JSON.parse(envelope);
  assert.equal(presentedKey, keyId);
  assert.ok(verify(null, Buffer.from(domain + canonical(value)), keys.publicKey, Buffer.from(signature, 'base64')));
  assert.equal(value.issuer, issuer);
  assert.equal(value.audience, audience);
  return value;
}

const bodies = {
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
    throw Error('External sockets are forbidden');
  });
  t.after(() => {
    assert.equal(fetches, 0);
    assert.equal(dials, 0);
  });
}

function setup(t, local) {
  networkGuard(t, local);
  const trace = [];
  const objects = new Map();
  const cached = new Map();
  const tasks = [];
  const receipts = [];
  const state = {
    now: Date.parse('2026-12-27T12:00:00Z'), epoch: 1, status: 'published', available: ['primary', 'replica'],
    decisionChange: {}, manifestChange: {}, signer: keys.privateKey, manifestSigner: keys.privateKey,
    lastDecision: null, replay: false, tamperManifest: false, primaryDown: false, duringMirror: null,
  };
  const authority = {
    async readCurrent({ url, variant, nonce, maximumBytes }) {
      trace.push('current');
      if (state.status === 'offline') throw Error('Authority unavailable');
      if (state.replay) return state.lastDecision;
      const common = { version: 1, url, variant, issuer, audience, epoch: state.epoch, policyDigest: 'a'.repeat(64),
        incarnation: '02000000-0000-4000-8000-000000000001', releaseId: '03000000-0000-4000-8000-000000000001' };
      const published = state.status === 'published';
      const manifest = seal(manifestDomain, { ...common, status: 'approved', approvedMirrors: ['primary', 'replica'],
        artifact: { variant, cid: await feedFileCid(bodies[variant]), digest: hash(bodies[variant]), bytes: bodies[variant].length },
        ...state.manifestChange }, state.manifestSigner);
      const manifestCid = published ? await feedFileCid(manifest) : null;
      if (published) objects.set(manifestCid, manifest);
      const bytes = seal(currentDomain, { ...common, nonce, status: state.status, matchCount: published ? 1 : 0,
        releaseId: published ? common.releaseId : null, manifestCid, manifestDigest: published ? hash(manifest) : null,
        issuedAt: state.now, expiresAt: state.now + 1_000, availableMirrors: published ? state.available.slice() : [],
        ...state.decisionChange }, state.signer);
      assert.ok(bytes.length <= maximumBytes);
      state.lastDecision = bytes;
      return bytes;
    },
    verifyCurrent(bytes) { return authenticate(currentDomain, bytes); },
    async readManifest({ cid, maximumBytes }) {
      trace.push('manifest');
      if (state.tamperManifest) return Buffer.from('altered private mirror bytes');
      const bytes = objects.get(cid);
      assert.ok(bytes?.length <= maximumBytes);
      return bytes;
    },
    verifyManifest(bytes) { return authenticate(manifestDomain, bytes); },
  };
  const mirror = id => async ({ variant }) => {
    trace.push('mirror:' + id);
    state.duringMirror?.();
    if (id === 'primary' && state.primaryDown) return new Response(null, { status: 503 });
    return new Response(bodies[variant]);
  };
  const deps = {
    authority,
    mirrors: new Map([['primary', mirror('primary')], ['replica', mirror('replica')], ['unapproved', mirror('unapproved')]]),
    clock: () => state.now,
    cacheStorage: { async open(name) {
      assert.equal(name, feedPayloadCacheName);
      return {
        async match(key) { trace.push('cache:match'); return cached.get(key.url)?.clone(); },
        async put(key, value) { trace.push('cache:put'); cached.set(key.url, value.clone()); },
      };
    } },
    async recordFirstServe(event) { receipts.push(event); },
  };
  const context = { waitUntil(task) { tasks.push(task); } };
  let dispatch = createFeedGateway(deps);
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
  return { state, trace, cached, receipts, entry, request,
    async purge() { throw Error('Purge unavailable'); },
    restart() { dispatch = createFeedGateway(deps); },
    drain: () => Promise.all(tasks),
  };
}

test('gateway uses signed approval before named byte cache and checks authority again for Wire and RSS', async t => {
  const edge = setup(t);
  for (const [variant, url] of Object.entries(feedUrls)) {
    edge.trace.length = 0;
    const cold = await edge.request(url);
    assert.equal(cold.status, 200);
    assert.deepEqual(Buffer.from(await cold.arrayBuffer()), bodies[variant]);
    assert.deepEqual(edge.trace, ['current', 'manifest', 'cache:match', 'mirror:primary', 'cache:put', 'current']);
    edge.trace.length = 0;
    const warm = await edge.request(url, { headers: { 'If-None-Match': cold.headers.get('ETag') } });
    assert.equal(warm.status, 304);
    assert.equal(await warm.text(), '');
    assert.deepEqual(edge.trace, ['current', 'manifest', 'cache:match', 'current']);
  }
  await edge.drain();
  assert.deepEqual(edge.receipts.map(receipt => receipt.variant).sort(), ['rss', 'wire']);
  assert.equal(edge.cached.size, 2);
  assert.ok([...edge.cached.keys()].every(url => url.startsWith('https://feed.bittrees.org/__feed-byte-cache/')));
});

test('wrong host, variant, nonce, signer, audience, expired and replayed decisions stop before byte access', async t => {
  const edge = setup(t);
  const first = await edge.request(feedUrls.rss);
  assert.equal(first.status, 200);
  const headers = { 'If-None-Match': first.headers.get('ETag') };
  for (const change of [{ url: newsRss }, { variant: 'wire' }, { nonce: 'another-challenge' },
    { expiresAt: edge.state.now }, { issuedAt: edge.state.now + 101 }, { audience: 'another-reader' }]) {
    edge.state.decisionChange = change;
    edge.trace.length = 0;
    assert.equal((await edge.request(feedUrls.rss, { headers })).status, 503);
    assert.deepEqual(edge.trace, ['current']);
  }
  edge.state.decisionChange = {};
  edge.state.signer = otherKeys.privateKey;
  edge.trace.length = 0;
  assert.equal((await edge.request(feedUrls.rss, { headers })).status, 503);
  assert.deepEqual(edge.trace, ['current']);
  edge.state.signer = keys.privateKey;
  assert.equal((await edge.request(feedUrls.rss, { headers })).status, 304);
  edge.state.replay = true;
  edge.trace.length = 0;
  assert.equal((await edge.request(feedUrls.rss, { headers })).status, 503);
  assert.deepEqual(edge.trace, ['current']);
  assert.equal((await edge.request(feedUrls.rss, { headers: { Host: 'news.bittrees.org' } })).status, 404);
  assert.deepEqual(edge.trace, ['current']);
  await edge.drain();
  assert.equal(edge.receipts.length, 1);
});

test('manifest mismatch or independently unapproved mirrors never reaches the byte cache', async t => {
  const edge = setup(t);
  for (const change of [{ url: newsRss }, { variant: 'wire' }, { epoch: 2 }, { status: 'withheld' },
    { approvedMirrors: ['primary'] }]) {
    edge.state.manifestChange = change;
    edge.trace.length = 0;
    assert.equal((await edge.request(feedUrls.rss)).status, 503);
    assert.deepEqual(edge.trace, ['current', 'manifest']);
  }
  edge.state.manifestChange = {};
  edge.state.manifestSigner = otherKeys.privateKey;
  assert.equal((await edge.request(feedUrls.rss)).status, 503);
  edge.state.manifestSigner = keys.privateKey;
  edge.state.tamperManifest = true;
  assert.equal((await edge.request(feedUrls.rss)).status, 503);
  edge.state.tamperManifest = false;
  edge.state.decisionChange = { manifestDigest: 'f'.repeat(64) };
  assert.equal((await edge.request(feedUrls.rss)).status, 503);
  edge.state.decisionChange = {};
  edge.state.available = ['unapproved'];
  assert.equal((await edge.request(feedUrls.rss)).status, 503);
  assert.ok(edge.trace.every(label => label === 'current' || label === 'manifest'));
  assert.equal(edge.cached.size, 0);
  await edge.drain();
  assert.equal(edge.receipts.length, 0);
});

test('primary outage uses only an independent approved mirror and a new withdrawn epoch wins', async t => {
  const edge = setup(t);
  edge.state.primaryDown = true;
  const fallback = await edge.request(feedUrls.rss);
  assert.equal(fallback.status, 200);
  assert.deepEqual(Buffer.from(await fallback.arrayBuffer()), bodies.rss);
  assert.deepEqual(edge.trace.filter(label => label.startsWith('mirror:')), ['mirror:primary', 'mirror:replica']);
  await assert.rejects(edge.purge(), /Purge unavailable/);
  const headers = { 'If-None-Match': fallback.headers.get('ETag') };
  edge.state.epoch++;
  edge.state.status = 'withheld';
  edge.restart();
  edge.trace.length = 0;
  const denial = await edge.request(feedUrls.rss, { headers });
  assert.equal(denial.status, 404);
  assert.equal(denial.headers.get('ETag'), null);
  assert.equal(await denial.text(), '');
  assert.deepEqual(edge.trace, ['current']);
  edge.state.status = 'offline';
  edge.trace.length = 0;
  assert.equal((await edge.request(feedUrls.rss, { headers })).status, 503);
  assert.deepEqual(edge.trace, ['current']);
  assert.equal(edge.cached.size, 1);
  await edge.drain();
  assert.equal(edge.receipts.length, 1);
});

test('withdrawal after a cold read wins even though byte-cache fill succeeds', async t => {
  const edge = setup(t);
  edge.state.duringMirror = () => { edge.state.epoch++; edge.state.status = 'withheld'; };
  assert.equal((await edge.request(feedUrls.rss)).status, 404);
  assert.deepEqual(edge.trace, ['current', 'manifest', 'cache:match', 'mirror:primary', 'cache:put', 'current']);
  assert.equal(edge.cached.size, 1);
  await edge.drain();
  assert.equal(edge.receipts.length, 0);
});

test('a path-only outer response cache is a negative control for host isolation and withdrawal', async t => {
  const edge = setup(t);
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
  edge.state.status = 'withheld';
  assert.equal((await unsafeFixture(feedUrls.rss)).status, 200);
  assert.equal((await edge.entry(new Request(feedUrls.rss))).status, 404);
  await edge.drain();
});

test('loopback gateway keeps RSS and sitemap isolated in both host directions', {
  skip: process.env.FEED_EDGE_OFFLINE === '1',
}, async t => {
  const local = { port: 0 };
  const edge = setup(t, local);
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
  assert.deepEqual(edge.trace, ['current', 'manifest', 'cache:match', 'current']);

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
  edge.state.status = 'offline';
  assert.equal((await get(feedUrls.rss, feed.tag)).status, 503);
  edge.state.epoch++;
  edge.state.status = 'withheld';
  edge.restart();
  const deny = await get(feedUrls.rss, feed.tag);
  assert.equal(deny.status, 404);
  assert.equal(deny.body, '');
  assert.equal(deny.tag, undefined);
  assert.equal((await get(newsRss, feed.tag)).status, 200);
  assert.deepEqual(edge.trace, ['current', 'current']);
  await edge.drain();
  assert.equal(edge.receipts.length, 1);
});
