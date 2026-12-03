import {test} from 'node:test';
import assert from 'node:assert/strict';
import Parser from 'rss-parser';
import {watchRss, watchStories, watchTerms} from '../lib/watch-desk';
import type {Coverage} from '../lib/coverage';

const now=Date.parse('2026-12-03T08:30:00Z');
const story={id:'a'.repeat(64),source_id:'un-news',kind:'article',topic:'General',summary_kind:'excerpt',
  title:'Council orders evacuation after flash floods',excerpt:'Residents affected by flash floods can evacuate to a shelter.',
  published_at:'2026-12-03T08:00:00Z',briefing_published_at:'2026-12-03T08:15:10.123Z',
  url:'https://example.org/report?x=1&y=2',publication:'A & B',publication_ready:true,
  document:{briefing:{overview:'Residents & officials identified a shelter.'}}};

test('the wire excludes held, private, incomplete and undatable briefings',()=>{
  const results=watchStories([story,{...story,publication_ready:false},{...story,owner_id:'private'},
    {...story,document:{}},{...story,quality_issue:'review'},{...story,cid:'broken-archive-reference'},{...story,published_at:'unknown'},{...story,url:'javascript:alert(1)'}],now);
  assert.equal(results.length,1);
  assert.ok(results[0].breaking);
  assert.equal(watchStories([story],now+3*3600000)[0].breaking,null);
  assert.equal(watchStories([{...story,title:'Could the council order evacuation?'}],now)[0].breaking,null);
});

test('word associations never supply story identity or break news on their own',()=>{
  assert.ok(watchTerms({...story,title:'EU discusses solar power'}).includes('European Union'));
  assert.ok(!watchTerms({...story,title:'Eu falo',excerpt:''}).includes('European Union'));
  const other={...story,id:'b'.repeat(64)};
  const group:Coverage={id:'reviewed-event',version:1,title:'Regional flooding',
    reports:[story,other].map(r=>({id:r.id,outlet:'Source',title:r.title,url:r.url,publishedAt:r.published_at,authors:[]})),claims:[]};
  assert.notEqual(watchStories([story,other],now)[0].thread,other.id);
  assert.equal(watchStories([{...story,coverage:group},{...other,coverage:group}],now)[1].thread,group.id);
  assert.equal(watchStories([{...story,coverage:group},{...other,coverage:group,publication_ready:false}],now)[0].thread,story.id);
});

test('RSS retains source credit, canonical links and stable IDs across corrections',async()=>{
  for(const title of [story.title,'Correction & update <confirmed>']){
    const [row]=watchStories([{...story,title}],now);
    const result=await new Parser().parseString(watchRss([row]));
    assert.equal(result.items.length,1);
    const entry=result.items[0];
    assert.equal(entry.guid,'tbn:'+story.id);
    assert.equal(entry.title,title);
    assert.equal(entry.link,'https://news.bittrees.org/story/'+story.id);
    assert.equal(entry.isoDate,'2026-12-03T08:15:10.000Z');
    assert.match(entry.content||'',/A &amp; B/);
    assert.ok(entry.categories?.includes('Flooding'));
  }
});
