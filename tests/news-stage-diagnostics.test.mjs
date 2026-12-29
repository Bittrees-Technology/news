import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import test from 'node:test';

function runSource(source, name, bindings) {
  const script = stripTypeScriptTypes(source.replace(/^import .*$/gm, '').replace(/^export /gm, ''));
  return new Function(...Object.keys(bindings), script + '\nreturn ' + name)(...Object.values(bindings));
}

function collectionFixture(claims) {
  const source = readFileSync(new URL('../lib/collect.ts', import.meta.url), 'utf8');
  const stored = [], reads = [], statements = [], recent = [], translations = [];
  const items = ['private-test-marker-duplicate', 'private-test-marker-new'].map(id => ({id}));
  const sources = ['A', 'B', 'C'].map(id => ({id}));
  const collect = runSource(source.slice(source.indexOf('export async function collect()')), 'collect', {
    sources,
    async scheduleCatalogSources() { reads.push('schedule'); },
    async claimSources(ids, limit) {
      assert.deepEqual(ids, sources.map(source => source.id));
      assert.equal(limit, 3);
      reads.push('claim-batch');
      return claims.splice(0, limit);
    },
    async claimSource() { reads.push('claim'); return claims.shift(); },
    collectionMinutes: () => 5, nextSourcePoll: () => '2026-12-28T22:00:00Z',
    retryMinutes: () => 5, SourceFetchError: Error,
    async fetchSourceSnapshot(s) {
      if (s.id === 'C') throw Error('bounded existing error');
      return {items: s.id === 'A' ? [items[0], items[1], items[0]] : undefined,
        hash: 'fixture', bytes: 42, notModified: s.id === 'B'};
    },
    async storeItems(parsed) { stored.push(...parsed); },
    async recentPublicWork(ids) { recent.push(ids); return [items[1]]; },
    async withTranslations(work) { translations.push(work); },
    pool: () => ({async query(sql, params) { statements.push([sql, params]); }}),
  });
  return {collect, items, stored, statements, recent, translations, reads};
}

test('actual collector records distinct seen candidates without changing job output or adding DB calls', async () => {
  const claims = ['A', 'B', 'C'].map(id => ({id, failures: 0, next_poll_at: '2026-12-28T22:00:00Z'}));
  const f = collectionFixture(claims);
  const output = await f.collect();
  assert.deepEqual({...output, seconds: 0}, {ok: 2, failed: 1, unchanged: 1, seconds: 0});
  assert.equal(f.stored.length, 3);
  assert.deepEqual(f.recent, [[f.items[0].id, f.items[1].id, f.items[0].id]]);
  assert.deepEqual(f.translations, [[f.items[1]]]);
  assert.deepEqual(f.reads, ['schedule', 'claim-batch', ...Array(3).fill('claim')]);
  assert.equal(f.statements.length, 4);
  const [sql, [raw]] = f.statements.at(-1);
  assert.match(sql, /INSERT INTO worker_state.+collection/);
  assert.doesNotMatch(raw, /private-test-marker/);
  assert.deepEqual(JSON.parse(raw), {...output, stages: {version: 1, distinctSeenItemIds: 2, publicRankingCandidates: 1}});
});

test('idle collection writes one existing aggregate and does not enqueue translations', async () => {
  const f = collectionFixture([]);
  const output = await f.collect();
  assert.deepEqual(f.reads, ['schedule', 'claim-batch']);
  assert.deepEqual(f.translations, []);
  assert.equal(f.statements.length, 1);
  assert.deepEqual(JSON.parse(f.statements[0][1][0]), {...output, stages: {version: 1, distinctSeenItemIds: 0, publicRankingCandidates: 0}});
});

