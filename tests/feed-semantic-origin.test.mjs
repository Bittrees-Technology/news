import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { createFeedSemanticOriginGate, feedSemanticOriginParams } from '../lib/feed-semantic-origin.mjs';
import { denyFeedRequest } from '../edge/feed-wire.mjs';
import { parseBriefingCursor } from '../lib/briefing-cursor.ts';
import { semanticArchiveUrl } from '../lib/news-semantic-archive-scope.mjs';

const external = 'https://feed.bittrees.org/semantic.json';
const target = 'https://origin.fixture.invalid/watch-wire/semantic.json';
const originRequest = target + '?view=map&source=rewritten-only&window=all';
const now = Date.parse('2026-12-27T23:00:00Z');
const legitimate = external + '?view=map&source=port-test&source=&window=72h&window=all';
const routeSource = readFileSync(new URL('../app/watch-wire/[[...asset]]/route.ts', import.meta.url), 'utf8');
const fixtureHeaders = { 'X-Original-URL': legitimate, 'X-Forwarded-Host': 'feed.bittrees.org',
  'X-Forwarded-Proto': 'https', Forwarded: 'proto=https;host=feed.bittrees.org',
  'If-None-Match': '"old-archive-etag"' };

function setup(feedSemanticOriginParams, overrides = {}) {
  const calls = [];
  const callbacks = [];
  const inputs = {
    createHash,
    after: callback => callbacks.push(callback),
    unstable_cache: handler => handler,
    recordBriefingAppearances: async () => { calls.push(['appearance']); },
    allSources: [{ id: 'port-test', name: 'Port' }],
    parseBriefingCursor: () => assert.fail('Unexpected archive cursor'),
    watchPage: () => assert.fail('Unexpected history request'),
    watchSnapshot: () => assert.fail('Unexpected Wire or RSS request'),
    semanticCoverage: async (source, window) => {
      calls.push(['coverage', source, window]);
      return { briefings: 0, words: 0, counted_at: new Date(now).toISOString(), focus: null };
    },
    semanticMap: async (...args) => { calls.push(['map', ...args]); return { ready: false, terms: [] }; },
    watchRss: () => assert.fail('Unexpected RSS'),
    servedFeedProbe: { read() { assert.fail('Unexpected probe'); }, remember() { assert.fail('Unexpected probe'); } },
    feedSemanticOriginParams,
    denyFeedRequest,
    ...overrides,
  };
  const names = [...routeSource.matchAll(/^import \{([\w,]+)\} from '[^']+';$/gm)]
    .flatMap(match => match[1].split(','));
  assert.deepEqual(names.sort(), Object.keys(inputs).sort());
  const javascript = stripTypeScriptTypes(routeSource.replace(/^import .*;$/gm, '').replace(/^export /gm, ''));
  const get = new Function('inputs', 'const {' + names.join(',') + '} = inputs;\n' + javascript + '\nreturn GET;')(inputs);
  return {
    calls, callbacks,
    get(request, asset = 'semantic.json') { return get(request, {params: Promise.resolve({ asset: [asset] })}); },
    async drain() {
      const queued = callbacks.splice(0);
      await Promise.all(queued.map(callback => callback()));
      assert.equal(queued.length, 0);
    },
  };
}

function fixture(overrides) {
  const proofs = new WeakMap();
  const clock = { value: now };
  const route = setup(createFeedSemanticOriginGate({
    enabled: true, target, verify: async request => proofs.get(request) ?? null, clock: () => clock.value,
  }), overrides);
  function issue(request, overrides = {}) {
    proofs.set(request, { originalUrl: legitimate, targetUrl: request.url, method: request.method,
      expiresAt: now + 500, ...overrides });
    return request;
  }
  return { route, issue, clock };
}

async function denied(response) {
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('Vercel-CDN-Cache-Control'), 'no-store');
  assert.equal(response.headers.get('etag'), null);
  assert.equal(await response.text(), '');
}

