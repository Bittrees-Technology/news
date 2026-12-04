import {test} from 'node:test';
import assert from 'node:assert/strict';
import Parser from 'rss-parser';
import {eventReason} from '../lib/editorial-priority';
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
  const [mapped]=watchStories([{...story,title:'EU discusses solar power'}],now);
  assert.equal(mapped.termGroups['European Union'],'Organizations');
  assert.equal(mapped.termGroups['Flooding'],'Climate');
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

const breakingCases = [
  ['Retailer discloses a data breach', 'The company said customer records were accessed without authorization.', 'cybersecurity · disclosed data breach'],
  ['Ransomware attack disrupts hospital network', 'The hospital confirmed appointments were suspended across three clinics.', 'cybersecurity · service disruption'],
  ['Vendor warns of actively exploited software flaw', 'Researchers confirmed attacks affecting the software.', 'cybersecurity · active exploitation'],
  ['Central bank cuts benchmark rate', 'The committee lowered its policy rate by 25 basis points.', 'finance · central bank rate decision'],
  ['Bank of Japan raises interest rates', 'The board raised the policy rate at its meeting.', 'finance · central bank rate decision'],
  ['ECB holds rates steady', 'The central bank left its benchmark rate unchanged.', 'finance · central bank rate decision'],
  ['Regulators seize Harbor Bank', 'The deposit insurer was appointed as receiver.', 'finance · bank failure or intervention'],
  ['Stock exchange halts all trading', 'The exchange activated its market-wide circuit breaker.', 'finance · market-wide trading halt'],
] as const;

test('cyber and financial events identify the reason on the wire and carry the Breaking RSS category',async()=>{
  for(const [title,excerpt,reason] of breakingCases){
    const row=watchStories([{...story,title,excerpt}],now)[0];
    assert.equal(row.breaking,reason,title);
    const rss=await new Parser().parseString(watchRss([row]));
    assert.ok(rss.items[0].categories?.includes('Breaking'),title);
  }
});

test('watch classification excludes unsupported or hypothetical cyber and financial reports',()=>{
  const examples=[
    ['Retailer discloses a data breach','The company launched a customer rewards program.'],
    ['Is the retailer reporting a data breach?','Customer records were stolen.'],
    ['Retailer discloses a data breach','No customer records were stolen.'],
    ['Exchange halts trading in Acme','No market-wide circuit breaker was triggered.'],
    ['Retailer reportedly confirms a data breach','Customer records were stolen.'],
    ['Retailer discloses a data breach','There is no evidence that customer records were exposed.'],
    ['Hospital confirms a ransomware attack','The hospital said services were never disrupted.'],
    ['Vendor patches a critical vulnerability','The vendor confirmed attacks were observed.'],
    ['Vendor warns of actively exploited flaw','Researchers said the bug could enable attacks.'],
    ['Fed cuts rates','Markets expected the board to cut its policy rate.'],
    ['Fed cuts rates','The committee raised the policy rate by 25 basis points.'],
    ['Retail bank cuts rates','The lender lowered its mortgage rate.'],
    ['Bank fails to file its annual report','The filing concerns insured deposits.'],
    ['Exchange halts trading in Acme','Trading in the company’s shares was suspended.'],
    ['Exchange tests its market-wide circuit breaker','The exchange tested a market-wide halt.'],
    ['Bitcoin jumps after speculation over a rate cut','Markets rallied sharply this morning.'],
    ['Sponsored: Retailer reports a data breach','Customer accounts were compromised.'],
  ];
  for(const [title,excerpt] of examples){
    assert.equal(watchStories([{...story,title,excerpt}],now)[0].breaking,null,title);
  }
});

test('new watch categories use the source clock and apply only to publishable stories',()=>{
  const limit=Date.parse(story.published_at)+2*3600000;
  for(const [title,excerpt,reason] of [breakingCases[0],breakingCases[3]]){
    const recent={...story,title,excerpt};
    assert.equal(watchStories([recent],limit)[0].breaking,reason);
    assert.equal(watchStories([recent],limit+1)[0].breaking,null);
    assert.equal(watchStories([recent],Date.parse(story.published_at)-1)[0].breaking,null);
    assert.equal(watchStories([{...recent,publication_ready:false}],now).length,0);
    assert.equal(watchStories([{...recent,quality_issue:'review'}],now).length,0);
    assert.equal(eventReason(recent),null);
  }
});

test('only a current source-confirmed FAA ground stop gets a Breaking label',()=>{
  const place='Example International (AAA)';
  const updated='2026-12-03T08:03:00.000Z';
  const ends='2026-12-03T09:00:00.000Z';
  const begins='2026-12-03T08:20:00.000Z';
  const lead='In its '+updated+' airport status update, the FAA listed ground stop for '+place+'. The FAA listed '+ends+' as the scheduled end.';
  const bulletin={...story,title:'FAA ground stop for '+place,source_id:'faa-traffic-advisories',
    published_at:updated,released_at:updated,date_basis:'provider_revision' as const,excerpt:lead};
  const reason='FAA issued a ground stop advisory';
  assert.equal(watchStories([bulletin],now)[0].breaking,reason);
  assert.match(watchRss(watchStories([bulletin],now)),/<category>Breaking<\/category>/);
  const withStart={...bulletin,excerpt:lead+' The FAA listed '+begins+' as the scheduled start.'};
  assert.equal(watchStories([withStart],Date.parse(begins)-1)[0].breaking,null);
  assert.equal(watchStories([withStart],Date.parse(begins))[0].breaking,reason);
  assert.equal(watchStories([withStart],Date.parse(ends))[0].breaking,null);
  for(const other of [{...bulletin,title:'FAA ground delay program for '+place},{...bulletin,source_id:'another-outlet'},
    {...bulletin,excerpt:lead.replace(place,'Elsewhere')},{...bulletin,excerpt:lead+' The FAA cancelled this advisory.'}]){
    assert.equal(watchStories([other],now)[0].breaking,null);
  }
  assert.equal(watchStories([{...bulletin,publication_ready:false}],now).length,0);
});
