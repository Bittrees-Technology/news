import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import test from 'node:test';
import {parseBriefingCursor} from '../../lib/briefing-cursor.ts';
import {canonical, createFeedSourcePublicationScope, describeFile, digest, domains, publicationRoute} from '../../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {planNewsCustodyRetention} from '../../lib/news-publication-custody.mjs';
import {feedHistoryOriginParams} from '../../lib/feed-semantic-origin.mjs';
import {createFeedHistoryResponse, packFeedHistory} from '../../lib/news-publication-history.mjs';

const now = Date.parse('2026-12-27T23:00:00Z');
const readSourceFixture = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const disallowed = () => assert.fail('Unexpected legacy delivery work');
const mirrors = ['fixture-acer', 'fixture-offsite'];

function loadHistoryFixtureModule(path, bindings, names) {
  const code = stripTypeScriptTypes(readSourceFixture(path)
    .replace(/^import .*;$/gm, '').replace(/^export /gm, ''));
  return new Function(...Object.keys(bindings), code + '\nreturn {' + names.join(',') + '};')(...Object.values(bindings));
}

test('signed multipart delivery preserves actual History JSON, cursor, and conditional behavior', async () => {
  const catalog = [{id: 'nasa'}, {id: 'esa'}];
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
  const {GET} = loadHistoryFixtureModule('app/watch-wire/[[...asset]]/route.ts', {
    createHash, unstable_cache: handler => handler, allSources: catalog, parseBriefingCursor, watchPage, feedHistoryOriginParams,
    semanticCoverage: disallowed, semanticMap: disallowed, after: disallowed, recordBriefingAppearances: disallowed,
    watchSnapshot: disallowed, watchRss: disallowed, servedFeedProbe: {},
  }, ['GET']);
  const base = 'https://feed.bittrees.org/history.json';
  const href = (before, source = 'nasa') => base + '?' + new URLSearchParams({before, source});
  const url = href(boundary);
  const scope = createFeedSourcePublicationScope({
    publicSourceIds: ['nasa', 'esa'], registeredSourceIds: ['nasa'], registeredHistoryUrls: [url, href(stamp(current[47]))],
  });
  assert.equal(new URL(url).searchParams.get('before'), boundary);
  assert.deepEqual(scope.select(base + '?%62efore=' + encodeURIComponent(boundary)
    + '&before=bad&%73ource=%6Easa&source=esa&ignored=1'), {kind: 'registered', url});
  for (const [query, status] of [['before=&before=' + encodeURIComponent(boundary), 400],
    ['before=' + encodeURIComponent(boundary.replace('123900Z','123Z')), 400],
    ['before=bad&source=unknown&source=nasa', 404], ['before=bad&source=&source=nasa', 404]]) {
    assert.deepEqual(scope.select(base + '?' + query), {kind: 'invalid', status});
  }
  for (const invalid of [base + '/?before=x', url.replace('https:', 'http:'), url.replace('/history.json', '/watch-wire/history.json'), url + '#x',
    href(boundary, 'esa'), href(boundary.replace('123900','123901')), url + '&source=esa']) {
    assert.throws(() => publicationRoute(invalid, scope));
  }
  assert.throws(() => createFeedSourcePublicationScope({
    publicSourceIds: ['nasa'], registeredSourceIds: ['nasa'], registeredHistoryUrls: [url + '&source=nasa'],
  }));
  assert.equal(publicationRoute(url, scope).audience, 'news:feed-history-reader');

  const legacy = before => GET(new Request(href(before)), {params: Promise.resolve({asset: ['history.json']})});
  rows = current.map(item => ({...item, document: {briefing: {overview: 'Fixture summary '.repeat(64)}}}));
  const second = async () => Buffer.from(await (await legacy(stamp(current[47]))).arrayBuffer());
  const anchor = await second();
  rows = rows.filter(item => item.id !== current[47].id);
  assert.deepEqual(await second(), anchor, 'An anchor is a position even after its story is withdrawn');
  rows = rows.filter(item => item.id !== current[49].id);
  assert.notDeepEqual(await second(), anchor, 'An inner withdrawal changes the represented page');
  rows = current.map(item => ({...item, document: {briefing: {overview: 'Fixture summary '.repeat(64)}}}));
  const published = await legacy(boundary);
  const bytes = Buffer.from(await published.arrayBuffer());
  const etag = published.headers.get('etag');
  assert.equal(bytes.length, 77_301);
  assert.equal(etag, '"f94ff269fb3c4abe86fbcdb8102b06ae1ebb3088e7b8935c9d14336990fa492a"');
  assert.deepEqual(reads.at(-1), [boundary, 'nasa']);
  const beforeMultipartReads = reads.length;
  unavailable = true;

  const packed = await packFeedHistory(bytes);
  const fileRef = ({cid, digest, bytes}) => ({cid, digest, bytes});
  assert.deepEqual(packed.files.map(file => file.bytes), [500, 60_000, 17_301]);
  await assert.rejects(packFeedHistory(new Uint8Array(240_001)));
  const f = await publicationFixture(url, scope, packed);
  const request = (tag, method = 'GET', target = url) =>
    f.read(new Request(target, {method, headers: tag ? {'If-None-Match': tag} : {}}));
  const ok = await request();
  assert.equal(ok.status, 200);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), bytes);
  assert.equal(ok.headers.get('etag'), etag);
  assert.match(ok.headers.get('cdn-cache-control'), /no-store/);
  const beforeConditional = f.fileReads.length;
  const conditional = await request('"other", W/' + etag);
  assert.equal(conditional.status, 304);
  assert.equal(await conditional.text(), '');
  assert.equal(f.fileReads.length - beforeConditional, 3);
  const head = await request(null, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('etag'), etag);
  assert.equal(await head.text(), '');
  assert.equal((await request(etag, 'GET', url + '&source=nasa')).status, 404);

  async function denied(response, expected) {
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('etag'), null);
    assert.equal(await response.text(), '');
  }
  const exact = f.file;
  const secondPart = packed.files[2];
  f.file = (id, value) => (id === secondPart.cid ? value.slice(1) : exact(id, value));
  await denied(await request(etag), 503);
  f.file = (id, value) => (id === secondPart.cid ? null : exact(id, value));
  await denied(await request(etag), 503);
  f.file = (id, value) => (id === secondPart.cid ? packed.files[1].body : exact(id, value));
  await denied(await request(etag), 503);
  f.file = (id, value) => {
    if (id !== secondPart.cid) return exact(id, value);
    const changed = Uint8Array.from(value);
    changed[0] ^= 1;
    return changed;
  };
  await denied(await request(etag), 503);
  f.file = exact;
  const wrongIndex = JSON.parse(Buffer.from(packed.files[0].body).toString('utf8'));
  const verifiedParts = wrongIndex.parts.slice();
  wrongIndex.parts.reverse();
  const reordered = await f.replaceIndex(wrongIndex);
  const beforeReordered = f.fileReads.length;
  await denied(await request(etag), 503);
  assert.deepEqual(f.fileReads.slice(beforeReordered), [reordered.cid]);
  await f.replaceIndex({...wrongIndex, parts: verifiedParts, bodySha256: '0'.repeat(64)});
  await denied(await request(etag), 503);
  const beforeUnbounded = f.fileReads.length;
  await f.replaceIndex({...wrongIndex, bodyBytes: 240_001});
  await denied(await request(etag), 503);
  await f.replaceIndex({...wrongIndex, ignored: 'x'.repeat(4096)});
  await denied(await request(etag), 503);
  assert.equal(f.fileReads.length, beforeUnbounded + 1, 'An oversized index descriptor is rejected before custody');
  await f.replaceIndex({...wrongIndex, parts: verifiedParts});

  const staging = [...packed.files.map(fileRef), f.state.head.manifest];
  const rule = {active: [packed.index], staged: staging, lastSafe: [fileRef(packed.files[2])],
    limitBytes: 100_000, occupiedOtherBytes: 100, perFileOverheadBytes: 20, reserveBytes: 200};
  const capacity = planNewsCustodyRetention(rule);
  assert.equal(capacity.distinctFiles, 4);
  assert.equal(capacity.payloadBytes, 77_801 + f.state.head.manifest.bytes);
  assert.equal(capacity.requiredBytes, capacity.payloadBytes + 380);

  f.file = (id, value) => {
    if (id === secondPart.cid) f.state.time = now + 2_000;
    return exact(id, value);
  };
  await denied(await request(etag), 503);
  f.state.time = now;
  const oldHead = structuredClone(f.state.head);
  f.file = (id, value) => {
    if (id === secondPart.cid) f.withdraw();
    return exact(id, value);
  };
  await denied(await request(etag), 404);
  f.file = exact;
  await denied(await request(etag), 404);
  f.state.head = oldHead;
  await denied(await request(etag), 503);
  f.state.fence = null;
  await denied(await request(etag), 503);
  assert.equal(reads.length, beforeMultipartReads, 'The signed reader cannot call legacy History');
});