test('the production default preserves semantic GET and unrelated actual handler branches', async () => {
  const route = setup(feedSemanticOriginParams);
  const externalMap = await route.get(new Request(semanticArchiveUrl, { headers: fixtureHeaders }));
  assert.equal(externalMap.status, 200);
  assert.deepEqual(await externalMap.json(), { window: 'all',
    coverage: { briefings: 0, words: 0, counted_at: new Date(now).toISOString() },
    focus: null, connections: [], pairConnections: [], ready: false });
  assert.equal((await route.get(new Request('https://feed.bittrees.org/sources.json'), 'sources.json')).status, 200);
  assert.equal((await route.get(new Request('https://feed.bittrees.org/robots.txt'), 'robots.txt')).status, 200);
  assert.deepEqual(route.calls, [['coverage', null, 'all']]);
  await route.drain();
});

test('missing binding, direct origin, spoofed headers, wrong target and method fail before data access', async () => {
  const { route, issue } = fixture();
  await denied(await setup(createFeedSemanticOriginGate({ enabled: true, target })).get(new Request(originRequest)));
  await denied(await route.get(new Request(originRequest, { headers: fixtureHeaders })));
  await denied(await route.get(new Request(originRequest, { headers: { ...fixtureHeaders, Host: 'feed.bittrees.org' } })));
  for (const badTarget of [
    'https://news.bittrees.org/watch-wire/semantic.json?view=map',
    'https://preview.fixture.invalid/watch-wire/semantic.json?view=map',
    'https://origin.fixture.invalid/semantic.json?view=map',
    target.replace('https:', 'http:'),
  ]) {
    await denied(await route.get(issue(new Request(badTarget))));
  }
  await denied(await route.get(issue(new Request(originRequest), { targetUrl: target + '?view=map' })));
  await denied(await route.get(issue(new Request(originRequest), { method: 'HEAD' })));
  await denied(await route.get(issue(new Request(originRequest, { method: 'POST' }))));
  await denied(await route.get(issue(new Request(originRequest, { headers: { Host: 'feed.bittrees.org' } }))));
  assert.deepEqual(route.calls, []);
  await route.drain();
});

test('publication-class URLs, normalized spellings, expired or failing proof never reach the actual legacy scorer', async () => {
  const { route, issue, clock } = fixture();
  const originalUrls = [
    semanticArchiveUrl, external + '?view=map', external + '?window=all&view=map',
    external + '?%76iew=m%61p&window=a%6Cl', external + '?view=map&view=vocabulary&window=all&window=72h',
    legitimate.replace('/semantic.json', '/x/%2e%2e/semantic.json'),
    legitimate.replace('feed.bittrees.org/', 'feed.bittrees.org:443/'),
    legitimate.replace('feed.bittrees.org/', 'FEED.BITTREES.ORG/'),
    legitimate.replace('/semantic.json', '/watch-wire/semantic.json'),
  ];
  for (const originalUrl of originalUrls) {
    await denied(await route.get(issue(new Request(originRequest, { headers: fixtureHeaders }), { originalUrl })));
  }
  for (const expiresAt of [now - 1, now, Infinity, 'tomorrow', null]) {
    await denied(await route.get(issue(new Request(originRequest), { expiresAt })));
  }
  const stale = issue(new Request(originRequest));
  clock.value = now + 500;
  await denied(await route.get(stale));
  const throwing = setup(createFeedSemanticOriginGate({
    enabled: true, target, verify: async () => { throw Error('Verifier unavailable'); },
  }));
  await denied(await throwing.get(new Request(originRequest)));
  assert.deepEqual(route.calls, []);
  assert.deepEqual(throwing.calls, []);
  await route.drain();
  await throwing.drain();
});

test('admitted legacy uses only the proven original query and retains first-value semantics', async () => {
  const { route, issue } = fixture();
  const accepted = await route.get(issue(new Request(originRequest, { headers: fixtureHeaders })));
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).window, '72h');
  assert.deepEqual(route.calls, [['coverage', 'port-test', '72h']]);
  assert.equal((await route.get(issue(new Request(originRequest), {
    originalUrl: external + '?view=map&window=all&source=&source=port-test',
  }))).status, 404);
  assert.equal((await route.get(issue(new Request(originRequest), {
    originalUrl: external + '?view=map&window=invalid&window=72h',
  }))).status, 400);
  const head = await route.get(issue(new Request(originRequest, { method: 'HEAD' })));
  assert.equal(head.status, 200);
  assert.deepEqual(route.calls, [['coverage', 'port-test', '72h'], ['coverage', 'port-test', '72h']]);
  await route.drain();
});

