import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sources} from '../lib/catalog';
import {rssItems} from '../lib/collect';

const now = '2026-12-03T08:00:00Z';
const yesterday = '2026-12-02T14:00:00Z';
const atom = (entries: string) => '<feed xmlns="http://www.w3.org/2005/Atom">' + entries + '</feed>';
function entry(url: string, evidence: string, published = true) {
  return `<entry><title>Publisher report</title><link rel="alternate" href="${url}"/>
    <updated>${yesterday}</updated>${published ? `<published>${yesterday}</published>` : ''}
    <author><name>Researcher A</name></author><author><name>Researcher B</name></author>${evidence}</entry>`;
}

test('PLOS intake keeps attributed research abstracts, skips byline-only notices and prevents duplicate stories', async () => {
  const source = sources.find(s => s.id === 'plos-one')!;
  const original = 'https://journals.plos.org/plosone/article?id=10.1371/journal.pone.';
  const byline = '<p>by Researcher A, Researcher B</p>';
  const content = (body: string) => '<content type="html"><![CDATA[' + byline + body + ']]></content>';
  const good = Array.from({length: 22}, (_, i) => entry(original + i, content('<p>Measured research result.</p>')));
  const body = atom([
    entry(original + '75', content('')),
    entry('https://journals.plos.org/plosone/article/asset?id=10.1371/journal.pone.81', content('Attachment.')),
    entry('https://elsewhere.example/plosone/article?id=10.1371/journal.pone.8', content('Syndication.')),
    ...good, good[0],
  ].join(''));
  const rows = await rssItems(source, body, now, undefined, source);
  assert.equal(rows.length, 22);
  assert.ok(rows.every(i => i.publication === 'PLOS ONE' && i.excerpt === 'Measured research result.'));
  assert.deepEqual(rows[0].authors, ['Researcher A', 'Researcher B']);
  const repeated = await rssItems(source, body, now, undefined, source);
  assert.deepEqual(repeated.map(i => i.id), rows.map(i => i.id));
});

test('CMA admits attributed news and distinguishes an Atom update from first publication', async () => {
  const source = sources.find(s => s.id === 'uk-cma-news')!;
  const evidence = '<summary>The regulator published its findings.</summary>';
  const body = atom([
    entry('https://www.gov.uk/government/publications/supporting-document', evidence, false),
    entry('https://www.gov.uk/government/news/new-report', evidence, false),
    entry('https://www.gov.uk/government/news/dated-release', evidence),
  ].join(''));
  const rows = await rssItems(source, body, now, undefined, source);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].date_basis, 'source_update');
  assert.equal(rows[0].publication, source.name);
  assert.equal(rows[1].date_basis ?? 'publication', 'publication');
});
