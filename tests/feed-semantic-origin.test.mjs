import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { createFeedGateway, createFeedIngressGateway } from '../edge/feed-gateway.mjs';
import { createPublicationObserver, describeFile, publicationRoute } from '../lib/news-publication-authority.mjs';
import { createFeedArtifactOriginGate, createFeedHistoryOriginGate, createFeedSemanticOriginGate, feedArtifactOriginParams, feedHistoryOriginParams, feedSemanticOriginParams } from '../lib/feed-semantic-origin.mjs';
import { denyFeedRequest, feedNoStoreHeaders } from '../edge/feed-wire.mjs';
import { parseBriefingCursor } from '../lib/briefing-cursor.ts';
import { semanticArchiveUrl, semanticRecentUrl } from '../lib/news-semantic-archive-scope.mjs';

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
    feedArtifactOriginParams,
    feedHistoryOriginParams,
    denyFeedRequest,
    feedNoStoreHeaders,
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
    async drain(expected = 0) {
      const queued = callbacks.splice(0);
      await Promise.all(queued.map(callback => callback()));
      assert.equal(queued.length, expected);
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

test('the actual legacy map resumes only verified pair cursor reads and bounds pending provenance', async t => {
  const id = 'a'.repeat(64);
  const cursor = '2026-12-27T11:00:00.123456Z~' + id;
  const older = { id, url: 'https://news.bittrees.org/story/' + id };
  const expected = { terms: [{key:'docks', label:'Docks' }], evidence: [older], nextEvidence: cursor };
  const calls = [];
  const { route, issue } = fixture({
    parseBriefingCursor,
    semanticMap: async (...args) => { calls.push(args); return expected; },
  });
  const retained = external + '?term=docks&related=freight&source=port-test&source=&window=72h&window=all&before='
    + encodeURIComponent(cursor) + '&before=bad';
  const request = new Request(originRequest);
  const response = await route.get(issue(request, { originalUrl: retained }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), JSON.stringify(expected));
  assert.deepEqual(calls, [['port-test','','docks','freight','',cursor,true,false,'72h']]);
  assert.equal((await route.get(issue(new Request(originRequest), { originalUrl:
    retained.replace('123456Z','123Z'),
  }))).status, 400);
  const unsafe = issue(new Request(originRequest, { headers:{ Range:'bytes=0-8' } }), { originalUrl:retained });
  await denied(await route.get(unsafe));
  assert.equal(calls.length, 1);
  await route.drain();

  let verifiedSignal;
  const delayed = setup(createFeedSemanticOriginGate({ enabled: true, target, verify: async (_, signal) => {
    verifiedSignal = signal;
    return new Promise(() => {});
  } }));
  // AbortSignal.timeout does not keep the host event loop alive on its own.
  const keepAlive = setTimeout(() => {}, 1_000);
  t.after(() => clearTimeout(keepAlive));
  await denied(await delayed.get(new Request(originRequest)));
  assert.equal(verifiedSignal?.aborted, true);
  assert.deepEqual(delayed.calls, []);
  await delayed.drain();
});

test('armed semantic origin keeps enrolled and withdrawn recent aliases outside legacy', async () => {
  const proofs = new WeakMap();
  let enrollment = 'enrolled';
  let reads = 0;
  let offline = false;
  const readRecentOverview = async signal => {
    reads++;
    signal.throwIfAborted();
    if (offline) throw Error('Enrollment lookup failed');
    return enrollment;
  };
  assert.throws(() => createFeedSemanticOriginGate({readRecentOverview}));
  const route=setup(createFeedSemanticOriginGate({
    enabled:true,target,verify:async request=>proofs.get(request)??null,clock:()=>now,readRecentOverview,
  }), {parseBriefingCursor});
  const issue = (original, withProof=true) => {
    const request=new Request(originRequest,{headers:fixtureHeaders});
    if (withProof) proofs.set(request,{originalUrl:original,targetUrl:request.url,method:request.method,expiresAt:now+50});
    return route.get(request);
  };
  const recentAlias=external+'?window=72h&window=all&%76iew=%6Dap&view=vocabulary';
  await denied(await issue(semanticRecentUrl,false));
  assert.equal(reads,0);
  await denied(await issue(recentAlias));
  enrollment='withheld';
  await denied(await issue(semanticRecentUrl));
  enrollment='unmanaged';
  const restored=await issue(recentAlias);
  assert.equal(restored.status,503);
  assert.equal(restored.headers.get('etag'),null);
  assert.equal(restored.headers.get('cloudflare-cdn-cache-control'),'no-store');
  assert.equal(await restored.text(),'');
  enrollment='enrolled';
  offline=true;
  assert.equal((await issue(recentAlias)).status,503);
  assert.equal(reads,4);
  assert.deepEqual(route.calls,[]);
  await denied(await issue(external+'?view=map&window=all&window=72h'));
  const filtered=await issue(external+'?view=map&window=72h&source=port-test&source=');
  assert.equal(filtered.status,200);
  assert.equal((await filtered.json()).window,'72h');
  const cursor='2026-12-27T11:00:00.123456Z~'+'a'.repeat(64);
  const evidence=await issue(external+'?term=docks&related=freight&window=72h&before='+encodeURIComponent(cursor));
  assert.equal(evidence.status,200);
  assert.deepEqual(route.calls,[['coverage','port-test','72h'],
    ['map',null,'','docks','freight','',cursor,true,false,'72h']]);
  assert.equal(reads,4,'The recent enrollment lookup is limited to the exact unfiltered overview class');
  await route.drain();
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

function loadHistoryFixtureModule(path, bindings, names) {
  const code = stripTypeScriptTypes(readSourceFixture(path)
    .replace(/^import .*;$/gm, '').replace(/^export /gm, ''));
  return new Function(...Object.keys(bindings), code + '\nreturn {' + names.join(',') + '};')(...Object.values(bindings));
}

test('actual History retains tuple paging, approved page bytes, and arbitrary valid bookmarks', async t => {
  const catalog = JSON.parse(readSourceFixture('lib/catalog.json'));
  for (const id of ['nasa', 'esa']) assert.ok(catalog.some(source => source.id === id && !source.retired), id);
  const boundary = '2026-12-27T18:00:00.123900Z~' + 'f'.repeat(64);
  const row = (n, time, source = 'nasa') => ({
    id: n.toString(16).padStart(64, '0'), source_id: source, publication_ready: true,
    title: 'Synthetic story ' + n, document: { briefing: { overview: 'Fixture summary' } },
    owner_id: null, published_at: '2026-12-23T00:00:00.000Z', briefing_published_at: time,
    url: 'https://source.invalid/' + n, publication: source.toUpperCase(),
  });
  const held = { ...row(251, '2026-12-27T18:00:00.123800Z'), quality_issue: 'fixture hold' };
  const sibling = row(250, '2026-12-27T18:00:00.123800Z', 'esa');
  const current = Array.from({ length: 100 }, (_, i) =>
    row(100 - i, '2026-12-27T18:00:00.' + (i < 50 ? '123800' : '123700') + 'Z'));
  let rows = [held, sibling, ...current];
  const stamp = item => item.briefing_published_at + '~' + item.id;
  const reads = [];
  let unavailable = false;
  const watchDesk = loadHistoryFixtureModule('lib/watch-desk.ts', {
    briefingPath: item => '/story/' + item.id, sourceLicense: () => undefined,
    siteUrl: 'https://news.bittrees.org', semanticTerms: () => ({}), articleTags: () => ['Science'],
    semanticGroup: () => 'Words and phrases', termKey: value => value.toLowerCase(),
  }, ['eligibleForWatch', 'watchStories']);
  const { briefingBatch } = loadHistoryFixtureModule('lib/briefing-feed.ts', {
    firstDraftSql: () => 'true', noBriefingReviewRequiredSql: () => 'true', englishSourceIds: ['nasa','esa'],
    boundedPublicCache: () => undefined, parseBriefingCursor, briefingCursor: stamp,
    eligibleForWatch: watchDesk.eligibleForWatch, publishedBriefingEntries: async entries => entries,
    async publicReaderSnapshot(read) {
      if (unavailable) throw Error('Fixture history snapshot unavailable');
      let window = [];
      return read({ async query(sql, values) {
        if (sql.startsWith('DECLARE ')) {
          assert.match(sql, /\(publication_time,id\)<\(\$2,\$3::text\)/);
          assert.match(sql, /ORDER BY publication_time DESC,id DESC LIMIT \$5/);
          const [, time, id, , limit, source] = values;
          assert.equal(/AND source_id=\$6/.test(sql), source !== undefined);
          reads.push([time + '~' + id, source]);
          window = rows.filter(item => stamp(item) < time + '~' + id && (!source || item.source_id === source))
            .slice(0, limit);
          return { rows: [] };
        }
        const fetch = /^FETCH FORWARD (\d+) FROM reader_window$/.exec(sql);
        assert.ok(fetch, sql);
        return { rows: window.splice(0, Number(fetch[1])) };
      } });
    },
  }, ['briefingBatch']);
  const { watchPage } = loadHistoryFixtureModule('lib/watch-snapshot.ts', {
    unstable_cache: handler => handler, briefingBatch, watchStories: watchDesk.watchStories,
    reviewedCoverage: async entries => entries,
    Date: class extends Date { constructor() { super(now); } },
  }, ['watchPage']);
  const route = setup(feedSemanticOriginParams, { allSources: catalog, parseBriefingCursor, watchPage });
  const href = (before, source = 'nasa') => artifactExternal('history.json') + '?' + new URLSearchParams({ before, source });
  const request = (url, etag) => route.get(new Request(url, { headers: etag ? { 'If-None-Match': etag } : {} }), 'history.json');

  async function page(url, expected, next, oldTag) {
    const response = await request(url, oldTag);
    assert.equal(response.status, 200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const artifact = await describeFile(bytes);
    const etag = response.headers.get('etag');
    assert.equal(etag, '"' + artifact.digest + '"');
    const expectedBody = JSON.stringify({ stories: watchDesk.watchStories(expected, now), next });
    assert.equal(Buffer.compare(bytes, Buffer.from(expectedBody)), 0, 'Body must match the exact legacy projection');
    return { artifact, etag, cursor: next };
  }

  const first = await page(href(boundary), current.slice(0, 48), stamp(current[47]));
  assert.equal(parseBriefingCursor(first.cursor).time, '2026-12-27T18:00:00.123800Z');
  const second = await page(href(first.cursor), current.slice(48, 96), stamp(current[95]));
  const tail = await page(href(second.cursor), current.slice(96), null);
  const fromOtherSource = await page(href(boundary, 'esa'), [sibling], null);
  assert.notEqual(fromOtherSource.artifact.cid, first.artifact.cid);

  const repeated = artifactExternal('history.json') + '?%62efore=' + encodeURIComponent(boundary)
    + '&before=bad&%73ource=%6Easa&source=esa&ignored=1';
  assert.deepEqual(await page(repeated, current.slice(0, 48), first.cursor), first);
  const count = reads.length;
  const unchanged = await request(repeated, '"miss", W/' + first.etag);
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.deepEqual(reads.slice(count), [[boundary, 'nasa']]);
  const unfiltered = artifactExternal('history.json') + '?' + new URLSearchParams({ before: boundary });
  await page(unfiltered, [sibling, ...current.slice(0,47)], stamp(current[46]));
  assert.deepEqual(reads.at(-1), [boundary, undefined]);

  const invalidReads = reads.length;
  for (const [query, status] of [
    ['before=&before=' + encodeURIComponent(boundary), 400],
    ['before=' + encodeURIComponent(boundary.replace('123900Z','123Z')), 400],
    ['before=' + current[0].id, 400],
    ['before=' + encodeURIComponent(boundary) + '&source=&source=nasa', 404],
    ['before=bad&source=unknown&source=nasa', 404],
  ]) {
    const bad = await request(artifactExternal('history.json') + '?' + query, first.etag);
    assert.equal(bad.status, status);
    assert.equal(bad.headers.get('etag'), null);
  }
  assert.equal(reads.length, invalidReads);

  // A withdrawal on the last page changes just that artifact in this fixture.
  rows = rows.filter(item => item !== current[98]);
  const afterRemoval = await page(href(second.cursor), [current[96], current[97], current[99]], null, tail.etag);
  assert.notEqual(afterRemoval.etag, tail.etag);
  assert.notEqual(afterRemoval.artifact.cid, tail.artifact.cid);
  assert.deepEqual(await page(href(boundary), current.slice(0, 48), first.cursor), first);
  assert.deepEqual(await page(href(first.cursor), current.slice(48, 96), second.cursor), second);

  // The anchor is an ordering position, so removing its row changes nothing below it.
  rows = rows.filter(item => item !== current[47]);
  const afterAnchorWithdrawal = await request(href(first.cursor), second.etag);
  assert.equal(afterAnchorWithdrawal.status, 304);
  assert.equal(await afterAnchorWithdrawal.text(), '');
  const between = '2026-12-27T18:00:00.123750Z~' + '0'.repeat(64);
  await page(href(between), current.slice(50,98), stamp(current[97]));
  const floor = await page(href(stamp(current[99])), [], null);
  assert.notEqual(floor.artifact.cid, tail.artifact.cid);

  const retained = rows;
  rows = current.map(item => ({ ...item, document: { briefing: { overview: 'Fixture summary '.repeat(64) } } }));
  const large = await request(href(boundary));
  assert.equal(large.status, 200);
  const largeBytes = new Uint8Array(await large.arrayBuffer());
  assert.ok(largeBytes.length > 60_000);
  await assert.rejects(describeFile(largeBytes), 'The current shared one-file bound cannot admit this exact page');
  rows = retained;

  unavailable = true;
  const failed = await request(href(second.cursor), afterRemoval.etag);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.equal(failed.headers.get('etag'), null);
  assert.deepEqual(route.calls, []);
  await route.drain();

  const initial = [first, second, tail].map(value => value.artifact);
  assert.equal(new Set(initial.map(artifact => artifact.cid)).size, 3);
  assert.ok(initial.every(artifact => artifact.bytes < 60_000));
  t.diagnostic('History page fixture has 3 distinct files / ' + initial.reduce((sum, file) => sum + file.bytes, 0)
    + ' B, one older-row withdrawal adds 1 replacement file / ' + afterRemoval.artifact.bytes
    + ' B, oversized exact legacy page / ' + largeBytes.length + ' B');
});

test('the armed History origin denies registered pages before snapshots and preserves authenticated bookmarks', async () => {
  const base = 'https://feed.bittrees.org/history.json';
  const target = 'https://origin.fixture.invalid/watch-wire/history.json';
  const position = '2026-12-27T18:00:00.123900Z~' + 'a'.repeat(64);
  const older = '2026-12-27T18:00:00.123899Z~' + 'b'.repeat(64);
  const pageUrl = before => base + '?' + new URLSearchParams({ before, source: 'port-test' });
  const alias = base + '?%62efore=' + encodeURIComponent(position) + '&before=' + encodeURIComponent(older)
    + '&%73ource=port-test&source=';
  const reads = [];
  const page = { stories: [], next: null };
  const watchPage = async (...args) => { reads.push(args); return { ...page, appearances: ['unused'] }; };
  const legacy = setup(feedSemanticOriginParams, { parseBriefingCursor, watchPage });
  const prior = await legacy.get(new Request(pageUrl(position)), 'history.json');
  assert.equal(prior.status, 200);
  const tag = prior.headers.get('etag');
  assert.deepEqual(reads.splice(0), [[position, 'port-test']]);
  await legacy.drain();

  const proofs = new WeakMap();
  const gate = createFeedHistoryOriginGate({
    target,
    sourcePublications: {
      publicSourceIds: ['port-test'], registeredSourceIds: ['port-test'], registeredHistoryUrls: [pageUrl(position)],
    },
    clock: () => now,
    verify: async req => proofs.get(req) ?? null,
  });
  const active = setup(feedSemanticOriginParams, { parseBriefingCursor, watchPage, feedHistoryOriginParams: gate });
  function configured(originalUrl, method = 'GET', override = {}) {
    const req = new Request(target + '?before=' + encodeURIComponent(older), {
      method, headers: { 'If-None-Match': tag, 'X-Original-URL': pageUrl(older), 'X-Forwarded-Host': 'feed.bittrees.org' },
    });
    if (originalUrl) proofs.set(req, { originalUrl, targetUrl: req.url, method, expiresAt: now + 100, ...override });
    return active.get(req, 'history.json');
  }
  for (const [original, method, override] of [
    [pageUrl(position)], [alias, 'HEAD'], [null], [pageUrl(older), 'GET', { expiresAt: now }],
    [pageUrl(older), 'GET', { targetUrl: target }], [pageUrl(older), 'GET', { method: 'HEAD' }],
    [pageUrl(older).replace('https://feed.', 'https://news.')],
  ]) {
    await originDenied(await configured(original, method, override));
  }
  const bad = await configured(base + '?before=&before=' + encodeURIComponent(older));
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.get('etag'), null);
  assert.equal(bad.headers.get('cache-control'), feedNoStoreHeaders['Cache-Control']);
  assert.deepEqual(reads, []);
  const retained = await configured(pageUrl(older));
  assert.equal(retained.status, 304);
  assert.equal(retained.headers.get('cache-control'), feedNoStoreHeaders['Cache-Control']);
  assert.deepEqual(reads, [[older, 'port-test']]);
  await active.drain();
});

test('unregistered History never masquerades as an admitted edge scope', async () => {
  const url = artifactExternal('history.json') + '?' + new URLSearchParams({
    before: '2026-12-27T18:00:00.123800Z~' + 'a'.repeat(64), source: 'nasa',
  });
  let calls = 0;
  let dispatches = 0;
  const unavailable = () => { calls++; throw Error('Synthetic transport unavailable'); };
  const authority = { readCurrent: unavailable, readFence: unavailable, readManifest: unavailable };
  const cacheStorage = { open: unavailable };
  const gateway = createFeedGateway({
    authority, mirrors: new Map([['primary', unavailable], ['secondary', unavailable]]),
    cacheStorage, recordFirstServe: unavailable,
  });
  const ingress = createFeedIngressGateway({
    originHostnames: ['origin.fixture.invalid'],
    dispatch(request, context) { dispatches++; return gateway(request, context); },
  });
  const context = { waitUntil: unavailable };
  const headers = { 'If-None-Match': '"previous-history-validator"' };
  const request = (originalUrl, protectedTarget, effective = url) => ingress(new Request(effective,{headers}),
    { originalUrl, targetsProtectedOrigin: protectedTarget }, context);

  assert.throws(() => publicationRoute(url));
  await assert.rejects(createPublicationObserver({ ...authority, url }));
  assert.equal(await request(url, false), null, 'Existing public History is separately routed as legacy');
  assert.equal(await gateway(new Request(url, {headers}), context), null, 'There is no production History reader');
  const alias = url.replace('?before=', '?ignored=1&%62efore=');
  for (const [originalUrl, effective] of [[url, url], [alias, alias], [url, 'https://origin.fixture.invalid/watch-wire/history.json']]) {
    const denied = await request(originalUrl, true, effective);
    await originDenied(denied);
  }
  const unknown = await request(undefined, undefined);
  assert.equal(unknown.status, 503);
  assert.equal(await unknown.text(), '');
  assert.equal(unknown.headers.get('etag'), null);
  assert.deepEqual({ calls, dispatches }, { calls: 0, dispatches: 0 });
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

const artifacts = ['wire.json', 'rss.xml'];
const artifactTargets = Object.fromEntries(artifacts.map(path => [path, 'https://origin.fixture.invalid/watch-wire/' + path]));
const artifactExternal = path => 'https://feed.bittrees.org/' + path;

function artifactFixture(protectedAssets = [], options = {}, allSources = [{ id: 'port-test', name: 'Port' }]) {
  const calls = [];
  const proofs = new WeakMap();
  const stories = [{ id: 'a'.repeat(64), title: 'Pinned fixture headline' }];
  const page = { stories, next: null, appearances: [{ id: stories[0].id }] };
  const rss = '<rss><channel><title>Pinned fixture</title></channel></rss>';
  const artifactGate = createFeedArtifactOriginGate({
    protectedAssets, targets: artifactTargets, clock: () => now,
    verify: async request => proofs.get(request) ?? null,
    ...options,
  });
  const route = setup(feedSemanticOriginParams, {
    allSources,
    feedArtifactOriginParams: artifactGate,
    createHash(algorithm) { calls.push(['etag']); return createHash(algorithm); },
    async watchSnapshot(source) { calls.push(['snapshot', source]); return page; },
    watchRss(value) { assert.deepEqual(value, stories); calls.push(['rss']); return rss; },
    async recordBriefingAppearances(releases) {
      assert.deepEqual(releases, page.appearances);
      calls.push(['appearance']);
    },
    servedFeedProbe: { read() { assert.fail('Unexpected probe'); }, remember() { calls.push(['probe']); } },
  });
  function issue(request, originalUrl, replacements = {}) {
    proofs.set(request, { originalUrl, targetUrl: request.url, method: request.method, expiresAt: now + 100,
      ...replacements });
    return request;
  }
  return { route, calls, issue, page, rss };
}

async function originDenied(response) {
  await denied(response);
  for (const [header, value] of Object.entries(feedNoStoreHeaders)) {
    assert.equal(response.headers.get(header), value);
  }
  assert.equal(response.headers.get('location'), null);
}

test('selected Wire and RSS scopes deny the actual legacy handler before data, validators and callbacks', async t => {
  for (const path of artifacts) {
    await t.test(path, async () => {
      const ext = artifactExternal(path);
      const target = artifactTargets[path];
      const old = artifactFixture();
      const baseline = await old.route.get(new Request(ext, { headers: { Host: 'feed.bittrees.org' } }), path);
      assert.equal(baseline.status, 200);
      assert.equal(baseline.headers.get('vercel-cdn-cache-control'), 'public, s-maxage=2, must-revalidate');
      assert.deepEqual(old.calls[0], ['snapshot', null]);
      await old.route.drain(1);
      assert(old.calls.some(([kind]) => kind === 'appearance'));
      const oldTag = baseline.headers.get('etag');
      assert(oldTag);
      assert.equal((await old.route.get(new Request(ext, { headers: { 'If-None-Match': oldTag } }), path)).status, 304);
      await old.route.drain();

      const active = artifactFixture([path]);
      const headers = { 'If-None-Match': oldTag, 'X-Original-URL': ext + '?source=port-test',
        'X-Forwarded-Host': 'feed.bittrees.org' };
      for (const method of ['GET', 'HEAD']) {
        for (const href of [ext, target, target + '?source=port-test',
          'https://news.bittrees.org/watch-wire/' + path,
          'https://rollback.fixture.invalid/watch-wire/' + path,
          'https://origin.fixture.invalid/watch-wire/%2e/' + path]) {
          await originDenied(await active.route.get(new Request(href, { method, headers }), path));
        }
      }

      for (const original of [ext, ext + '?ignored=one', ext + '?source=&source=port-test',
        ext.replace('feed.bittrees.org/', 'feed.bittrees.org:443/') + '?source=port-test',
        ext.replace('/' + path, '/wire/../' + path) + '?source=port-test',
        ext + '/?source=port-test', artifactExternal(path === 'wire.json' ? 'rss.xml' : 'wire.json') + '?source=port-test']) {
        await originDenied(await active.route.get(active.issue(new Request(target, { headers }), original), path));
      }
      const filtered = ext + '?source=port-test';
      await originDenied(await active.route.get(active.issue(new Request(target, {
        headers: { ...headers, Range: 'bytes=0-8' },
      }), filtered), path));
      await originDenied(await active.route.get(active.issue(new Request(target, { method: 'POST' }), filtered), path));
      for (const replacements of [{ expiresAt: now }, { method: 'HEAD' }, { targetUrl: target + '?x=1' }]) {
        await originDenied(await active.route.get(active.issue(new Request(target, { headers }), filtered, replacements), path));
      }
      const unavailable = artifactFixture([path], { verify() { throw Error('Fixture verifier unavailable'); } });
      await originDenied(await unavailable.route.get(new Request(target, { headers }), path));
      await unavailable.route.drain();
      assert.deepEqual(unavailable.calls, []);

      const controller = new AbortController();
      const verifying = Promise.withResolvers();
      const pending = artifactFixture([path], { verify() { verifying.resolve(); return new Promise(() => {}); } });
      const aborted = pending.route.get(new Request(target, { signal: controller.signal }), path);
      await verifying.promise;
      controller.abort();
      await originDenied(await aborted);
      assert.deepEqual(pending.calls, []);
      await pending.route.drain();
      assert.deepEqual(active.calls, []);
      assert.deepEqual(active.route.calls, []);
      await active.route.drain();
    });
  }
});

test('one protected artifact keeps authenticated filtered semantics while the other route stays legacy', async t => {
  for (const path of artifacts) {
    await t.test(path, async () => {
      const other = path === 'wire.json' ? 'rss.xml' : 'wire.json';
      const original = artifactExternal(path) + '?%73ource=port-test&source=&unused=1';
      const target = artifactTargets[path] + '?source=rewritten-only';
      const old = artifactFixture();
      const oldResponse = await old.route.get(new Request(original), path);
      assert.equal(oldResponse.status, 200);
      assert.deepEqual(old.calls[0], ['snapshot', 'port-test']);
      const body = await oldResponse.text();
      await old.route.drain(1);

      const active = artifactFixture([path]);
      const request = active.issue(new Request(target), original);
      const accepted = await active.route.get(request, path);
      assert.equal(accepted.status, 200);
      assert.equal(await accepted.text(), body);
      assert.equal(accepted.headers.get('etag'), oldResponse.headers.get('etag'));
      for (const [header, value] of Object.entries(feedNoStoreHeaders)) {
        assert.equal(accepted.headers.get(header), value);
      }
      assert.deepEqual(active.calls[0], ['snapshot', 'port-test']);
      await active.route.drain(1);
      const tag = accepted.headers.get('etag');

      const conditional = active.issue(new Request(target, { headers: { 'If-None-Match': tag } }), original);
      const notModified = await active.route.get(conditional, path);
      assert.equal(notModified.status, 304);
      assert.equal(notModified.headers.get('vercel-cdn-cache-control'), 'no-store');
      await active.route.drain();

      const head = await active.route.get(active.issue(new Request(target, { method: 'HEAD' }), original), path);
      assert.equal(head.status, 200);
      await active.route.drain();

      const beforeUnknown = active.calls.length;
      const unknown = await active.route.get(active.issue(new Request(target),
        artifactExternal(path) + '?source=unsupported&source=port-test'), path);
      assert.equal(unknown.status, 404);
      assert.equal(unknown.headers.get('vercel-cdn-cache-control'), 'no-store');
      assert.equal(active.calls.length, beforeUnknown);
      assert.equal(unknown.headers.get('etag'), null);

      const legacy = await active.route.get(new Request(artifactExternal(other)), other);
      assert.equal(legacy.status, 200);
      assert.equal(legacy.headers.get('vercel-cdn-cache-control'), 'public, s-maxage=2, must-revalidate');
      await active.route.drain(1);
    });
  }
});

test('the actual legacy artifact handler blocks registered sources before validators and callbacks', async t => {
  const sourcePublications = { publicSourceIds: ['port-test', 'esa'], registeredSourceIds: ['port-test'] };
  assert.throws(() => createFeedArtifactOriginGate({
    protectedAssets: ['wire.json'], targets: artifactTargets, sourcePublications,
  }));
  const protectedAssets = Object.keys(artifactTargets);
  for (const asset of protectedAssets) {
    await t.test(asset, async () => {
      const catalog = [{ id: 'port-test', name: 'Port' }, { id: 'esa', name: 'ESA' }];
      const legacy = artifactFixture([], {}, catalog);
      const old = await legacy.route.get(new Request(artifactExternal(asset) + '?source=port-test'), asset);
      assert.equal(old.status, 200);
      const tag = old.headers.get('etag');
      await legacy.route.drain(1);

      const active = artifactFixture(protectedAssets, { sourcePublications }, catalog);
      const target = artifactTargets[asset] + '?source=esa';
      const original = artifactExternal(asset) + '?%73ource=port-test&source=esa';
      for (const method of ['GET', 'HEAD']) {
        const input = new Request(target, { method, headers: { 'If-None-Match': tag } });
        await originDenied(await active.route.get(active.issue(input, original), asset));
      }
      const unrelated = new Request(target);
      const stillLegacy = await active.route.get(active.issue(unrelated,
        artifactExternal(asset) + '?source=esa&source=port-test'), asset);
      assert.equal(stillLegacy.status, 200);
      assert.equal(stillLegacy.headers.get('cache-control'), feedNoStoreHeaders['Cache-Control']);
      await active.route.drain(1);
      const expected = asset === 'rss.xml'
        ? [['snapshot', 'esa'], ['rss'], ['etag'], ['appearance']]
        : [['snapshot', 'esa'], ['etag'], ['appearance']];
      assert.deepEqual(active.calls, expected);
    });
  }
});

test('actual Feed-host and internal origin HTTP requests cannot reuse a pre-barrier validator', {
  skip: process.env.FEED_EDGE_OFFLINE === '1',
}, async t => {
  const prior = artifactFixture();
  const blocked = artifactFixture(artifacts);
  let reader = prior.route;
  let port = 0;
  let outbound = 0;
  const failExternal = () => { outbound++; throw Error('External or SQL I/O is forbidden'); };
  const connect = Socket.prototype.connect;
  t.mock.method(globalThis, 'fetch', failExternal);
  t.mock.method(Socket.prototype, 'connect', function (...args) {
    const [target] = Array.isArray(args[0]) ? args[0] : args;
    if (port && target?.host === '127.0.0.1' && Number(target.port) === port && !target.path) {
      return Reflect.apply(connect, this, args);
    }
    return failExternal();
  });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL('https://' + req.headers.host + req.url);
      // The fixture resolves the known public rewrite and direct origin forms
      // before invoking the tracked handler. It does not model a provider cache.
      const asset = url.hostname === 'feed.bittrees.org' ? url.pathname.slice(1)
        : url.pathname.replace(/^\/watch-wire\//, '');
      assert(artifacts.includes(asset));
      const response = await reader.get(new Request(url, { method: req.method, headers: req.headers }), asset);
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(500).end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));

  function send(host, path, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path, method, headers: { Host: host, ...headers },
        agent: false }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode, headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8') }));
      });
      request.once('error', reject);
      request.setTimeout(4000, () => request.destroy(new Error('Loopback request timed out')));
      request.end();
    });
  }
  for (const asset of artifacts) {
    reader = prior.route;
    const warm = await send('feed.bittrees.org', '/' + asset);
    assert.equal(warm.status, 200);
    assert(warm.headers.etag);
    await prior.route.drain(1);

    reader = blocked.route;
    for (const [host, path, method] of [
      ['feed.bittrees.org', '/' + asset, 'GET'],
      ['news.bittrees.org', '/watch-wire/' + asset, 'HEAD'],
      ['rollback.fixture.invalid', '/watch-wire/' + asset + '?source=port-test', 'GET'],
    ]) {
      const result = await send(host, path, { 'If-None-Match': warm.headers.etag }, method);
      assert.equal(result.status, 404);
      assert.equal(result.headers.etag, undefined);
      assert.equal(result.body, '');
      for (const [header, value] of Object.entries(feedNoStoreHeaders)) {
        assert.equal(result.headers[header.toLowerCase()], value);
      }
    }
  }
  assert.deepEqual(blocked.calls, []);
  assert.deepEqual(blocked.route.calls, []);
  await blocked.route.drain();
  assert.equal(outbound, 0);
});

