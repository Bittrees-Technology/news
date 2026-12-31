import {Pool} from 'pg';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {officialReports} from '../../lib/official-alerts';
import {sources as catalogue} from '../../lib/catalog';
import {sourceEvidence} from '../../lib/source-evidence';
import {saveStory} from '../../lib/story-documents';
import {feedDisplay,publicFeedBatch} from '../../lib/public-feed';
import {briefingBatch,readBriefingListingSnapshot} from '../../lib/briefing-feed';
import {translationKey,translationStatus} from '../../lib/translation';
import {completedBriefings} from '../../lib/completed-briefings';
import {englishDigestItems} from '../../lib/digest-language';
import {watchRss,watchStories} from '../../lib/watch-desk';
import {matchingBriefingAppearanceRows,semanticSourceRows} from '../../lib/briefing-feed';
import {translationFingerprint} from '../../lib/translation-review';
import {briefingApprovedSql,briefingFingerprintSql,englishSourceIds,firstDraftPolicy} from '../../lib/briefing-semantic-review';
import {publisherFamily} from '../../lib/diversity-shadow';
import {checkBriefingListingJournal} from './briefing-listing-journal';
import {checkBriefingListingPrecision} from './briefing-listing-precision';
import {checkBriefingListingEnrollment} from './briefing-listing-enrollment';
import {checkBriefingListingTranslationClock} from './briefing-listing-translation-clock';
import {checkBriefingListingStoryClaim} from './briefing-listing-story-claim';
import {checkBriefingListingEditorialRoute} from './briefing-listing-editorial-route';

