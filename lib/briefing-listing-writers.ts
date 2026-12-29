import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Item} from './model';
import {briefingItemId} from './briefing-cursor';
import {briefingListingBounds} from './briefing-listing-compiler';
import {enqueueListingEditionTranslations,enrollLegacyListingTranslation,readLegacyTranslationEvidence,requireListingTranslationOrigin,type ReadOriginalTranslationEnqueues} from './briefing-listing-translation-origin';
import {isSourcePassage} from './grounding';
import {sourceEvidence} from './source-evidence';
import {editorResultSchema,saveEditorResult,writePublicEditorSummary} from './editor-worker';
import {writeFallbackEdition} from './publish';
import {exactBriefingClock} from './briefing-listing-clock';
import {dueListingTranslations,settleListingTranslationWake,wakeListingTranslations} from './briefing-listing-translation-producer';
import {reviewBriefingSemantics} from './briefing-semantic-review';
import {qualityReviewSchema} from './quality-review';
import {translationFingerprint} from './translation-review';
import {publicJob} from './job-contract';
import {storeItems} from './collect';
import {retryStory,saveStory,saveStoryCid,storyRetrySchema} from './story-documents';
import {claimTranslation,saveTranslation,translationClaimJournalLimit,translationResultSchema} from './translation';
import {canonical} from './news-publication-authority.mjs';

function itemIds(ids:readonly string[]){
 if(!ids.length||ids.length>briefingListingBounds.changes||new Set(ids).size!==ids.length||
    ids.some(id=>id.length!==64||!briefingItemId(id)))throw Error('Invalid affected briefing IDs');
 return [...ids].sort();
}

function writer(operationId:string,kind:string,affectedIds:string[],intent:unknown,apply:(db:PoolClient)=>Promise<void>){
 // Canonicalize JSON only. The journal stores the digest and IDs, not this content.
 const bytes=Buffer.from(canonical(JSON.parse(JSON.stringify(['briefing-listing-writer-v1',kind,intent]))));
 if(bytes.length>1024*1024)throw Error('Briefing writer intent exceeds capacity');
 const intentDigest=createHash('sha256').update(bytes).digest('hex');
 return {mutation:{operationId,intentDigest,affectedIds},apply};
}

export async function prepareLegacyListingTranslation(operationId:string,key:string,
 readOriginal:ReadOriginalTranslationEnqueues,signal:AbortSignal){
 const receipt=await readLegacyTranslationEvidence(key,readOriginal,signal);
 return writer(operationId,'legacy-translation-origin',itemIds([receipt.itemId]),receipt,
  async db=>{
   await enrollLegacyListingTranslation(db,receipt);
   await wakeListingTranslations(db,operationId,[receipt.itemId]);
  });
}

// A producer plan comes from the actual durable queue, not item IDs supplied
// by a visitor. The existing journal/fence authorize applying that exact cut.
export async function prepareListingTranslationProduction(db:PoolClient,operationId:string){
 const due=await dueListingTranslations(db);
 if(!due.length)return null;
 return writer(operationId,'public-translation-production',itemIds(due.map(job=>job.item_id)),due,
  connection=>settleListingTranslationWake(connection,due));
}

export function prepareListingSemanticDecision(operationId:string,actor:string,id:string,input:unknown){
 const decision=structuredClone(input);
 const affectedIds=itemIds([id]);
 return writer(operationId,'public-semantic-decision',affectedIds,{actor,decision},async db=>{
  const result=await reviewBriefingSemantics(actor,decision,fn=>fn(db));
  if(result.itemId!==id)throw Error('Briefing review affected an unexpected item');
  await wakeListingTranslations(db,operationId,affectedIds);
 });
}

