import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {HttpError} from './model';
import {briefingListingBounds,type BriefingListingCut} from './briefing-listing-compiler';
import {briefingListingUrl} from './news-briefing-listing.mjs';
import {canonical} from './news-publication-authority.mjs';
import {claimTranslation} from './translation';
import {briefingListingClock,exactBriefingClock} from './briefing-listing-clock';
import type {BriefingListingEvidence} from './briefing-listing-pending';
import {listingTranslationScheduleSchema,sweepListingTranslationClock,validTranslationClockAuthority,
 type TranslationClockAuthority} from './briefing-listing-translation-schedule';
import {storyClaimPhaseSchema,type StoryClaimPhase} from './story-documents';
import {commitListingStoryClaim,plannedStoryClaimSchema,previewListingStoryClaim,readListingStoryClaim,
 storyClaimDeliverySchema,storyWorkerGrantSchema,type StoryWorkerGrant} from './briefing-listing-story-claim';

const journalLimit=4096;
const cutLimit=128;
const sha=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const match=(pattern:RegExp,value:string)=>typeof value==='string'&&pattern.exec(value)?.[0]===value;
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
const unavailable=()=>Error('Briefing listing source state is unavailable');
const equal=(a:unknown,b:unknown)=>canonical(a)===canonical(b);

type Head={incarnation:string;generation:number;epoch:number;policyDigest:string}&(
 {status:'withheld';releaseId:null;manifest:null}|
 {status:'published';releaseId:string;manifest:{cid:string;digest:string;bytes:number}});
type Heads=Record<string,Head>;
type Plan={operationId:string;expectedSourceRevision:string;expectedGeneration:number;sourceRevision:string;heads:Heads};
type Install={operationId:string;sourceRevision:string;heads:Heads};
type State={origin_revision:string;source_revision:string;position:number;installed:Install};
type Marker={position:number;source_revision:string;affected_ids:string[];closes_approval:boolean};
type Db=Pick<PoolClient,'query'>;
type Transaction=<T>(fn:(db:PoolClient)=>Promise<T>)=>Promise<T>;
type Mutation={operationId:string;intentDigest:string;affectedIds:readonly string[]};
// A caller can consume this only as a compiler checkpoint, not a read authority.
type CompilerBase={position:number;sourceRevision:string;sequence:number;policyDigest:string;selectionThrough:string};

// Deliberately separate from lib/db schema and every application startup path.
export const briefingListingJournalFixtureSchema=`
 ${listingTranslationScheduleSchema}
 ${storyClaimDeliverySchema}
 CREATE TABLE news_briefing_translation_origins (
  translation_key text PRIMARY KEY REFERENCES translations(key) ON DELETE CASCADE,
  item_id text NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  recovered_evidence text CHECK (recovered_evidence ~ '^[0-9a-f]{64}$')
 );
 CREATE TABLE news_briefing_translation_due (
  item_id text PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  wake_operation uuid NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'due' CHECK (state IN ('due','waiting_for_briefing','held_legacy_origin'))
 );
 CREATE INDEX news_briefing_translation_due_order ON news_briefing_translation_due(queued_at,item_id) WHERE state='due';
 CREATE TABLE news_briefing_translation_diagnostics (
  translation_key text NOT NULL REFERENCES translations(key) ON DELETE CASCADE,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  actor uuid NOT NULL,
  category text NOT NULL,
  note text NOT NULL,
  PRIMARY KEY (translation_key,fingerprint)
 );
 CREATE TABLE news_briefing_listing_idle_turns (
  operation_id uuid PRIMARY KEY,
  prior_turn bigint NOT NULL CHECK (prior_turn>=0),
  resulting_turn bigint NOT NULL CHECK (resulting_turn=prior_turn+1)
 );
 CREATE TABLE news_briefing_listing_source (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  origin_revision text NOT NULL CHECK (origin_revision ~ '^[0-9a-f]{64}$'),
  source_revision text NOT NULL CHECK (source_revision ~ '^[0-9a-f]{64}$'),
  position integer NOT NULL CHECK (position BETWEEN 0 AND ${journalLimit}),
  installed jsonb NOT NULL
 );
 CREATE TABLE news_briefing_listing_installs (
  operation_id uuid PRIMARY KEY,
  generation integer NOT NULL UNIQUE CHECK (generation BETWEEN 1 AND ${2*journalLimit+1})
 );
 CREATE TABLE news_briefing_listing_mutations (
  position integer PRIMARY KEY CHECK (position BETWEEN 1 AND ${journalLimit}),
  operation_id uuid NOT NULL UNIQUE,
  source_revision text NOT NULL UNIQUE CHECK (source_revision ~ '^[0-9a-f]{64}$'),
  affected_ids text[] NOT NULL CHECK (cardinality(affected_ids) BETWEEN 1 AND ${briefingListingBounds.changes}),
  closes_approval boolean NOT NULL
 );
`;