test('actual History preserves microseconds, filtered order and immutable page bytes', async () => {
  const first = '2026-12-27T18:00:00.123900Z~' + 'f'.repeat(64);
  const a = '2026-12-27T18:00:00.123800Z~' + 'e'.repeat(64);
  const b = '2026-12-27T18:00:00.123700Z~' + 'd'.repeat(64);
  const older = '2026-12-26T18:00:00.000100Z~' + 'c'.repeat(64);
  const story = (order, title) => {
    const {id, time} = parseBriefingCursor(order);
    return {id, order, title, summary:'Approved fixture text', source:'Port', published:new Date(time).toISOString(),
      url:'https://news.bittrees.org/story/'+id, original:'https://source.invalid/'+id, terms:['Port'], thread:id};
  };
  const page = {stories:[story(a,'Port arrivals'),story(b,'Port departures')],next:b};
  const terminal = {stories:[story(older,'Older port briefing')],next:null};
  const pages = new Map([[first,page],[b,terminal]]);
  const reads = [];
  let unavailable = false;
  const route = setup(feedSemanticOriginParams, {
    parseBriefingCursor,
    async watchPage(before, source) {
      reads.push([before, source]);
      if (unavailable) throw Error('Fixture history authority unavailable');
      const value = pages.get(before);
      assert(value);
      return {...value, appearances:[{id:value.stories[0].id}]};
    },
  });
  const href = cursor => 'https://feed.bittrees.org/history.json?' + new URLSearchParams({before:cursor,source:'port-test'});
  const request = (cursor, headers) => route.get(new Request(href(cursor), {headers}), 'history.json');

  const response = await request(first);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), JSON.stringify(page));
  assert.equal(parseBriefingCursor(page.next).time, '2026-12-27T18:00:00.123700Z');
  const etag = response.headers.get('etag');
  assert.equal(etag, '"' + createHash('sha256').update(JSON.stringify(page)).digest('hex') + '"');
  const unchanged = await request(first, {'If-None-Match':'W/'+etag});
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.deepEqual(reads, [[first,'port-test'],[first,'port-test']]);
  assert.deepEqual(await (await request(page.next)).json(), terminal);
  assert.equal((await request(first.replace('123900Z','123Z'))).status, 400);
  assert.equal(reads.length, 3);

  unavailable = true;
  const failed = await request(first, {'If-None-Match':etag});
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.equal(failed.headers.get('etag'), null);
  assert.deepEqual(reads[3], [first,'port-test']);
  assert.deepEqual(route.calls, []);
  await route.drain();
});

test('authenticated filtered map preserves its approved graph and first-value filters', async () => {
  const focus = {key:'port',label:'Port',reports:4,publishers:2};
  const connections = [{key:'dock',label:'Dock',reports:3},{key:'freight',label:'Freight',reports:2}];
  const pairConnections = [{left:'dock',right:'freight',reports:2,origins:2}];
  const coverage = {briefings:4,words:3,counted_at:new Date(now).toISOString()};
  const expected = {window:'72h',coverage,focus,connections,pairConnections,ready:true};
  const reads = [];
  const {route,issue} = fixture({
    async semanticCoverage(source, window) {
      reads.push(['coverage',source,window]);
      return {...coverage,focus:'port'};
    },
    async semanticMap(...args) {
      reads.push(['map',...args]);
      return {terms:[focus],connections,pairConnections,ready:true};
    },
  });
  const response = await route.get(issue(new Request(originRequest, {headers:fixtureHeaders})));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), JSON.stringify(expected));
  assert.deepEqual(reads, [
    ['coverage','port-test','72h'],
    ['map','port-test','','port','','','',false,true,'72h'],
  ]);
  assert.equal((await route.get(issue(new Request(originRequest), {
    originalUrl: external + '?view=map&source=port-test&window=invalid&window=72h',
  }))).status, 400);
  await denied(await route.get(new Request(originRequest,{headers:fixtureHeaders})));
  assert.equal(reads.length, 2);
  assert.deepEqual(route.calls, []);
  await route.drain();
});
