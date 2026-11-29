import {briefingCursor,briefingItemId,parseBriefingCursor} from './briefing-cursor';
import {pool} from './db';
import {englishSourceIds} from './briefing-semantic-review';
import {publishedBriefingEntries} from './briefing-display';
// A post appears once. Prefer the current document, including an editorial hold.
// If only immutable history survives, use the latest archived version of that post.
const historySql=`WITH documents AS (
 SELECT s.item_id,s.document,s.cid,
   CASE WHEN s.pinned_at<=$1 THEN s.pinned_at END AS published,s.generated_at
 FROM story_documents s WHERE s.document IS NOT NULL
 UNION ALL
 (SELECT DISTINCT ON (v.item_id) v.item_id,v.document,v.cid,v.created_at,NULL::timestamptz
 FROM briefing_versions v
 WHERE v.created_at<=$1 AND NOT EXISTS (
   SELECT 1 FROM story_documents s WHERE s.item_id=v.item_id AND s.document IS NOT NULL)
 ORDER BY v.item_id,v.created_at DESC,v.cid DESC)
), history AS (
 SELECT i.*,d.document,d.cid,coalesce(d.published,greatest(d.generated_at,q.reviewed_at),i.published_at) AS publication_time
 FROM documents d JOIN items i ON i.id=d.item_id
 LEFT JOIN quality_reviews q ON d.published IS NULL AND q.task='briefing_semantics'
   AND q.artifact_id=i.id AND q.category='briefing_approved'
 WHERE i.owner_id IS NULL AND i.fetched_at<=$1
)`;
const stampSql=`to_char(publication_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function briefingBatch(before:string|null=null,selected:string|null=null,snapshot=new Date().toISOString()):Promise<{entries:any[];next:string|null;snapshot:string;selectedId?:string}>{
 const empty={entries:[],next:null,snapshot};
 let position=before?parseBriefingCursor(before):null;
 let entries:any[]=[];
 // Old bookmarks may have just a story ID. New cursors keep their position even if the post is withdrawn.
 if(selected||(before&&!position)){
  const id=selected||before!;
  if(!briefingItemId(id))return empty;
  const row=(await pool().query(historySql+` SELECT *,${stampSql} AS briefing_published_at
    FROM history WHERE id=$2 AND publication_time<=$1`,[snapshot,id])).rows[0];
  if(!row)return empty;
  if(selected){
   entries=await publishedBriefingEntries([row]);
   if(!entries.length)return empty;
  }
  position={time:row.briefing_published_at,id:row.id};
 }
 // Eliminate ineligible sources and missing provenance before limiting the window.
 // Continue past any remaining malformed, rejected or untranslated documents until a real next post or EOF.
 const pageSize=8,scanSize=64;
 while(entries.length<=pageSize){
  const rows=(await pool().query(historySql+` SELECT *,${stampSql} AS briefing_published_at FROM history
   WHERE publication_time<=$1 AND ($2::timestamptz IS NULL OR (publication_time,id)<($2,$3::text))
    AND document#>>'{evidence,revision}' IS NOT NULL
    AND (source_id=ANY($4::text[]) OR id IN (SELECT artifact_id FROM quality_reviews
      WHERE task='briefing_semantics' AND category='briefing_approved'))
   ORDER BY publication_time DESC,id DESC LIMIT $5`,[snapshot,position?.time??null,position?.id??null,englishSourceIds,scanSize])).rows;
  entries.push(...await publishedBriefingEntries(rows));
  if(rows.length<scanSize)break;
  const last=rows[rows.length-1];
  position={time:last.briefing_published_at,id:last.id};
 }
 const page=entries.slice(0,pageSize);
 return JSON.parse(JSON.stringify({entries:page,next:entries.length>pageSize?briefingCursor(page[pageSize-1]):null,snapshot,...(selected?{selectedId:selected}:{})}));
}
