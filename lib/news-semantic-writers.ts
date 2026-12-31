import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {canonical} from './news-publication-authority.mjs';
import {createSemanticWriterGate,semanticScopedIdentity} from './news-semantic-writer-gate.mjs';
import {publishSemanticOverviewPair} from './news-semantic-overview-publisher.mjs';
import {readSemanticOverviewPair,semanticOverviewSourceRevision,type ReadSemanticApprovalCut} from './news-semantic-overview-source';
import {readSemanticIndexState} from './semantic-map';
import {refreshSemanticIndexInTransaction} from './semantic-index';
import {briefingSemanticDecisionSchema,reviewBriefingSemantics} from './briefing-semantic-review';
import {reviewTranslation,translationDecisionSchema} from './translation-review';
import {qualityReviewSchema,saveQualityReview} from './quality-review';
import {claimTranslation,saveTranslation,translationClaimJournalLimit,translationResultSchema,type TranslationResultReceipt} from './translation';
import type {Item} from './model';
import {sources} from './catalog';
import {storyPinSchema,storyResultSchema} from './story-documents';
import {prepareListingCollection,prepareListingDraft,prepareListingPin} from './briefing-listing-writers';
import {dueListingTranslations,settleListingTranslationWake} from './briefing-listing-translation-producer';

const limit=4096;
const equal=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
const fingerprint=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
const unavailable=()=>Error('Enrolled semantic writer is unavailable');
type Transaction=<T>(fn:(db:PoolClient)=>Promise<T>)=>Promise<T>;
type Command={operationId:string;expectedEpoch:number;expectedSourceRevision:string};
type Intent=Command&{intentDigest:string};
type Authorization=()=>Promise<void>;
const collectionAudience='news:guarded-collection-v1' as const;
type CollectionLease={sourceId:string;lease:string};
type CollectionGrantRequest=Readonly<Command&CollectionLease&{audience:typeof collectionAudience;batchDigest:string}>;
type CollectionIdentity={issuer:string;principal:string;workloadRevision:string;policyRevision:string};
type CollectionGrant=CollectionGrantRequest&CollectionIdentity&{issuedAt:number;expiresAt:number};
type VerifyCollectionGrant=(scope:CollectionGrantRequest,signal:AbortSignal)=>Promise<CollectionGrant|null>;
type Due={item_id:string;wake_operation:string};
const key=(value:string)=>typeof value==='string'&&value.length===64&&/^[a-f0-9]{64}$/.test(value);
const uuid=(value:string)=>typeof value==='string'&&value.length===36&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const workloadName=(value:string)=>typeof value==='string'&&value.length<=128&&/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value);
const validTurn=(value:string)=>typeof value==='string'&&/^(?:0|[1-9]\d{0,14})$/.test(value)&&BigInt(value)<999999999999999n&&BigInt(value).toString()===value;
type State={incarnation:string;epoch:number;source_revision:string};
type Result={ok:boolean;itemId?:string;documentDigest?:string}|{processed:number|null}|{affectedIds:string[]}|{claim:{key:string;lease:string}|null;expired:number}|{settled:number};
type Receipt<T extends Result=Result>={intent:Intent;incarnation:string;epoch:number;sourceRevision:string;publication:'eligible'|'authority-held';result:T};
type PendingPolicy=Omit<Awaited<ReturnType<ReadSemanticApprovalCut>>,'status'|'sourceRevision'>;
type GateStore={
 read(signal:AbortSignal):Promise<{revision:number|string;value:unknown}|null>;
 compareAndSwap(input:{revision:number|string;next:any;signal:AbortSignal}):Promise<boolean>;
};
type ScopedPlan={operationId:string;incarnation:string;generation:number;epoch:number;releaseId:string;
 expectedGeneration:number;expectedSourceRevision:string;expectedPreviousReleaseId:string|null};