export async function prepareListingTranslationDiagnostic(db:PoolClient,operationId:string,actor:string,input:unknown){
 const diagnostic=qualityReviewSchema.parse(input);
 if(diagnostic.task!=='translation')throw Error('Not a translation diagnostic');
 const itemId=await requireListingTranslationOrigin(db,diagnostic.id);
 const readFailure=async(connection:PoolClient)=>{
  const row=(await connection.query(`SELECT key,payload,result,lease,attempts,
   to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed
   FROM translations WHERE key=$1 AND status='failed' FOR UPDATE`,[diagnostic.id])).rows[0];
  if(!row)throw Error('Translation failure changed before diagnosis');
  return createHash('sha256').update(canonical(['diagnostic-v1',translationFingerprint(row.key,row.payload,row.result),
   row.lease,row.attempts,row.completed])).digest('hex');
 };
 const fingerprint=await readFailure(db);
 return writer(operationId,'public-translation-diagnostic',itemIds([itemId]),{actor,diagnostic,fingerprint},async connection=>{
  if(await requireListingTranslationOrigin(connection,diagnostic.id)!==itemId||await readFailure(connection)!==fingerprint)
   throw Error('Translation failure changed before diagnosis');
  await connection.query(`INSERT INTO news_briefing_translation_diagnostics(translation_key,fingerprint,actor,category,note)
   VALUES($1,$2,$3,$4,$5) ON CONFLICT(translation_key,fingerprint) DO UPDATE SET actor=EXCLUDED.actor,
   category=EXCLUDED.category,note=EXCLUDED.note`,[diagnostic.id,fingerprint,actor,diagnostic.category,diagnostic.note]);
 });
}

export async function prepareListingTranslation(db:PoolClient,operationId:string,input:unknown){
 const result=translationResultSchema.parse(input);
 const itemId=await requireListingTranslationOrigin(db,result.key);
 return writer(operationId,'translation-settlement',itemIds([itemId]),result,async connection=>{
  if(await requireListingTranslationOrigin(connection,result.key)!==itemId)throw Error('Translation origin changed before commit');
  const job=(await connection.query<{payload:unknown}>('SELECT payload FROM translations WHERE key=$1',[result.key])).rows[0];
  const claim=publicJob('translation',result.key,job.payload,result.lease);
  const proof=await connection.query(`SELECT 1 FROM public_job_claims
   WHERE lease=$1 AND task='translation' AND phase='generation' AND artifact_id=$2 AND content_revision=$3`,
   [result.lease,result.key,claim.contentRevision]);
  if(proof.rowCount!==1)throw Error('Translation lease has no matching public claim');
  await saveTranslation(result,fn=>fn(connection));
 });
}

export async function prepareListingClaim(db:PoolClient,operationId:string,input:{
 expiredKeys:readonly string[];claimedKey:string|null;
}){
 const scope={expiredKeys:[...input.expiredKeys].sort(),claimedKey:input.claimedKey};
 const keys=scope.claimedKey?[...scope.expiredKeys,scope.claimedKey]:scope.expiredKeys;
 if(!keys.length||keys.length>translationClaimJournalLimit||new Set(keys).size!==keys.length||
    keys.some(key=>key.length!==64||!briefingItemId(key)))throw Error('Invalid public translation claim scope');
 const resolve=async(d:PoolClient)=>{
  const ids=new Set<string>();
  for(const key of [...keys].sort())ids.add(await requireListingTranslationOrigin(d,key));
  return itemIds([...ids]);
 };
 const affectedIds=await resolve(db);
 return writer(operationId,'translation-claim-and-expiry',affectedIds,scope,async connection=>{
  if(canonical(await resolve(connection))!==canonical(affectedIds))throw Error('Translation claim origins changed before commit');
  await claimTranslation(fn=>fn(connection),scope);
 });
}

export function prepareListingCollection(operationId:string,items:readonly Item[],expectedIds:readonly string[],allowNoop=false){
 const batch=structuredClone([...items]).sort((a,b)=>a.id.localeCompare(b.id));
 const stagedIds=new Set(itemIds(batch.map(item=>item.id)));
 const affectedIds=allowNoop&&!expectedIds.length?[]:itemIds(expectedIds);
 if(batch.some(item=>item.owner_id||item.source_id.startsWith('private:'))||
    affectedIds.some(id=>!stagedIds.has(id)))throw Error('Collection is outside the public briefing listing');
 return writer(operationId,'collection',affectedIds,batch,async db=>{
  const result=await storeItems(batch,fn=>fn(db));
  // Older/equal provider revisions may lose the upsert. A mismatch rolls back
  // this entire transaction, including successful siblings and queue resets.
  if(result.privateWrite||canonical(result.publicIds.sort())!==canonical(affectedIds))
   throw Error('Collection affected IDs changed before commit');
  if(affectedIds.length)await wakeListingTranslations(db,operationId,affectedIds);
 });
}

