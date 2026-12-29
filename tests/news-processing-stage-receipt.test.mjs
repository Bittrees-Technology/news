import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import test from 'node:test';

const updated_at = '2026-12-29T01:03:00Z';
const model = {id: 'news-models', updated_at, data: {completed: 6}};
const collection = {updated_at, data: {stages: {version: 1, distinctSeenItemIds: 12, publicRankingCandidates: 4}}};
const stage = {version: 1, watchEligible: 2, projectedWithTerms: 1};
const index = {id: 'semantic-index', updated_at, data: {format: 2, processed: 3, caughtUp: false, stages: stage, private: 'unused'}};

async function observe(rows) {
  const source = readFileSync(new URL('../lib/processing.ts', import.meta.url), 'utf8');
  const body = stripTypeScriptTypes(source.replace(/^import .*$/gm, '').replace(/^export /gm, ''));
  const sql = [];
  const pool = () => ({async query(text) {
    sql.push(text);
    if (text.includes("WHERE id='collection'")) return {rows: [collection]};
    if (text.includes("WHERE id IN ('news-models','semantic-index')")) return {rows};
    return {rows: []};
  }});
  const run = new Function('pool', 'queueHealth', 'stageMetrics', body + '\nreturn processingSnapshot;')(
    pool, async () => ({}), async () => ({}));
  const result = await run();
  assert.equal(sql.length, 6);
  assert.equal(sql.filter(query => query.includes('worker_state')).length, 2);
  assert.deepEqual(result.collection, collection);
  assert.deepEqual(result.workers, [model]);
  return result.semanticIndex;
}

test('existing processing snapshot returns counters from the same worker-state roundtrip', async () => {
  assert.deepEqual(await observe([model, index]),
    {updatedAt: updated_at, format: 2, processed: 3, caughtUp: false, watchEligible: 2, projectedWithTerms: 1});
});

test('missing, old or inconsistent semantic counters remain unknown', async () => {
  assert.equal(await observe([model]), null);
  assert.equal(await observe([model, {...index, data: {processed: 6}}]), null);
  assert.equal(await observe([model, {...index, data: {...index.data, stages: {...stage, projectedWithTerms: 3}}}]), null);
});
