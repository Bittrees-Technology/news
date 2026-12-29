import assert from 'node:assert/strict';
import test from 'node:test';
import {publicationRoute, describeFile} from '../../lib/news-publication-authority.mjs';
import {compileRecentSemanticOverview} from '../../lib/news-semantic-recent-compiler.mjs';
import {selectSemanticArchiveRequest, semanticArchiveUrl, semanticRecentUrl, semanticRecentValidThrough} from '../../lib/news-semantic-archive-scope.mjs';

const day = 86_400_000_000;
const t = Date.parse('2026-12-27T12:00:00Z') * 1000;
const origin = 'https://feed.bittrees.org/semantic.json';
const enabled = {recentOverview: 'enrolled'};
const roster = [
  t - 10_000_000,
  t - 20_000_000,
  t - 30_000_000,
  t - 3 * day + 1,
  t - 50_000_000,
  t + 1,
];

function cut(at, {approval = null, translation = null, ready = false} = {}) {
  const members = roster.filter(published => published > at - 3 * day && published <= at);
  const recentEntry = roster.find(published => published > at) ?? null;
  const focal = members.slice(0, 2);
  return {
    url: semanticRecentUrl,
    sourceRevision: at === t ? '1'.repeat(64) : '2'.repeat(64),
    snapshotAtUs: at, policyValidThrough: Math.floor(at / 1000) + 60_000,
    ready, indexUpdatedAtMs: ready ? Math.floor(at / 1000) - 590_000 : null,
    approvalValidThroughUs: approval, translationValidThroughUs: translation,
    membership: {snapshotAtUs: at, count: members.length, oldestPublishedAtUs: Math.min(...members), nextPublishedAtUs: recentEntry},
    focus: {snapshotAtUs: at, reports: focal.length, publishedAtUs: focal},
    body: Buffer.from(JSON.stringify({window: '72h', coverage: {briefings: members.length}, ready,
      focus: {reports: focal.length}, connections: [], pairConnections: []}) + '\n'),
  };
}

test('recent enrollment is opt-in and shares no canonical scope with archive or legacy controls', () => {
  assert.deepEqual(selectSemanticArchiveRequest(semanticRecentUrl), {kind: 'legacy'});
  assert.deepEqual(selectSemanticArchiveRequest(semanticRecentUrl, enabled), {kind: 'publication', url: semanticRecentUrl});
  assert.deepEqual(selectSemanticArchiveRequest(semanticRecentUrl, {recentOverview: 'withheld'}), {kind: 'deny', status: 404});
  assert.deepEqual(selectSemanticArchiveRequest(semanticRecentUrl, {recentOverview: null}), {kind: 'deny', status: 503});
  assert.deepEqual(selectSemanticArchiveRequest(origin + '?window=72h&window=all&%76iew=%6Dap&view=vocabulary&term=ignored', enabled),
    {kind: 'publication', url: semanticRecentUrl});
  for (const suffix of ['?view=map', '?view=map&window=all&window=72h']) {
    assert.deepEqual(selectSemanticArchiveRequest(origin + suffix, enabled), {kind: 'publication', url: semanticArchiveUrl});
  }
  for (const suffix of ['?view=map&window=72h&source=nasa', '?view=map&window=72h&source=&source=nasa',
    '?view=map&window=&window=72h', '?view=vocabulary&view=map&window=72h', '?view=map&window=day', '?term=space&window=72h']) {
    assert.deepEqual(selectSemanticArchiveRequest(origin + suffix, enabled), {kind: 'legacy'});
    assert.throws(() => publicationRoute(origin + suffix));
  }
  for (const alias of [semanticRecentUrl.replace('https:', 'http:'), semanticRecentUrl.replace('feed.bittrees.org', 'news.bittrees.org'),
    semanticRecentUrl.replace('/semantic', '/watch-wire/semantic'), semanticRecentUrl.replace('/semantic.json?', '/semantic.json/?'),
    semanticRecentUrl + '#alias', semanticRecentUrl + '&discarded=' + 'x'.repeat(2048)]) {
    assert.deepEqual(selectSemanticArchiveRequest(alias, {...enabled, routesToSemanticOrigin: true}), {kind: 'deny', status: 404});
    assert.throws(() => publicationRoute(alias));
  }
  assert.equal(publicationRoute(semanticRecentUrl).audience, 'news:feed-semantic-recent-overview-reader');
});