export function prepareListingPin(operationId:string,input:{id:string;lease:string;cid:string}){
 const pin={id:input.id,lease:input.lease,cid:input.cid};
 const affectedIds=itemIds([pin.id]);
 return writer(operationId,'archive-pin-receipt',affectedIds,pin,async db=>{
  // This is the existing lease/approval-checked SQL receipt, with no IPFS calls.
  await saveStoryCid(pin,fn=>fn(db));
  await wakeListingTranslations(db,operationId,affectedIds);
 });
}


async function lockPublicEvidence(db:PoolClient,id:string,expectedRevision:string){
 const rows=(await db.query(`SELECT id,title,kind,source_id,source_context,excerpt FROM items
  WHERE id=$1 AND owner_id IS NULL FOR UPDATE`,[id])).rows;
 const item=rows[0];
 if(!item||item.source_id.startsWith('private:')||sourceEvidence(item).revision!==expectedRevision)
  throw Error('Public briefing source evidence changed');
 return item;
}

export function prepareListingSummary(operationId:string,input:{id:string;sourceRevision:string;summary:string}){
 const summary={id:input.id,sourceRevision:input.sourceRevision,summary:input.summary};
 return writer(operationId,'public-extractive-summary',itemIds([summary.id]),summary,async db=>{
  const item=await lockPublicEvidence(db,summary.id,summary.sourceRevision);
  if(!isSourcePassage(summary.summary,item.excerpt||item.title))throw Error('Summary must be an exact source passage');
  if(await writePublicEditorSummary(db,summary.id,summary.summary,'extractive')!==1)
   throw Error('Public summary changed before commit');
  await wakeListingTranslations(db,operationId,[summary.id]);
 });
}

async function settleEditionInputs(db:PoolClient,selected:Item[],podcasts:Item[],affectedIds:string[]){
 const items=[...selected,...podcasts];
 if(canonical(itemIds(items.map(item=>item.id)))!==canonical(affectedIds))throw Error('Edition affected IDs changed before commit');
 for(const item of items.sort((a,b)=>a.id.localeCompare(b.id))){
  await lockPublicEvidence(db,item.id,sourceEvidence(item).revision);
 }
 for(const item of selected){
  if(!item.summary)continue;
  if(item.summary_kind==='generated'||!isSourcePassage(item.summary,item.excerpt||item.title))
   throw Error('Edition summary must be an exact source passage');
  if(await writePublicEditorSummary(db,item.id,item.summary,item.summary_kind)!==1)
   throw Error('Edition source changed before commit');
 }
 await enqueueListingEditionTranslations(db,items);
}

async function editorAttempt(db:PoolClient,id:string,claimedAt:string){
 if(!exactBriefingClock(claimedAt))throw Error('Missing exact editor claim');
 const job=(await db.query<{payload:{items:Item[];podcasts:Item[]}}>(`SELECT payload FROM editor_jobs
  WHERE id=$1 AND status='working' AND claimed_at=$2 AND claimed_at>now()-interval '25 minutes' FOR UPDATE`,
  [id,claimedAt])).rows[0];
 if(!job)throw Error('Editor claim changed before commit');
 return job.payload;
}

export async function prepareListingEditorResult(db:PoolClient,operationId:string,input:unknown,claimedAt:string){
 const result=editorResultSchema.parse(input);
 const job=await editorAttempt(db,result.id,claimedAt);
 if(result.stories.some(story=>!job.items.some(item=>item.id===story.id)))throw Error('Unknown editor source');
 const affectedIds=itemIds([...result.stories.map(story=>story.id),...job.podcasts.map(item=>item.id)]);
 const original=canonical(job);
 return writer(operationId,'editor-result-with-enqueue',affectedIds,{result,claimedAt,job},async connection=>{
  if(canonical(await editorAttempt(connection,result.id,claimedAt))!==original)throw Error('Editor input changed before commit');
  await saveEditorResult(result,fn=>fn(connection),(db,selected,pods)=>settleEditionInputs(db,selected,pods,affectedIds));
 });
}