function normalize(input:Mutation){
 if(!match(uuid,input.operationId)||!match(sha,input.intentDigest)||
    !input.affectedIds.length||input.affectedIds.length>briefingListingBounds.changes||
    !input.affectedIds.every(id=>match(sha,id))||new Set(input.affectedIds).size!==input.affectedIds.length)throw unavailable();
 return {...input,affectedIds:[...input.affectedIds].sort()};
}

async function matchingMutation(db:Db,mutation:Mutation,revision:string,conflict:()=>Error=unavailable){
 const previous=(await db.query<Marker>(`SELECT position,source_revision,affected_ids,closes_approval
  FROM news_briefing_listing_mutations WHERE operation_id=$1`,[mutation.operationId])).rows[0];
 if(previous&&(previous.source_revision!==revision||!previous.closes_approval||!equal(previous.affected_ids,mutation.affectedIds)))
  throw conflict();
 return previous;
}

// The reviewed writer supplies intentDigest for the full input, including its
// revision/lease/decision. No input text or credentials are kept in the journal.
export function briefingListingMutationRevision(input:Mutation){
 const {operationId,intentDigest,affectedIds}=normalize(input);
 return createHash('sha256').update(canonical(['news-briefing-listing-mutation-v1',operationId,intentDigest,affectedIds])).digest('hex');
}

async function state(db:Db,lock=false){
 const result=await db.query<State>(`SELECT origin_revision,source_revision,position,installed
  FROM news_briefing_listing_source WHERE singleton${lock?' FOR UPDATE':''}`);
 const row=result.rows[0];
 if(!row||!match(sha,row.origin_revision)||!match(sha,row.source_revision)||
    !Number.isSafeInteger(row.position)||row.position<0||row.position>journalLimit||
    !match(uuid,row.installed?.operationId)||!match(sha,row.installed?.sourceRevision))throw unavailable();
 head(row.installed.heads);
 return row;
}

function head(heads:Heads){
 const current=heads?.[briefingListingUrl];
 if(!current||Object.keys(heads).length!==1||!match(uuid,current.incarnation)||
    !positive(current.generation)||!positive(current.epoch)||!match(sha,current.policyDigest))throw unavailable();
 return current;
}

function follows(row:State,plan:Plan){
 const prior=head(row.installed.heads),target=head(plan.heads);
 return plan.expectedGeneration===prior.generation&&plan.expectedSourceRevision===row.installed.sourceRevision&&
  target.generation===prior.generation+1&&target.incarnation===prior.incarnation&&
  (target.status==='withheld' ? target.epoch>prior.epoch&&target.manifest===null&&target.releaseId===null :
   target.status==='published'&&target.epoch>=prior.epoch&&target.releaseId!==prior.releaseId);
}