function readSourceFixture(path) {
  return readFileSync(new URL('../' + path, import.meta.url), 'utf8');
}

function loadWatchRss() {
  const sources = ['lib/rss.ts', 'lib/watch-desk.ts'].map(path =>
    readSourceFixture(path).replace(/^import .*;$/gm, '').replace(/^export /gm, ''));
  return new Function(stripTypeScriptTypes(sources.join('\n')) + '\nreturn watchRss;')();
}

test('filtered Wire and RSS contract preserves first source, bytes, order, and cursor', async t => {
  const sources = ['nasa', 'esa', 'cisa-kev'];
  const catalog = JSON.parse(readSourceFixture('lib/catalog.json'));
  for (const id of sources) assert.ok(catalog.some(source => source.id === id && !source.retired), id);

  const stories = ['a', 'b'].map((letter, index) => {
    const id = letter.repeat(64);
    return {
      id, title: 'Fixture & title ' + letter, summary: 'Synthetic <coverage>',
      published: '2026-12-27T22:00:00.123Z', order: '2026-12-27T22:00:00.' + (123800 - index * 100) + 'Z~' + id,
      sourceAt: '2026-12-27T21:00:00.000Z', source: 'NASA', url: 'https://news.bittrees.org/story/' + id,
      original: 'https://source.invalid/' + letter, terms: ['Space & science'], termGroups: {},
      breaking: null, thread: id,
    };
  });
  const first = { stories, next: stories[1].order, appearances: [{ id: stories[0].id }, { id: stories[1].id }] };
  const changed = { ...first, stories: [{ ...stories[0], title: 'Updated fixture title' }, stories[1]] };
  const empty = { stories: [], next: null, appearances: [] };
  const reads = [];
  let generation = 1;
  const route = setup(feedSemanticOriginParams, {
    allSources: catalog,
    watchRss: loadWatchRss(),
    async watchSnapshot(id) {
      reads.push(id);
      assert.ok(sources.includes(id), 'A filtered request cannot read the global snapshot');
      return id !== 'nasa' ? empty : generation === 1 ? first : changed;
    },
  });

  async function get(asset, query, validator) {
    return route.get(new Request(artifactExternal(asset) + '?' + query, {
      headers: validator ? { 'If-None-Match': validator } : {},
    }), asset);
  }
  async function representation(asset, query, id, validator) {
    const before = reads.length;
    const response = await get(asset, query, validator);
    assert.equal(response.status, 200);
    assert.deepEqual(reads.slice(before), [id]);
    await route.drain(1);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const artifact = await describeFile(bytes);
    assert.equal(response.headers.get('etag'), '"' + artifact.digest + '"');
    assert.equal(response.headers.get('content-type'), asset === 'wire.json'
      ? 'application/json; charset=utf-8' : 'application/rss+xml; charset=utf-8');
    return { bytes, artifact, etag: response.headers.get('etag') };
  }
  const artifacts = { 'wire.json': new Map(), 'rss.xml': new Map() };
  for (const [asset, bySource] of Object.entries(artifacts)) {
    for (const id of sources) bySource.set(id, await representation(asset, 'source=' + id, id));
    const baseline = bySource.get('nasa');
    const emptyBody = new TextDecoder().decode(bySource.get('esa').bytes);
    const body = new TextDecoder().decode(baseline.bytes);
    if (asset === 'wire.json') {
      assert.equal(body, JSON.stringify({ stories, next: first.next }));
      assert.equal(emptyBody, '{"stories":[],"next":null}');
      assert.deepEqual(parseBriefingCursor(JSON.parse(body).next), {
        time: '2026-12-27T22:00:00.123700Z', id: stories[1].id,
      });
    } else {
      assert.match(body, /<language>en<\/language>/);
      assert.match(emptyBody, /<language>en<\/language>/);
      assert.doesNotMatch(emptyBody, /<item>/);
      assert.match(body, /href="https:\/\/feed\.bittrees\.org\/rss\.xml" rel="self"/);
      assert.deepEqual(Array.from(body.matchAll(/<guid isPermaLink="false">tbn:([a-f0-9]+)<\/guid>/g), m => m[1]),
        stories.map(story => story.id));
      for (const story of stories) assert.ok(body.includes('<link>' + story.url + '</link>'));
      assert.ok(body.includes('<title>Fixture &amp; title a</title>'));
    }
    for (const alias of ['ignored=1&source=nasa', '%73ource=%6Easa&source=esa', 'source=nasa&source=']) {
      assert.deepEqual(await representation(asset, alias, 'nasa'), baseline);
    }
    const beforeConditional = reads.length;
    const conditional = await get(asset, 'source=nasa&source=esa', 'W/' + baseline.etag);
    assert.equal(conditional.status, 304);
    assert.equal(await conditional.text(), '');
    assert.deepEqual(reads.slice(beforeConditional), ['nasa']);
    await route.drain();
    const beforeInvalid = reads.length;
    for (const invalid of ['source=&source=nasa', 'source&source=nasa', 'source=unknown&source=nasa',
      'source=NASA', 'source=+nasa', 'source=nasa%20', 'source=%256Easa']) {
      const response = await get(asset, invalid, baseline.etag);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('etag'), null);
    }
    assert.equal(reads.length, beforeInvalid);
    await route.drain();
    assert.deepEqual(bySource.get('esa'), bySource.get('cisa-kev'));
  }

  const stored = new Map(Object.values(artifacts).flatMap(bySource => Array.from(bySource.values(),
    ({ artifact }) => [artifact.cid, artifact.bytes])));
  assert.equal(stored.size, 4);
  const initialBytes = Array.from(stored.values()).reduce((sum, size) => sum + size, 0);
  generation = 2;
  for (const [asset, bySource] of Object.entries(artifacts)) {
    const baseline = bySource.get('nasa');
    const update = await representation(asset, 'source=nasa', 'nasa', baseline.etag);
    assert.notEqual(update.etag, baseline.etag);
    assert.notEqual(update.artifact.cid, baseline.artifact.cid);
    stored.set(update.artifact.cid, update.artifact.bytes);
    for (const id of ['esa', 'cisa-kev']) {
      assert.deepEqual(await representation(asset, 'source=' + id, id), bySource.get(id));
    }
  }
  assert.equal(stored.size, 6);
  assert.equal(route.callbacks.length, 0);
  const totalBytes = Array.from(stored.values()).reduce((sum, size) => sum + size, 0);
  t.diagnostic('Filtered fixture has 6 route references, 4 unique files / ' + initialBytes +
    ' B initially, and 2 additional files / ' + (totalBytes - initialBytes) + ' B after a one-source update');
});

