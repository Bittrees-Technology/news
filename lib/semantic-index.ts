import {tx} from './db';
import {semanticSourceRows} from './briefing-feed';
import {inspectBriefingEntries} from './briefing-display';
import {eligibleForWatch} from './watch-desk';
import {briefingPath} from './briefing-links';
import {sourceName} from './catalog';
import {reportingKeys,semanticTerms} from './semantic-terms';

// Increment when extraction or publication policy changes so older projections are rechecked.
export const semanticFormat=1;
const batchSize=128;
export async function refreshSemanticIndex(){
 return tx(async db=>{
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.query("SET LOCAL statement_timeout='15s'");
  const lock=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('news:semantic-index',0)) AS acquired,transaction_timestamp()::text AS snapshot");
  if(!lock.rows[0].acquired)return;
  const recent=await db.query("SELECT 1 FROM worker_state WHERE id='semantic-index' AND updated_at>now()-interval '30 seconds'");
  if(recent.rowCount)return;
  const snapshot=lock.rows[0].snapshot;
  // Obsolete projections are already invisible to readers via the live revision join.
  await db.query(`DELETE FROM news_semantic_documents WHERE item_id IN (
    SELECT d.item_id FROM news_semantic_documents d WHERE NOT EXISTS(
      SELECT 1 FROM news_semantic_state s WHERE s.id=d.item_id) LIMIT $1)`,[batchSize]);
  const pending=(await db.query(`SELECT s.id,s.revision FROM news_semantic_state s
    LEFT JOIN news_semantic_documents d ON d.item_id=s.id
    WHERE s.activity<=transaction_timestamp() AND
      (d.format IS DISTINCT FROM $1 OR d.revision<>s.revision OR d.translation_revision<>s.translation_revision)
    ORDER BY s.activity DESC,s.id LIMIT $2`,[semanticFormat,batchSize])).rows;
  if(pending.length){
   const rows=await semanticSourceRows(db,pending.map(s=>s.id),snapshot);
   const {entries,keys}=await inspectBriefingEntries(rows,db);
   const published=new Map(entries.filter(eligibleForWatch).map(item=>[item.id,item]));
   const records=pending.map(({id,revision})=>{
    const item=published.get(id);
    const base={id,revision,translation_key:keys.get(id)??null};
    if(!item)return {...base,terms:{}};
    const {family,origin,copy}=reportingKeys(item);
    return {...base,terms:semanticTerms(item),published_at:item.briefing_published_at,source_id:item.source_id,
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
  await db.query(`INSERT INTO worker_state(id,data,updated_at) VALUES('semantic-index',$1,now())
     ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,data=excluded.data`,
    [JSON.stringify({format:semanticFormat,caughtUp:pending.length<batchSize,processed:pending.length})]);
 });
}