async function publicationFixture(url, feedSourceScope, packed) {
  const keys = generateKeyPairSync('ed25519');
  const publicKeySpki = keys.publicKey.export({type: 'spki', format: 'der'});
  const keyId = await digest(publicKeySpki);
  const scope = {version: 1, issuer: 'https://news.bittrees.org', ...publicationRoute(url, feedSourceScope)};
  const identity = {incarnation: randomUUID(), generation: 41, epoch: 1,
    policyDigest: 'a'.repeat(64), releaseId: randomUUID(), validThrough: now + 2_000};
  const seal = (domain, value) => Buffer.from(canonical({keyId, value,
    signature: sign(null, Buffer.from(domain + canonical(value)), keys.privateKey).toString('base64')}));
  const files = new Map(packed.files.map(file => [file.cid, file.body]));
  const state = {time: now, head: null, fence: null};
  const {readFence} = createPublicationFence({urls: [url], feedSourceScope, store: {
    async read() {
      if (!state.fence) return null;
      return {revision: String(state.fence.generation), value: {phase: 'current', heads: {[url]: state.fence}}};
    },
  }});
  const f = {state, fileReads: [], file: (_, value) => value, withdraw() {
    state.head = {...state.head, generation: state.head.generation + 1, epoch: state.head.epoch + 1,
      status: 'withheld', validThrough: null, releaseId: null, manifest: null};
    state.fence = structuredClone(state.head);
  }};
  let manifestBytes;
  async function publishIndex(artifact) {
    manifestBytes = seal(domains.manifest, {...scope, ...identity, kind: 'news-publication-manifest', artifact, custody: mirrors});
    state.head = {...identity, status: 'published', manifest: await describeFile(manifestBytes)};
    state.fence = structuredClone(state.head);
  }
  await publishIndex(packed.index);
  f.replaceIndex = async index => {
    const body = Buffer.from(canonical(index));
    const artifact = await describeFile(body);
    files.set(artifact.cid, body);
    await publishIndex(artifact);
    return artifact;
  };
  f.read = await createFeedHistoryResponse({url, feedSourceScope, mirrors, publicKeySpki,
    clock: () => state.time,
    async readCurrent({url: target, nonce}) {
      assert.equal(target, url);
      return seal(domains.current, {...scope, ...state.head, kind: 'news-current-publication', nonce,
        issuedAt: state.time, expiresAt: Math.min(state.time + 1_000, state.head.validThrough ?? Infinity),
        availableMirrors: state.head.status === 'published' ? [mirrors[1]] : []});
    },
    readFence,
    async readManifest({cid, availableMirrors}) {
      assert.equal(cid, state.head.manifest.cid);
      assert.deepEqual(availableMirrors, [mirrors[1]]);
      return manifestBytes;
    },
    async readFile({descriptor, identity, availableMirrors}) {
      assert.equal(identity.url, url);
      assert.equal(identity.manifestCid, state.head.manifest.cid);
      assert.deepEqual(availableMirrors, [mirrors[1]]);
      f.fileReads.push(descriptor.cid);
      return f.file(descriptor.cid, files.get(descriptor.cid));
    },
  });
  return f;
}
