// Optional offline comparison with #67. Neither variant contacts the network.
import assert from 'node:assert/strict';import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';import {build} from 'esbuild';
import {withLocalReaderDatabase} from './local-reader-database.mjs';
import {wireMeter,emptyBytes,addBytes} from './local-pg-bytes.mjs';
import {watchRoute} from './local-watch-route.mjs';
import {schema} from '../../lib/db.ts';import {sourceEvidence} from '../../lib/source-evidence.ts';
import {watchRss,watchStories} from '../../lib/watch-desk.ts';
import {briefingBatch} from '../../lib/briefing-feed.ts';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review.ts';
import {translationFingerprint} from '../../lib/translation-review.ts';import {translationKey} from '../../lib/translation.ts';
const base='cbc5a0f3510a6453d927c995db7993ebc8e567a8';
const baseline=await build({bundle:true,format:'cjs',write:false,platform:'node',packages:'external',
 stdin:{contents:execFileSync('git',['show',base+':lib/briefing-feed.ts'],{encoding:'utf8'}),resolveDir:process.cwd()+'/lib',loader:'ts'}});
const m={exports:{}};new Function('module','exports','require',baseline.outputFiles[0].text)(m,m.exports,createRequire(import.meta.url));
await withLocalReaderDatabase(async({db,url})=>{
 process.env.DATABASE_URL=url;await db.query(schema);
 const at='2026-03-01T10:00:00.000Z',actor='00000000-0000-4000-8000-000000000001';await db.query('INSERT INTO accounts(id) VALUES($1)',[actor]);
 for(let n=1;n<=105;n++){
  const id=n.toString(16).padStart(64,'0'),f=n===101,source_id=f?'eco':'bbc-world',kind='article',title=f?'Jardim aberto':'Garden bulletin '+n,
   excerpt=(f?'Jardim aberto à comunidade.':'Collected evidence about the public garden. ')+(n%3===0?'':('Vegetation and planting. '.repeat(125))),
   source_context=n%3===2?excerpt+' Additional details.':n%3===0?null:excerpt,
   t=new Date(Date.parse(at)-50000+n).toISOString(),i={id,title,source_id,kind,excerpt,source_context,fetched_at:t};
  const d={version:2,id,kind,title,publicationPolicy:'first-draft-v1',evidence:sourceEvidence(i),source:{url:'https://example.invalid/'+n,publication:'Fixture',authors:[],publishedAt:t},briefing:{overview:'Residents can visit the newly opened public garden this week.',points:['The garden opened.'],context:'The garden is a public space.',limitations:'The notice did not include visitor numbers.'}};
  await db.query('INSERT INTO items(id,source_id,kind,title,topic,excerpt,source_context,url,fetched_at,published_at,owner_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10)',[id,source_id,kind,title,'World',excerpt,source_context,d.source.url,t,n===105?actor:null]);
  // One current copy shadows a still retained archive; one entry is archive-only.
  const cid='bafy'+'a'.repeat(40)+n.toString(2).padStart(8,'0').replaceAll('0','b').replaceAll('1','c');
  if(n!==99)await db.query('INSERT INTO story_documents(item_id,document,cid,pinned_at,generated_at) VALUES($1,$2,$3,$4,$4)',[id,d,cid,t]);
  await db.query('INSERT INTO briefing_versions(item_id,document,cid,short_id,created_at) VALUES($1,$2,$3,right($3,20),$4)',[id,d,cid,t]);
  await db.query(`INSERT INTO quality_reviews(task,artifact_id,category,actor,note,reviewed_at) SELECT 'briefing_semantics',i.id,$2,$3,${briefingFingerprintSql('i','v.document')},$4 FROM items i JOIN briefing_versions v ON v.item_id=i.id WHERE i.id=$1`,[id,n===103?'briefing_rejected':'briefing_approved',actor,t]);
  if(f){
   const key=translationKey(i),payload={title,summary:excerpt},result={language:'pt',title:'Garden opened',summary:'The garden is now open.',model:'fixture'};
   await db.query("INSERT INTO translations(key,payload,result,completed_at,status) VALUES($1,$2,$3,$4,'done')",[key,payload,result,t]);
   await db.query("INSERT INTO quality_reviews(task,artifact_id,category,actor,note,reviewed_at) VALUES('translation',$1,'translation_approved',$2,$3,$4)",[key,actor,JSON.stringify({fingerprint:translationFingerprint(key,payload,result)}),t]);
  }
 }
 const totals={},plans={},wireTotals={},routeTotals={};let variant,sample,wirePhase;
 const client=await db.connect(),meter=wireMeter(client);
 // 4 UTF-8 bytes for the emoji, two fields including one SQL NULL.
 const calibration=(await meter.query("SELECT '🌱'::text AS test, NULL::text AS nil")).bytes;
 assert.deepEqual([calibration.rows,calibration.fieldBytes,calibration.dataRowBytes],[1,4,19]);

 globalThis.newsPool={query:async(sql,params)=>{
  if(sql.includes('ORDER BY publication_time DESC,id DESC LIMIT')&&!plans[variant])plans[variant]=[sql,params];
  const {result:rows,bytes}=await meter.query(sql,params);addBytes(wirePhase,bytes);sample.queries++;sample.returned+=Buffer.byteLength(JSON.stringify(rows.rows));sample.sent+=Buffer.byteLength(JSON.stringify(params));return rows;
 }};
 async function run(name,fn){variant=name;wirePhase=emptyBytes();sample={queries:0,returned:0,sent:0};const batches=[];
  for(const source of [undefined,'eco']){let next=null;
   do{const page=await fn(next,null,at,'watch',source),s=watchStories(page.entries,Date.parse(at));batches.push([page,JSON.stringify({stories:s,next:page.next}),watchRss(s)]);next=page.next;}while(next);
  }
  totals[name]=sample;wireTotals[name]=wirePhase;return batches;
 }
 try{
 const a=await run('before',m.exports.briefingBatch),b=await run('after',briefingBatch);
 const observed=p=>p.map(([page,wire,rss])=>({wire,rss,next:page.next,appearances:page.entries.map(i=>[i.id,i.briefing_drafted_at,i.briefing_published_at])}));
 assert.deepEqual(observed(b),observed(a));assert.equal(b[0][0].entries.length,48);assert.ok(b.some(([page])=>page.entries.some(i=>i.title==='Garden opened')));
 assert.equal(totals.before.queries,totals.after.queries);assert.ok(totals.after.returned<totals.before.returned&&totals.after.sent<totals.before.sent);
 const outputs={};
 for(const [name,commit] of [['before',base],['after',null]]){
  await db.query('TRUNCATE news_briefing_appearances');
  const route=await watchRoute(commit);variant=name;routeTotals[name]={};outputs[name]={};
  for(const name of ['coldWire200','warmWire304','coldWire304','warmRss200','warmRss304','coldRss304']){
   if(name.startsWith('cold'))route.clear();
   const asset=name.includes('Wire')?'wire.json':'rss.xml',tag=name.endsWith('304')?outputs[variant][asset].tag:null;
   const responseBytes=wirePhase=emptyBytes(),r=await route.get(asset,tag);
   const body=await r.text(),afterBytes=wirePhase=emptyBytes(),callbacks=await route.drain();
   assert.equal(r.status,tag?304:200);
   if(!tag)outputs[variant][asset]={tag:r.headers.get('etag'),body};else{assert.equal(body,'');assert.equal(callbacks,0);}
   routeTotals[variant][name]={response:responseBytes,after:afterBytes,callbacks};
  }
 }
 assert.deepEqual(outputs.before,outputs.after);
 for(const k of ['coldWire200','coldWire304','coldRss304'])assert.ok(routeTotals.after[k].response.dataRowBytes<routeTotals.before[k].response.dataRowBytes);
 for(const k of ['warmWire304','warmRss304'])assert.equal(routeTotals.after[k].response.queries,0);
 assert.ok(wireTotals.after.dataRowBytes<wireTotals.before.dataRowBytes);
 const work={before:[],after:[]};
 for(let i=0;i<8;i++)for(const v of i%2?['after','before']:['before','after']){
  const [s,p]=plans[v],j=(await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+s,p)).rows[0]['QUERY PLAN'][0];
  if(i)work[v].push({ms:j['Execution Time'],hits:j.Plan['Shared Hit Blocks'],reads:j.Plan['Shared Read Blocks']});
 }
 const median=a=>a.sort((x,y)=>x-y)[3],warm=Object.fromEntries(Object.entries(work).map(([v,s])=>[v,{medianMs:median(s.map(x=>x.ms)),medianSharedHits:median(s.map(x=>x.hits)),medianSharedReads:median(s.map(x=>x.reads))}]));
 console.log(JSON.stringify({exactPgWire:wireTotals,routeCacheFixture:routeTotals,firstPageWarmPgSevenSamples:warm,queriesAndApproximateJsonBytes:totals,pages:a.length,unfilteredRows:a.slice(0,-1).reduce((n,[p])=>n+p.entries.length,0),wireRssAndAppearanceInputsEqual:true}));
 }finally{meter.close();client.release();delete globalThis.newsPool;}
});