test('same-count replacement one microsecond later denies a rounded lease until the next coherent cut', async () => {
  const before = cut(t), after = cut(t + 1);
  assert.equal(before.membership.count, 5);
  assert.equal(after.membership.count, 5);
  assert.notEqual(before.membership.oldestPublishedAtUs, after.membership.oldestPublishedAtUs);
  assert.deepEqual(before.body, after.body, 'Even identical body bytes do not certify the old source cut');
  await assert.rejects(compileRecentSemanticOverview(async () => before));
  let calls = 0;
  const current = await compileRecentSemanticOverview(async scope => {
    calls++;
    assert.equal(scope.url, semanticRecentUrl);
    return after;
  });
  assert.equal(calls, 1);
  assert.equal(current.sourceRevision, after.sourceRevision);
  assert.equal(current.snapshotAtUs, t + 1);
  assert.deepEqual(current.artifact, await describeFile(after.body));
  assert.deepEqual(Buffer.from(current.body), after.body);
  assert.ok(current.validThrough > Math.floor((t + 1) / 1000));
});

test('policy, focus, approval, translation and global membership each bound the recent lease', () => {
  const base = cut(t + 1);
  const nowMs = t / 1000;
  assert.equal(semanticRecentValidThrough({...base, policyValidThrough: nowMs + 4000}), nowMs + 4000);
  assert.equal(semanticRecentValidThrough(cut(t + 1, {ready: true})), nowMs + 10000);
  assert.equal(semanticRecentValidThrough(cut(t + 1, {approval: t + 5999, translation: t + 8000})), nowMs + 5);
  assert.equal(semanticRecentValidThrough(cut(t + 1, {approval: t + 8000, translation: t + 1999})), nowMs + 1);

  const membership = {...base.membership, oldestPublishedAtUs: t - 3 * day + 7999, nextPublishedAtUs: t + 9000};
  assert.equal(semanticRecentValidThrough({...base, membership}), nowMs + 7);
  const focus = {...base.focus, reports: 1, publishedAtUs: [t - day + 3999]};
  assert.equal(semanticRecentValidThrough({...base, membership, focus}), nowMs + 3);
  assert.equal(semanticRecentValidThrough({...base, approvalValidThroughUs: t + 1}), null);
  assert.equal(semanticRecentValidThrough({...base, translationValidThroughUs: undefined}), null);
});

test('projection holds on split cuts, false coverage or ranking scope, missing evidence and oversized bytes', async () => {
  const base = cut(t + 1);
  for (const candidate of [
    {...base, url: semanticArchiveUrl},
    {...base, sourceRevision: '0x' + base.sourceRevision},
    {...base, membership: {...base.membership, snapshotAtUs: t}},
    {...base, focus: {...base.focus, snapshotAtUs: t}},
    {...base, focus: {...base.focus, publishedAtUs: []}},
    {...base, membership: {...base.membership, nextPublishedAtUs: undefined}},
    {...base, membership: {...base.membership, oldestPublishedAtUs: t - 3 * day + 1}},
    {...base, body: Buffer.from(base.body.toString().replace('"briefings":5','"briefings":4'))},
    {...base, body: Buffer.from(base.body.toString().replace('"72h"','"all"'))},
    {...base, body: new Uint8Array(60_001)},
  ]) await assert.rejects(compileRecentSemanticOverview(async () => candidate));
});
