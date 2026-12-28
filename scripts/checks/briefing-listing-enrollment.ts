import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {schema} from '../../lib/db';
import type {Item} from '../../lib/model';
import {briefingListingJournalFixtureSchema,briefingListingMutationRevision,createBriefingListingJournal} from '../../lib/briefing-listing-journal';
import {briefingListingUrl} from '../../lib/news-briefing-listing.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {enqueueListingTranslation,translationEnqueuePayloadDigest} from '../../lib/briefing-listing-translation-origin';
import {
 prepareLegacyListingTranslation,prepareListingClaim,prepareListingEditorResult,prepareListingFallbackEdition,
} from '../../lib/briefing-listing-writers';
import {translationKey,translationStatus} from '../../lib/translation';
import {sourceEvidence} from '../../lib/source-evidence';
import {recordClaim} from '../../lib/job-ledger';
import {publicJob} from '../../lib/job-contract';
import {claimEditor} from '../../lib/editor-worker';
import {slotFor} from '../../lib/publish';

const id=(n:number)=>n.toString(16).padStart(64,'0');
const exact=(column:string)=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
type Journal=ReturnType<typeof createBriefingListingJournal>;
type Mutation=Parameters<Journal['mutate']>[0];
type Plan=Parameters<Journal['source']['installIfCurrent']>[0]['plan'];
type Head=Plan['heads'][string];
type FenceValue={phase:'pending';operation:Plan}|{phase:'current';sourceRevision:string;heads:Plan['heads'];operation?:Plan};

