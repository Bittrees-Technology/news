import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {schema} from '../../lib/db';
import {sourceEvidence} from '../../lib/source-evidence';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {
 briefingListingJournalFixtureSchema,briefingListingMutationRevision,createBriefingListingJournal,
} from '../../lib/briefing-listing-journal';
import {briefingListingUrl} from '../../lib/news-briefing-listing.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {prepareListingSemanticDecision} from '../../lib/briefing-listing-writers';

type Journal=ReturnType<typeof createBriefingListingJournal>;
type Plan=Parameters<Journal['source']['installIfCurrent']>[0]['plan'];
type Head=Plan['heads'][string];
type FenceValue={phase:'pending';operation:Plan}|{phase:'current';sourceRevision:string;heads:Plan['heads'];operation?:Plan};

const id=(n:number)=>n.toString(16).padStart(64,'0');

export async function checkBriefingListingStoryClaim(pool:Pool){
 const namespace='listing_claim_'+randomUUID().replaceAll('-','');
 const signal=new AbortController().signal;
 let crashBefore=false,loseAck=false,afterCommit:(()=>Promise<void>)|undefined;
 async function transaction<T>(callback:(db:PoolClient)=>Promise<T>){
  const db=await pool.connect();
  let committed=false;
  try{
   await db.query('BEGIN');
   await db.query(`SET LOCAL search_path TO "${namespace}",public`);
   const value=await callback(db);
   if(crashBefore){crashBefore=false;throw Error('Synthetic claim crash before commit');}
   await db.query('COMMIT');
   committed=true;
   if(loseAck){loseAck=false;throw Error('Synthetic lost claim acknowledgment');}
   if(afterCommit){const race=afterCommit;afterCommit=undefined;await race();}
   return value;
  }catch(error){if(!committed)await db.query('ROLLBACK');throw error;}
  finally{db.release();}
 }
 const origin=id(501),installation=randomUUID(),incarnation=randomUUID();
 const head:Head={incarnation,generation:1,epoch:1,policyDigest:id(502),status:'published',
  releaseId:randomUUID(),manifest:{cid:'bafybei'+'a'.repeat(52),digest:id(503),bytes:1024}};
 const approval={installOperation:installation,incarnation,generation:1,epoch:1,policyDigest:head.policyDigest,
  manifestDigest:head.manifest.digest,sourceRevision:origin,sourcePosition:0,selectionThrough:'2026-12-27T18:00:00.000200Z',
  nextBoundary:null};
 const initial={operationId:installation,sourceRevision:origin,heads:{[briefingListingUrl]:head}};
 const worker={workerId:randomUUID(),grantId:randomUUID()};
 const archiveWorker={workerId:randomUUID(),grantId:randomUUID()};
 let generationGrant:typeof worker|null=worker;
 let fenceValue:FenceValue={phase:'current',sourceRevision:origin,heads:initial.heads};
 let revision=randomUUID(),reads=0,alterAtRead=0;
 const makeJournal=()=>createBriefingListingJournal({transaction,async readPending(op){
  return fenceValue.phase==='pending'&&fenceValue.operation.operationId===op?structuredClone(fenceValue.operation):null;
 },async readStoryClaimAuthority(){
  reads++;
  if(fenceValue.phase!=='current'||fenceValue.sourceRevision!==origin)return null;
  return reads===alterAtRead?{...approval,policyDigest:id(700)}:structuredClone(approval);
 },async readStoryWorkerGrant(phase){
  if(phase==='archive')return archiveWorker;
  return phase==='generation'?generationGrant:null;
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

 await pool.query(`CREATE SCHEMA "${namespace}"`);
 try{
  await transaction(async db=>{
   await db.query(schema.replace('REVOKE ALL ON SCHEMA public FROM PUBLIC;',''));
   await db.query(briefingListingJournalFixtureSchema);
   await db.query('INSERT INTO news_briefing_listing_source(origin_revision,source_revision,position,installed) VALUES($1,$1,0,$2)',
    [origin,JSON.stringify(initial)]);
   await db.query('INSERT INTO news_briefing_listing_installs(operation_id,generation) VALUES($1,1)',[installation]);
   for(let n=1;n<=3;n++){
    const item={id:id(n),source_id:'bbc-world',kind:'article',title:'Researchers study coastal vegetation '+n,
     excerpt:'Researchers describe observations from one coastal field survey.',url:'https://example.invalid/claim/'+n};
    await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at)
     VALUES($1,$2,'Science',$3,$4,$5,$6,now()-$7*interval '1 minute')`,[item.id,item.source_id,item.kind,item.title,item.url,item.excerpt,n]);
    const document=n===3?{version:2,id:item.id,title:item.title,kind:item.kind,source:{url:item.url},publicationPolicy:'first-draft-v1',
     evidence:sourceEvidence(item),generatedAt:'2026-12-27T18:00:00.001Z',
     briefing:{overview:'Researchers describe observations from a field survey and report the findings from one site.',
      points:['The report includes the outcome of an observational field survey.'],context:'The research team used the available site observations.',
      limitations:'The experiment describes only a single sample.'}}:null;
    await db.query('INSERT INTO story_documents(item_id,document,priority,generated_at) VALUES($1,$2,$3,now())',
     [item.id,document?JSON.stringify(document):null,n===1?98:10]);
   }
  });
  const state=()=>transaction(async db=>(await db.query(`SELECT
   (SELECT count(*)::int FROM public_job_claims) AS claims,
   (SELECT count(*)::int FROM news_briefing_story_claim_receipts) AS receipts,
   (SELECT count(*)::int FROM news_briefing_story_claim_streams) AS workers,
   (SELECT data FROM worker_state WHERE id='scheduler-briefing-slots') AS turn`)).rows[0]);
  const empty=await state();
  const first=await journal.previewStoryClaim('generation',signal);
  assert(first);
  assert.equal(first.expected.itemId,id(1));
  assert.equal(first.expected.lane,'generation');
  assert.equal(first.sequence,1);
  assert.deepEqual(await state(),empty,'Planning alone creates no slot, claim or receipt');
  await assert.rejects(journal.previewStoryClaim('both',signal),/unavailable/);
  generationGrant=null;
  await assert.rejects(journal.claimPlannedStory(first,signal),/unavailable/);
  generationGrant=worker;
  await assert.rejects(journal.claimPlannedStory({...first,requestPhase:'archive'},signal),/unavailable/);
  await transaction(db=>db.query("UPDATE story_documents SET available_at=now()+interval '10 minutes' WHERE item_id=$1",[id(1)]));
  await assert.rejects(journal.claimPlannedStory(first,signal),/selection changed/);
  await transaction(db=>db.query('UPDATE story_documents SET available_at=now() WHERE item_id=$1',[id(1)]));
  assert.deepEqual(await state(),empty);

  alterAtRead=reads+2;
  await assert.rejects(journal.claimPlannedStory(first,signal),/unavailable/);
  assert.deepEqual(await state(),empty,'Changed policy proof rolls back claim and worker turn');
  crashBefore=true;
  await assert.rejects(journal.claimPlannedStory(first,signal),/crash before/);
  assert.deepEqual(await state(),empty);
  loseAck=true;
  await assert.rejects(journal.claimPlannedStory(first,signal),/lost claim acknowledgment/);
  journal=makeJournal();fence=makeFence();
  const [delivery,replayed]=await Promise.all([
   journal.claimPlannedStory(first,signal),journal.readStoryClaimDelivery(first,signal),
  ]);
  assert.deepEqual(delivery,replayed);
  assert.equal(delivery.item_id,id(1));
  assert.equal(delivery.job.lease,delivery.lease);
  assert.deepEqual(await state(),{claims:1,receipts:1,workers:1,turn:{generation:1}});
  generationGrant={...worker,grantId:randomUUID()};
  await assert.rejects(journal.readStoryClaimDelivery(first,signal),/unavailable/);
  generationGrant=worker;
  await assert.rejects(journal.readStoryClaimDelivery({...first,expected:{...first.expected,revision:id(800)}},signal),/unavailable/);
  const next=await journal.previewStoryClaim('generation',signal);
  assert(next);
  assert.equal(next.sequence,2);
  assert.equal(next.expected.itemId,id(2));
  await assert.rejects(journal.claimPlannedStory(next,signal),/unavailable/);
  await transaction(db=>db.query("UPDATE news_briefing_story_claim_receipts SET deadline=now()-interval '1 second'"));
  await assert.rejects(journal.readStoryClaimDelivery(first,signal),/unavailable/);
  const second=await journal.claimPlannedStory(next,signal);
  assert.equal(second.item_id,id(2));
  assert.notEqual(second.lease,delivery.lease);
  assert.deepEqual(await state(),{claims:2,receipts:1,workers:1,turn:{generation:2}});
  await assert.rejects(journal.claimPlannedStory(first,signal),/unavailable/);
  assert.deepEqual(await state(),{claims:2,receipts:1,workers:1,turn:{generation:2}});

  const archive=await journal.previewStoryClaim('archive',signal);
  assert(archive);
  assert.equal(archive.expected.itemId,id(3));
  assert.equal(archive.expected.lane,'archive');
  const fp=await transaction(async db=>(await db.query(`SELECT ${briefingFingerprintSql('i','s.document')} AS fingerprint
   FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[id(3)])).rows[0].fingerprint);
  const decision=prepareListingSemanticDecision(randomUUID(),randomUUID(),id(3),
   {id:id(3),fingerprint:fp,decision:'reject',note:'Synthetic editorial withdrawal before lease handoff.'});
  const withdrawn:Plan={operationId:decision.mutation.operationId,sourceRevision:briefingListingMutationRevision(decision.mutation),
   expectedGeneration:1,expectedSourceRevision:origin,heads:{[briefingListingUrl]:{
    incarnation,generation:2,epoch:2,policyDigest:head.policyDigest,status:'withheld',releaseId:null,manifest:null,
   }}};
  afterCommit=async()=>{await fence.begin(withdrawn,signal);};
  await assert.rejects(journal.claimPlannedStory(archive,signal),/unavailable/);
  assert.deepEqual(await state(),{claims:3,receipts:2,workers:2,turn:{generation:2,archive:1}});
  await assert.rejects(journal.readStoryClaimDelivery(archive,signal),/unavailable/);
  await journal.mutate(decision.mutation,decision.apply,signal);
  await fence.reconcile(withdrawn.operationId,signal);
  await assert.rejects(journal.claimPlannedStory(archive,signal),/unavailable/);
  assert.equal((await state()).claims,3);
  assert.equal(await transaction(async db=>(await db.query('SELECT count(*)::int n FROM public_job_events')).rows[0].n),0);
  console.log('PASS: authenticated story claim rechecks selector and policy, recovers one active lease after lost ACK, rejects expired sequence, and withholds after withdrawal between commit and delivery.');
 }finally{await pool.query(`DROP SCHEMA "${namespace}" CASCADE`);}
}
