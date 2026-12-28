import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {schema} from '../../lib/db';
import type {Item} from '../../lib/model';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {
 briefingListingJournalFixtureSchema,briefingListingMutationRevision,createBriefingListingJournal,
} from '../../lib/briefing-listing-journal';
import {
 prepareListingSemanticDecision,prepareListingStoryRetry,prepareListingTranslationProduction,
} from '../../lib/briefing-listing-writers';
import type {TranslationClockAuthority} from '../../lib/briefing-listing-translation-schedule';
import {briefingListingUrl} from '../../lib/news-briefing-listing.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {claimStory} from '../../lib/story-documents';
import {sourceEvidence} from '../../lib/source-evidence';
import {translationKey} from '../../lib/translation';

type Journal=ReturnType<typeof createBriefingListingJournal>;
type Mutation=Parameters<Journal['mutate']>[0];
type Plan=Parameters<Journal['source']['installIfCurrent']>[0]['plan'];
type Head=Plan['heads'][string];
type FenceValue={phase:'pending';operation:Plan}|{phase:'current';sourceRevision:string;heads:Plan['heads'];operation?:Plan};

const id=(n:number)=>n.toString(16).padStart(64,'0');
const exact=(micros:string)=>'2026-12-27T18:00:00.'+micros+'Z';
const baseline=exact('000200'),firstBoundary=exact('000499'),laterBoundary=exact('000900'),raceBoundary=exact('001800');

