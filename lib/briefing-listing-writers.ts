import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Item} from './model';
import {briefingItemId} from './briefing-cursor';
import {briefingListingBounds} from './briefing-listing-compiler';
import {briefingListingTranslationKey} from './briefing-feed';
import {storeItems} from './collect';
import {saveStoryCid} from './story-documents';
import {saveTranslation,translationResultSchema} from './translation';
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

export function prepareListingTranslation(operationId:string,itemId:string,input:unknown){
 const affectedIds=itemIds([itemId]);
 const result=translationResultSchema.parse(input);
 return writer(operationId,'translation-settlement',affectedIds,result,async db=>{
  // The key includes the item ID and the reader's actual title/summary. Unknown
  // or obsolete queue provenance is held, never inferred from the payload alone.
  if(await briefingListingTranslationKey(db,itemId)!==result.key)throw Error('Translation is outside the current briefing listing');
  await saveTranslation(result,fn=>fn(db));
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
