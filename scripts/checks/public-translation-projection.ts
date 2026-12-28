import assert from 'node:assert/strict';
import type {PoolClient} from 'pg';
import type {Item} from '../../lib/model';
import type {ReaderDb} from '../../lib/public-reader-snapshot';
import {completedBriefings} from '../../lib/completed-briefings';
import {englishDigestItems} from '../../lib/digest-language';
import {recentPublicRanked} from '../../lib/ranking';
import {newsRssResponse} from '../../lib/news-rss-response';
import {newsApiRoute} from '../../lib/news-api-route';
import {readPublicEdition,readPublicNewsRss} from '../../lib/news-public-translation-projections';
import {siteDescription,siteName,siteUrl} from '../../lib/seo';
import {translationKey,withTranslations} from '../../lib/translation';

type Transaction=<T>(fn:(db:PoolClient)=>Promise<T>,readOnly?:boolean)=>Promise<T>;
const rssUrl='https://news.bittrees.org/rss.xml';
const idsFromRss=(body:string)=>[...body.matchAll(/tbn:([a-f0-9]{64})/g)].map(match=>match[1]);

export async function checkPublicTranslationProjection(transaction:Transaction,fixture:{
 editorId:string;unproven:Item;expectedIds:string[];pendingKey:string;
 approve(db:PoolClient,key:string):Promise<void>;
}){
 const editionUrl='https://news.bittrees.org/api/edition?id='+encodeURIComponent(fixture.editorId);
 const context=globalThis as typeof globalThis & {newsPool?:unknown};
 const original=context.newsPool;
 const callbacks:(()=>Promise<void>)[]=[];
 let writes=0,unexpected=0,readerStatements=0;
 const effects={after:(fn:()=>Promise<void>)=>{callbacks.push(fn);},
  invalidateWatch:()=>{throw Error('Reader invalidated the Watch Desk');},
  async refreshIndex(){throw Error('Reader scheduled semantic indexing');}};
 function drain(){return Promise.all(callbacks.splice(0).map(callback=>callback()));}
 const readOnly=<T>(fn:(db:ReaderDb)=>Promise<T>)=>transaction(db=>fn({
  query:((sql:string,args?:any[])=>{
   readerStatements++;
   return db.query(sql,args);
  }) as ReaderDb['query'],
 }),true);
 const candidate=newsApiRoute({...effects,projectPublicEdition:request=>readPublicEdition(request,readOnly)});
 const current=newsApiRoute(effects);
 const snapshot=new Date().toISOString();
 try{
  // Exercise the existing request dispatcher and the same RSS response
  // builder on frozen ranked data. The legacy Next ranking cache is outside
  // this disposable DB process.
  const baseline=await transaction(async db=>{
   context.newsPool={query:(sql:string,args?:any[])=>{
    if(/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))writes++;
    return db.query(sql,args);
   }};
   const edition=await current(new Request(editionUrl));
   assert.equal(edition.status,200);
   const completed=await completedBriefings((await recentPublicRanked(snapshot,db)).slice(0,100),db);
   const rss=newsRssResponse(new Request(rssUrl),{title:siteName,description:siteDescription,url:siteUrl,
    self:new URL('/rss.xml',siteUrl).href,items:englishDigestItems(await withTranslations(completed))},'public, max-age=300');
   return {edition:await edition.json(),rss:await rss.text(),etag:rss.headers.get('etag')!};
  });
  assert.equal(writes,2,'Each legacy comparator invokes the translation enqueue SQL once');
  assert.deepEqual(baseline.edition.data.items.map((item:Item)=>item.id),fixture.expectedIds);
  assert.deepEqual(idsFromRss(baseline.rss).sort(),[...fixture.expectedIds].sort());
  context.newsPool={query(){unexpected++;throw Error('Unscoped SQL reached by public projection');},
   connect(){unexpected++;throw Error('Unscoped pool reached by public projection');}};

  const edition=await candidate(new Request(editionUrl));
  assert.equal(edition.status,200);
  assert.deepEqual(await edition.json(),baseline.edition);
  const rss=await readPublicNewsRss(new Request(rssUrl),readOnly,snapshot);
  assert.equal(rss.status,200);
  assert.equal(rss.headers.get('etag'),baseline.etag);
  assert.equal(await rss.text(),baseline.rss);
  const conditional=new Request(rssUrl,{headers:{'if-none-match':baseline.etag}});
  const unchanged=await readPublicNewsRss(conditional,readOnly,snapshot);
  assert.equal(unchanged.status,304);
  assert.equal(await unchanged.text(),'');
  assert.equal(rss.headers.get('cache-control'),'no-store');
  assert.equal(callbacks.length,0);
  await drain();

  const before=readerStatements;
  const named=await readPublicNewsRss(new Request(rssUrl+'?newspaper=fixture'),readOnly,snapshot);
  const native=await candidate(new Request(editionUrl,{headers:{cookie:'fixture=blocked'}}));
  assert.equal(named.status,404);
  assert.equal(native.status,404);
  assert.equal(readerStatements,before,'Excluded variants do not open the publisher database');
  assert.equal(await readPublicNewsRss(conditional,async()=>{throw Error('Unavailable');}).then(response=>response.status),503);

  // The old approved queue record exists, but its exact item/key link does
  // not. Reading either projection cannot enroll it or expose a private row.
  await transaction(async db=>{
   const legacyKey=translationKey(fixture.unproven);
   await fixture.approve(db,legacyKey);
   await db.query(`UPDATE editions SET data=jsonb_set(data,'{items}',data->'items'||$2::jsonb) WHERE id=$1`,
    [fixture.editorId,JSON.stringify([fixture.unproven,{...fixture.unproven,owner_id:"00000000-0000-4000-8000-000000000001",
     title:'PRIVATE FIXTURE SENTINEL',source_id:'private:source'}])]);
  });
  const held=await candidate(new Request(editionUrl));
  assert.equal(held.status,200);
  assert.deepEqual((await held.json()).data.items.map((item:Item)=>item.id),fixture.expectedIds);

  await transaction(async db=>{
   await db.query(`UPDATE quality_reviews q SET category='translation_rejected' FROM news_briefing_translation_origins o
    WHERE q.task='translation' AND q.artifact_id=o.translation_key AND o.item_id=$1`,[fixture.expectedIds[0]]);
  });
  const revised=await readPublicNewsRss(conditional,readOnly,snapshot);
  assert.equal(revised.status,200);
  assert.notEqual(revised.headers.get('etag'),baseline.etag);
  assert.deepEqual(idsFromRss(await revised.text()),[fixture.expectedIds[1]]);
  assert.equal(callbacks.length,0);
  await drain();
  assert.equal(unexpected,0);
  const queued=await transaction(async db=>(await db.query('SELECT status,attempts FROM translations WHERE key=$1',[fixture.pendingKey])).rows[0]);
  assert.deepEqual(queued,{status:'working',attempts:1});
  console.log('PASS: public edition and RSS ordered body/ETag parity, held and withdrawn output, zero read SQL writes and drained callbacks',JSON.stringify({
   candidateReadStatements:readerStatements,legacyTranslationWrites:writes,candidateTranslationWrites:0,callbacks:0,
  }));
 }finally{context.newsPool=original;}
}