export function prepareListingFallbackEdition(operationId:string,input:{
 slot:Parameters<typeof writeFallbackEdition>[1];result:Parameters<typeof writeFallbackEdition>[2];
 pods:Parameters<typeof writeFallbackEdition>[3];stats:Parameters<typeof writeFallbackEdition>[4];startedAt:string;
}){
 const {slot,result,pods,stats,startedAt}=structuredClone(input);
 if(!exactBriefingClock(startedAt)||!result.items.length||result.mode!=='publisher excerpts'||
    slot.id!==slot.at.toISOString().slice(0,16))throw Error('Invalid publisher-excerpt edition plan');
 const affectedIds=itemIds([...result.items,...pods].map(item=>item.id));
 return writer(operationId,'fallback-edition-with-enqueue',affectedIds,input,async db=>{
  const job=await db.query(`SELECT 1 FROM jobs WHERE id=$1 AND status='running' AND started_at=$2
   AND started_at>now()-interval '10 minutes' FOR UPDATE`,['prepare:'+slot.id,startedAt]);
  if(job.rowCount!==1)throw Error('Fallback edition attempt changed before commit');
  await settleEditionInputs(db,result.items,pods,affectedIds);
  await writeFallbackEdition(db,slot,result,pods,stats,true);
 });
}

export function prepareListingStoryRetry(operationId:string,input:{
 id:string;lease:string;sourceRevision:string;phase:'generation'|'archive';busy?:boolean;error:string;
}){
 const retry=storyRetrySchema.parse(input);
 const {sourceRevision,phase}=input;
 if(phase!=='generation'&&phase!=='archive')throw Error('Unknown briefing claim phase');
 return writer(operationId,'public-briefing-retry',itemIds([retry.id]),{retry,sourceRevision,phase},async db=>{
  const item=await lockPublicEvidence(db,retry.id,sourceRevision);
  const claim=publicJob('briefing',retry.id,[item.title,item.source_context||item.excerpt],retry.lease);
  const proof=await db.query(`SELECT 1 FROM public_job_claims
   WHERE lease=$1 AND task='briefing' AND artifact_id=$2 AND content_revision=$3 AND phase=$4`,
   [retry.lease,retry.id,claim.contentRevision,phase]);
  if(proof.rowCount!==1)throw Error('Briefing lease has no matching public source claim');
  await retryStory(retry,fn=>fn(db));
 });
}

export function prepareListingDraft(operationId:string,input:{
 id:string;sourceRevision:string;lease:string;briefing:unknown;model:string;release?:boolean;
},pendingGenerationOnly=false){
 const draft=structuredClone(input);
 return writer(operationId,'public-briefing-draft',itemIds([draft.id]),draft,async db=>{
  const item=await lockPublicEvidence(db,draft.id,draft.sourceRevision);
  const claim=publicJob('briefing',draft.id,[item.title,item.source_context||item.excerpt],draft.lease);
  const proof=await db.query(`SELECT 1 FROM public_job_claims c
   WHERE lease=$1 AND task='briefing' AND phase='generation' AND artifact_id=$2 AND content_revision=$3
   AND (NOT $4 OR (c.deadline>clock_timestamp() AND NOT EXISTS (
    SELECT 1 FROM public_job_events e WHERE e.lease=c.lease AND e.event<>'deadline_unreported'
   )))`,[draft.lease,draft.id,claim.contentRevision,pendingGenerationOnly]);
  if(proof.rowCount!==1)throw Error('Briefing lease has no matching public source claim');
  if(pendingGenerationOnly){
   const ready=await db.query(`SELECT 1 FROM story_documents s
    WHERE s.item_id=$1 AND s.lease=$2 AND s.claimed_at>clock_timestamp()-interval '30 minutes'
    AND s.document IS NULL AND s.cid IS NULL AND NOT EXISTS (
     SELECT 1 FROM quality_reviews q WHERE q.task='briefing_semantics' AND q.artifact_id=s.item_id
    ) FOR UPDATE OF s`,[draft.id,draft.lease]);
   if(ready.rowCount!==1)throw Error('Briefing generation no longer owns an unreviewed draft');
  }
  await saveStory(draft,fn=>fn(db));
  await wakeListingTranslations(db,operationId,[draft.id]);
 });
}