type Publisher={
 plans:Record<string,ScopedPlan>;
 seal(domain:string,value:unknown):Uint8Array|Promise<Uint8Array>;
 stores:{id:string;stage(files:{cid:string;body:Uint8Array}[],attempt:unknown):Promise<{
   read(cid:string,maximumBytes:number):Promise<Uint8Array>;
 }> }[];
 fences:Record<string,{begin(plan:unknown,signal:AbortSignal):Promise<string>;reconcile(operationId:string,signal:AbortSignal):Promise<string>}>;
 clock?:()=>number;
};

// Disposable only. There is deliberately no startup migration or production binding.
export const semanticWriterFixtureSchema=`
 CREATE TABLE news_semantic_writer_source (
  singleton boolean PRIMARY KEY CHECK(singleton),incarnation uuid NOT NULL,epoch integer NOT NULL,
  source_revision text NOT NULL CHECK(source_revision ~ '^[0-9a-f]{64}$'),position integer NOT NULL
 );
 CREATE TABLE news_semantic_writer_idle_turns (
  operation_id uuid PRIMARY KEY,prior_turn bigint NOT NULL,resulting_turn bigint NOT NULL
 );
 CREATE TABLE news_semantic_writer_receipts (
  operation_id uuid PRIMARY KEY,epoch integer NOT NULL UNIQUE,receipt jsonb NOT NULL,publisher_plan jsonb,installation jsonb
 );`;