if(!process.env.DATABASE_URL)throw Error('Set DATABASE_URL to a disposable local PostgreSQL database');
const p=new Pool({connectionString:process.env.DATABASE_URL}),d=await p.connect();
// This fixture runs every request on one dedicated connection in an outer
// rollback. RELEASE alone keeps cursors open across simulated requests, so
// mirror the cursor cleanup that a real reader COMMIT performs.
const savepoints:Record<string,string>={
 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'SAVEPOINT save_draft',
 BEGIN:'SAVEPOINT save_draft',
 COMMIT:'CLOSE ALL; RELEASE SAVEPOINT save_draft',
 ROLLBACK:'ROLLBACK TO SAVEPOINT save_draft',
};
(globalThis as any).newsPool={query:d.query.bind(d),connect:async()=>({query:(sql:string,args?:any[])=>d.query(savepoints[sql]||sql,args),release:()=>{}})};
try{
 await d.query('BEGIN');
 await d.query(`CREATE TEMP TABLE items(id text PRIMARY KEY,source_id text,authors text[],topic text,tags text[],kind text,title text,url text,excerpt text,summary text,summary_kind text,published_at timestamptz,fetched_at timestamptz,released_at timestamptz,date_basis text,observation_period text,source_context text,owner_id uuid,publication text)`);
 await d.query(`CREATE TEMP TABLE story_documents(item_id text PRIMARY KEY,document jsonb,cid text,generated_at timestamptz,pinned_at timestamptz)`);
 await d.query(`CREATE TEMP TABLE briefing_versions(item_id text,document jsonb,cid text,created_at timestamptz)`);
 await d.query(`CREATE TEMP TABLE translations(key text,payload jsonb,result jsonb,status text,completed_at timestamptz)`);
 await d.query(`CREATE TEMP TABLE quality_reviews(task text,artifact_id text,category text,note text,reviewed_at timestamptz)`);
 await d.query('CREATE TEMP TABLE news_briefing_translation_origins(translation_key text PRIMARY KEY,item_id text NOT NULL)');
 await d.query('ALTER TABLE story_documents ADD COLUMN error text,ADD COLUMN claimed_at timestamptz,ADD COLUMN lease uuid,ADD COLUMN attempts int,ADD COLUMN available_at timestamptz');
 await d.query('CREATE TEMP TABLE public_job_claims(lease uuid PRIMARY KEY)');
 await d.query('CREATE TEMP TABLE public_job_events(lease uuid,event text,PRIMARY KEY(lease,event))');
 const snapshot='2026-11-27T12:00:00Z';
 const briefing={overview:'A complete briefing describing the facts reported by the publisher.',points:['The original source provides the reported details.'],context:'The source provides the available background.',limitations:'Further independent details were not available.'};
 for(let n=1;n<=45;n++){
  const id=n.toString(16).padStart(64,'0'),i={id,title:'English fixture '+n,kind:'article',source_id:'bbc-world',excerpt:'A source excerpt providing evidence.',source_context:null};
  await d.query(`INSERT INTO items(id,source_id,authors,topic,tags,kind,title,url,excerpt,summary_kind,published_at,fetched_at) VALUES($1,'bbc-world','{}','World','{}','article',$2,'https://example.org/'||$1,$3,'excerpt',$4::timestamptz-($5||' minutes')::interval,$4::timestamptz-interval '1 day')`,[id,i.title,i.excerpt,snapshot,n]);
  // Five are missing a briefing, one has changed evidence, and one has an incomplete briefing.
  if(n<=5)continue;
  const evidence=sourceEvidence(i);if(n===6)evidence.revision='stale';
  const doc={title:i.title,kind:i.kind,source:{url:'https://example.org/'+id,authors:[]},evidence,briefing:n===7?{overview:'Incomplete'}:briefing};
  await d.query('INSERT INTO story_documents VALUES($1,$2,NULL,$3::timestamptz-($4||\' minutes\')::interval)',[id,JSON.stringify(doc),snapshot,n]);
 }
 const id='f'.repeat(64), pt={id,title:'O governo anunciou um plano',kind:'article',source_id:'eco',excerpt:'O governo anunciou uma nova medida.',source_context:null};
 await d.query(`INSERT INTO items(id,source_id,authors,topic,tags,kind,title,url,excerpt,summary_kind,published_at,fetched_at) VALUES($1,'eco','{}','World','{}','article',$2,'https://example.org/pt',$3,'excerpt',$4::timestamptz-interval '46 minutes',$4::timestamptz-interval '1 day')`,[id,pt.title,pt.excerpt,snapshot]);
 const ptDoc={title:pt.title,kind:'article',source:{url:'https://example.org/pt',authors:[]},evidence:sourceEvidence(pt),briefing};
 await d.query("INSERT INTO story_documents VALUES($1,$2,NULL,$3::timestamptz-interval '46 minutes')",[id,JSON.stringify(ptDoc),snapshot]);
 const fp=(await d.query(`SELECT ${briefingFingerprintSql('i','s.document')} AS fp FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[id])).rows[0].fp;
 await d.query("INSERT INTO quality_reviews VALUES('briefing_semantics',$1,'briefing_approved',$2)",[id,fp+':reviewed']);
 const key=translationKey(pt as any),payload={title:pt.title,summary:pt.excerpt},result={language:'pt',title:'Government announces a plan',summary:'The government announced a new measure.',model:'fixture'};
 await d.query("INSERT INTO translations VALUES($1,$2,$3,'done')",[key,JSON.stringify(payload),JSON.stringify(result)]);
 assert.ok(!(await publicFeedBatch(snapshot)).items.some(i=>i.id===id));
 await d.query("INSERT INTO quality_reviews VALUES('translation',$1,'translation_approved',$2)",[key,JSON.stringify({fingerprint:translationFingerprint(key,payload,result)})]);
 assert.ok((await publicFeedBatch(snapshot,(30).toString(16).padStart(64,'0'))).items.some(i=>i.id===id));
 // A cleared translation alone does not release a draft written under the old policy.
 await d.query("DELETE FROM quality_reviews WHERE task='briefing_semantics' AND artifact_id=$1",[id]);
 assert.equal((await briefingBatch(null,id,snapshot)).entries.length,0);
 const lease='00000000-0000-4000-8000-000000000001';
 await d.query('UPDATE story_documents SET lease=$2,claimed_at=now() WHERE item_id=$1',[id,lease]);
 const request={id,lease,model:'fixture',briefing};
 assert.deepEqual(await saveStory(request),ptDoc,'retry preserves the original publication policy');
 await d.query('UPDATE story_documents SET document=NULL WHERE item_id=$1',[id]);
 assert.equal((await saveStory(request)).publicationPolicy,firstDraftPolicy);
 const archive=await d.query(`SELECT ${briefingApprovedSql('i','s.document','$2')} AS allowed FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[id,englishSourceIds]);
 assert.equal(archive.rows[0].allowed,false,'a first draft does not grant archival approval');
 const release='2026-11-27T11:58:00.000000Z';
 await d.query("UPDATE translations SET completed_at='2026-11-27T11:57:00Z' WHERE key=$1",[key]);
 await d.query('UPDATE quality_reviews SET reviewed_at=$2 WHERE artifact_id=$1',[key,release]);
 const row=(await d.query('SELECT * FROM items WHERE id=$1',[id])).rows[0];
 const compilerSnapshot=new Date(snapshot).toISOString();
 const readChanged=(changedIds:string[])=>readBriefingListingSnapshot(async db=>{
  // A synthetic cut on the same connection. Production has no all-writer journal.
  assert.equal((await db.query('SELECT 1 AS proof')).rows[0].proof,1);
  return {snapshot:compilerSnapshot,selectionThrough:compilerSnapshot.replace('Z','000Z'),changedIds,sourceRevision:'1'.repeat(64),priorSourceRevision:'0'.repeat(64),
   sequence:2,invalidateRetained:false,policyDigest:'2'.repeat(64)};
 });
 async function checkPublication(visible:boolean){
  const expected=visible?[result.title]:[];
  const website=await feedDisplay([row]);
  const reader=(await briefingBatch(null,id,snapshot)).entries.filter(i=>i.id===id);
  const source=(await readChanged([id])).entries;
  assert.deepEqual(source.map(i=>[i.id,i.title,i.briefing_published_at,i.cid]),
   reader.map(i=>[i.id,i.title,i.briefing_published_at,i.cid]));
  assert(source.every(i=>i.source_context===undefined));
  const wire=(await briefingBatch(null,null,snapshot,'watch','eco')).entries;
  const [receipt]=await translationStatus([key]);
  const candidates=await completedBriefings([row]);
  const email=englishDigestItems(candidates.map(i=>({...i,translation_key:key,translation:receipt?.result,translation_status:receipt?.status,translation_reviewed:receipt?.status==='done'})));
  for(const rows of [website,reader,wire,email])assert.deepEqual(rows.map(i=>i.title),expected);
  const rss=watchRss(watchStories(wire,Date.parse(snapshot)));
  assert.equal(rss.includes('tbn:'+id),visible);
  if(visible){assert.equal(reader[0].briefing_published_at,release);assert.equal(wire[0].briefing_published_at,release);}
 }
 assert.equal((await briefingBatch(null,id,snapshot)).entries.length,1);
 assert.equal((await readChanged([id])).entries.length,0,'A legacy approval does not establish a dormant release origin');
 await d.query('INSERT INTO news_briefing_translation_origins VALUES($1,$2)',[key,'0'.repeat(64)]);
 assert.equal((await readChanged([id])).entries.length,0,'The same translation key cannot authorize another item');
 await d.query('UPDATE news_briefing_translation_origins SET item_id=$2 WHERE translation_key=$1',[key,id]);
 await checkPublication(true);
 assert.equal((await briefingBatch(null,id,'2026-11-27T11:57:59Z')).entries.length,0);
 async function setTranslation(value:object,approve:boolean){
  await d.query('UPDATE translations SET result=$2 WHERE key=$1',[key,JSON.stringify(value)]);
  await d.query("UPDATE quality_reviews SET category=$2,note=$3 WHERE task='translation' AND artifact_id=$1",[key,approve?'translation_approved':'translation_rejected',JSON.stringify({fingerprint:translationFingerprint(key,payload,value)})]);
 }
 await setTranslation({language:'en',model:'fixture'},true);await checkPublication(false);
 await d.query("UPDATE translations SET status='pending' WHERE key=$1",[key]);await checkPublication(false);
 await d.query("UPDATE translations SET status='done' WHERE key=$1",[key]);
 await setTranslation({...result,summary:' '},true);await checkPublication(false);
 await setTranslation(result,false);await checkPublication(false);
 await setTranslation(result,true);
 await d.query("UPDATE translations SET result=jsonb_set(result,'{summary}',to_jsonb('Changed after review.'::text)) WHERE key=$1",[key]);
 await checkPublication(false);
 await setTranslation(result,true);
 await d.query("INSERT INTO quality_reviews VALUES('briefing_semantics',$1,'briefing_rejected','editorial hold')",[id]);
 await checkPublication(false);
 await d.query('DELETE FROM items WHERE id=$1',[id]);await d.query('DELETE FROM story_documents WHERE item_id=$1',[id]);
 const first=await publicFeedBatch(snapshot),second=await publicFeedBatch(snapshot,first.next);
 assert.equal(first.items.length,30);assert.equal(second.items.length,8);assert.equal(second.next,null);
 assert.equal(new Set([...first.items,...second.items].map(i=>i.id)).size,38);
 assert.ok(first.items.every(i=>i.publication_ready&&i.briefing_preview===briefing.overview));
 const missing=(1).toString(16).padStart(64,'0');assert.equal((await briefingBatch(null,missing,snapshot)).entries.length,0);
 const current=await briefingBatch(null,null,snapshot);assert.equal(current.entries.length,8);assert.ok(current.entries.every(i=>i.document?.briefing?.overview===briefing.overview));
 const englishId=current.entries[0].id;
 await d.query('UPDATE story_documents SET document=NULL,lease=$2,claimed_at=now() WHERE item_id=$1',[englishId,lease]);
 const englishDraft=await saveStory({...request,id:englishId});
 assert.equal(englishDraft.publicationPolicy,firstDraftPolicy);
 assert.equal((await briefingBatch(null,englishId,snapshot)).entries[0]?.id,englishId,'a new English first draft can publish immediately');
 // Account for actual PostgreSQL text DataRow bytes on this disposable connection.
 const wire=(d as any).connection;
 async function dataBytes<T>(run:()=>Promise<T>){
  let bytes=0;
  const count=({fields}:{fields:(string|null)[]})=>{
   bytes+=7+fields.reduce((n,field)=>n+4+(field===null?0:Buffer.byteLength(field)),0);
  };
  wire.on('dataRow',count);
  try{return {rows:await run(),bytes};}finally{wire.off('dataRow',count);}
 }
 const watchHead=await briefingBatch(null,null,snapshot,'watch','bbc-world');
 const head=watchHead.entries[0];
 const beforeHistory=head.briefing_published_at+'~'+head.id;
 const timedHistory=await dataBytes(()=>briefingBatch(beforeHistory,null,snapshot,'watch','bbc-world'));
 const publicHistory=await dataBytes(()=>briefingBatch(beforeHistory,null,snapshot,'watch','bbc-world',false));
 assert.ok(timedHistory.rows.entries.some(row=>typeof row.briefing_drafted_at==='string'));
 assert.deepEqual(publicHistory.rows,{
  ...timedHistory.rows,
  entries:timedHistory.rows.entries.map(({briefing_drafted_at,...entry})=>entry),
 });
 assert.ok(publicHistory.bytes<timedHistory.bytes,'History needs the release clock but not the draft timestamp');
 console.log('Watch History draft projection bytes',JSON.stringify({before:timedHistory.bytes,after:publicHistory.bytes}));
 const shown=new Map<string,unknown>((await briefingBatch(null,englishId,snapshot)).entries.map(i=>[i.id,i.document]));
 assert.equal(shown.size,1);
 const baseline=async(map:ReadonlyMap<string,unknown>)=>(await semanticSourceRows(d,[...map.keys()],snapshot))
  .filter(row=>row.briefing_drafted_at&&isDeepStrictEqual(row.document,map.get(row.id)))
  .map(row=>({id:row.id,draft:row.briefing_drafted_at,approval:row.briefing_published_at}));
 const before=await dataBytes(()=>baseline(shown));
 const after=await dataBytes(()=>matchingBriefingAppearanceRows(d,shown,snapshot));
 assert.equal(before.rows.length,1);
 assert.deepEqual(after.rows,before.rows);
 const wrong=new Map(shown);
 wrong.set(englishId,{...(shown.get(englishId) as object),title:'Different served display'});
 assert.deepEqual(await matchingBriefingAppearanceRows(d,wrong,snapshot),await baseline(wrong));
 assert.deepEqual(await matchingBriefingAppearanceRows(d,wrong,snapshot),[]);
 const parsed=shown.get(englishId) as Record<string,unknown>;
 const reversed=new Map([[englishId,Object.fromEntries(Object.entries(parsed).reverse())]]);
 assert.deepEqual(await matchingBriefingAppearanceRows(d,reversed,snapshot),before.rows);
 const unavailable=new Map([[('a'.repeat(64)),parsed]]);
 assert.deepEqual(await matchingBriefingAppearanceRows(d,unavailable,snapshot),[]);
 const outbound=4+Buffer.byteLength(JSON.stringify([...shown].map(([id,document])=>({item_id:id,shown:document}))));
 console.log('Briefing appearance protocol bytes',JSON.stringify({resultBefore:before.bytes,resultAfter:after.bytes,additionalRequestValue:outbound}));
 assert(after.bytes+outbound<before.bytes,'Fixture must reduce combined payload even with the added request document');
 await d.query('SAVEPOINT legacy_appearance_number');
 await d.query(`UPDATE story_documents SET document=jsonb_set(document,'{legacyNumericField}','9007199254740993'::jsonb)
  WHERE item_id=$1`,[englishId]);
 const legacy=new Map<string,unknown>((await briefingBatch(null,englishId,snapshot)).entries.map(i=>[i.id,i.document]));
 const legacyMatch=await dataBytes(()=>matchingBriefingAppearanceRows(d,legacy,snapshot));
 assert.equal(legacyMatch.rows.length,1);
 assert.deepEqual(legacyMatch.rows,await baseline(legacy),'Numeric representation fallback preserves the earlier JS comparison');
 assert(legacyMatch.bytes>after.bytes,'Fallback came from the same statement');
 await d.query('ROLLBACK TO SAVEPOINT legacy_appearance_number');
 await d.query('RELEASE SAVEPOINT legacy_appearance_number');

 const next=await briefingBatch(current.next,null,snapshot);assert.equal(next.entries.length,8);assert.equal(new Set([...current.entries,...next.entries].map(i=>i.id)).size,16);
 // A dense held backlog advances the scan cursor without leaking filler or looping.
 for(let n=0;n<121;n++){
  const held=(1000+n).toString(16).padStart(64,'0');
  await d.query(`INSERT INTO items(id,source_id,authors,topic,tags,kind,title,url,excerpt,summary_kind,published_at,fetched_at) VALUES($1,'bbc-world','{}','World','{}','article','Pending source','https://example.org/'||$1,'Pending evidence','excerpt',$2::timestamptz-interval '1 second'-($3||' milliseconds')::interval,$2::timestamptz-interval '1 day')`,[held,snapshot,n]);
 }
 const heldPage=await publicFeedBatch(snapshot);assert.equal(heldPage.items.length,0);assert.ok(heldPage.next);
 const afterHeld=await publicFeedBatch(snapshot,heldPage.next);assert.equal(afterHeld.items.length,30);
 assert.ok(afterHeld.items.every(i=>i.publication_ready&&i.briefing_preview));
 // Snapshot isolation and private ownership still apply after readiness filtering.
 const readyId=(8).toString(16).padStart(64,'0');
 await d.query("UPDATE items SET fetched_at=$2::timestamptz+interval '1 second' WHERE id=$1",[readyId,snapshot]);
 assert.ok(!(await publicFeedBatch(snapshot,heldPage.next)).items.some(i=>i.id===readyId));
 await d.query("UPDATE items SET fetched_at=$2::timestamptz-interval '1 day',owner_id='00000000-0000-0000-0000-000000000001' WHERE id=$1",[readyId,snapshot]);
 assert.equal((await briefingBatch(null,readyId,snapshot)).entries.length,0);
 assert.equal((await readChanged([readyId])).entries.length,0);
 const bootstrap=await readBriefingListingSnapshot(async()=>({
  snapshot:compilerSnapshot,selectionThrough:compilerSnapshot.replace('Z','000Z'),changedIds:null,sourceRevision:'1'.repeat(64),priorSourceRevision:null,
  sequence:1,invalidateRetained:false,policyDigest:'2'.repeat(64),
 }));
 const readerHistory=[];
 let position:string|null=null;
 do{
  const page=await briefingBatch(position,null,compilerSnapshot);
  position=page.next;
  readerHistory.push(...page.entries.map(i=>[i.id,i.briefing_published_at,i.cid]));
 }while(position);
 assert.deepEqual(bootstrap.entries.map(i=>[i.id,i.briefing_published_at,i.cid]),readerHistory);
 assert.equal(bootstrap.entries.length,37);
 const archivedId=(9).toString(16).padStart(64,'0'),archiveCid='b'+'c'.repeat(58);
 await d.query("INSERT INTO briefing_versions(item_id,document,cid,created_at) SELECT item_id,document,$2,generated_at FROM story_documents WHERE item_id=$1",[archivedId,archiveCid]);
 const stillCurrent=await readChanged([archivedId]);
 assert.equal(stillCurrent.entries[0].cid,null,'Current unpinned document shadows archive');
 await d.query("UPDATE story_documents SET document=jsonb_set(document,'{evidence,revision}',to_jsonb('stale'::text)) WHERE item_id=$1",[archivedId]);
 assert.equal((await readChanged([archivedId])).entries.length,0,'Held current revision cannot revive archive');
 await d.query("DELETE FROM story_documents WHERE item_id=$1",[archivedId]);
 const savedArchive=(await readChanged([archivedId])).entries[0];
 assert.equal(savedArchive.cid,archiveCid);
 assert.equal(savedArchive.url,'https://example.org/'+archivedId);
 assert.equal(savedArchive.briefing_published_at,(await briefingBatch(null,archivedId,compilerSnapshot)).entries[0].briefing_published_at);

 await d.query("UPDATE items SET owner_id=NULL WHERE id=$1",[readyId]);
 // Category selection precedes the page limit.
 await d.query("UPDATE items SET kind='podcast' WHERE id BETWEEN $1 AND $2",[(10).toString(16).padStart(64,'0'),(24).toString(16).padStart(64,'0')]);
 const podcasts=await publicFeedBatch(snapshot,null,'podcasts');assert.equal(podcasts.items.length,15);assert.ok(podcasts.items.every(i=>i.kind==='podcast'));
 await d.query('DELETE FROM quality_reviews');await d.query('DELETE FROM translations');await d.query('DELETE FROM story_documents');await d.query('DELETE FROM items');
 const sources=['bbc-world','bbc-europe','bbc-business','the-guardian-world','the-guardian-economics','al-jazeera','propublica','techdirt','times-of-israel'];
 let number=2000;
 for(const source of sources)for(let k=0;k<3;k++){
  const id=(++number).toString(16).padStart(64,'0'),i={id,title:'English report '+number,kind:'article',source_id:source,excerpt:'A source excerpt providing evidence.',source_context:null};
  await d.query(`INSERT INTO items(id,source_id,authors,topic,tags,kind,title,url,excerpt,summary_kind,published_at,fetched_at) VALUES($1,$2,'{}','World','{}','article',$3,'https://example.org/'||$1,$4,'excerpt',$5::timestamptz-interval '10 minutes'-($6||' seconds')::interval,$5::timestamptz-interval '1 day')`,[id,source,i.title,i.excerpt,snapshot,number-2000]);
  const doc={title:i.title,kind:i.kind,source:{url:'https://example.org/'+id,authors:[]},evidence:sourceEvidence(i),briefing};
  await d.query('INSERT INTO story_documents VALUES($1,$2,NULL,$3::timestamptz-interval \'10 minutes\')',[id,JSON.stringify(doc),snapshot]);
 }
 const balanced=await publicFeedBatch(snapshot,null,'news',true),full=await publicFeedBatch(snapshot,null,'news',false);
 const familyCount=new Set(full.items.map(publisherFamily)).size;
 assert.equal(full.items.length,sources.length*3);assert.equal(balanced.items.length,familyCount*2);
 for(const family of new Set(balanced.items.map(publisherFamily)))assert.equal(balanced.items.filter(i=>publisherFamily(i)===family).length,2);
 // Exercise the same provider revision, source excerpt and approval path used by the public desk.
 const airportSource=catalogue.find(s=>s.id==='faa-traffic-advisories')!;
 const issued='2026-11-27T11:00:00Z', updated='2026-11-27T11:30:00Z';
 const event={id:'d635db1f-d5dd-4b56-9051-6ba27bbdf9cb',airportId:'AAA',issuedDate:issued,updatedAt:updated,
  startTime:updated,endTime:'2026-11-27T12:15:00Z'};
 const [stop]=await officialReports(airportSource,JSON.stringify([{airportId:'AAA',groundDelay:null,groundStop:event}]),Date.parse(snapshot));
 const airportId='a'.repeat(64), airportItem={title:stop.title,kind:airportSource.type,source_id:airportSource.id,excerpt:stop.evidence};
 await d.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,summary_kind,published_at,released_at,date_basis,fetched_at)
  VALUES($1,$2,'World',$3,$4,$5,$6,'excerpt',$7,$8,'provider_revision',$8)`,
  [airportId,airportSource.id,airportItem.kind,stop.title,stop.url,stop.evidence,new Date(stop.occurred),new Date(stop.updated)]);
 const airportDoc={title:stop.title,kind:airportItem.kind,source:{url:stop.url,authors:[]},evidence:sourceEvidence(airportItem),briefing};
 await d.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,$3)',[airportId,airportDoc,snapshot]);
 const publishedStop=(await briefingBatch(null,null,snapshot,'watch',airportSource.id)).entries;
 const stopStories=watchStories(publishedStop,Date.parse(snapshot));
 assert.equal(stopStories.length,1);
 assert.equal(stopStories[0].breaking,'FAA issued a ground stop advisory');
 assert.match(watchRss(stopStories),/<category>Breaking<\/category>/);
 assert.equal(watchStories(publishedStop,Date.parse(event.endTime))[0].breaking,null);
 console.log('PASS: completed publication, bounded pagination, dense held backlog, snapshot and privacy, category and publisher balance.');
 await checkBriefingListingJournal(p);
 await checkBriefingListingPrecision(p);
 await checkBriefingListingEnrollment(p);
 await checkBriefingListingTranslationClock(p);
 await checkBriefingListingStoryClaim(p);
 await checkBriefingListingEditorialRoute(p);
}finally{await d.query('ROLLBACK');d.release();await p.end();delete (globalThis as any).newsPool;}