export async function checkBriefingListingTranslationClock(pool:Pool){
 const namespace='listing_clock_'+randomUUID().replaceAll('-','');
 const signal=new AbortController().signal;
 let now=baseline,failBefore=false,loseAck=false;
 async function transaction<T>(callback:(db:PoolClient)=>Promise<T>){
  const db=await pool.connect();
  let committed=false;
  try{
   await db.query('BEGIN');
   await db.query(`SET LOCAL search_path TO "${namespace}",public`);
   // PostgreSQL still formats and compares real timestamp columns. Only the
   // app's exact observed clock is controlled by this disposable fixture.
   const timed=new Proxy(db,{get(target,key,receiver){
    if(key!=='query')return Reflect.get(target,key,receiver);
    return (sql:string,params?:any[])=>sql.includes('to_char(transaction_timestamp()')?
     db.query(sql.replace('transaction_timestamp()','$1::timestamptz'),[now]):db.query(sql,params);
   }});
   const value=await callback(timed);
   if(failBefore){failBefore=false;throw Error('Synthetic crash before commit');}
   await db.query('COMMIT');
   committed=true;
   if(loseAck){loseAck=false;throw Error('Synthetic lost commit acknowledgment');}
   return value;
  }catch(error){if(!committed)await db.query('ROLLBACK');throw error;}
  finally{db.release();}
 }
 const origin=id(501),installation=randomUUID(),incarnation=randomUUID();
 const head:Head={incarnation,generation:1,epoch:1,policyDigest:id(502),status:'published',
  releaseId:randomUUID(),manifest:{cid:'bafybei'+'a'.repeat(52),digest:id(503),bytes:1024}};
 const approval:TranslationClockAuthority={installOperation:installation,incarnation,generation:1,epoch:1,
  policyDigest:head.policyDigest,manifestDigest:head.manifest.digest,sourceRevision:origin,sourcePosition:0,
  selectionThrough:baseline,nextBoundary:firstBoundary};
 const initial={operationId:installation,sourceRevision:origin,heads:{[briefingListingUrl]:head}};
 let fenceValue:FenceValue={phase:'current',sourceRevision:origin,heads:initial.heads};
 let revision=randomUUID(),reads=0;
 let atAuthorityRead:((n:number)=>Promise<void>)|undefined;
 const makeJournal=()=>createBriefingListingJournal({transaction,async readPending(op){
  return fenceValue.phase==='pending'&&fenceValue.operation.operationId===op?structuredClone(fenceValue.operation):null;
 },async readTranslationClockAuthority(){
  reads++;
  await atAuthorityRead?.(reads);
  return fenceValue.phase==='current'&&fenceValue.sourceRevision===origin?structuredClone(approval):null;
 }});
 let journal=makeJournal();
 const makeFence=()=>createPublicationFence({urls:[briefingListingUrl],store:{
  async read(){return structuredClone({revision,value:fenceValue});},
  async compareAndSwap(input:{revision:string;next:FenceValue}){
   if(input.revision!==revision)return false;
   fenceValue=structuredClone(input.next);
   revision=randomUUID();
   return true;
  },
 },source:journal.source});
 let fence=makeFence();
 async function begin(mutation:Mutation){
  const current=fenceValue as Extract<FenceValue,{phase:'current'}>;
  const previous=current.heads[briefingListingUrl];
  const operation={operationId:mutation.operationId,sourceRevision:briefingListingMutationRevision(mutation),
   expectedGeneration:previous.generation,expectedSourceRevision:current.sourceRevision,heads:{
    [briefingListingUrl]:{incarnation,generation:previous.generation+1,epoch:previous.epoch+1,policyDigest:head.policyDigest,
     status:'withheld' as const,releaseId:null,manifest:null},
   }};
  await fence.begin(operation,signal);
  return operation.operationId;
 }
 const source=(n:number):Item=>({id:id(n),source_id:[1,17,18,19].includes(n)?'eco':'bbc-world',kind:'article',
  title:[1,17,18,19].includes(n)?'Universidade publica dados de uma pesquisa florestal '+n:'Researchers describe a coastal survey '+n,
  excerpt:[1,17,18,19].includes(n)?'A universidade publica dados e relata um estudo sobre árvores numa floresta.':
   'Researchers collected observations during one coastal field survey.',
  url:'https://example.invalid/temporal/'+n,published_at:exact('000100'),topic:'Science',summary_kind:'excerpt'});

 await pool.query(`CREATE SCHEMA "${namespace}"`);
 try{
  await transaction(async db=>{
   await db.query(schema.replace('REVOKE ALL ON SCHEMA public FROM PUBLIC;',''));
   await db.query(briefingListingJournalFixtureSchema);
   await db.query('INSERT INTO news_briefing_listing_source(origin_revision,source_revision,position,installed) VALUES($1,$1,0,$2)',
    [origin,JSON.stringify(initial)]);
   await db.query('INSERT INTO news_briefing_listing_installs(operation_id,generation) VALUES($1,1)',[installation]);
   for(let n=1;n<=19;n++){
    const item=source(n);
    const document={version:2,id:item.id,title:item.title,kind:item.kind,source:{url:item.url},publicationPolicy:'first-draft-v1',
     evidence:sourceEvidence(item),generatedAt:'2026-12-27T18:00:00.001Z',
     briefing:{overview:'Researchers describe observations from a field survey and report the findings from one site.',
      points:['The report includes the outcome of an observational field survey.'],context:'The research team used the available site observations.',
      limitations:'The experiment describes only a single sample.'}};
    await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at,fetched_at)
     VALUES($1,$2,'Science',$3,$4,$5,$6,$7,$7)`,
     [item.id,item.source_id,item.kind,item.title,item.url,item.excerpt,item.published_at]);
    await db.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,$3)',
     [item.id,JSON.stringify(document),n<=17?firstBoundary:n===18?laterBoundary:raceBoundary]);
   }
   await db.query("INSERT INTO translations(key,payload,status,completed_at) VALUES($1,'{}','done',$2)",[id(600),firstBoundary]);
   await db.query("INSERT INTO translations(key,payload) VALUES($1,$2)",[translationKey(source(17)),JSON.stringify({
    title:source(17).title,summary:source(17).excerpt,
   })]);
   await db.query(`INSERT INTO news_briefing_translation_due(item_id,wake_operation,state)
    VALUES($1,$3,'waiting_for_briefing'),($2,$3,'due')`,[id(1),id(2),installation]);
  });
  const marker=()=>transaction(async db=>(await db.query('SELECT marker FROM news_briefing_translation_schedule')).rows[0]?.marker);
  const due=()=>transaction(async db=>(await db.query('SELECT item_id,wake_operation,state FROM news_briefing_translation_due ORDER BY item_id')).rows);
  const publications=()=>transaction(async db=>(await db.query('SELECT position,installed FROM news_briefing_listing_source')).rows[0]);
  const originalSource=await publications();
  const sweep=(op=randomUUID())=>journal.sweepTranslationClock(op,installation,signal);
  assert.equal((await sweep()).nextWake,firstBoundary);
  assert.equal((await marker()).scannedThrough,baseline);
  const originalDue=await due();
  now=firstBoundary;
  const firstOp=randomUUID();
  failBefore=true;
  await assert.rejects(sweep(firstOp),/crash before commit/);
  assert.deepEqual(await due(),originalDue);
  assert.equal((await marker()).scannedThrough,baseline);
  loseAck=true;
  await assert.rejects(sweep(firstOp),/lost commit acknowledgment/);
  journal=makeJournal();fence=makeFence();
  const first=await sweep(firstOp);
  assert.deepEqual(first,{authorityOperation:installation,scannedThrough:baseline,windowThrough:firstBoundary,
   nextWake:firstBoundary,examined:16,heldLegacyOrigins:true,replayed:true});
  assert.equal((await due()).length,16);
  assert.equal((await due()).find(row=>row.item_id===id(2)).wake_operation,installation,'Already-due work keeps its original receipt');

  // A later boundary cannot perturb pagination inside an already frozen cut.
  now=laterBoundary;
  const nextOp=randomUUID();
  const attempts=await Promise.all([sweep(nextOp),sweep(nextOp)]);
  assert.deepEqual(attempts.map(result=>result.replayed).sort(),[false,true]);
  assert(attempts.every(result=>result.scannedThrough===firstBoundary&&result.examined===1&&result.heldLegacyOrigins));
  assert.equal((await due()).length,17);
  const later=await sweep();
  assert.equal(later.scannedThrough,laterBoundary);
  assert.equal(later.nextWake,raceBoundary);
  assert.equal(later.examined,1);
  assert.equal(later.heldLegacyOrigins,false);
  assert.deepEqual(await publications(),originalSource,'Scheduling cannot advance the source or release');
  assert.equal((await due()).length,18);

  // The actual independent fence's begin races scheduling after the first
  // observation. No wake or time checkpoint may survive the second check.
  const fp=await transaction(async db=>(await db.query(`SELECT ${briefingFingerprintSql('i','s.document')} AS fingerprint
   FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[id(1)])).rows[0].fingerprint);
  const decision=prepareListingSemanticDecision(randomUUID(),randomUUID(),id(1),
   {id:id(1),fingerprint:fp,decision:'reject',note:'Synthetic editorial withdrawal during a clock sweep.'});
  const ahead=await transaction(db=>prepareListingTranslationProduction(db,randomUUID()));
  assert(ahead);
  const before=await due(),beforeClock=await marker();
  let withdrawal='';
  now=raceBoundary;
  const closeAt=reads+2;
  atAuthorityRead=async n=>{if(n===closeAt)withdrawal=await begin(decision.mutation);};
  await assert.rejects(sweep(),/unavailable/);
  atAuthorityRead=undefined;
  assert.equal(withdrawal,decision.mutation.operationId);
  assert.deepEqual(await due(),before);
  assert.deepEqual(await marker(),beforeClock);
  await assert.rejects(sweep(),/unavailable/);
  await assert.rejects(journal.mutate(ahead.mutation,ahead.apply,signal),/unavailable/);
  await journal.mutate(decision.mutation,decision.apply,signal);
  await fence.reconcile(withdrawal,signal);
  await assert.rejects(sweep(firstOp),/unavailable/);
  assert.equal(await transaction(async db=>(await db.query('SELECT count(*)::int AS n FROM translations')).rows[0].n),2);

  for(let n=0;n<2;n++){
   const batch=await transaction(db=>prepareListingTranslationProduction(db,randomUUID()));
   assert(batch);
   const op=await begin(batch.mutation);
   await journal.mutate(batch.mutation,batch.apply,signal);
   await fence.reconcile(op,signal);
  }
  assert.equal(await transaction(db=>prepareListingTranslationProduction(db,randomUUID())),null);
  assert.deepEqual((await due()).map(row=>[row.item_id,row.state]),[[id(1),'waiting_for_briefing'],[id(17),'held_legacy_origin']]);
  assert.deepEqual(await transaction(async db=>(await db.query(
   'SELECT key FROM translations WHERE key=ANY($1::text[])',[ [1,18,19].map(n=>translationKey(source(n)))])).rows),
   [{key:translationKey(source(18))}]);

  // Claim through the real story scheduler, then settle through the guarded
  // adapter. No model or archive operation is invoked.
  const retryItem=source(22);
  await transaction(async db=>{
   await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at,fetched_at)
    VALUES($1,$2,'Science',$3,$4,$5,$6,$7,$7)`,
    [retryItem.id,retryItem.source_id,retryItem.kind,retryItem.title,retryItem.url,retryItem.excerpt,retryItem.published_at]);
   await db.query('INSERT INTO story_documents(item_id) VALUES($1)',[retryItem.id]);
  });
  const claimed=await transaction(db=>claimStory({phase:'generation'},fn=>fn(db)));
  assert.equal(claimed.item_id,retryItem.id);
  const input={id:retryItem.id,lease:claimed.lease,sourceRevision:sourceEvidence(retryItem).revision,
   phase:'generation' as const,busy:true,error:'worker_busy'};
  const retry=prepareListingStoryRetry(randomUUID(),input);
  await assert.rejects(transaction(prepareListingStoryRetry(randomUUID(),{...input,sourceRevision:id(700)}).apply),/evidence changed/);
  await assert.rejects(transaction(prepareListingStoryRetry(randomUUID(),{...input,phase:'archive'}).apply),/no matching public source claim/);
  const active=()=>transaction(async db=>(await db.query('SELECT lease,attempts,available_at,error FROM story_documents WHERE item_id=$1',[retryItem.id])).rows[0]);
  const outcomes=()=>transaction(async db=>(await db.query('SELECT event FROM public_job_events WHERE lease=$1',[claimed.lease])).rows);
  const beforeRetry=await active();
  const staleLease=randomUUID();
  await transaction(db=>db.query('UPDATE story_documents SET lease=$2 WHERE item_id=$1',[retryItem.id,staleLease]));
  await assert.rejects(transaction(retry.apply),/lease is no longer active/);
  assert.equal((await active()).lease,staleLease);
  assert.deepEqual(await outcomes(),[]);
  await transaction(db=>db.query('UPDATE story_documents SET lease=$2 WHERE item_id=$1',[retryItem.id,claimed.lease]));
  const retryOp=await begin(retry.mutation);
  failBefore=true;
  await assert.rejects(journal.mutate(retry.mutation,retry.apply,signal),/crash before commit/);
  assert.deepEqual(await active(),beforeRetry);
  loseAck=true;
  await assert.rejects(journal.mutate(retry.mutation,retry.apply,signal),/lost commit acknowledgment/);
  journal=makeJournal();fence=makeFence();
  assert.equal((await journal.mutate(retry.mutation,retry.apply,signal)).replayed,true);
  await fence.reconcile(retryOp,signal);
  const settled=await active();
  assert.equal(settled.lease,null);
  assert.equal(settled.attempts,beforeRetry.attempts-1);
  assert.equal(settled.error,'worker_busy');
  assert.deepEqual(await outcomes(),[{event:'deferred'}]);
  console.log('PASS: exact temporal translation sweep 16+1+1, legacy hold, lost ACK, competing worker and withdrawal; real story retry rejected stale source/lease and committed once.');
 }finally{await pool.query(`DROP SCHEMA "${namespace}" CASCADE`);}
}