export function createSemanticWriters({transaction,store,readScopedInstall,verifyPublicTranslation,collectionBinding}:{
 transaction:Transaction;store:GateStore;
 readScopedInstall:(url:string,signal:AbortSignal)=>Promise<unknown>;
 verifyPublicTranslation:(db:PoolClient,key:string)=>Promise<void>;
 // A trusted server-side port. No live caller, issuer or credential is installed here.
 collectionBinding?:{identity:CollectionIdentity;verify:VerifyCollectionGrant};
}){
 const collector=collectionBinding&&{identity:{...collectionBinding.identity},verify:collectionBinding.verify};
 async function marker(db:Pick<PoolClient,'query'>,lock=false){
  const row=(await db.query<State&{position:number}>(`SELECT incarnation,epoch,source_revision,position
   FROM news_semantic_writer_source WHERE singleton${lock?' FOR UPDATE':''}`)).rows[0];
  if(!row)throw unavailable();
  return row;
 }
 async function stored(db:Pick<PoolClient,'query'>,operationId:string){
  return (await db.query<{receipt:Receipt;publisher_plan:any;installation:any}>(
   'SELECT receipt,publisher_plan,installation FROM news_semantic_writer_receipts WHERE operation_id=$1',[operationId])).rows[0];
 }
 function sameEpoch(row:State,receipt:Receipt){
  return row.incarnation===receipt.incarnation&&row.epoch===receipt.epoch&&row.source_revision===receipt.sourceRevision;
 }
 const gate=createSemanticWriterGate({store,readScopedInstall,async readCurrentCommit(closed:any,signal:AbortSignal){
  return transaction(async db=>{
   signal.throwIfAborted();
   const row=await marker(db,true);
   const saved=await stored(db,closed.intent.operationId);
   signal.throwIfAborted();
   if(!saved||saved.receipt.publication!=='eligible'||!sameEpoch(row,saved.receipt)||!equal(saved.receipt.intent,closed.intent))return null;
   return saved.installation;
  });
 }});
 async function execute<T extends Result>(command:Command,kind:string,input:unknown,authorize:Authorization,
  apply:(db:PoolClient)=>Promise<T>,signal:AbortSignal,authorityHeld?:{beforeCommit:(db:PoolClient)=>Promise<void>}):Promise<Receipt<T>>{
  await authorize();
  const intent={operationId:command.operationId,expectedEpoch:command.expectedEpoch,
   expectedSourceRevision:command.expectedSourceRevision,intentDigest:fingerprint([kind,input])};
  const existing=await gate.readControl(signal);
  const reopened=existing.value.phase==='open'&&existing.value.lastOperationId===intent.operationId;
  const closed=reopened?existing.value:await gate.close(intent,signal);
  return transaction(async db=>{
   await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
   await db.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s'");
   const row=await marker(db,true);
   const previous=await stored(db,intent.operationId);
   if((await db.query('SELECT 1 FROM news_semantic_writer_idle_turns WHERE operation_id=$1',[intent.operationId])).rowCount)throw unavailable();
   if(previous){
    if(!equal(previous.receipt.intent,intent)||!sameEpoch(row,previous.receipt)||
       previous.receipt.incarnation!==closed.incarnation||previous.receipt.epoch!==closed.epoch)throw unavailable();
    if(!reopened)await gate.requireClosed(intent,signal);
    return previous.receipt as Receipt<T>;
   }
   if(reopened||row.incarnation!==closed.incarnation||row.epoch!==intent.expectedEpoch||
      row.source_revision!==intent.expectedSourceRevision||row.position>=limit)throw unavailable();
   await authorize();
   await gate.requireClosed(intent,signal);
   const result=await apply(db);
   await gate.requireClosed(intent,signal);
   signal.throwIfAborted();
   const sourceRevision=fingerprint([closed.incarnation,closed.epoch,intent]);
   const receipt:Receipt<T>={intent,incarnation:closed.incarnation,epoch:closed.epoch,sourceRevision,
    publication:authorityHeld?'authority-held':'eligible',result};
   await db.query('INSERT INTO news_semantic_writer_receipts(operation_id,epoch,receipt) VALUES($1,$2,$3)',
    [intent.operationId,receipt.epoch,JSON.stringify(receipt)]);
   await db.query('UPDATE news_semantic_writer_source SET epoch=$1,source_revision=$2,position=position+1 WHERE singleton',
    [receipt.epoch,sourceRevision]);
   if(authorityHeld){
    await authorityHeld.beforeCommit(db);
    await gate.requireClosed(intent,signal);
   }
   return receipt;
  });
 }
 function settleTranslation(command:Command,input:unknown,authorize:Authorization,signal:AbortSignal,
  authorityHeld?:{beforeCommit:()=>Promise<void>}):Promise<Receipt<TranslationResultReceipt>>{
   const settlement=translationResultSchema.parse(input);
   // Do not change the stored receipt identity of the earlier unmounted path.
   const kind=authorityHeld?'translation-worker-result-v1':'translation-result';
   return execute(command,kind,settlement,authorize,async db=>{
    await verifyPublicTranslation(db,settlement.key);
    return saveTranslation(settlement,transactionOn(db));
   },signal,authorityHeld);
 }
 // Existing writer implementations participate in exactly the journal transaction.
 function transactionOn(db:PoolClient):Transaction{return fn=>fn(db);}
 async function currentDraft(db:PoolClient,id:string){
  return (await db.query<{document:unknown}>(`SELECT s.document FROM story_documents s
   JOIN items i ON i.id=s.item_id WHERE i.id=$1 AND i.owner_id IS NULL
   AND i.source_id NOT LIKE 'private:%' AND s.document IS NOT NULL AND s.cid IS NULL
   AND NOT EXISTS (SELECT 1 FROM quality_reviews WHERE task='briefing_semantics' AND artifact_id=i.id)`,[id])).rows[0]?.document;
 }
 async function currentTurn(db:PoolClient,lock=false){
  return (await db.query(`SELECT coalesce(data->>'claims','0') AS turn FROM worker_state
   WHERE id='scheduler-translation'${lock?' FOR UPDATE':''}`)).rows[0]?.turn??'0';
 }
 function collection(command:Command,items:readonly Item[],expectedIds:readonly string[]){
  if(!items.length||items.length>128||new Set(items.map(item=>item.id)).size!==items.length)throw unavailable();
  return prepareListingCollection(command.operationId,items,expectedIds,true);
 }
 async function requireSourceLease(db:PoolClient,scope:CollectionLease){
  const lease=await db.query(`SELECT id FROM sources WHERE id=$1 AND collection_lease=$2
   AND collection_lease_until>clock_timestamp() FOR UPDATE`,[scope.sourceId,scope.lease]);
  if(lease.rowCount!==1)throw Error('Guarded collector source lease is unavailable');
 }
 return {
  gate,
  collectPublic(command:Command,items:readonly Item[],expectedIds:readonly string[],authorize:Authorization,signal:AbortSignal){
   const prepared=collection(command,items,expectedIds);
   return execute(command,'public-collection',prepared.mutation,authorize,async db=>{
    await prepared.apply(db);
    return {affectedIds:prepared.mutation.affectedIds};
   },signal);
  },
  async collectClaimedPublic(command:Command,lease:CollectionLease,items:readonly Item[],expectedIds:readonly string[],signal:AbortSignal){
   if(!collector||!uuid(lease.lease)||!uuid(command.operationId)||
      !key(command.expectedSourceRevision)||!Number.isSafeInteger(command.expectedEpoch)||command.expectedEpoch<1||
      !sources.some(source=>source.id===lease.sourceId)||items.some(item=>item.source_id!==lease.sourceId))throw unavailable();
   const prepared=collection(command,items,expectedIds);
   const scope=Object.freeze({audience:collectionAudience,sourceId:lease.sourceId,lease:lease.lease,
    operationId:command.operationId,expectedEpoch:command.expectedEpoch,expectedSourceRevision:command.expectedSourceRevision,
    batchDigest:fingerprint([prepared.mutation.intentDigest,prepared.mutation.affectedIds])});
   const readGrant=async()=>{
    signal.throwIfAborted();
    const grant=await collector.verify(scope,signal);
    signal.throwIfAborted();
    const now=Date.now();
    if(!grant||!Object.entries(scope).every(([field,value])=>grant[field as keyof CollectionGrant]===value)||
       !workloadName(grant.issuer)||!workloadName(grant.principal)||!key(grant.workloadRevision)||!key(grant.policyRevision)||
       !Number.isSafeInteger(grant.issuedAt)||!Number.isSafeInteger(grant.expiresAt)||grant.issuedAt>now||
       grant.expiresAt<=now||grant.expiresAt-grant.issuedAt>60000||
       !equal(collector.identity,{issuer:grant.issuer,principal:grant.principal,
        workloadRevision:grant.workloadRevision,policyRevision:grant.policyRevision}))
     throw Error('Guarded collector grant is unavailable');
   };
   return execute(scope,'claimed-public-collection',{scope,identity:collector.identity},readGrant,async db=>{
    await requireSourceLease(db,scope);
    await prepared.apply(db);
    return {affectedIds:prepared.mutation.affectedIds};
   },signal,{async beforeCommit(db){
    await readGrant();
    // The local lock fences competing source claims, but cannot serialize remote revocation with COMMIT.
    await requireSourceLease(db,scope);
   }});
  },
  claimPublicTranslation(command:Command,input:{priorTurn:string;expiredKeys:readonly string[];claimedKey:string|null},
   authorize:Authorization,signal:AbortSignal){
   const scope={expiredKeys:[...input.expiredKeys].sort(),claimedKey:input.claimedKey};
   const keys=scope.claimedKey?[...scope.expiredKeys,scope.claimedKey]:scope.expiredKeys;
   if(!validTurn(input.priorTurn)||!keys.length||keys.length>translationClaimJournalLimit||
      new Set(keys).size!==keys.length||keys.some(id=>!key(id)))throw unavailable();
   const turn=input.priorTurn;
   return execute(command,'translation-claim-and-expiry',{scope,turn},authorize,async db=>{
    if(await currentTurn(db,true)!==turn)throw unavailable();
    for(const id of [...keys].sort())await verifyPublicTranslation(db,id);
    const claim=await claimTranslation(transactionOn(db),scope);
    if(await currentTurn(db)!==(BigInt(turn)+1n).toString())throw unavailable();
    return {claim:claim?{key:claim.key as string,lease:claim.lease as string}:null,expired:scope.expiredKeys.length};
   },signal);
  },
  async idleTranslationTurn(operationId:string,priorTurn:string,authorize:Authorization,signal:AbortSignal){
   if(!uuid(operationId)||!validTurn(priorTurn))throw unavailable();
   await authorize();
   const current=await gate.readControl(signal);
   return transaction(async db=>{
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s'");
    const row=await marker(db,true);
    if(current.value.phase!=='open'||row.incarnation!==current.value.incarnation||row.epoch!==current.value.epoch||
       row.source_revision!==current.value.sourceRevision||await stored(db,operationId))throw unavailable();
    const expected=(BigInt(priorTurn)+1n).toString();
    const previous=(await db.query<{prior:string;result:string}>(`SELECT prior_turn::text AS prior,resulting_turn::text AS result
     FROM news_semantic_writer_idle_turns WHERE operation_id=$1`,[operationId])).rows[0];
    if(previous){
     if(previous.prior!==priorTurn||previous.result!==expected)throw unavailable();
     return {turn:expected,replayed:true};
    }
    const count=(await db.query<{n:number}>(`SELECT count(*)::int AS n FROM
      (SELECT 1 FROM news_semantic_writer_idle_turns LIMIT $1) capped`,[limit])).rows[0].n;
    if(count>=limit||await currentTurn(db,true)!==priorTurn)throw unavailable();
    await authorize();
    await claimTranslation(transactionOn(db),{expiredKeys:[],claimedKey:null});
    if(await currentTurn(db)!==expected||(await gate.readControl(signal)).revision!==current.revision)throw unavailable();
    await db.query('INSERT INTO news_semantic_writer_idle_turns VALUES($1,$2,$3)',[operationId,priorTurn,expected]);
    return {turn:expected,replayed:false};
   });
  },
  async previewTranslationEnqueue(authorize:Authorization,signal:AbortSignal){
   await authorize();
   signal.throwIfAborted();
   return transaction(async db=>{
    await db.query("SET LOCAL statement_timeout='5s'");
    return dueListingTranslations(db);
   });
  },
  enqueueTranslations(command:Command,expected:readonly Due[],authorize:Authorization,signal:AbortSignal){
   if(!expected.length||expected.length>16||new Set(expected.map(row=>row.item_id)).size!==expected.length||
      expected.some(row=>!key(row.item_id)||!uuid(row.wake_operation)))throw unavailable();
   const due=expected.map(({item_id,wake_operation})=>({item_id,wake_operation}));
   return execute(command,'translation-enqueue',due,authorize,async db=>{
    await settleListingTranslationWake(db,due);
    return {settled:due.length};
   },signal);
  },
  async recordStoryResult(command:Command,input:unknown,sourceEvidenceRevision:string,authorize:Authorization,signal:AbortSignal){
   const story=storyResultSchema.parse(input);
   if(!key(sourceEvidenceRevision))throw unavailable();
   const draft=prepareListingDraft(command.operationId,{...story,sourceRevision:sourceEvidenceRevision},true);
   const receipt=await execute(command,'story-result',draft.mutation,authorize,async db=>{
    await draft.apply(db);
    if(await refreshSemanticIndexInTransaction(db,[story.id])!==1)throw unavailable();
    const document=await currentDraft(db,story.id);
    if(!document)throw unavailable();
    return {ok:true,itemId:story.id,documentDigest:fingerprint(document)};
   },signal);
   await authorize();
   const prior=await gate.readControl(signal);
   const current=prior.value;
   if(current.incarnation!==receipt.incarnation||current.epoch!==receipt.epoch||
      !(current.phase==='closed'&&equal(current.intent,receipt.intent)||
        current.phase==='open'&&current.lastOperationId===receipt.intent.operationId&&current.validThrough>Date.now()))
    throw unavailable();
   const document=await transaction(async db=>{
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SET LOCAL statement_timeout='5s'");
    const row=await marker(db),saved=await stored(db,receipt.intent.operationId);
    if(!sameEpoch(row,receipt)||!saved||!equal(saved.receipt,receipt))throw unavailable();
    const output=await currentDraft(db,story.id);
    if(!output||!('documentDigest' in receipt.result)||receipt.result.itemId!==story.id||
       receipt.result.documentDigest!==fingerprint(output))throw unavailable();
    return output;
   });
   await authorize();
   const after=await gate.readControl(signal);
   if(after.revision!==prior.revision||(current.phase==='open'&&current.validThrough<=Date.now()))throw unavailable();
   return {receipt,document};
  },
  recordStoryPin(command:Command,input:unknown,authorize:Authorization,signal:AbortSignal){
   const pin=storyPinSchema.parse(input);
   const prepared=prepareListingPin(command.operationId,pin);
   return execute(command,'archive-pin-receipt',prepared.mutation,authorize,async db=>{
    await prepared.apply(db);
    if(await refreshSemanticIndexInTransaction(db,[pin.id])!==1)throw unavailable();
    return {ok:true};
   },signal);
  },
  reviewBriefing(command:Command,actor:string,input:unknown,authorize:Authorization,signal:AbortSignal){
   const decision=briefingSemanticDecisionSchema.parse(input);
   return execute(command,'briefing-approval',{actor,decision},authorize,
    db=>reviewBriefingSemantics(actor,decision,transactionOn(db)),signal);
  },
  reviewTranslation(command:Command,actor:string,input:unknown,authorize:Authorization,signal:AbortSignal){
   const decision=translationDecisionSchema.parse(input);
   return execute(command,'translation-approval',{actor,decision},authorize,async db=>{
    await verifyPublicTranslation(db,decision.key);
    return reviewTranslation(actor,decision,transactionOn(db));
   },signal);
  },
  diagnoseTranslation(command:Command,actor:string,input:unknown,authorize:Authorization,signal:AbortSignal){
   const decision=qualityReviewSchema.parse(input);
   if(decision.task!=='translation')throw unavailable();
   return execute(command,'translation-diagnostic',{actor,decision},authorize,async db=>{
    await verifyPublicTranslation(db,decision.id);
    return saveQualityReview(actor,decision,db);
   },signal);
  },
  settleTranslation(command:Command,input:unknown,authorize:Authorization,signal:AbortSignal){
   return settleTranslation(command,input,authorize,signal);
  },
  settleTranslationFromWorker(command:Command,input:unknown,authorize:Authorization,signal:AbortSignal){
   // A private source settlement can commit. External worker authorization and
   // source COMMIT have no common ordering boundary for public installation.
   return settleTranslation(command,input,authorize,signal,{beforeCommit:authorize});
  },
  refreshIndex(command:Command,ids:readonly string[]|undefined,authorize:Authorization,signal:AbortSignal){
   const scope=ids?[...ids]:undefined;
   if(scope&&(!scope.length||scope.length>512||new Set(scope).size!==scope.length||
      scope.some(id=>id.length!==64||!/^[a-f0-9]{64}$/.test(id))))throw unavailable();
   return execute(command,'semantic-index',scope??null,authorize,async db=>({processed:await refreshSemanticIndexInTransaction(db,scope)}),signal);
  },
  async publish(receipt:Receipt,readPolicy:(db:Pick<PoolClient,'query'>)=>Promise<PendingPolicy>,
   publisher:Publisher,signal:AbortSignal){
   const {intent}=receipt;
   const previouslySaved=await transaction(db=>stored(db,intent.operationId));
   // Until an independent ordering protocol exists, this durable source receipt
   // cannot authorize publication. A legacy receipt without a disposition is held.
   if(!previouslySaved||previouslySaved.receipt.publication!=='eligible'||!equal(previouslySaved.receipt,receipt))
    throw unavailable();
   const control=(await gate.readControl(signal)).value;
   if(control.phase==='open'&&control.lastOperationId===intent.operationId){
    const current=await gate.install(intent.operationId,signal);
    if(current.sourceRevision!==receipt.sourceRevision||current.epoch!==receipt.epoch)throw unavailable();
    return current;
   }
   const confirm=()=>gate.requireClosed(intent,signal);
   await confirm();
   const observed=previouslySaved?.publisher_plan?null:await readSemanticOverviewPair(async db=>{
    const row=await marker(db);
    const saved=await stored(db,intent.operationId);
    if(!saved||!sameEpoch(row,receipt)||!equal(saved.receipt,receipt))throw unavailable();
    return {...await readPolicy(db),status:'approved',sourceRevision:receipt.sourceRevision};
   });
   // Preserve the exact bytes and scoped operations across a partial or
   // unacknowledged mirror pass. Recompiling would change counted_at and the CID.
   const prepared=await transaction(async db=>{
    const row=await marker(db,true);
    const saved=await stored(db,intent.operationId);
    if(!sameEpoch(row,receipt)||!saved||!equal(saved.receipt,receipt))throw unavailable();
    const plan=saved.publisher_plan??(observed&&{plans:publisher.plans,cut:{...observed,
     views:observed.views.map(view=>({...view,body:Buffer.from(view.body).toString('base64')}))}});
    if(!plan||!equal(plan.plans,publisher.plans))throw unavailable();
    const index=await readSemanticIndexState(db,true);
    const updatedAt=new Date(index?.updated_at??'').valueOf();
    if(!index?.revision||!Number.isFinite(updatedAt)||await semanticOverviewSourceRevision(row.source_revision,index.revision,updatedAt)!==plan.cut.sourceRevision)
     throw unavailable();
    await confirm();
    if(!saved.publisher_plan)await db.query('UPDATE news_semantic_writer_receipts SET publisher_plan=$1 WHERE operation_id=$2',
     [JSON.stringify(plan),intent.operationId]);
    return {...plan.cut,views:plan.cut.views.map((view:{body:string})=>({...view,body:Buffer.from(view.body,'base64')}))};
   });
   const releases=await publishSemanticOverviewPair(prepared,{...publisher,async assertCurrent(){await confirm();}},signal);
   await transaction(async db=>{
    const row=await marker(db,true);
    const saved=await stored(db,intent.operationId);
    const index=await readSemanticIndexState(db,true);
    const updatedAt=new Date(index?.updated_at??'').valueOf();
    if(!sameEpoch(row,receipt)||!saved||!equal(saved.receipt,receipt)||!index?.revision||
       !Number.isFinite(updatedAt)||await semanticOverviewSourceRevision(row.source_revision,index.revision,updatedAt)!==prepared.sourceRevision)
     throw unavailable();
    const scopeInstalls=Object.fromEntries(releases.map((release:{url:string;operationId:string;head:any})=>[release.url,
     {operationId:release.operationId,head:semanticScopedIdentity(release.url,release.head)}]));
    const installation={result:'committed',operationId:intent.operationId,incarnation:receipt.incarnation,epoch:receipt.epoch,
     intentDigest:intent.intentDigest,previousSourceRevision:intent.expectedSourceRevision,sourceRevision:receipt.sourceRevision,
     publicationRevision:prepared.sourceRevision,validThrough:prepared.validThrough,scopeInstalls};
    if(saved.installation&&!equal(saved.installation,installation))throw unavailable();
    await confirm();
    if(!saved.installation)await db.query('UPDATE news_semantic_writer_receipts SET installation=$1 WHERE operation_id=$2',
     [JSON.stringify(installation),intent.operationId]);
   });
   return gate.install(intent.operationId,signal);
  },
 };
}
