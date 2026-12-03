import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sources} from '../lib/catalog';
import {collectionMinutes} from '../lib/collection-policy';
import {liveReports} from '../lib/live-reports';
import {watchStories} from '../lib/watch-desk';

const now = Date.parse('2026-12-03T08:00:00Z');
const quake = sources.find(s => s.id === 'usgs-significant-earthquakes')!;
const github = sources.find(s => s.id === 'github-incidents')!;
const cloudflare = sources.find(s => s.id === 'cloudflare-incidents')!;
const occurrence = now - 7_200_000;
const update = now - 3_600_000;
const first = new Date(occurrence).toISOString();
const revised = new Date(update).toISOString();
const url = 'https://earthquake.usgs.gov/earthquakes/eventpage/test12345';

test('earthquake estimates keep one event URL, prefer the latest revision and reject unverified inputs', () => {
  const props = {type:'earthquake', status:'automatic', time:occurrence, updated:occurrence, url, place:'20 km east of a town', mag:5.2};
  const feature = (changes:Partial<typeof props>) => ({type:'Feature', id:'test12345', properties:{...props,...changes}});
  const feed = {type:'FeatureCollection',metadata:{generated:now},features:[
    feature({updated:update, status:'reviewed', mag:5.1}), feature({}), feature({type:'quarry blast'}),
    feature({url:'https://example.org/event'}), feature({updated:now+60_000,mag:6}),
  ]};
  const [report,...others] = liveReports(quake,JSON.stringify(feed),now);
  assert.equal(others.length,0);
  assert.equal(report.url,url);
  assert.equal(report.occurred,occurrence);
  assert.equal(report.updated,update);
  assert.match(report.title,/5\.1/);
  assert.match(report.evidence,/reviewed/);
  assert.throws(() => liveReports(quake,JSON.stringify({...feed,metadata:{generated:now-7_200_000}}),now));
  assert.deepEqual(liveReports(quake,JSON.stringify({...feed,features:[]}),now),[]);
});

test('incident recovery revises the original link and ignores tests, maintenance, other publishers and old reports', () => {
  const id = 'a123456789ab';
  const initial = {id, page_id:'page', status:'investigating', impact:'major', name:'Delayed webhooks',
    created_at:first, updated_at:first, components:[{name:'Webhooks'}], incident_updates:[{status:'investigating',display_at:first}]};
  const resolved = {...initial,status:'resolved',updated_at:revised,incident_updates:[...initial.incident_updates,{status:'resolved',display_at:revised}]};
  const feed = (incidents:unknown[]) => JSON.stringify({page:{id:'page',url:github.homepage},incidents});
  const [before] = liveReports(github,feed([initial]),now);
  const reports = liveReports(github,feed([initial,resolved,{...resolved,id:'b123456789ab',status:'scheduled'},
    {...resolved,id:'c123456789ab',page_id:'other'},{...resolved,id:'d123456789ab',status:'test'}]),now);
  assert.equal(reports.length,1);
  assert.equal(reports[0].url,before.url);
  assert.match(reports[0].title,/resolved/);
  assert.match(reports[0].evidence,/Webhooks/);
  assert.equal(reports[0].occurred,before.occurred);
  assert.deepEqual(liveReports(github,feed([resolved]),now+3*86400000),[]);
  assert.throws(() => liveReports(cloudflare,feed([resolved]),now));
  assert.throws(() => liveReports(github,'{}',now));
  for (const s of [github,cloudflare,quake]) assert.equal(collectionMinutes(s),5);
  assert.equal(collectionMinutes({kind:'rss',type:'article',pollMinutes:1}),15);
});

test('food alerts use the agency record and remove the previous risk statement on withdrawal', () => {
  const fsa = sources.find(s => s.id === 'uk-fsa-food-alerts')!;
  const alert = {notation:'FSA-AA-55-2026','@id':'http://data.food.gov.uk/food-alerts/id/FSA-AA-55-2026',
    title:'Manufacturer recalls named product',created:'2026-12-03',modified:first,
    status:{label:'Published'},problem:[{riskStatement:'The specified product contains undeclared milk.'}]};
  const feed = (items:unknown[]) => JSON.stringify({meta:{publisher:'Food Standards Agency'},items});
  const [before] = liveReports(fsa,feed([alert]),now);
  assert.match(before.evidence,/undeclared milk/);
  assert.equal(before.occurred,Date.parse(first));
  const records = liveReports(fsa,feed([alert,{...alert,modified:revised,status:{label:'Withdrawn'}},
    {...alert,'@id':'https://example.org/false-source'},{...alert,status:{label:'Draft'}}]),now);
  assert.equal(records.length,1);
  assert.equal(records[0].url,before.url);
  assert.match(records[0].title,/withdrawn/);
  assert.doesNotMatch(records[0].evidence,/undeclared milk/);
});

test('the watch desk highlights fresh confirmed events and holds stale, minor, preliminary or resolved reports', () => {
  const valid = {id:'a'.repeat(64), source_id:quake.id, title:'Magnitude 6.1 earthquake: sample location',
    excerpt:'USGS recorded a magnitude 6.1 earthquake at a recorded time. The agency classified this estimate as reviewed.',
    published_at:first, briefing_published_at:revised, date_basis:'provider_revision', publication_ready:true, topic:'Science',
    summary_kind:'excerpt', kind:'article', url, document:{briefing:{overview:'Verified fixture overview.'}}};
  const reason = (item:typeof valid, at=now) => watchStories([item],at)[0]?.breaking ?? null;
  assert.ok(reason(valid));
  assert.equal(reason({...valid,excerpt:valid.excerpt.replace('reviewed','automatic')}),null);
  assert.equal(reason({...valid,title:valid.title.replace('6.1','4.8')}),null);
  assert.equal(reason({...valid,publication_ready:false}),null);
  assert.equal(reason(valid,now+1),null);
  const outage = {...valid,source_id:github.id, title:'GitHub incident (identified): delays',
    excerpt:'GitHub marked this incident as identified with major impact. Affected component: Actions.'};
  assert.ok(reason(outage));
  assert.equal(reason({...outage,excerpt:outage.excerpt.replace('identified','resolved')}),null);
  assert.equal(reason({...outage,excerpt:outage.excerpt.replace('major','minor')}),null);
});
