import {tx} from './db';
import {semanticFormat} from './semantic-index';
import {termKey} from './semantic-terms';

const visible=`FROM news_semantic_documents d JOIN news_semantic_state s ON s.id=d.item_id
 WHERE d.format=$1 AND d.published_at IS NOT NULL AND d.revision=s.revision
 AND d.translation_revision=s.translation_revision AND ($2::text IS NULL OR d.source_id=$2)`;
export async function semanticMap(source:string|null, search:string, term:string, related:string){
 return tx(async db=>{
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await db.query("SET LOCAL statement_timeout='5s'");
  const base=[semanticFormat,source], key=termKey(term), other=termKey(related);
  const state=(await db.query("SELECT updated_at,data FROM worker_state WHERE id='semantic-index'")).rows[0];
  const query=termKey(search);
  const words=query.match(/[\p{L}\p{N}]+/gu)||[];
  const prefix=words.slice(0,10).map(word=>word+':*').join(' & ');
  const ready=state?.data?.format===semanticFormat && state.data.caughtUp===true && Date.now()-new Date(state.updated_at).valueOf()<10*60_000;
  if(query && (!prefix || query.length<2))return {ready,updatedAt:state?.updated_at??null,terms:[],connections:[],aliases:[],evidence:[]};
  // One credited origin per reporting family per day. Exact syndicated titles are collapsed first.
  // Search and selected-term history can reach the entire retained archive; discovery ranks eight days.
  const terms=(await db.query(`WITH docs AS (SELECT d.* ${visible}
     AND (CASE WHEN $3<>'' THEN d.terms ? $3 WHEN $4<>'' THEN
       jsonb_to_tsvector('simple'::regconfig,d.terms,'["string"]'::jsonb) @@ to_tsquery('simple',$5) ELSE d.published_at>now()-interval '8 days' END)),
   hits AS (SELECT t.key,t.value,d.family,d.origin,d.copy_key,d.published_at,
     floor(extract(epoch FROM (now()-d.published_at))/86400)::int AS day
     FROM docs d CROSS JOIN LATERAL jsonb_each(d.terms) t
     WHERE ($3='' OR t.key=$3) AND ($4='' OR strpos(t.key,$4)>0 OR strpos(lower(t.value->>'phrase'),$4)>0)),
   copies AS (SELECT DISTINCT ON(key,day,copy_key) key,day,origin FROM hits
     ORDER BY key,day,copy_key,(origin LIKE 'agency:%') DESC,origin),
   daily AS (SELECT key,day,count(DISTINCT origin)::int AS origins FROM copies WHERE day BETWEEN 0 AND 7 GROUP BY key,day),
   trends AS (SELECT key,coalesce(max(origins) FILTER(WHERE day=0),0)::int AS recent,
      round(coalesce(sum(origins) FILTER(WHERE day BETWEEN 1 AND 7),0)/7.0,2)::float8 AS baseline FROM daily GROUP BY key),
   counts AS (SELECT key,min(value->>'label') AS label,min(published_at) AS first_seen,max(published_at) AS last_seen,
      count(*)::int AS reports,count(DISTINCT family)::int AS publishers FROM hits GROUP BY key)
   SELECT c.*,coalesce(t.recent,0) AS recent,coalesce(t.baseline,0) AS baseline FROM counts c LEFT JOIN trends t USING(key)
   ORDER BY (coalesce(t.recent,0)>=2 AND t.recent>t.baseline) DESC,
     coalesce(t.recent,0)-coalesce(t.baseline,0) DESC,c.publishers DESC,c.last_seen DESC,c.key LIMIT 32`,
    [...base,key,query,prefix] )).rows;
  const result={ready,updatedAt:state?.updated_at??null,terms};
  if(!key||!terms.length)return {...result,connections:[],aliases:[],evidence:[]};
  const from=visible+" AND d.terms ? $3";
  const connections=(await db.query(`WITH links AS (SELECT t.key,t.value,d.terms->$3 AS focus,d.origin,d.copy_key,d.family
     FROM (SELECT d.* ${from}) d CROSS JOIN LATERAL jsonb_each(d.terms) t WHERE t.key<>$3),
   copies AS (SELECT DISTINCT ON(key,copy_key) key,copy_key,origin FROM links
     ORDER BY key,copy_key,(origin LIKE 'agency:%') DESC,origin),
   support AS (SELECT key,count(DISTINCT origin)::int AS origins FROM copies GROUP BY key)
   SELECT l.key,min(value->>'label') AS label,
     CASE WHEN bool_or(lower(focus->>'parent')=l.key) THEN 'broader topic'
          WHEN bool_or(lower(value->>'parent')=$3) THEN 'more specific topic' ELSE 'mentioned together' END AS relation,
     count(*)::int AS reports,count(DISTINCT family)::int AS publishers,s.origins
     FROM links l JOIN support s USING(key) GROUP BY l.key,s.origins
     ORDER BY s.origins DESC,publishers DESC,reports DESC,l.key LIMIT 24`,[...base,key])).rows;
  const aliases=(await db.query(`SELECT DISTINCT d.terms->$3->>'phrase' AS phrase ${from}
     AND d.terms->$3->>'alias'='true' ORDER BY phrase LIMIT 12`,[...base,key])).rows.map(r=>r.phrase);
  const evidence=(await db.query(`SELECT d.item_id AS id,d.title,d.url,d.published_at,d.publisher,
     d.terms->$3 AS term,d.terms->$4 AS related ${from} AND ($4='' OR d.terms ? $4)
     ORDER BY d.published_at DESC,d.item_id LIMIT 12`,[...base,key,other])).rows;
  return {...result,connections,aliases,evidence};
 });
}
