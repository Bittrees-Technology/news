import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {schema} from '../../lib/db';
import {reviewBriefingSemantics,briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {reviewTranslation,translationFingerprint} from '../../lib/translation-review';
import {translationKey,translationStatus} from '../../lib/translation';
import {prepareListingCollection,prepareListingPin,prepareListingTranslation} from '../../lib/briefing-listing-writers';
import {briefingListingTranslationKey} from '../../lib/briefing-feed';
import {inlineRelease} from '../../tests/briefing-release-fixture';
import {sourceEvidence} from '../../lib/source-evidence';
import {briefingListingUrl} from '../../lib/news-briefing-listing.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {
 briefingListingJournalFixtureSchema,briefingListingMutationRevision,createBriefingListingJournal,readBriefingListingCut,
} from '../../lib/briefing-listing-journal';

type Source=ReturnType<typeof createBriefingListingJournal>['source'];
type Plan=Parameters<Source['installIfCurrent']>[0]['plan'];
type Head=Plan['heads'][string];
type Install=NonNullable<Awaited<ReturnType<Source['readCurrentInstall']>>>;
type Record={phase:'current';sourceRevision:string;heads:Plan['heads'];operation?:Plan}|{phase:'pending';operation:Plan};
const ids=(n:number)=>n.toString(16).padStart(64,'0');
const sha=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex');
const signal=()=>new AbortController().signal;

