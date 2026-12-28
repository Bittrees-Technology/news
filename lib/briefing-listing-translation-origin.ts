import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Item} from './model';
import {editorialBase} from './editorial-priority';
import {rankingColumns} from './ranking-projection';
import {briefingListingTranslationInput} from './briefing-feed';
import {enqueuePublicTranslations,selectPublicTranslationInputs,translationKey} from './translation';
import {cleanFailureText} from './feed-safeguards';
import {correctProstDisplay} from './briefing-search-review';
import {publicJob} from './job-contract';
import {sourceEvidence} from './source-evidence';
import {exactBriefingClock} from './briefing-listing-clock';
import {canonical} from './news-publication-authority.mjs';

const sha=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const samePayload=(left:unknown,right:{title:string;summary:string})=>{
 const row=left as Partial<typeof right>|null;
 return !!row&&Object.keys(row).length===2&&row.title===right.title&&row.summary===right.summary;
};

// The candidate producer calls this with its selected public item. It writes
// the job and immutable reverse identity on the same connection. Never add
// an origin by searching old queue payload text or by trusting a result caller.
export async function enqueueListingTranslation(db:PoolClient,itemId:string){
 const input=await briefingListingTranslationInput(db,itemId);
 if(!input)throw Error('No current public translation input for this briefing');
 const source=await db.query<Item>(`SELECT ${rankingColumns} FROM items WHERE id=$1 AND owner_id IS NULL`,[itemId]);
 if(source.rows.length!==1)throw Error('Public translation source changed');
 const data={...input,priority:editorialBase(source.rows[0]),item_published_at:source.rows[0].published_at};
 const inserted=(await enqueuePublicTranslations(db,[data],true)).rowCount===1;
 if(inserted){
  await db.query('INSERT INTO news_briefing_translation_origins(translation_key,item_id) VALUES($1,$2)',[input.key,itemId]);
 }else{
  // A fresh worker must never launder an old queue row by re-enqueuing the
  // same key. Legacy enrollment has a separate original-evidence requirement.
  if(await requireListingTranslationOrigin(db,input.key)!==itemId)throw Error('Conflicting public translation origin');
  await enqueuePublicTranslations(db,[data]);
 }
 if(await requireListingTranslationOrigin(db,input.key)!==itemId)throw Error('Conflicting public translation origin');
 return input.key;
}

export async function requireListingTranslationOrigin(db:PoolClient,key:string){
 const bound=(await db.query<{item_id:string}>(`SELECT item_id FROM news_briefing_translation_origins
  WHERE translation_key=$1`,[key])).rows[0];
 if(!bound)throw Error('Missing trusted public translation origin');
 const current=await briefingListingTranslationInput(db,bound.item_id);
 if(current?.key!==key)throw Error('Translation origin is outside the current briefing listing');
 const job=await db.query<{payload:unknown;item_id:string}>(`SELECT t.payload,o.item_id FROM translations t
  JOIN news_briefing_translation_origins o ON o.translation_key=t.key WHERE t.key=$1 FOR UPDATE OF t`,[key]);
 if(job.rows[0]?.item_id!==bound.item_id||!samePayload(job.rows[0]?.payload,current.payload))
  throw Error('Public translation job input changed');
 return bound.item_id;
}


// Use the same candidate rules as the existing edition path. A job that has no
// matching current briefing cannot enter this dormant listing scheduler.
export async function enqueueListingEditionTranslations(db:PoolClient,items:Item[]){
 const normalized=items.map(i=>({...cleanFailureText(correctProstDisplay(i)),translation:undefined,translation_reviewed:false}));
 const {publicItems}=await selectPublicTranslationInputs(normalized,db);
 for(const item of publicItems.sort((a,b)=>a.id.localeCompare(b.id))){
  const current=await briefingListingTranslationInput(db,item.id);
  if(current?.key!==translationKey(item)||!samePayload(current.payload,{title:item.title,summary:item.summary||item.excerpt}))
   throw Error('Edition translation does not match the current public briefing input');
  await enqueueListingTranslation(db,item.id);
 }
}

export type OriginalTranslationEnqueue={
 key:string;itemId:string;sourceRevision:string;queuedAt:string;payloadDigest:string;lease:string;
};
export function translationEnqueuePayloadDigest(payload:unknown){
 return createHash('sha256').update(canonical(['news-translation-enqueue-v1',payload])).digest('hex');
}

// Only a reviewed archive adapter may supply this evidence. A lease ledger,
// current queue row, result request or inferred key is not an enqueue receipt.
export type ReadOriginalTranslationEnqueues=(key:string,signal:AbortSignal)=>Promise<readonly OriginalTranslationEnqueue[]>;
const held=()=>Error('Legacy translation held: original enqueue evidence is missing, ambiguous or stale');

export async function readLegacyTranslationEvidence(key:string,read:ReadOriginalTranslationEnqueues,signal:AbortSignal){
 if(!sha.test(key))throw held();
 signal.throwIfAborted();
 const found=await read(key,signal);
 signal.throwIfAborted();
 const receipt=found[0];
 if(found.length!==1||receipt.key!==key||!sha.test(receipt.itemId)||!sha.test(receipt.sourceRevision)||
    !exactBriefingClock(receipt.queuedAt)||!sha.test(receipt.payloadDigest)||!uuid.test(receipt.lease))throw held();
 return {key,itemId:receipt.itemId,sourceRevision:receipt.sourceRevision,queuedAt:receipt.queuedAt,
  payloadDigest:receipt.payloadDigest,lease:receipt.lease};
}

export async function enrollLegacyListingTranslation(db:PoolClient,receipt:OriginalTranslationEnqueue){
 const current=await briefingListingTranslationInput(db,receipt.itemId);
 if(current?.key!==receipt.key||translationEnqueuePayloadDigest(current.payload)!==receipt.payloadDigest)throw held();
 const source=(await db.query(`SELECT source_id,id,kind,title,source_context,excerpt FROM items WHERE id=$1 AND owner_id IS NULL`,
  [receipt.itemId])).rows[0];
 if(!source||sourceEvidence(source).revision!==receipt.sourceRevision)throw held();
 const job=(await db.query<{payload:unknown;lease:string;queued_at:string}>(`SELECT payload,lease,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS queued_at
  FROM translations WHERE key=$1 FOR UPDATE`,[receipt.key])).rows[0];
 if(!job||job.lease!==receipt.lease||job.queued_at!==receipt.queuedAt||!samePayload(job.payload,current.payload))throw held();
 const claim=publicJob('translation',receipt.key,job.payload,receipt.lease);
 const witnessed=await db.query(`SELECT 1 FROM public_job_claims WHERE task='translation' AND phase='generation'
  AND artifact_id=$1 AND lease=$2 AND content_revision=$3 AND claimed_at>=$4`,
  [receipt.key,receipt.lease,claim.contentRevision,receipt.queuedAt]);
 if(witnessed.rowCount!==1)throw held();
 const digest=createHash('sha256').update(canonical(receipt)).digest('hex');
 const inserted=await db.query(`INSERT INTO news_briefing_translation_origins(translation_key,item_id,recovered_evidence)
  VALUES($1,$2,$3) ON CONFLICT(translation_key) DO NOTHING`,[receipt.key,receipt.itemId,digest]);
 if(inserted.rowCount!==1)throw held();
}
