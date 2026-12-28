import type {ReaderDb} from './public-reader-snapshot';

export function exactBriefingClock(value:unknown):value is string {
 if(typeof value!=='string'||value.length!==27||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value))return false;
 const millisecond=value.slice(0,23)+'Z',date=new Date(millisecond);
 return Number.isFinite(date.valueOf())&&date.toISOString()===millisecond;
}

export function publicBriefingClock(value:string){
 if(!exactBriefingClock(value))throw Error('Invalid exact briefing clock');
 // Retain the public millisecond ceiling for existing readers. Source SQL must
 // only use the exact clock, and activation may not predate the public ceiling.
 const floor=Date.parse(value.slice(0,23)+'Z');
 return new Date(floor+(value.slice(23,26)==='000'?0:1)).toISOString();
}

export async function briefingListingClock(db:ReaderDb,before:string|null,changesLimit:number){
 if(before!==null&&!exactBriefingClock(before))throw Error('Invalid briefing clock checkpoint');
 const {through}=(await db.query<{through:string}>(`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC',
  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS through`)).rows[0];
 const snapshot=publicBriefingClock(through);
 if(before!==null&&before>through)throw Error('Briefing source clock moved backwards');

 // These are the time predicates used by the listing's history selection.
 // Select only IDs and times. Unknown translation provenance fails closed when
 // crossed. Query/index costs need qualification before a production binding.
 const boundaries=`
  SELECT i.id,v.at FROM items i CROSS JOIN LATERAL
   (VALUES(i.fetched_at),(i.published_at)) v(at) WHERE i.owner_id IS NULL
  UNION ALL
  SELECT s.item_id,v.at FROM story_documents s JOIN items i ON i.id=s.item_id CROSS JOIN LATERAL
   (VALUES(s.generated_at),(s.pinned_at)) v(at) WHERE i.owner_id IS NULL AND s.document IS NOT NULL
  UNION ALL
  SELECT v.item_id,v.created_at FROM briefing_versions v JOIN items i ON i.id=v.item_id WHERE i.owner_id IS NULL
  UNION ALL
  SELECT i.id,q.reviewed_at FROM quality_reviews q JOIN items i ON i.id=q.artifact_id
   WHERE q.task='briefing_semantics' AND i.owner_id IS NULL
  UNION ALL
  SELECT o.item_id,v.at FROM translations t LEFT JOIN news_briefing_translation_origins o ON o.translation_key=t.key
   LEFT JOIN quality_reviews q ON q.task='translation' AND q.artifact_id=t.key AND q.category='translation_approved'
   CROSS JOIN LATERAL (VALUES(t.completed_at),(q.reviewed_at)) v(at) WHERE t.status='done'
 `;
 const {next}=(await db.query<{next:string|null}>(`SELECT to_char(min(at) AT TIME ZONE 'UTC',
  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next FROM (${boundaries}) b WHERE at>$1`,[through])).rows[0];
 const changed=before===null||before===through?[]:(await db.query<{id:string|null}>(`SELECT DISTINCT id
  FROM (${boundaries}) b WHERE at>$1 AND at<=$2 ORDER BY id NULLS FIRST LIMIT $3`,[before,through,changesLimit+1])).rows;
 if(changed.length>changesLimit||changed.some(row=>row.id===null))throw Error('Briefing clock changes lack bounded provenance');
 return {through,snapshot,next,ids:changed.map(row=>row.id!)};
}