test('the actual edge rejects unregistered filtered scopes before authority, cache, or legacy fallback', async () => {
  let invocations = 0;
  let bindingCalls = 0;
  let legacyCalls = 0;
  const trap = () => { bindingCalls++; assert.fail('Unexpected binding access'); };
  const authority = { readCurrent: trap, readFence: trap, readManifest: trap };
  const context = { waitUntil: trap };
  const gateway = createFeedGateway({
    authority, mirrors: new Map([['primary', trap], ['secondary', trap]]),
    cacheStorage: { open: trap }, recordFirstServe: trap,
  });
  const ingress = createFeedIngressGateway({
    originHostnames: ['origin.fixture.invalid'],
    dispatch(request, ctx) { invocations++; return gateway(request, ctx); },
  });
  async function request(url, originalUrl = url, targetsProtectedOrigin = false) {
    const response = await ingress(new Request(url, { headers: { 'If-None-Match': '"old-filtered-etag"' } }),
      { originalUrl, targetsProtectedOrigin }, context);
    if (response === null) legacyCalls++;
    return response;
  }

  for (const asset of ['wire.json', 'rss.xml']) {
    const filtered = artifactExternal(asset) + '?source=nasa';
    assert.throws(() => publicationRoute(filtered));
    await assert.rejects(createPublicationObserver({ ...authority, url: filtered }));
    for (const query of ['source=nasa', '%73ource=%6Easa&source=esa', 'ignored=1&source=nasa',
      'source=&source=nasa', 'source=unknown&source=nasa']) {
      const denied = await request(artifactExternal(asset) + '?' + query);
      assert.equal(denied.status, 404);
      assert.equal(await denied.text(), '');
      assert.equal(denied.headers.get('etag'), null);
      for (const [header, value] of Object.entries(feedNoStoreHeaders)) {
        assert.equal(denied.headers.get(header), value);
      }
    }
    const rewritten = await request('https://origin.fixture.invalid/watch-wire/' + asset, filtered, true);
    assert.equal(rewritten.status, 404);
    assert.equal(await rewritten.text(), '');
    const stripped = await request(artifactExternal(asset), filtered, true);
    assert.equal(stripped.status, 404);
    assert.equal(await stripped.text(), '');
  }
  assert.deepEqual({ invocations, bindingCalls, legacyCalls }, { invocations: 0, bindingCalls: 0, legacyCalls: 0 });
  assert.equal(await request('https://news.bittrees.org/rss.xml?source=nasa'), null);
  assert.equal(legacyCalls, 1);
});