function semanticFixture({busy = false, throttled = false, empty = false, writeFails = false} = {}) {
  const source = readFileSync(new URL('../lib/semantic-index.ts', import.meta.url), 'utf8');
  const calls = [];
  const at = '2026-12-28T22:00:00Z';
  const items = [
    {id: 'private-test-marker-with-terms', terms: {entity: 'private-test-marker-span'}},
    {id: 'private-test-marker-without-terms', terms: {}},
    {id: 'private-test-marker-held', held: true, terms: {entity: 'private-test-marker-held-span'}},
  ];
  const pending = items.map(({id}) => ({id, revision: 'r'}));
  const db = {async query(sql, args) {
    calls.push([sql, args]);
    if (sql.includes('pg_try_advisory_xact_lock')) return {rows: [{acquired: !busy, snapshot: at}]};
    if (sql.includes("updated_at>now()")) return {rowCount: Number(throttled)};
    if (sql.includes('SELECT s.id,s.revision')) return {rows: empty ? [] : pending};
    if (sql.includes('pg_total_relation_size')) return {rows: [{bytes: 10}]};
    if (writeFails && sql.includes('INSERT INTO news_semantic_documents')) throw Error('transaction failed');
    return {rows: []};
  }};
  const refresh = runSource(source, 'refreshSemanticIndex', {
    tx: callback => callback(db),
    async semanticSourceRows(sameDb, ids, snapshot) {
      assert.equal(sameDb, db);
      assert.deepEqual(ids, pending.map(({id}) => id));
      assert.equal(snapshot, at);
      return items;
    },
    inspectBriefingEntries: async rows => ({entries: rows, keys: new Map()}),
    eligibleForWatch: item => !item.held,
    reportingKeys: () => ({family: 'fixture', origin: 'fixture', copy: 'fixture'}),
    storedSemanticTerms: item => item.terms,
    sourceName: () => 'Fixture', briefingPath: () => '/briefings/fixture',
  });
  return {refresh, calls, pending};
}

test('actual global semantic transaction reports eligible/parsed outcomes without an extra write or pair claim', async () => {
  const f = semanticFixture();
  assert.equal(await f.refresh(), 3);
  assert.equal(f.calls.length, 9);
  const inputs = JSON.parse(f.calls.find(([sql]) => sql.includes('INSERT INTO news_semantic_documents'))[1][0]);
  assert.deepEqual(inputs[2].terms, {});
  assert.equal(inputs[2].published_at, undefined, 'Withheld input stays without an eligible projection');
  const [sql, [raw]] = f.calls.at(-1);
  assert.match(sql, /INSERT INTO worker_state.+semantic-index/);
  assert.doesNotMatch(raw, /private-test-marker|pairs|ranking/);
  assert.deepEqual(JSON.parse(raw),
    {format: 2, caughtUp: true, processed: 3, stages: {version: 1, watchEligible: 2, projectedWithTerms: 1},
     lastWork: {version: 1, observedAt: '2026-12-28T22:00:00Z', processed: 3, watchEligible: 2, projectedWithTerms: 1}});
});

test('targeted, idle, locked and failed semantic attempts never overstate a global committed pass', async () => {
  const target = semanticFixture();
  assert.equal(await target.refresh(target.pending.map(({id}) => id)), 3);
  assert.equal(target.calls.length, 6);
  assert.ok(!target.calls.some(([sql]) => sql.includes('worker_state')));

  for (const [options, expectedCalls] of [[{busy: true}, 3], [{throttled: true}, 4]]) {
    const f = semanticFixture(options);
    assert.equal(await f.refresh(), null);
    assert.equal(f.calls.length, expectedCalls);
    assert.ok(!f.calls.some(([sql]) => sql.includes('INSERT')));
  }

  const empty = semanticFixture({empty: true});
  assert.equal(await empty.refresh(), 0);
  assert.equal(empty.calls.length, 7);
  const idleSql=empty.calls.at(-1)[0], idleData=JSON.parse(empty.calls.at(-1)[1][0]);
  assert.deepEqual(idleData.stages, {version: 1, watchEligible: 0, projectedWithTerms: 0});
  assert.equal(idleData.lastWork, undefined);
  assert.match(idleSql, /jsonb_build_object\('lastWork',worker_state.data->'lastWork'\)/);

  const failure = semanticFixture({writeFails: true});
  await assert.rejects(failure.refresh(), /transaction failed/);
  assert.ok(!failure.calls.some(([sql]) => sql.includes('INSERT INTO worker_state')));
});
