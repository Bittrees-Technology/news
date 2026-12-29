import {tx} from './db';
import {semanticSourceRows} from './briefing-feed';
import {inspectBriefingEntries} from './briefing-display';
import {eligibleForWatch} from './watch-desk';
import {briefingPath} from './briefing-links';
import {sourceName} from './catalog';
import {reportingKeys,storedSemanticTerms} from './semantic-terms';

// Increment when extraction or publication policy changes so older projections are rechecked.
export const semanticFormat=2;
const batchSize=128;
// Format 2 changes vocabulary only. A negative decision at the same input revision
// remains valid, while every previously published document needs its words rebuilt.
const pendingRevision=`(d.item_id IS NULL OR (d.format<>$1 AND NOT (d.format=1 AND $1=2 AND d.published_at IS NULL))
  OR d.revision<>s.revision OR d.translation_revision<>s.translation_revision)`;
export async function refreshSemanticIndex(ids?:string[]){
 if(ids && (!ids.length || ids.length>512))throw Error('Invalid archive batch');
 return tx(async db=>{
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.query("SET LOCAL statement_timeout='15s'");
  const lock=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('news:semantic-index',0)) AS acquired,transaction_timestamp()::text AS snapshot");
  if(!lock.rows[0].acquired)return null;
  if(!ids){
   const recent=await db.query("SELECT 1 FROM worker_state WHERE id='semantic-index' AND updated_at>now()-interval '30 seconds'");
   if(recent.rowCount)return null;
  }
  const snapshot=lock.rows[0].snapshot;
  // Obsolete projections are already invisible to readers via the live revision join.
  if(!ids)await db.query(`DELETE FROM news_semantic_documents WHERE item_id IN (
    SELECT d.item_id FROM news_semantic_documents d WHERE NOT EXISTS(
      SELECT 1 FROM news_semantic_state s WHERE s.id=d.item_id) LIMIT $1)`,[batchSize]);
  const pending=(await db.query(`SELECT s.id,s.revision FROM news_semantic_state s
    LEFT JOIN news_semantic_documents d ON d.item_id=s.id
    WHERE s.activity<=transaction_timestamp() AND
      ${pendingRevision} ${ids?'AND s.id=ANY($3::text[])':''}
    ORDER BY s.activity DESC,s.id LIMIT $2`,ids?[semanticFormat,ids.length,ids]:[semanticFormat,batchSize])).rows;
  let watchEligible=0,projectedWithTerms=0;
  if(pending.length){
   // Leave headroom for a bounded transaction and the GIN indexes. Live revision
   // checks keep stale evidence hidden even if indexing must wait for more room.
   const size=await db.query("SELECT pg_total_relation_size('news_semantic_documents')::float8 AS bytes");
   if(size.rows[0].bytes>=900_000_000)throw Error('Archive word index storage limit reached');
   const rows=await semanticSourceRows(db,pending.map(s=>s.id),snapshot);
   const {entries,keys}=await inspectBriefingEntries(rows,db);
   const published=new Map(entries.filter(eligibleForWatch).map(item=>[item.id,item]));
   const records=pending.map(({id,revision})=>{
    const item=published.get(id);
    const base={id,revision,translation_key:keys.get(id)??null};
    if(!item)return {...base,terms:{}};
    const {family,origin,copy}=reportingKeys(item);
    const terms=storedSemanticTerms(item);
    watchEligible++;
    if(Object.keys(terms).length)projectedWithTerms++;
    return {...base,terms,published_at:item.briefing_published_at,source_id:item.source_id,
      publisher:item.publication||sourceName(item.source_id),family,origin,copy,title:item.title,url:briefingPath(item)};
   });
   await db.query(`INSERT INTO news_semantic_documents(item_id,revision,translation_key,translation_revision,format,
     published_at,source_id,publisher,family,origin,copy_key,title,url,terms)
     SELECT x.id,x.revision,x.translation_key,concat_ws('|',coalesce(tr.xmin::text,'-'),coalesce(q.xmin::text,'-')),$2,
       x.published_at,x.source_id,x.publisher,x.family,x.origin,x.copy,x.title,x.url,x.terms
     FROM jsonb_to_recordset($1::jsonb) AS x(id text,revision text,translation_key text,published_at timestamptz,
       source_id text,publisher text,family text,origin text,copy text,title text,url text,terms jsonb)
     LEFT JOIN translations tr ON tr.key=x.translation_key
     LEFT JOIN quality_reviews q ON q.artifact_id=x.translation_key AND q.task='translation'
     ON CONFLICT(item_id) DO UPDATE SET (revision,translation_key,translation_revision,format,published_at,source_id,
       publisher,family,origin,copy_key,title,url,terms)=(excluded.revision,excluded.translation_key,
       excluded.translation_revision,excluded.format,excluded.published_at,excluded.source_id,excluded.publisher,
       excluded.family,excluded.origin,excluded.copy_key,excluded.title,excluded.url,excluded.terms)`,[JSON.stringify(records),semanticFormat]);
  }
  if(!ids){
   const stages={version:1,watchEligible,projectedWithTerms};
   const progress={format:semanticFormat,caughtUp:pending.length<batchSize,processed:pending.length,stages};
   // Keep the last nonempty global batch through later idle checks. A targeted
   // review leaves both the global readiness clock and this evidence alone.
   const lastWork=pending.length?{...stages,observedAt:snapshot,processed:pending.length}:undefined;
   await db.query(`INSERT INTO worker_state(id,data,updated_at) VALUES('semantic-index',$1,now())
      ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,data=
        CASE WHEN NOT (excluded.data ? 'lastWork') AND worker_state.data->'format'=excluded.data->'format'
            AND jsonb_typeof(worker_state.data->'lastWork')='object'
          THEN excluded.data||jsonb_build_object('lastWork',worker_state.data->'lastWork')
          ELSE excluded.data END`,[JSON.stringify({...progress,lastWork})]);
  }
  return pending.length;
 });
}

// A finite list for a one-time historical sweep. Each batch rechecks live approval
// and revisions under the same advisory lock as ordinary publication updates.
export async function pendingSemanticIds():Promise<string[]>{
 return tx(async db=>(await db.query(`SELECT s.id FROM news_semantic_state s
   LEFT JOIN news_semantic_documents d ON d.item_id=s.id
   WHERE s.activity<=transaction_timestamp() AND ${pendingRevision}
   ORDER BY s.activity,s.id`,[semanticFormat])).rows.map(r=>r.id));
}
