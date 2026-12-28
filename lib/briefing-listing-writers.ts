import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Item} from './model';
import {briefingItemId} from './briefing-cursor';
import {briefingListingBounds} from './briefing-listing-compiler';
import {requireListingTranslationOrigin} from './briefing-listing-translation-origin';
import {isSourcePassage} from './grounding';
import {sourceEvidence} from './source-evidence';
import {writePublicEditorSummary} from './editor-worker';
import {publicJob} from './job-contract';
import {storeItems} from './collect';
import {saveStory,saveStoryCid} from './story-documents';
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

export function prepareListingCollection(operationId:string,items:readonly Item[],expectedIds:readonly string[]){
 const batch=structuredClone([...items]).sort((a,b)=>a.id.localeCompare(b.id));
 const stagedIds=new Set(itemIds(batch.map(item=>item.id)));
 const affectedIds=itemIds(expectedIds);
 if(batch.some(item=>item.owner_id||item.source_id.startsWith('private:'))||
    affectedIds.some(id=>!stagedIds.has(id)))throw Error('Collection is outside the public briefing listing');
 return writer(operationId,'collection',affectedIds,batch,async db=>{
  const result=await storeItems(batch,fn=>fn(db));
  // Older/equal provider revisions may lose the upsert. A mismatch rolls back
  // this entire transaction, including successful siblings and queue resets.
  if(result.privateWrite||canonical(result.publicIds.sort())!==canonical(affectedIds))
   throw Error('Collection affected IDs changed before commit');
 });
}

export function prepareListingPin(operationId:string,input:{id:string;lease:string;cid:string}){
 const pin={id:input.id,lease:input.lease,cid:input.cid};
 const affectedIds=itemIds([pin.id]);
 return writer(operationId,'archive-pin-receipt',affectedIds,pin,async db=>{
  // This is the existing lease/approval-checked SQL receipt, with no IPFS calls.
  await saveStoryCid(pin,fn=>fn(db));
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
 });
}

export function prepareListingDraft(operationId:string,input:{
 id:string;sourceRevision:string;lease:string;briefing:unknown;model:string;release?:boolean;
}){
 const draft=structuredClone(input);
 return writer(operationId,'public-briefing-draft',itemIds([draft.id]),draft,async db=>{
  const item=await lockPublicEvidence(db,draft.id,draft.sourceRevision);
  const claim=publicJob('briefing',draft.id,[item.title,item.source_context||item.excerpt],draft.lease);
  const proof=await db.query(`SELECT 1 FROM public_job_claims
   WHERE lease=$1 AND task='briefing' AND phase='generation' AND artifact_id=$2 AND content_revision=$3`,
   [draft.lease,draft.id,claim.contentRevision]);
  if(proof.rowCount!==1)throw Error('Briefing lease has no matching public source claim');
  await saveStory(draft,fn=>fn(db));
 });
}
