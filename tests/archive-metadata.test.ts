import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import {pageMetadata, privateMetadata} from '../lib/seo';

const filename = 'archive/page.tsx';
const input = readFileSync(new URL('../app/archive/page.tsx', import.meta.url), 'utf8');
const source = ts.createSourceFile(filename, input, ts.ScriptTarget.Latest, true);
const metadata = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'generateMetadata');
assert(metadata, 'Archive route must define generateMetadata');

// Execute the route's actual metadata function with a stub pool. Importing the
// full page would also load the session and reader components.
const {outputText} = ts.transpileModule(metadata.getText(source).replace(/^export /, ''), {
  compilerOptions: {target: ts.ScriptTarget.ES2022},
});
const withPool = new Function('pool', 'pageMetadata', 'privateMetadata', `${outputText}\nreturn generateMetadata;`);

for (const fixture of [
  {name: 'listing'},
  {name: 'missing edition', id: 'missing'},
  {name: 'unpublished edition', id: 'draft', publishAt: new Date('2026-12-01T07:57Z')},
  {name: 'published edition', id: 'edition / UTC+1?', publishAt: new Date('2026-12-01T07:57Z'), published: true},
]) {
  test(`archive metadata for ${fixture.name}`, async () => {
    let queries = 0;
    const generateMetadata = withPool(() => ({
      async query(sql: string, values: string[]) {
        queries++;
        assert.equal(sql, 'SELECT publish_at FROM editions WHERE id=$1 AND published_at IS NOT NULL');
        assert.deepEqual(values, [fixture.id]);
        return {rows: fixture.published ? [{publish_at: fixture.publishAt}] : []};
      },
    }), pageMetadata, privateMetadata);

    const result = await generateMetadata({searchParams: Promise.resolve({id: fixture.id})});
    assert.equal(queries, fixture.id ? 1 : 0);
    if (!fixture.id) {
      assert.equal(result.alternates.canonical, 'https://news.bittrees.org/archive');
    } else if (fixture.published) {
      assert.equal(result.title, 'Edition 2026-12-01 07:57 UTC');
      assert.equal(result.alternates.canonical, 'https://news.bittrees.org/archive?id=' + encodeURIComponent(fixture.id));
    } else {
      assert.deepEqual(result, privateMetadata);
    }
  });
}