// This runs only inside the existing disposable completed-publication check.
export async function checkBriefingListingJournal(pool:Pool){
 const namespace='listing_journal_'+randomUUID().replaceAll('-','');
 let beforeCommitFailure=false,loseCommitAck=false;
 async function transaction<T>(callback:(db:PoolClient)=>Promise<T>,readOnly=false){
  const db=await pool.connect();
  let committed=false;
  try{
   await db.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
   await db.query(`SET LOCAL search_path TO "${namespace}", public`);
   const value=await callback(db);
   if(beforeCommitFailure){beforeCommitFailure=false;throw Error('Synthetic crash before commit');}
   await db.query('COMMIT');
   committed=true;
   if(loseCommitAck){loseCommitAck=false;throw Error('Synthetic lost mutation acknowledgment');}
   return value;
  }catch(error){
   if(!committed)await db.query('ROLLBACK');
   throw error;
  }finally{db.release();}
 }
 await pool.query(`CREATE SCHEMA "${namespace}"`);
 try{
  const actor=randomUUID(),incarnation=randomUUID(),item=ids(1),policyDigest=ids(3),origin=ids(4);
  const fixed='2026-12-27T18:00:00.000000Z';
  const baseHead:Head={incarnation,generation:1,epoch:1,policyDigest,status:'published',
   releaseId:randomUUID(),manifest:{cid:'bafybei'+'a'.repeat(52),digest:ids(5),bytes:24}};
  const baseInstall:Install={operationId:randomUUID(),sourceRevision:origin,heads:{[briefingListingUrl]:baseHead}};
  const installed=async(db:PoolClient)=>(await db.query('SELECT installed FROM news_briefing_listing_source')).rows[0].installed;
  const source={id:item,title:'O governo anunciou o plano',kind:'article',source_id:'eco',
   excerpt:'O governo anunciou uma nova medida.',topic:'Science',url:'https://example.invalid/original',
   published_at:fixed,summary_kind:'excerpt'};
  const key=translationKey(source);
  const document={version:2,id:item,title:source.title,source:{url:source.url},evidence:sourceEvidence(source),
   briefing:{overview:'Researchers describe a controlled experiment and its reported outcome.',points:['The report includes the outcome of an experiment.'],
    context:'The experiment used a controlled research setting.',limitations:'The experiment describes only a single sample.'}};
  const payload={title:source.title,summary:source.excerpt};
  const translation={language:'pt',title:'The government announces a plan',summary:'The government announced a new measure.'};
  const fp=await transaction(async db=>{
   // Reuse deployed definitions without changing the enclosing fixture's public schema ACL.
   await db.query(schema.replace('REVOKE ALL ON SCHEMA public FROM PUBLIC;',''));
   await db.query(briefingListingJournalFixtureSchema);
   await db.query('INSERT INTO news_briefing_listing_source(origin_revision,source_revision,position,installed) VALUES($1,$1,0,$2)',
    [origin,JSON.stringify(baseInstall)]);
   await db.query('INSERT INTO news_briefing_listing_installs(operation_id,generation) VALUES($1,$2)',[baseInstall.operationId,1]);
   await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at)
     VALUES($1,$2,'Science',$3,$4,$5,$6,$7)`,[item,source.source_id,source.kind,source.title,document.source.url,source.excerpt,fixed]);
   await db.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,$3)',[item,JSON.stringify(document),fixed]);
   await db.query("INSERT INTO translations(key,payload,result,status,completed_at) VALUES($1,$2,$3,'done',$4)",
    [key,JSON.stringify(payload),JSON.stringify(translation),fixed]);
   return (await db.query<{fingerprint:string}>(`SELECT ${briefingFingerprintSql('i','s.document')} AS fingerprint
    FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[item])).rows[0].fingerprint;
  });
  const note='Synthetic editorial decision for the disposable publication fixture.';
  const translationFp=translationFingerprint(key,payload,translation);
  async function review(db:PoolClient,decision:'approve'|'reject'){
   await reviewBriefingSemantics(actor,{id:item,fingerprint:fp,decision,note},fn=>fn(db));
   await reviewTranslation(actor,{key,fingerprint:translationFp,decision,note},fn=>fn(db));
   await db.query('UPDATE quality_reviews SET reviewed_at=$1',[fixed]);
  }
  await transaction(db=>review(db,'approve'));
  const approvalRows=()=>transaction(async db=>(await db.query(
   'SELECT task,artifact_id,category,note,reviewed_at FROM quality_reviews ORDER BY task')).rows);
  const original=await approvalRows();
  const baseline=(await transaction(db=>readBriefingListingCut(db,null,policyDigest),true))!;
  const base={position:baseline.position,sourceRevision:baseline.cut.sourceRevision,sequence:baseline.cut.sequence,policyDigest};
  assert.equal(base.position,0);
  assert.equal(await transaction(db=>readBriefingListingCut(db,base,policyDigest),true),null);

  let record:{revision:number;value:Record}={revision:1,value:{phase:'current',sourceRevision:origin,heads:baseInstall.heads}};
  let loseFenceAck=false,loseInstallAck=false,installWrites=0,sourceWrites=0;
  const readPending=async(operationId:string)=>{
   const value=record.value;
   return value.phase==='pending'&&value.operation.operationId===operationId?structuredClone(value.operation):null;
  };
  const makeAdapter=()=>createBriefingListingJournal({transaction,readPending});
  let adapter=makeAdapter();
  const makeFence=()=>createPublicationFence({urls:[briefingListingUrl],store:{
   async read(){return structuredClone(record);},
   async compareAndSwap({revision,next}:{revision:number;next:Record}){
    if(revision!==record.revision)return false;
    record={revision:revision+1,value:structuredClone(next)};
    if(loseFenceAck&&next.phase==='current'){loseFenceAck=false;throw Error('Synthetic lost fence acknowledgment');}
    return true;
   },
  },source:{
   readCurrentInstall:adapter.source.readCurrentInstall,
   async installIfCurrent(request:Parameters<Source['installIfCurrent']>[0]){
    const result=await adapter.source.installIfCurrent(request);
    if(result)installWrites++;
    if(loseInstallAck&&result){loseInstallAck=false;throw Error('Synthetic lost install acknowledgment');}
    return result;
   },
  }});
  let fence=makeFence();
  function mutation(decision:'approve'|'reject',prior:Head,priorRevision:string){
   const input={operationId:randomUUID(),intentDigest:sha([item,fp,key,translationFp,decision,note]),affectedIds:[item]};
   const plan:Plan={operationId:input.operationId,sourceRevision:briefingListingMutationRevision(input),
    expectedSourceRevision:priorRevision,expectedGeneration:prior.generation,heads:{
     [briefingListingUrl]:{...prior,generation:prior.generation+1,epoch:prior.epoch+1,status:'withheld',releaseId:null,manifest:null},
    }};
   return {input,plan,writer:async(db:PoolClient)=>{sourceWrites++;await review(db,decision);}};
  }
  const rejected=mutation('reject',baseHead,origin),competing=mutation('reject',baseHead,origin);
  await assert.rejects(adapter.mutate(rejected.input,rejected.writer,signal()),/unavailable/);
  assert.equal(sourceWrites,0);
  const abort=new AbortController();
  const blockedAdapter=createBriefingListingJournal({transaction,readPending:async()=>new Promise(()=>{})});
  const blocked=blockedAdapter.mutate(rejected.input,rejected.writer,abort.signal);
  setTimeout(()=>abort.abort(),10);
  await assert.rejects(blocked);
  assert.equal(sourceWrites,0);
  const attempts=await Promise.allSettled([fence.begin(rejected.plan,signal()),fence.begin(competing.plan,signal())]);
  assert.deepEqual(attempts.map(result=>result.status),['fulfilled','rejected']);
  await assert.rejects(fence.readFence({url:briefingListingUrl,signal:signal()}),/unavailable/);
  assert.equal(await adapter.source.installIfCurrent({plan:rejected.plan,signal:signal()}),false,'No source revision committed yet');

  beforeCommitFailure=true;
  await assert.rejects(adapter.mutate(rejected.input,rejected.writer,signal()),/before commit/);
  assert.deepEqual(await approvalRows(),original);
  assert.equal(await transaction(db=>readBriefingListingCut(db,base,policyDigest),true),null);
  const thin=()=>transaction(async db=>{
   const counts=await db.query('SELECT count(*)::int AS events FROM news_briefing_listing_mutations');
   return counts.rows[0].events;
  });
  assert.equal(await thin(),0);

  loseCommitAck=true;
  await assert.rejects(adapter.mutate(rejected.input,rejected.writer,signal()),/lost mutation acknowledgment/);
  adapter=makeAdapter();fence=makeFence();
  const replay=await adapter.mutate(rejected.input,rejected.writer,signal());
  assert.equal(replay.replayed,true);
  assert.equal(await thin(),1);
  assert.equal(sourceWrites,2,'Only the rolled-back attempt and the actual commit ran');
  await assert.rejects(adapter.mutate({...rejected.input,intentDigest:ids(8)},rejected.writer,signal()),/unavailable/);
  assert((await approvalRows()).every(row=>row.category.endsWith('_rejected')));
  assert.equal(await adapter.source.readCurrentInstall({operationId:baseInstall.operationId,signal:signal()}),null,
   'An older install cannot be acknowledged after a source mutation');

  loseInstallAck=true;
  await assert.rejects(fence.reconcile(rejected.plan.operationId,signal()),/lost install acknowledgment/);
  assert.equal(installWrites,1);
  await assert.rejects(fence.readFence({url:briefingListingUrl,signal:signal()}),/unavailable/);
  adapter=makeAdapter();fence=makeFence();
  assert.equal(await fence.reconcile(rejected.plan.operationId,signal()),'current');
  assert.equal(installWrites,1,'Recovery used exact current installation readback');
  const held=await fence.readFence({url:briefingListingUrl,signal:signal()}) as Head;
  assert.equal(held.status,'withheld');

  const approved=mutation('approve',held,rejected.plan.sourceRevision);
  await fence.begin(approved.plan,signal());
  const concurrent=await Promise.all([adapter.mutate(approved.input,approved.writer,signal()),adapter.mutate(approved.input,approved.writer,signal())]);
  assert.deepEqual(concurrent.map(result=>result.replayed).sort(),[false,true]);
  assert.equal(sourceWrites,3,'Two concurrent transactions applied one source decision');
  assert.equal(await thin(),2);
  assert.deepEqual(await approvalRows(),original,'Hold and reapproval can end with identical data and review timestamps');
  const cut=(await transaction(db=>readBriefingListingCut(db,base,policyDigest),true))!;
  assert.equal(cut.position,2);
  assert.equal(cut.cut.sequence,base.sequence+1);
  assert.equal(cut.cut.sourceRevision,approved.plan.sourceRevision);
  assert.deepEqual(cut.cut.changedIds,[item]);
  assert(cut.cut.invalidateRetained);
  await assert.rejects(transaction(db=>readBriefingListingCut(db,{...base,sourceRevision:ids(99)},policyDigest),true),/unavailable/);
  await fence.reconcile(approved.plan.operationId,signal());

  const current=await fence.readFence({url:briefingListingUrl,signal:signal()}) as Head;
  const publish:Plan={operationId:randomUUID(),expectedGeneration:current.generation,
   expectedSourceRevision:cut.cut.sourceRevision,sourceRevision:cut.cut.sourceRevision,heads:{
    [briefingListingUrl]:{...baseHead,generation:current.generation+1,epoch:current.epoch,releaseId:randomUUID()},
   }};
  await fence.begin(publish,signal());
  const request=(plan:Plan)=>adapter.source.installIfCurrent({plan,signal:signal()});
  assert.equal(await request({...publish,operationId:randomUUID()}),false);
  assert.equal(await request({...publish,sourceRevision:origin}),false);
  assert.equal(await request({...publish,expectedGeneration:1}),false);
  assert.equal(await request({...publish,heads:{[briefingListingUrl]:{...baseHead,generation:current.generation+1}}}),false);
  loseFenceAck=true;
  await assert.rejects(fence.reconcile(publish.operationId,signal()),/lost fence acknowledgment/);
  assert.equal(await fence.reconcile(publish.operationId,signal()),'current');
  assert.equal(installWrites,3,'Lost external CAS acknowledgment did not replay the source install');
  const live=await fence.readFence({url:briefingListingUrl,signal:signal()}) as Head;
  assert.equal(live.generation,4);
  assert.equal((await transaction(installed)).operationId,publish.operationId);

  // Exercise an independent pending plan with a historic UUID without
  // changing the fence used by the restore test.
  const reuse:Plan={...publish,operationId:rejected.plan.operationId,expectedGeneration:live.generation,
   heads:{[briefingListingUrl]:{...baseHead,generation:live.generation+1,epoch:live.epoch,releaseId:randomUUID()}}};
  const reuseAdapter=createBriefingListingJournal({transaction,readPending:async()=>structuredClone(reuse)});
  assert.equal(await reuseAdapter.source.installIfCurrent({plan:reuse,signal:signal()}),false);
  assert.equal((await transaction(installed)).operationId,publish.operationId);

  // Restore the publisher database behind the still-current independent store.
  await transaction(async db=>{
   await db.query('DELETE FROM news_briefing_listing_mutations');
   await db.query('DELETE FROM news_briefing_listing_installs WHERE generation>1');
   await db.query('UPDATE news_briefing_listing_source SET position=0,source_revision=$1,installed=$2',
    [origin,JSON.stringify(baseInstall)]);
  });
  assert.equal(await adapter.source.readCurrentInstall({operationId:publish.operationId,signal:signal()}),null);
  const resurrect:Plan={...publish,operationId:randomUUID(),expectedGeneration:live.generation,sourceRevision:origin,
   heads:{[briefingListingUrl]:{...baseHead,generation:live.generation+1,epoch:live.epoch,releaseId:randomUUID()}}};
  await fence.begin(resurrect,signal());
  await assert.rejects(fence.reconcile(resurrect.operationId,signal()),/unavailable/);
  await assert.rejects(fence.readFence({url:briefingListingUrl,signal:signal()}),/unavailable/);
  assert.equal((await transaction(installed)).operationId,baseInstall.operationId,'Restored source did not advance either authority');
  assert.equal(installWrites,3);
  console.log('PASS: listing journal atomic rollback, two real review writers, stable-ID cut, concurrent retry, lost acknowledgments and restored-source fence.');

  // Start a distinct synthetic writer trial from the restored fixture baseline.
  // Never perform this reset against a production fence.
  record={revision:record.revision+1,value:{phase:'current',sourceRevision:origin,heads:baseInstall.heads}};
  adapter=makeAdapter();fence=makeFence();
  async function beginWriter(input:Parameters<typeof adapter.mutate>[0]){
   const head=await fence.readFence({url:briefingListingUrl,signal:signal()}) as Head;
   const prior=await transaction(installed) as Install;
   const plan:Plan={operationId:input.operationId,sourceRevision:briefingListingMutationRevision(input),
    expectedSourceRevision:prior.sourceRevision,expectedGeneration:head.generation,heads:{
     [briefingListingUrl]:{...head,generation:head.generation+1,epoch:head.epoch+1,status:'withheld',releaseId:null,manifest:null},
    }};
   await fence.begin(plan,signal());
   return plan;
  }
  const lease=randomUUID();
  const proposed={key,lease,language:'pt',title:translation.title,summary:'The government outlined a new measure.',model:'synthetic'};
  const settlement=prepareListingTranslation(randomUUID(),item,proposed);
  const wrongOrigin=prepareListingTranslation(randomUUID(),ids(1000),proposed);
  await assert.rejects(transaction(wrongOrigin.apply),/outside the current briefing listing/);
  const settlementPlan=await beginWriter(settlement.mutation);
  await assert.rejects(adapter.mutate(settlement.mutation,settlement.apply,signal()),/lease is no longer active/);
  assert.equal(await thin(),0);
  await transaction(async db=>{
   await db.query("UPDATE translations SET status='working',lease=$2,claimed_at=now() WHERE key=$1",[key,lease]);
   await db.query(`INSERT INTO public_job_claims(lease,task,artifact_id,content_revision,phase,deadline,envelope)
    VALUES($1,'translation',$2,$3,'generation',now()+interval '10 minutes','{}')`,[lease,key,origin]);
  });
  const resultState=()=>transaction(async db=>(await db.query('SELECT status,result FROM translations WHERE key=$1',[key])).rows[0]);
  const eventsFor=(id:string)=>transaction(async db=>(await db.query('SELECT event FROM public_job_events WHERE lease=$1',[id])).rows);
  const originalWorking=await resultState();
  beforeCommitFailure=true;
  await assert.rejects(adapter.mutate(settlement.mutation,settlement.apply,signal()),/before commit/);
  assert.deepEqual(await resultState(),originalWorking);
  assert.deepEqual(await eventsFor(lease),[]);
  assert.equal(await thin(),0);
  assert.equal((await adapter.mutate(settlement.mutation,settlement.apply,signal())).replayed,false);
  assert.equal((await resultState()).result.summary,proposed.summary);
  assert.deepEqual(await eventsFor(lease),[{event:'translated'}]);
  assert.equal((await transaction(db=>translationStatus([key],db)))[0].status,'review','Old approval cannot authorize the new result');
  await fence.reconcile(settlementPlan.operationId,signal());

  const updatedFp=translationFingerprint(key,payload,(await resultState()).result);
  const translationReview={operationId:randomUUID(),affectedIds:[item],intentDigest:sha([key,updatedFp,'approve',note])};
  const reviewPlan=await beginWriter(translationReview);
  await adapter.mutate(translationReview,db=>reviewTranslation(actor,{key,fingerprint:updatedFp,decision:'approve',note},fn=>fn(db)),signal());
  await fence.reconcile(reviewPlan.operationId,signal());
  assert.equal((await transaction(db=>translationStatus([key],db)))[0].status,'done');

  const archiveLease=randomUUID(),cid=inlineRelease(Buffer.from('Synthetic original archived briefing')).cid;
  const pin=prepareListingPin(randomUUID(),{id:item,lease:archiveLease,cid});
  const pinPlan=await beginWriter(pin.mutation);
  await assert.rejects(adapter.mutate(pin.mutation,pin.apply,signal()),/Public briefing not found/);
  await transaction(async db=>{
   await db.query(`UPDATE story_documents SET lease=$2,claimed_at=now(),
    content_key=(SELECT md5(i.title||'|'||coalesce(i.source_context,i.excerpt)) FROM items i WHERE i.id=$1) WHERE item_id=$1`,
    [item,archiveLease]);
   await db.query(`INSERT INTO public_job_claims(lease,task,artifact_id,content_revision,phase,deadline,envelope)
    VALUES($1,'briefing',$2,$3,'archive',now()+interval '10 minutes','{}')`,[archiveLease,item,origin]);
  });
  const archiveState=()=>transaction(async db=>(await db.query(`SELECT s.cid AS current_cid, v.cid AS archived_cid
   FROM story_documents s LEFT JOIN briefing_versions v ON v.item_id=s.item_id WHERE s.item_id=$1`,[item])).rows);
  beforeCommitFailure=true;
  await assert.rejects(adapter.mutate(pin.mutation,pin.apply,signal()),/before commit/);
  assert.deepEqual(await archiveState(),[{current_cid:null,archived_cid:null}]);
  assert.deepEqual(await eventsFor(archiveLease),[]);
  await adapter.mutate(pin.mutation,pin.apply,signal());
  assert.deepEqual(await archiveState(),[{current_cid:cid,archived_cid:cid}]);
  assert.deepEqual(await eventsFor(archiveLease),[{event:'archived'}]);
  await fence.reconcile(pinPlan.operationId,signal());

  const stale={...source,id:ids(1002),date_basis:'provider_revision',released_at:fixed};
  await transaction(async db=>{
   await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at,date_basis,released_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'provider_revision',$8)`,
    [stale.id,stale.source_id,stale.topic,stale.kind,stale.title,stale.url,stale.excerpt,fixed]);
  });
  const revised={...source,source_context:'A publisher corrected the underlying evidence.'};
  const collection=prepareListingCollection(randomUUID(),[stale,revised],[item]);
  const collectionPlan=await beginWriter(collection.mutation);
  beforeCommitFailure=true;
  await assert.rejects(adapter.mutate(collection.mutation,collection.apply,signal()),/before commit/);
  assert.deepEqual(await archiveState(),[{current_cid:cid,archived_cid:cid}]);
  assert.equal(await transaction(db=>briefingListingTranslationKey(db,item)),key);
  await adapter.mutate(collection.mutation,collection.apply,signal());
  assert.deepEqual(await archiveState(),[{current_cid:null,archived_cid:cid}],'Edition reset preserves the immutable archive row');
  assert.equal(await transaction(db=>briefingListingTranslationKey(db,item)),null,'Fresh evidence invalidates old archived display provenance');
  await fence.reconcile(collectionPlan.operationId,signal());
  const collected=(await transaction(db=>readBriefingListingCut(db,base,policyDigest),true))!;
  assert.equal(collected.position,4);
  assert.deepEqual(collected.cut.changedIds,[item],'Losing provider revision was not journaled');
  assert(collected.cut.invalidateRetained);

  const sibling={...source,id:ids(1003),url:'https://example.invalid/sibling'};
  const mismatch=prepareListingCollection(randomUUID(),[stale,sibling],[stale.id,sibling.id]);
  await beginWriter(mismatch.mutation);
  await assert.rejects(adapter.mutate(mismatch.mutation,mismatch.apply,signal()),/affected IDs changed/);
  assert.equal(await transaction(async db=>(await db.query('SELECT id FROM items WHERE id=$1',[sibling.id])).rowCount),0);
  assert.equal(await thin(),4,'The rollback removed the otherwise successful sibling and journal record');
  await assert.rejects(fence.readFence({url:briefingListingUrl,signal:signal()}),/unavailable/);
  console.log('PASS: listing writer coverage for exact translation settlement, reapproval, pin receipt and collection; stale lease, sibling rollback and retained-view invalidation.');

 }finally{await pool.query(`DROP SCHEMA "${namespace}" CASCADE`);}
}