// Call in the same repeatable-read transaction as the approved source rows.
// position counts committed mutations; sequence counts compiled views and can
// advance once for many mutations. A missing checkpoint never yields a suffix.
export async function readBriefingListingCut(db:Db,base:CompilerBase|null,policyDigest:string){
 if(!match(sha,policyDigest))throw unavailable();
 const row=await state(db);
 if(base&&!exactBriefingClock(base.selectionThrough))throw unavailable();
 const clock=await briefingListingClock(db,base?.selectionThrough??null,briefingListingBounds.changes);
 let changedIds:string[]|null=null,invalidateRetained=false;
 if(base){
  if(!match(sha,base.sourceRevision)||!positive(base.sequence)||
    !Number.isSafeInteger(base.position)||base.position<0||base.position>row.position||
    base.policyDigest!==policyDigest)throw unavailable();
  const prior=base.position===0?row.origin_revision:(await db.query<Marker>(
   'SELECT source_revision FROM news_briefing_listing_mutations WHERE position=$1',[base.position])).rows[0]?.source_revision;
  if(prior!==base.sourceRevision)throw unavailable();
  if(base.position===row.position&&row.source_revision!==prior)throw unavailable();
  if(base.position===row.position&&!clock.ids.length)return null;
  if(row.position-base.position>cutLimit)throw Error('Briefing listing cut exceeds journal bounds');
  const changes=(await db.query<Marker>(`SELECT position,source_revision,affected_ids,closes_approval
   FROM news_briefing_listing_mutations WHERE position>$1 AND position<=$2 ORDER BY position LIMIT $3`,
   [base.position,row.position,cutLimit])).rows;
  if(changes.length!==row.position-base.position||changes.some((change,index)=>change.position!==base.position+index+1)||
     (changes.at(-1)?.source_revision??prior)!==row.source_revision)throw unavailable();
  changedIds=[...new Set([...clock.ids,...changes.flatMap(change=>change.affected_ids)])].sort();
  if(changedIds.length>briefingListingBounds.changes||!changedIds.every(id=>match(sha,id)))throw unavailable();
  invalidateRetained=changes.some(change=>change.closes_approval);
 }
 const cut:BriefingListingCut={snapshot:clock.snapshot,selectionThrough:clock.through,sequence:(base?.sequence??0)+1,
  sourceRevision:row.source_revision,priorSourceRevision:base?.sourceRevision??null,changedIds,policyDigest,invalidateRetained};
 return {position:row.position,cut,nextBoundary:clock.next};
}

// Performed by the trusted pending-release verifier on one repeatable-read
// source snapshot. It does not certify external custody or a synchronized clock.
export async function verifyBriefingListingCut(db:Db,evidence:BriefingListingEvidence,plan:Plan){
 const current=await state(db);
 if(current.position!==evidence.sourcePosition||current.source_revision!==evidence.sourceRevision||
    current.installed.sourceRevision!==evidence.sourceRevision)return false;
 const installed=head(current.installed.heads);
 const target=head(plan.heads);
 if(installed.incarnation!==target.incarnation||
    (installed.generation!==plan.expectedGeneration&&
     (current.installed.operationId!==plan.operationId||!equal(current.installed.heads,plan.heads))))return false;
 const clock=await briefingListingClock(db,evidence.selectionThrough,briefingListingBounds.changes);
 return clock.ids.length===0&&clock.next===evidence.nextBoundary;
}

