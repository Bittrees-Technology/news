import {briefingCursor,briefingItemId,parseBriefingCursor} from './briefing-cursor';
import {pool} from './db';
import {publicReaderSnapshot,type ReaderDb} from './public-reader-snapshot';
import {englishSourceIds,firstDraftSql,noBriefingReviewRequiredSql} from './briefing-semantic-review';
import {eligibleForWatch} from './watch-desk';
import {publishedBriefingEntries} from './briefing-display';
// A post appears once. Prefer the current document, including an editorial hold.
// If only immutable history survives, use the latest archived version of that post.
// For the live wire, publication begins when the last required editorial gate opens.
// Adding an IPFS copy to an already readable briefing must not reset that clock.
const watchTime=`greatest(coalesce(CASE WHEN d.document->>'version'='1' THEN d.published ELSE d.generated_at END,d.published),
  q.reviewed_at,tr.completed_at,tq.reviewed_at)`;
const firstDraft=firstDraftSql('d.document');
const needsTranslation=(englishIds:string)=>`NOT coalesce(i.source_id=ANY(${englishIds}::text[]),false)`;
const translationJoin=(watch:boolean,englishIds:string,narrow=false)=>{
 const needed=`(${firstDraft}${watch?' OR q.artifact_id IS NOT NULL':''}) AND ${needsTranslation(englishIds)}`;
 const key=`encode(sha256(convert_to(array_to_json(ARRAY['en-v1',i.id,
    CASE WHEN d.cid IS NOT NULL THEN d.document->>'title' ELSE i.title END,coalesce(nullif(i.summary,''),i.excerpt)])::text,'UTF8')),'hex')`;
 // A hash join can evaluate its key for every row before applying its join filter.
 return `LEFT JOIN translations tr ON ${narrow?`tr.key=CASE WHEN ${needed} THEN ${key} END`:`${needed} AND tr.key=${key}`} AND tr.status='done'
 LEFT JOIN quality_reviews tq ON tq.task='translation' AND tq.artifact_id=tr.key AND tq.category='translation_approved'`;
};
const historyQuery=(watch:boolean,byIds=false)=>{
 const englishIds=byIds?'$3':'$4';
 const legacyTime=watch?watchTime:'coalesce(d.published,greatest(d.generated_at,q.reviewed_at),i.published_at)';
 const current=`
 SELECT s.item_id,s.document,s.cid,
   CASE WHEN s.pinned_at<=$1 THEN s.pinned_at END AS published,s.generated_at
 FROM story_documents s WHERE s.document IS NOT NULL ${byIds?'AND s.item_id=ANY($2::text[])':''}
 `;
 const archived=`SELECT DISTINCT ON (v.item_id) v.item_id,v.document,v.cid,v.created_at AS published,NULL::timestamptz AS generated_at
 FROM briefing_versions v
 WHERE v.created_at<=$1 ${byIds?'AND v.item_id=ANY($2::text[])':''} AND NOT EXISTS (
   SELECT 1 FROM story_documents s WHERE s.item_id=v.item_id AND s.document IS NOT NULL)
 ORDER BY v.item_id,v.created_at DESC,v.cid DESC`;
 const arm=(relation:string,narrow=false)=>`
 SELECT ${narrow?'i.id,i.source_id':'i.*'},d.document,d.cid,${watch?`to_char(d.generated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS briefing_drafted_at,`:''}
   CASE WHEN ${firstDraft} THEN greatest(coalesce(d.generated_at,d.published),tr.completed_at,tq.reviewed_at)
        ELSE ${legacyTime} END AS publication_time,
   (NOT (${firstDraft} AND ${needsTranslation(englishIds)}) OR
      (tq.artifact_id IS NOT NULL AND tr.result->>'language'<>'en'
       AND nullif(btrim(tr.result->>'title'),'') IS NOT NULL
       AND nullif(btrim(tr.result->>'summary'),'') IS NOT NULL)) AS translation_ready
 FROM ${relation} d JOIN items i ON i.id=d.item_id
 LEFT JOIN quality_reviews q ON ${watch||narrow?'':'d.published IS NULL AND '}q.task='briefing_semantics'
   AND q.artifact_id=i.id ${narrow?'':"AND q.category='briefing_approved'"}
 ${translationJoin(watch,englishIds,narrow)}
 WHERE i.owner_id IS NULL AND i.fetched_at<=$1
 ${narrow?`AND (q.artifact_id IS NULL OR q.category='briefing_approved')
 AND (${noBriefingReviewRequiredSql('i.source_id','d.document',englishIds)} OR q.artifact_id IS NOT NULL)`:''}`;
 // Join each disjoint source to items before appending. This avoids sorting a wide combined
 // document relation just to join it by item ID. A held current document still shadows history.
 if(!watch&&!byIds)return `WITH history AS (${arm('('+current+')',true)} UNION ALL ${arm('('+archived+')',true)})`;
 return `WITH documents AS (${current} UNION ALL (${archived})), history AS (${arm('documents')})`;
};
const stampSql=`to_char(publication_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

// Use the reader's document selection and publication clock in the indexing snapshot too.
export async function semanticSourceRows(db:Pick<import('pg').Pool,'query'>,ids:string[],snapshot:string){
 const sql=historyQuery(true,true);
 return (await db.query(sql+` SELECT *,${stampSql} AS briefing_published_at FROM history WHERE publication_time<=$1
     AND document#>>'{evidence,revision}' IS NOT NULL AND (${noBriefingReviewRequiredSql('source_id','document','$3')}
       OR id IN (SELECT artifact_id FROM quality_reviews WHERE task='briefing_semantics' AND category='briefing_approved'))
     `,[snapshot,ids,englishSourceIds])).rows;
}

export async function briefingBatch(before:string|null=null,selected:string|null=null,snapshot=new Date().toISOString(),channel:'reader'|'watch'='reader',sourceId?:string):Promise<{entries:any[];next:string|null;snapshot:string;selectedId?:string}>{
 const read=(db:ReaderDb)=>readBatch(db,before,selected,snapshot,channel,sourceId);
 // The Watch Desk has a separate publication contract. Keep its query path unchanged.
 return channel==='reader'?publicReaderSnapshot(read):read(pool());
}
async function readBatch(db:ReaderDb,before:string|null,selected:string|null,snapshot:string,channel:'reader'|'watch',sourceId?:string){
 const watch=channel==='watch';
 const historySql=historyQuery(watch);
 const pageSize=watch?48:8;
 const empty={entries:[],next:null,snapshot};
 let position=before?parseBriefingCursor(before):null;
 let entries:any[]=[];
 // Old bookmarks may have just a story ID. New cursors keep their position even if the post is withdrawn.
 if(!watch && (selected||(before&&!position))){
  const id=selected||before!;
  if(!briefingItemId(id))return empty;
  const row=(await db.query(historyQuery(false,true)+` SELECT *,${stampSql} AS briefing_published_at
    FROM history WHERE translation_ready AND publication_time<=$1`,[snapshot,[id],englishSourceIds])).rows[0];
  if(!row)return empty;
  if(selected){
   entries=await publishedBriefingEntries([row],db);
   if(!entries.length)return empty;
  }
  position={time:row.briefing_published_at,id:row.id};
 }
 // Eliminate ineligible sources and missing provenance before limiting the window.
 // Continue past any remaining malformed, rejected or untranslated documents until a real next post or EOF.
 const scanSize=64;
 while(entries.length<=pageSize){
  // Watch uses these fields for visibility, attribution, terms, Breaking and appearance
  // timestamps. Drop the redundant context only when C collation proves exact equality.
  const watchFields=`id,source_id,owner_id,kind,title,url,topic,tags,authors,publication,
   excerpt,summary,CASE WHEN source_context COLLATE "C"=excerpt COLLATE "C" THEN NULL ELSE source_context END AS source_context,
   published_at,fetched_at,date_basis,released_at,document,cid,briefing_drafted_at,publication_time,translation_ready`;
  const pick=` SELECT ${watch?watchFields:'id,cid,publication_time,translation_ready'},${stampSql} AS briefing_published_at FROM history
   WHERE translation_ready AND publication_time<=$1 AND ($2::timestamptz IS NULL OR (publication_time,id)<($2,$3::text))
    ${sourceId?'AND source_id=$6':''}
    AND document#>>'{evidence,revision}' IS NOT NULL
    ${watch?`AND (${noBriefingReviewRequiredSql('source_id','document','$4')} OR id IN (SELECT artifact_id FROM quality_reviews
      WHERE task='briefing_semantics' AND category='briefing_approved'))`:''}
   ORDER BY publication_time DESC,id DESC LIMIT $5`;
  const sql=watch?historySql+pick:historySql+`, chosen AS MATERIALIZED (${pick})
   SELECT display.*,coalesce(s.document,v.document) AS document,k.cid,k.publication_time,k.translation_ready,k.briefing_published_at
   FROM chosen k JOIN items i ON i.id=k.id LEFT JOIN story_documents s ON s.item_id=k.id AND s.document IS NOT NULL
   LEFT JOIN briefing_versions v ON s.item_id IS NULL AND v.item_id=k.id AND v.cid=k.cid
   CROSS JOIN LATERAL jsonb_populate_record(i,CASE WHEN i.source_context COLLATE "C"=i.excerpt COLLATE "C"
     THEN '{"source_context":null}'::jsonb ELSE '{}'::jsonb END) display
   ORDER BY k.publication_time DESC,k.id DESC`;
  const rows=(await db.query(sql,[snapshot,position?.time??null,position?.id??null,englishSourceIds,scanSize,...(sourceId?[sourceId]:[])])).rows;
  const published=await publishedBriefingEntries(rows,db);
  entries.push(...(watch?published.filter(eligibleForWatch):published));
  if(rows.length<scanSize)break;
  const last=rows[rows.length-1];
  position={time:last.briefing_published_at,id:last.id};
 }
 const page=entries.slice(0,pageSize);
 return JSON.parse(JSON.stringify({entries:page,next:entries.length>pageSize?briefingCursor(page[pageSize-1]):null,snapshot,...(selected?{selectedId:selected}:{})}));
}
