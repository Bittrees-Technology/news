import {isDeepStrictEqual} from 'node:util';
import {boundedPublicCache} from './bounded-public-cache';
import {briefingCursor,briefingItemId,parseBriefingCursor} from './briefing-cursor';
import {publicReaderSnapshot,type ReaderDb} from './public-reader-snapshot';
import {englishSourceIds,firstDraftSql,noBriefingReviewRequiredSql} from './briefing-semantic-review';
import {eligibleForWatch} from './watch-desk';
import {publishedBriefingEntries,publishedOpeningEntries,readerDisplayJoin} from './briefing-display';
// A post appears once. Prefer the current document, including an editorial hold.
// If only immutable history survives, use the latest archived version of that post.
// For the live wire, publication begins when the last required editorial gate opens.
// Adding an IPFS copy to an already readable briefing must not reset that clock.
const watchTime=`greatest(coalesce(CASE WHEN d.document->>'version'='1' THEN d.published ELSE d.generated_at END,d.published),
  q.reviewed_at,tr.completed_at,tq.reviewed_at)`;
const firstDraft=firstDraftSql('d.document');
const needsTranslation=(englishIds:string)=>`NOT coalesce(i.source_id=ANY(${englishIds}::text[]),false)`;
const translationJoin=(watch:boolean,englishIds:string)=>{
 const needed=`(${firstDraft}${watch?' OR q.artifact_id IS NOT NULL':''}) AND ${needsTranslation(englishIds)}`;
 const key=`encode(sha256(convert_to(array_to_json(ARRAY['en-v1',i.id,
    CASE WHEN d.cid IS NOT NULL THEN d.document->>'title' ELSE i.title END,coalesce(nullif(i.summary,''),i.excerpt)])::text,'UTF8')),'hex')`;
 // A hash join can evaluate its key for every row before applying its join filter.
 return `LEFT JOIN translations tr ON tr.key=CASE WHEN ${needed} THEN ${key} END AND tr.status='done'
 LEFT JOIN quality_reviews tq ON tq.task='translation' AND tq.artifact_id=tr.key AND tq.category='translation_approved'`;
};
const historyQuery=(watch:boolean,byIds=false,opening=false,includeDraft=true)=>{
 const englishIds=byIds?'$3':'$4';
 // The warm opening needs to see every review, but only an approval sets the reader clock.
 const reviewTime=opening?"CASE WHEN q.category='briefing_approved' THEN q.reviewed_at END":'q.reviewed_at';
 const legacyTime=watch?watchTime:`coalesce(d.published,greatest(d.generated_at,${reviewTime}),i.published_at)`;
 const defaultApproval=`,CASE WHEN q.artifact_id IS NULL
      THEN ${noBriefingReviewRequiredSql('i.source_id','d.document',englishIds)} END AS opening_default_approval`;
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
 const displayById=byIds&&!watch;
 // Exclude explicit holds before filling the Feed window. Still recheck each
 // returned document's exact fingerprint and translation in this snapshot.
 const filterHolds=watch&&!byIds;
 const arm=(relation:string,narrow=false)=>`
 SELECT ${narrow?'i.id,i.source_id':displayById?'display.*':'i.*'},d.document,d.cid,${watch&&includeDraft?`to_char(d.generated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS briefing_drafted_at,`:''}
   CASE WHEN ${firstDraft} THEN greatest(coalesce(d.generated_at,d.published),tr.completed_at,tq.reviewed_at)
        ELSE ${legacyTime} END AS publication_time,
   (NOT (${firstDraft} AND ${needsTranslation(englishIds)}) OR
      (tq.artifact_id IS NOT NULL AND tr.result->>'language'<>'en'
       AND nullif(btrim(tr.result->>'title'),'') IS NOT NULL
       AND nullif(btrim(tr.result->>'summary'),'') IS NOT NULL)) AS translation_ready${narrow||opening?defaultApproval:''}
 FROM ${relation} d JOIN items i ON i.id=d.item_id
 LEFT JOIN quality_reviews q ON ${watch||narrow||opening?'':'d.published IS NULL AND '}q.task='briefing_semantics'
   AND q.artifact_id=i.id ${narrow||filterHolds||opening?'':"AND q.category='briefing_approved'"}
 ${translationJoin(watch,englishIds)}
 ${displayById?readerDisplayJoin:''}
 WHERE i.owner_id IS NULL AND i.fetched_at<=$1
 ${narrow||filterHolds?`AND (q.artifact_id IS NULL OR q.category='briefing_approved')`:''}
 ${narrow?`AND (${noBriefingReviewRequiredSql('i.source_id','d.document',englishIds)} OR q.artifact_id IS NOT NULL)`:''}`;
 // Join each disjoint source to items before appending. This avoids sorting a wide combined
 // document relation just to join it by item ID. A held current document still shadows history.
 if(!watch&&!byIds)return `WITH history AS (${arm('('+current+')',true)} UNION ALL ${arm('('+archived+')',true)})`;
 return `WITH documents AS (${current} UNION ALL (${archived})), history AS (${arm('documents')})`;
};
const stampSql=`to_char(publication_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const semanticVisibility=`publication_time<=$1 AND document#>>'{evidence,revision}' IS NOT NULL
 AND (${noBriefingReviewRequiredSql('source_id','document','$3')}
   OR id IN (SELECT artifact_id FROM quality_reviews WHERE task='briefing_semantics' AND category='briefing_approved'))`;

// Use the reader's document selection and publication clock in the indexing snapshot too.
export async function semanticSourceRows(db:Pick<import('pg').Pool,'query'>,ids:string[],snapshot:string){
 return (await db.query(historyQuery(true,true)+`
  SELECT *,${stampSql} AS briefing_published_at FROM history WHERE ${semanticVisibility}`,
  [snapshot,ids,englishSourceIds])).rows;
}

// The already-served display must still match. When PostgreSQL JSONB and the
// client representation differ, preserve the original JS equality semantics
// from the same statement (for example, numbers in older archived documents).
export async function matchingBriefingAppearanceRows(db:ReaderDb,shown:ReadonlyMap<string,unknown>,snapshot:string){
 const inputs=[...shown].map(([id,document])=>({item_id:id,shown:document}));
 const {rows}=await db.query<{id:string;draft:string;approval:string;check_document:unknown}>(historyQuery(true,true)+`
  SELECT history.id,briefing_drafted_at AS draft,${stampSql} AS approval,
   CASE WHEN history.document=seen.shown THEN NULL ELSE history.document END AS check_document
  FROM history JOIN jsonb_to_recordset($4::jsonb) AS seen(item_id text,shown jsonb) ON seen.item_id=history.id
  WHERE ${semanticVisibility} AND briefing_drafted_at IS NOT NULL`,
  [snapshot,[...shown.keys()],englishSourceIds,JSON.stringify(inputs)]);
 return rows.filter(row=>row.check_document===null||isDeepStrictEqual(row.check_document,shown.get(row.id)))
  .map(({id,draft,approval})=>({id,draft,approval}));
}

// Keep only the public opening order, never bodies or authorization. A cache hit
// still re-reads every displayed item and checks approvals in one fresh snapshot.
const orderLifetimeMs=15_000;
type Opening={snapshot:string,next:string|null,ids:string[],keys:string[]};
const openingOrder=boundedPublicCache<Opening>(orderLifetimeMs);
export async function latestReader():ReturnType<typeof briefingBatch>{
 let loaded:Awaited<ReturnType<typeof briefingBatch>>|undefined;
 const seed=await openingOrder('latest',async()=>{
  const batch=await briefingBatch();
  loaded=batch;
  return {snapshot:batch.snapshot,next:batch.next,ids:batch.entries.map(e=>e.id),keys:batch.entries.map(briefingCursor)};
 });
 // Only the request that performed the cold load can use its original result.
 if(loaded)return loaded;
 if(!seed.next || Date.now()-Date.parse(seed.snapshot)>=orderLifetimeMs)return briefingBatch();
 return publicReaderSnapshot(async db=>{
  const rows=(await db.query(historyQuery(false,true,true)+`
   SELECT *,${stampSql} AS briefing_published_at FROM history
   WHERE translation_ready AND publication_time<=$1 ORDER BY publication_time DESC,id DESC`,
   [seed.snapshot,seed.ids,englishSourceIds])).rows;
  const entries=await publishedOpeningEntries(rows,db);
  if(entries.length!==seed.ids.length||entries.some((e,i)=>briefingCursor(e)!==seed.keys[i]))
   return readBatch(db,null,null,new Date().toISOString(),'reader');
  return JSON.parse(JSON.stringify({entries,next:seed.next,snapshot:seed.snapshot}));
 });
}
export async function briefingBatch(before:string|null=null,selected:string|null=null,snapshot=new Date().toISOString(),channel:'reader'|'watch'='reader',sourceId?:string,includeDraft=true):Promise<{entries:any[];next:string|null;snapshot:string;selectedId?:string}>{
 const read=(db:ReaderDb)=>readBatch(db,before,selected,snapshot,channel,sourceId,includeDraft);
 return publicReaderSnapshot(read);
}
type ReaderWindowRow=Record<string,any>&{id:string;briefing_published_at:string;opening_default_approval?:boolean|null};
async function readBatch(db:ReaderDb,before:string|null,selected:string|null,snapshot:string,channel:'reader'|'watch',sourceId?:string,includeDraft=true){
 const watch=channel==='watch';
 const historySql=historyQuery(watch,false,false,includeDraft);
 const pageSize=watch?48:8;
 const empty={entries:[],next:null,snapshot};
 let position=before?parseBriefingCursor(before):null;
 let entries:any[]=[];
 // Old bookmarks may have just a story ID. New cursors keep their position even if the post is withdrawn.
 if(!watch && (selected||(before&&!position))){
  const id=selected||before!;
  if(!briefingItemId(id))return empty;
  // A legacy ID-only bookmark needs the row's position, not its display data.
  const row=(await db.query(historyQuery(false,true)+` SELECT ${selected?'*':'id'},${stampSql} AS briefing_published_at
    FROM history WHERE translation_ready AND publication_time<=$1`,[snapshot,[id],englishSourceIds])).rows[0];
  if(!row)return empty;
  if(selected){
   entries=await publishedBriefingEntries([row],db);
   if(!entries.length)return empty;
   return JSON.parse(JSON.stringify({entries,next:briefingCursor(row),snapshot,selectedId:id}));
  }
  position={time:row.briefing_published_at,id:row.id};
 }
 // Eliminate ineligible sources and missing provenance before limiting the window.
 // Continue past any remaining malformed, rejected or untranslated documents until a real next post or EOF.
 const scanSize=64;
 const initialSize=watch?52:16;
 const append=async(rows:ReaderWindowRow[])=>{
  const published=watch?await publishedBriefingEntries(rows,db):await publishedOpeningEntries(rows,db);
  entries.push(...(watch?published.filter(eligibleForWatch):published));
 };
 let firstWindow=true;
 while(entries.length<=pageSize){
  // Watch uses these fields for visibility, attribution, terms, Breaking and appearance
  // timestamps. Keep the microsecond stamp. The sort time and translation
  // predicate are only needed inside SQL. Drop only byte-identical context.
  const watchFields=`id,source_id,owner_id,kind,title,url,topic,tags,authors,publication,
   excerpt,summary,CASE WHEN source_context COLLATE "C"=excerpt COLLATE "C" THEN NULL ELSE source_context END AS source_context,
   published_at,fetched_at,date_basis,released_at,document,cid${includeDraft?',briefing_drafted_at':''}`;
  const pick=` SELECT ${watch?watchFields:'id,cid,publication_time,translation_ready,opening_default_approval'},${stampSql} AS briefing_published_at FROM history
   WHERE translation_ready AND publication_time<=$1 AND ($2::timestamptz IS NULL OR (publication_time,id)<($2,$3::text))
    ${sourceId?'AND source_id=$6':''}
    AND document#>>'{evidence,revision}' IS NOT NULL
    ${watch?`AND (${noBriefingReviewRequiredSql('source_id','document','$4')} OR id IN (SELECT artifact_id FROM quality_reviews
      WHERE task='briefing_semantics' AND category='briefing_approved'))`:''}
   ORDER BY publication_time DESC,id DESC LIMIT $5`;
  const sql=watch?historySql+pick:historySql+`, chosen AS MATERIALIZED (${pick})
   SELECT display.*,coalesce(s.document,v.document) AS document,k.cid,k.publication_time,k.translation_ready,k.briefing_published_at,k.opening_default_approval
   FROM chosen k JOIN items i ON i.id=k.id LEFT JOIN story_documents s ON s.item_id=k.id AND s.document IS NOT NULL
   LEFT JOIN briefing_versions v ON s.item_id IS NULL AND v.item_id=k.id AND v.cid=k.cid
   ${readerDisplayJoin}
   ORDER BY k.publication_time DESC,k.id DESC`;
  const args=[snapshot,position?.time??null,position?.id??null,englishSourceIds,scanSize,...(sourceId?[sourceId]:[])];
  let rows:ReaderWindowRow[];
  if(firstWindow){
   // Resume the same ordered window if exact checks leave too few entries.
   // COMMIT or ROLLBACK closes the cursor before releasing the connection.
   await db.query('DECLARE reader_window NO SCROLL CURSOR FOR '+sql,args);
   const fetchRows=async(count:number)=>{
    const batch=(await db.query<ReaderWindowRow>(`FETCH FORWARD ${count} FROM reader_window`)).rows;
    await append(batch);
    return batch;
   };
   rows=await fetchRows(initialSize);
   if(entries.length>pageSize || rows.length<initialSize)break;
   let remaining=scanSize-initialSize;
   // If a few approvals expired, try half of Feed's 12 remaining candidates.
   // Skip that extra round trip when six cannot fill the page plus lookahead.
   if(watch && pageSize+1-entries.length<=6){
    rows=await fetchRows(6);
    if(entries.length>pageSize || rows.length<6)break;
    remaining-=6;
   }
   rows=await fetchRows(remaining);
   if(rows.length<remaining)break;
   firstWindow=false;
  }else{
   rows=(await db.query<ReaderWindowRow>(sql,args)).rows;
   await append(rows);
   if(rows.length<scanSize)break;
  }
  const last=rows[rows.length-1];
  position={time:last.briefing_published_at,id:last.id};
 }
 const page=entries.slice(0,pageSize);
 return JSON.parse(JSON.stringify({entries:page,next:entries.length>pageSize?briefingCursor(page[pageSize-1]):null,snapshot}));
}