// readPending is an authenticated linearizable read from the same independent
// store used by createPublicationFence. It only returns an exact pending plan.
// It is not a cache, a signed assertion from a request, or the publisher DB.
export function createBriefingListingJournal({transaction,readPending,readTranslationClockAuthority,
 readStoryClaimAuthority,readStoryWorkerGrant}:{
 transaction:Transaction;readPending(operationId:string,signal:AbortSignal):Promise<Plan|null>;
 readTranslationClockAuthority?:(signal:AbortSignal)=>Promise<TranslationClockAuthority|null>;
 readStoryClaimAuthority?:(signal:AbortSignal)=>Promise<TranslationClockAuthority|null>;
 readStoryWorkerGrant?:(phase:StoryClaimPhase,signal:AbortSignal)=>Promise<StoryWorkerGrant|null>;
}){
 async function observe<T>(read:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal){
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(1500)]);
  let deny=()=>{};
  try{
   deadline.throwIfAborted();
   const expired=new Promise<never>((_,reject)=>{
    deny=()=>reject(unavailable());
    deadline.addEventListener('abort',deny,{once:true});
   });
   const result=await Promise.race([read(deadline),expired]);
   deadline.throwIfAborted();
   return result;
  }finally{deadline.removeEventListener('abort',deny);}
 }
 function pendingPlan(operationId:string,signal:AbortSignal){
  return observe(deadline=>readPending(operationId,deadline),signal);
 }
 async function guardedState(db:PoolClient,signal:AbortSignal){
  signal.throwIfAborted();
  await db.query("SELECT set_config('lock_timeout','2000',true),set_config('statement_timeout','5000',true)");
  const row=await state(db,true);
  signal.throwIfAborted();
  return row;
 }
 function currentAuthority(row:State,authority:TranslationClockAuthority|null){
  const current=head(row.installed.heads);
  if(!authority||!validTranslationClockAuthority(authority)||current.status!=='published'||
     row.installed.operationId!==authority.installOperation||row.source_revision!==authority.sourceRevision||
     row.installed.sourceRevision!==authority.sourceRevision||row.position!==authority.sourcePosition||
     current.incarnation!==authority.incarnation||current.generation!==authority.generation||
     current.epoch!==authority.epoch||current.policyDigest!==authority.policyDigest||
     current.manifest.digest!==authority.manifestDigest)throw unavailable();
  return authority;
 }
 async function observeStoryClaim(row:State,phase:StoryClaimPhase,signal:AbortSignal){
  if(!readStoryClaimAuthority||!readStoryWorkerGrant)throw unavailable();
  const authority=currentAuthority(row,await observe(readStoryClaimAuthority,signal));
  const worker=storyWorkerGrantSchema.safeParse(await observe(deadline=>readStoryWorkerGrant(phase,deadline),signal));
  if(!worker.success)throw unavailable();
  return {worker:worker.data,publisherOperation:authority.installOperation,authority};
 }
 const withStoryClaim=async<T>(phase:StoryClaimPhase,signal:AbortSignal,perform:(db:PoolClient,
  control:Awaited<ReturnType<typeof observeStoryClaim>>,confirm:()=>Promise<void>)=>Promise<T>)=>
  transaction(async db=>{
   const row=await guardedState(db,signal);
   const control=await observeStoryClaim(row,phase,signal);
   return perform(db,control,async()=>{
    if(!equal(await observeStoryClaim(row,phase,signal),control))throw unavailable();
   });
  });
 return {
  previewStoryClaim(phase:StoryClaimPhase,signal:AbortSignal){
   return withStoryClaim(storyClaimPhaseSchema.parse(phase),signal,async(db,control,confirm)=>{
    const plan=await previewListingStoryClaim(db,phase,control);
    await confirm();
    return plan;
   });
  },
  async claimPlannedStory(input:unknown,signal:AbortSignal){
   const plan=plannedStoryClaimSchema.parse(input);
   await withStoryClaim(plan.requestPhase,signal,
    (db,control,confirm)=>commitListingStoryClaim(db,plan,control,confirm));
   // Do not return source work from within the write transaction. Treat
   // withdrawal between commit and delivery as a held recoverable receipt.
   return withStoryClaim(plan.requestPhase,signal,(db,control,confirm)=>readListingStoryClaim(db,plan,control,confirm));
  },
  readStoryClaimDelivery(input:unknown,signal:AbortSignal){
   const plan=plannedStoryClaimSchema.parse(input);
   return withStoryClaim(plan.requestPhase,signal,(db,control,confirm)=>readListingStoryClaim(db,plan,control,confirm));
  },
  // Administrative scheduling only. Use the same singleton as publication
  // changes, and never reconstruct current authority from a restored database.
  sweepTranslationClock(operationId:string,expectedInstall:string,signal:AbortSignal){
   if(!match(uuid,operationId)||!match(uuid,expectedInstall)||!readTranslationClockAuthority)throw unavailable();
   return transaction(async db=>{
    const row=await guardedState(db,signal);
    const authority=currentAuthority(row,await observe(readTranslationClockAuthority,signal));
    if(expectedInstall!==authority.installOperation)throw unavailable();
    return sweepListingTranslationClock(db,operationId,authority,async()=>{
     if(!equal(await observe(readTranslationClockAuthority,signal),authority))throw unavailable();
    });
   });
  },
  // An empty scheduler turn is only administrative when the real SQL
  // finds no claim and no expiries. Otherwise its entire transaction rolls
  // back and the caller must plan the exact affected IDs behind the fence.
  idleTranslationTurn(operationId:string,priorTurn:string,signal:AbortSignal){
   if(!match(uuid,operationId)||!/^\d{1,15}$/.test(priorTurn)||BigInt(priorTurn)>=999999999999999n||
     BigInt(priorTurn).toString()!==priorTurn)throw unavailable();
   return transaction(async db=>{
    const row=await guardedState(db,signal);
    if(row.source_revision!==row.installed.sourceRevision)throw unavailable();
    const previous=(await db.query<{prior:string;result:string}>(`SELECT prior_turn::text AS prior,resulting_turn::text AS result
     FROM news_briefing_listing_idle_turns WHERE operation_id=$1`,[operationId])).rows[0];
    const expected=(BigInt(priorTurn)+1n).toString();
    if(previous){
     if(previous.prior!==priorTurn||previous.result!==expected)throw unavailable();
     return {turn:expected,replayed:true};
    }
    const current=(await db.query<{turn:string}>(`SELECT coalesce(data->>'claims','0') AS turn FROM worker_state
     WHERE id='scheduler-translation' FOR UPDATE`)).rows[0]?.turn??'0';
    if(current!==priorTurn)throw unavailable();
    const count=(await db.query<{count:number}>('SELECT count(*)::int AS count FROM news_briefing_listing_idle_turns')).rows[0].count;
    if(count>=journalLimit)throw Error('Translation idle receipt capacity exhausted');
    await claimTranslation(fn=>fn(db),{expiredKeys:[],claimedKey:null});
    const result=(await db.query<{turn:string}>(`SELECT data->>'claims' AS turn FROM worker_state WHERE id='scheduler-translation'`)).rows[0];
    if(result?.turn!==expected)throw unavailable();
    signal.throwIfAborted();
    await db.query(`INSERT INTO news_briefing_listing_idle_turns(operation_id,prior_turn,resulting_turn) VALUES($1,$2,$3)`,
     [operationId,priorTurn,expected]);
    return {turn:expected,replayed:false};
   });
  },
  // Prepare an exact hold for one trusted writer. The read-only preflight
  // has row locks for a coherent decision, but it never writes the decision.
  describeEditorialMutation(input:Mutation,validate:(db:PoolClient)=>Promise<unknown>,signal:AbortSignal){
   const mutation=normalize(input),sourceRevision=briefingListingMutationRevision(mutation);
   return transaction(async db=>{
    const row=await guardedState(db,signal);
    if(await matchingMutation(db,mutation,sourceRevision,
     ()=>new HttpError(409,'This request key is already assigned to a different editorial decision.')))return {sourceRevision,plan:null};
    if(row.source_revision!==row.installed.sourceRevision||row.position>=journalLimit)throw unavailable();
    await validate(db);
    signal.throwIfAborted();
    const current=head(row.installed.heads);
    const plan:Plan={operationId:mutation.operationId,sourceRevision,expectedGeneration:current.generation,
     expectedSourceRevision:row.installed.sourceRevision,heads:{[briefingListingUrl]:{
      incarnation:current.incarnation,generation:current.generation+1,epoch:current.epoch+1,policyDigest:current.policyDigest,
      status:'withheld',releaseId:null,manifest:null,
     }}};
    return {sourceRevision,plan};
   });
  },
  // All candidate mutations conservatively close authority before SQL starts.
  // The trusted callback uses this connection only and has no external effects.
  mutate(input:Mutation,mutateSource:(db:PoolClient)=>Promise<unknown>,signal:AbortSignal){
   const mutation=normalize(input);
   const revision=briefingListingMutationRevision(mutation);
   return transaction(async db=>{
    const row=await guardedState(db,signal);
    const previous=await matchingMutation(db,mutation,revision);
    if(previous)return {position:previous.position,sourceRevision:revision,replayed:true};
    const plan=await pendingPlan(mutation.operationId,signal);
    signal.throwIfAborted();
    if(!plan||plan.operationId!==mutation.operationId||plan.sourceRevision!==revision||head(plan.heads).status!=='withheld'||
       !follows(row,plan)||row.source_revision!==row.installed.sourceRevision||row.position>=journalLimit)throw unavailable();
    const position=row.position+1;
    await mutateSource(db);
    if(!equal(await pendingPlan(mutation.operationId,signal),plan))throw unavailable();
    signal.throwIfAborted();
    await db.query(`INSERT INTO news_briefing_listing_mutations(position,operation_id,source_revision,affected_ids,closes_approval)
      VALUES($1,$2,$3,$4,true)`,[position,mutation.operationId,revision,mutation.affectedIds]);
    await db.query('UPDATE news_briefing_listing_source SET position=$1,source_revision=$2 WHERE singleton',[position,revision]);
    return {position,sourceRevision:revision,replayed:false};
   });
  },
  source:{
   readCurrentInstall({operationId,signal}:{operationId:string;signal:AbortSignal}){
    return transaction(async db=>{
     signal.throwIfAborted();
     const row=await state(db);
     signal.throwIfAborted();
     return row.installed.operationId===operationId&&row.source_revision===row.installed.sourceRevision?row.installed:null;
    });
   },
   installIfCurrent({plan:input,signal}:{plan:Plan;signal:AbortSignal}){
    const plan=structuredClone(input);
    return transaction(async db=>{
     const row=await guardedState(db,signal);
     const pending=await pendingPlan(plan.operationId,signal);
     signal.throwIfAborted();
     if(!pending||!equal(pending,plan)||row.source_revision!==plan.sourceRevision)return false;
     const receipt:Install={operationId:plan.operationId,sourceRevision:plan.sourceRevision,heads:plan.heads};
     if(row.installed.operationId===plan.operationId)return equal(row.installed,receipt);
     if(!follows(row,plan))return false;
     const target=head(plan.heads);
     if(target.status==='published'&&row.installed.sourceRevision!==row.source_revision)return false;
     if(target.status==='withheld'){
      const mutation=(await db.query<{operation_id:string;closes_approval:boolean}>(`SELECT operation_id,closes_approval
       FROM news_briefing_listing_mutations WHERE position=$1 AND source_revision=$2`,[row.position,plan.sourceRevision])).rows[0];
      if(mutation?.operation_id!==plan.operationId||!mutation.closes_approval)return false;
     }
     signal.throwIfAborted();
     const operation=await db.query(`INSERT INTO news_briefing_listing_installs(operation_id,generation)
      VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING operation_id`,[plan.operationId,target.generation]);
     if(operation.rowCount!==1)return false;
     await db.query('UPDATE news_briefing_listing_source SET installed=$1 WHERE singleton',[JSON.stringify(receipt)]);
     return true;
    });
   },
  },
 };
}