export async function checkBriefingListingEnrollment(pool:Pool){
 const namespace='listing_enrollment_'+randomUUID().replaceAll('-','');
 let failBefore=false,loseAck=false;
 async function transaction<T>(callback:(db:PoolClient)=>Promise<T>){
  const db=await pool.connect();
  let committed=false;
  try{
   await db.query('BEGIN');
   await db.query(`SET LOCAL search_path TO "${namespace}",public`);
   const value=await callback(db);
   if(failBefore){failBefore=false;throw Error('Crash before commit');}
   await db.query('COMMIT');
   committed=true;
   if(loseAck){loseAck=false;throw Error('Lost commit acknowledgment');}
   return value;
  }catch(error){if(!committed)await db.query('ROLLBACK');throw error;}
  finally{db.release();}
 }
 const signal=new AbortController().signal;
 const sourceRevision=id(1);
 const genesis:Head={incarnation:randomUUID(),generation:1,epoch:1,policyDigest:id(2),
  status:'withheld',releaseId:null,manifest:null};
 const install={operationId:randomUUID(),sourceRevision,heads:{[briefingListingUrl]:genesis}};
 let fenceValue:FenceValue={phase:'current',sourceRevision,heads:install.heads};
 let revision=randomUUID();
 const makeJournal=()=>createBriefingListingJournal({transaction,async readPending(op){
  return fenceValue.phase==='pending'&&fenceValue.operation.operationId===op?structuredClone(fenceValue.operation):null;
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
    [briefingListingUrl]:{...genesis,generation:previous.generation+1,epoch:previous.epoch+1},
   }};
  await fence.begin(operation,signal);
  return operation.operationId;
 }

 await pool.query(`CREATE SCHEMA "${namespace}"`);
 try{
  await transaction(async db=>{
   await db.query(schema.replace('REVOKE ALL ON SCHEMA public FROM PUBLIC;',''));
   await db.query(briefingListingJournalFixtureSchema);
   await db.query('INSERT INTO news_briefing_listing_source(origin_revision,source_revision,position,installed) VALUES($1,$1,0,$2)',
    [sourceRevision,JSON.stringify(install)]);
   await db.query('INSERT INTO news_briefing_listing_installs(operation_id,generation) VALUES($1,1)',[install.operationId]);
  });
  const position=()=>transaction(async db=>(await db.query('SELECT position FROM news_briefing_listing_source')).rows[0].position);
  const turn=()=>transaction(async db=>(await db.query("SELECT data->>'claims' AS turn FROM worker_state WHERE id='scheduler-translation'")).rows[0]?.turn??'0');
  const idle=randomUUID();
  failBefore=true;
  await assert.rejects(journal.idleTranslationTurn(idle,'0',signal),/Crash before/);
  assert.equal(await turn(),'0');
  loseAck=true;
  await assert.rejects(journal.idleTranslationTurn(idle,'0',signal),/Lost commit/);
  journal=makeJournal();fence=makeFence();
  assert.deepEqual(await journal.idleTranslationTurn(idle,'0',signal),{turn:'1',replayed:true});
  await assert.rejects(journal.idleTranslationTurn(idle,'1',signal),/unavailable/);
  assert.equal(await turn(),'1');
  for(let n=1;n<9;n++){
   assert.deepEqual(await journal.idleTranslationTurn(randomUUID(),String(n),signal),{turn:String(n+1),replayed:false});
  }
  assert.equal(await turn(),'9');
  assert.equal(await position(),0);
  assert.equal(await fence.readFence({url:briefingListingUrl,signal}).then((h:Head)=>h.generation),1);

  const items=await transaction(async db=>{
   for(const [n,publisher] of [[11,'eco'],[12,'eco'],[13,'bbc-world'],[14,'eco'],[15,'eco']] as const){
    const original={id:id(n),source_id:publisher,kind:'article',title:n===13?'Coastal researchers reviewed a survey':'Investigadores analisam um estudo costeiro',
     excerpt:n===13?'Coastal researchers reviewed a survey to document local findings.':'Investigadores analisam um estudo costeiro e descrevem os resultados de uma amostra.',
     url:'https://example.invalid/'+n,source_context:null};
    const briefing={version:2,id:original.id,title:original.title,kind:original.kind,source:{url:original.url},publicationPolicy:'first-draft-v1',
     evidence:sourceEvidence(original),generatedAt:'2026-12-27T18:00:00.000Z',
     briefing:{overview:'Researchers describe a controlled coastal survey and its reported outcome.',
      points:['The report includes the outcome of an experiment.'],context:'The experiment used a controlled research setting.',
      limitations:'The experiment describes only a single sample.'}};
    await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at)
     VALUES($1,$2,'Science',$3,$4,$5,$6,now()-interval '1 hour')`,
     [original.id,publisher,original.kind,original.title,original.url,original.excerpt]);
    await db.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,now())',[original.id,JSON.stringify(briefing)]);
   }
   return (await db.query<Item>('SELECT * FROM items ORDER BY id')).rows;
  });
  const [legacy,editorItem,english,fallbackItem,unproven]=items;
  const legacyLease=randomUUID(),key=translationKey(legacy),unprovenKey=translationKey(unproven);
  const original=await transaction(async db=>{
   const job=(await db.query(`INSERT INTO translations(key,payload,status,lease,result) VALUES($1,$2,'done',$3,$4)
    RETURNING payload,${exact('created_at')} AS time`,[key,JSON.stringify({title:legacy.title,summary:legacy.excerpt}),
    legacyLease,JSON.stringify({language:'pt',title:'Researchers study a coastal survey',summary:'The survey reports results from one sample.'})])).rows[0];
   await recordClaim(db,publicJob('translation',key,job.payload,legacyLease));
   await db.query("INSERT INTO translations(key,payload) VALUES($1,$2)",[unprovenKey,JSON.stringify({title:unproven.title,summary:unproven.excerpt})]);
   return {key,itemId:legacy.id,sourceRevision:sourceEvidence(legacy).revision,queuedAt:job.time,
    payloadDigest:translationEnqueuePayloadDigest(job.payload),lease:legacyLease};
  });
  await assert.rejects(prepareLegacyListingTranslation(randomUUID(),unprovenKey,async()=>[],signal),/held/);
  await assert.rejects(prepareLegacyListingTranslation(randomUUID(),key,async()=>[original,{...original,itemId:unproven.id}],signal),/ambiguous/);
  await assert.rejects(transaction(db=>enqueueListingTranslation(db,unproven.id)),/Missing trusted/);
  for(const changed of [{itemId:unproven.id},{lease:randomUUID()},{payloadDigest:id(3)},{queuedAt:'2026-01-01T00:00:00.000000Z'},{sourceRevision:id(4)}]){
   const bad=await prepareLegacyListingTranslation(randomUUID(),key,async()=>[{...original,...changed}],signal);
   await assert.rejects(transaction(bad.apply),/held/);
  }
  const recovered=await prepareLegacyListingTranslation(randomUUID(),key,async()=>[original],signal);
  const recoverOp=await begin(recovered.mutation);
  failBefore=true;
  await assert.rejects(journal.mutate(recovered.mutation,recovered.apply,signal),/Crash before/);
  assert.equal(await position(),0);
  loseAck=true;
  await assert.rejects(journal.mutate(recovered.mutation,recovered.apply,signal),/Lost commit/);
  journal=makeJournal();fence=makeFence();
  assert.equal((await journal.mutate(recovered.mutation,recovered.apply,signal)).replayed,true);
  await fence.reconcile(recoverOp,signal);
  assert.equal((await transaction(db=>translationStatus([key],db)))[0].status,'review');
  assert.equal(await position(),1);
  assert.deepEqual(await transaction(async db=>(await db.query('SELECT translation_key,item_id FROM news_briefing_translation_origins')).rows),
   [{translation_key:key,item_id:legacy.id}]);

  // A real candidate in an alleged idle tick must roll back the claim,
  // receipt and turn. The unproven candidate cannot use the guarded claim lane.
  await assert.rejects(journal.idleTranslationTurn(randomUUID(),'9',signal),/claim changed/);
  const expiryLease=randomUUID();
  await transaction(db=>db.query(`UPDATE translations SET status='working',lease=$2,
   attempts=3,claimed_at=now()-interval '41 minutes' WHERE key=$1`,[unprovenKey,expiryLease]));
  await assert.rejects(journal.idleTranslationTurn(randomUUID(),'9',signal),/expiry affected keys changed/);
  assert.equal(await transaction(async db=>(await db.query('SELECT status FROM translations WHERE key=$1',[unprovenKey])).rows[0].status),'working');
  await transaction(db=>db.query("UPDATE translations SET status='pending',lease=NULL,attempts=0,claimed_at=NULL WHERE key=$1",[unprovenKey]));
  assert.equal(await turn(),'9');
  await assert.rejects(transaction(db=>prepareListingClaim(db,randomUUID(),{expiredKeys:[],claimedKey:unprovenKey})),/Missing trusted/);
  assert.equal(await transaction(async db=>(await db.query('SELECT attempts FROM translations WHERE key=$1',[unprovenKey])).rows[0].attempts),0);

  const selected=[editorItem,legacy,english];
  const summary='Investigadores analisam um estudo costeiro';
  const editorId='enrollment-fixture-editor';
  const editorClaim=await transaction(async db=>{
   const payload={items:selected,podcasts:[],stats:{ok:1,failed:0}};
   await db.query("INSERT INTO editor_jobs(id,publish_at,payload) VALUES($1,now()-interval '1 minute',$2)",
    [editorId,JSON.stringify(payload)]);
   const claim=await claimEditor(fn=>fn(db));
   assert(claim);
   assert.equal(claim.id,editorId);
   assert.deepEqual(claim.items.map((item:Item)=>item.id),selected.map(item=>item.id));
   return (await db.query(`SELECT ${exact('claimed_at')} AS time FROM editor_jobs WHERE id=$1`,[editorId])).rows[0].time as string;
  });
  const editorInput={id:editorId,model:'fixture',brief:'A synthetic desk result for review.',
   stories:selected.map(i=>({id:i.id,summary:i.id===english.id?i.excerpt:summary}))};
  const editionState=()=>transaction(async db=>(await db.query(`SELECT
   (SELECT count(*)::int FROM editions) AS editions,
   (SELECT status FROM editor_jobs WHERE id=$1) AS editor,
   (SELECT count(*)::int FROM news_briefing_translation_origins) AS origins,
   (SELECT summary FROM items WHERE id=$2) AS summary`,[editorId,editorItem.id])).rows[0]);
  await assert.rejects(transaction(db=>prepareListingEditorResult(db,randomUUID(),editorInput,'2026-01-01T00:00:00.000000Z')),/claim changed/);
  const editor=await transaction(db=>prepareListingEditorResult(db,randomUUID(),editorInput,editorClaim));
  const editorOp=await begin(editor.mutation);
  const before=await editionState();
  failBefore=true;
  await assert.rejects(journal.mutate(editor.mutation,editor.apply,signal),/Crash before/);
  assert.deepEqual(await editionState(),before);
  loseAck=true;
  await assert.rejects(journal.mutate(editor.mutation,editor.apply,signal),/Lost commit/);
  journal=makeJournal();fence=makeFence();
  assert.equal((await journal.mutate(editor.mutation,editor.apply,signal)).replayed,true);
  await fence.reconcile(editorOp,signal);
  assert.deepEqual(await editionState(),{editions:1,editor:'done',origins:3,summary});

  const slot=slotFor(new Date('2026-12-28T07:56:59.000Z'));
  const startedAt=await transaction(async db=>(await db.query(`INSERT INTO jobs(id,status) VALUES($1,'running')
   RETURNING ${exact('started_at')} AS time`,['prepare:'+slot.id])).rows[0].time as string);
  const fallbackInput={slot,startedAt,pods:[],stats:{ok:1,failed:0},result:{brief:'Publisher excerpts from the synthetic desk.',
   mode:'publisher excerpts',items:[{...fallbackItem,summary,summary_kind:'extractive'}]}};
  assert.throws(()=>prepareListingFallbackEdition(randomUUID(),{...fallbackInput,result:{...fallbackInput.result,mode:'AI summaries'}}),
   /Invalid publisher-excerpt/);
  const fallback=prepareListingFallbackEdition(randomUUID(),fallbackInput);
  const fallbackOp=await begin(fallback.mutation);
  const beforeFallback=await editionState();
  failBefore=true;
  await assert.rejects(journal.mutate(fallback.mutation,fallback.apply,signal),/Crash before/);
  assert.deepEqual(await editionState(),beforeFallback);
  loseAck=true;
  await assert.rejects(journal.mutate(fallback.mutation,fallback.apply,signal),/Lost commit/);
  journal=makeJournal();fence=makeFence();
  assert.equal((await journal.mutate(fallback.mutation,fallback.apply,signal)).replayed,true);
  await fence.reconcile(fallbackOp,signal);
  assert.deepEqual(await editionState(),{editions:2,editor:'done',origins:4,summary});
  assert.equal(await transaction(async db=>(await db.query('SELECT status FROM jobs WHERE id=$1',['prepare:'+slot.id])).rows[0].status),'done');
  assert.equal(await position(),3);
  assert.equal(await turn(),'9');

  // Use the ordinary scheduler on the tenth committed turn. Newer jobs get
  // higher priorities, but the verified oldest job still wins.
  const oldestKey=translationKey({...editorItem,summary});
  await transaction(async db=>{
   await db.query("UPDATE translations SET available_at=now()+interval '1 hour' WHERE key=$1",[unprovenKey]);
   await db.query("UPDATE translations SET created_at=now()-interval '30 days',priority=0 WHERE key=$1",[oldestKey]);
   await db.query("UPDATE translations SET priority=99 WHERE key<>$1 AND status='pending'",[oldestKey]);
  });
  const fair=await transaction(db=>prepareListingClaim(db,randomUUID(),{expiredKeys:[],claimedKey:oldestKey}));
  const fairOp=await begin(fair.mutation);
  await journal.mutate(fair.mutation,fair.apply,signal);
  await fence.reconcile(fairOp,signal);
  assert.equal(await turn(),'10');
  assert.deepEqual(await transaction(async db=>(await db.query(
   "SELECT artifact_id FROM public_job_claims WHERE task='translation' AND lease<>$1",[legacyLease])).rows),
   [{artifact_id:oldestKey}]);
  console.log('PASS: exact legacy translation provenance and holds, edition summary/enqueue atomic recovery, idle crash/replay, and oldest job on turn ten.');
 }finally{await pool.query(`DROP SCHEMA "${namespace}" CASCADE`);}
}
