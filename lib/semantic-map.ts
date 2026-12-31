import {tx} from './db';
import type {ReaderDb} from './public-reader-snapshot';
import {semanticFormat} from './semantic-index';
import {parseBriefingCursor} from './briefing-cursor';
import {semanticGroup,termKey} from './semantic-terms';

const documents=`FROM news_semantic_documents d JOIN news_semantic_state s ON s.id=d.item_id
`;
const current=` WHERE d.format BETWEEN 1 AND $1 AND d.published_at IS NOT NULL AND d.revision=s.revision
 AND d.translation_revision=s.translation_revision AND ($2::text IS NULL OR d.source_id=$2)`;
export type SemanticWindow = '72h' | 'all';
type ConnectionRow = {key:string;label:string;kind:string|null;parent:string|null;relation:string;reports:number;publishers:number;origins:number};
type PairConnection = {left:string;right:string;reports:number;origins:number};
function publicationFilter(window:SemanticWindow){
 return window==='72h'
  ? current+" AND d.published_at > now() - interval '72 hours' AND d.published_at <= now()"
  : current;
}
// Only aggregate counts and a candidate key are cached. Resolve the candidate
// against the current publication revisions before returning any names or links.
export async function semanticCoverage(source:string|null, window:SemanticWindow='all'){
 return tx(async db=>{
  await db.query("SET LOCAL statement_timeout='10s'");
  return readSemanticCoverage(db,source,window);
 });
}
export async function readSemanticCoverage(db:ReaderDb,source:string|null,window:SemanticWindow){
 const visible=documents+publicationFilter(window);
 const {rows:[row]}=await db.query(`WITH docs AS MATERIALIZED (SELECT d.terms ${visible}),
    words AS MATERIALIZED (SELECT t.key,count(*) AS reports,
      bool_or(t.value->>'kind' IN ('subject','name','place')) AS featured
      FROM docs CROSS JOIN LATERAL jsonb_each(terms) t GROUP BY t.key)
    SELECT (SELECT count(*)::int FROM docs) AS briefings,(SELECT count(*)::int FROM words) AS words,
      (SELECT key FROM words ORDER BY featured DESC NULLS LAST,reports DESC,key LIMIT 1) AS focus,
      transaction_timestamp() AS counted_at`,[semanticFormat,source]);
 return row as {briefings:number;words:number;focus:string|null;counted_at:string};
}
type SemanticIndexState={updated_at:string|Date;data?:{format?:number;caughtUp?:boolean};revision?:string};
export async function readSemanticIndexState(db:ReaderDb,withRevision=false){
 const select=withRevision?"SELECT updated_at,data,xmin::text AS revision FROM worker_state WHERE id='semantic-index'":
  "SELECT updated_at,data FROM worker_state WHERE id='semantic-index'";
 return (await db.query<SemanticIndexState>(select)).rows[0];
}
export async function semanticMap(source:string|null, search:string, term:string, related:string, after='', before='', recent=false, overview=false, window:SemanticWindow='all'){
 return tx(async db=>{
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='5s'");
  const state=await readSemanticIndexState(db);
  return readSemanticMap(db,state,Date.now(),source,search,term,related,after,before,recent,overview,window);
 });
}
export async function readSemanticMap(db:ReaderDb,state:SemanticIndexState|undefined,clockMs:number,source:string|null,search:string,
 term:string,related:string,after:string,before:string,recent:boolean,overview:boolean,window:SemanticWindow){
  const filter=publicationFilter(window), visible=documents+filter;
  const baselineDays=window==='72h'?2:7;
  const base=[semanticFormat,source], key=termKey(term), other=termKey(related);
  const query=termKey(search);
  const words=query.match(/[\p{L}\p{N}]+/gu)||[];
  const prefix=words.slice(0,10).map(word=>word+':*').join(' & ');
  const ready=state?.data?.format===semanticFormat && state.data.caughtUp===true && clockMs-new Date(state.updated_at).valueOf()<10*60_000;
  if(query && (!prefix || query.length<2))return {ready,updatedAt:state?.updated_at??null,terms:[],connections:[],pairConnections:[],aliases:[],evidence:[]};
  // The alphabetic vocabulary spans every current public document. Trends and
  // supporting reports are calculated only after a reader selects one term.
  if(!key && (!recent||query)){
    const rows=(await db.query(`SELECT t.key,min(coalesce(t.value->>'label',t.key)) AS label
      ${documents} CROSS JOIN LATERAL jsonb_each(d.terms) t ${filter}
      AND ($3='' OR jsonb_to_tsvector('simple'::regconfig,d.terms,'["string"]'::jsonb) @@ to_tsquery('simple',$4))
      AND t.key COLLATE "C">$5 AND ($3='' OR strpos(t.key,$3)>0 OR strpos(lower(t.value->>'phrase'),$3)>0)
        GROUP BY t.key ORDER BY t.key COLLATE "C" LIMIT 33`,[...base,query,prefix,after])).rows;
    const terms=rows.slice(0,32);
    return {ready,updatedAt:state?.updated_at??null,terms,nextTerm:rows.length>32?terms[31].key:null,connections:[],pairConnections:[],aliases:[],evidence:[]};
  }
  const selection=key?visible+' AND d.terms ? $3':documents+' CROSS JOIN LATERAL jsonb_each(d.terms) t '+filter+
    " AND d.published_at>now()-interval '8 days' AND jsonb_typeof(t.value)='object'";
  const aliasProjection=key&&!overview
    ? ", (array_agg(DISTINCT value->>'phrase' ORDER BY value->>'phrase') FILTER(WHERE value->>'alias'='true'))[1:12] AS term_aliases"
    : '';
  const terms=(await db.query(`WITH hits AS (
     SELECT ${key?'$3::text AS key,d.terms->$3 AS value':'t.key,t.value'},d.family,d.origin,d.copy_key,d.published_at,
       floor(extract(epoch FROM (now()-d.published_at))/86400)::int AS day ${selection}),
   copies AS (SELECT DISTINCT ON(key,day,copy_key) key,day,origin FROM hits
     ORDER BY key,day,copy_key,(origin LIKE 'agency:%') DESC,origin),
   daily AS (SELECT key,day,count(DISTINCT origin)::int AS origins FROM copies WHERE day BETWEEN 0 AND ${baselineDays} GROUP BY key,day),
   trends AS (SELECT key,coalesce(max(origins) FILTER(WHERE day=0),0)::int AS recent,
      round(coalesce(sum(origins) FILTER(WHERE day BETWEEN 1 AND ${baselineDays}),0)/${baselineDays}.0,2)::float8 AS baseline FROM daily GROUP BY key),
   counts AS (SELECT key,min(coalesce(value->>'label',key)) AS label,min(published_at) AS first_seen,max(published_at) AS last_seen,
      count(*)::int AS reports,count(DISTINCT family)::int AS publishers${aliasProjection}
      FROM hits GROUP BY key)
   SELECT c.*,coalesce(t.recent,0) AS recent,coalesce(t.baseline,0) AS baseline FROM counts c LEFT JOIN trends t USING(key)
   ORDER BY (coalesce(t.recent,0)>=2 AND t.recent>t.baseline) DESC,
     coalesce(t.recent,0)-coalesce(t.baseline,0) DESC,c.publishers DESC,c.last_seen DESC,c.key LIMIT 32`,
    key?[...base,key]:base)).rows;
  const result={ready,updatedAt:state?.updated_at??null,terms:terms.map(({term_aliases,...rest})=>rest)};
  if(!key||!terms.length)return {...result,connections:[],pairConnections:[],aliases:[],evidence:[]};
  const from=visible+" AND d.terms ? $3";
  // Structured terms rank ahead of plain words. When they fill the result,
  // count only those keys, including every plain-word mention of the same key.
  const graphNeighborLimit=10;
  const limit=overview?graphNeighborLimit:24;
  // Secondary edges use only the displayed neighbors and at most 512 eligible
  // documents for the selected focus. They never substitute for evidence lookup.
  const linkResult=(await db.query(`WITH matched AS MATERIALIZED (
     SELECT d.item_id,d.published_at,d.terms,lower(d.terms->$3->>'parent') AS focus_parent,d.origin,d.copy_key,d.family ${from}),
   structured AS MATERIALIZED (SELECT DISTINCT t.key FROM matched m CROSS JOIN LATERAL jsonb_each(m.terms) t
     WHERE t.key<>$3 AND jsonb_typeof(t.value)='object'),
   links AS (SELECT t.key,t.value,m.focus_parent,m.origin,m.copy_key,m.family
     FROM matched m CROSS JOIN LATERAL jsonb_each(m.terms) t
     WHERE t.key<>$3 AND ((SELECT count(*) FROM structured)<$4 OR t.key IN (SELECT key FROM structured))),
   copies AS (SELECT DISTINCT ON(key,copy_key) key,copy_key,origin FROM links
     ORDER BY key,copy_key,(origin LIKE 'agency:%') DESC,origin),
   support AS (SELECT key,count(DISTINCT origin)::int AS origins FROM copies GROUP BY key),
   ranked AS MATERIALIZED (
   SELECT l.key,min(coalesce(value->>'label',l.key)) AS label,
     mode() WITHIN GROUP (ORDER BY value->>'parent') AS parent,
     mode() WITHIN GROUP (ORDER BY value->>'kind') AS kind,
     CASE WHEN bool_or(focus_parent=l.key) THEN 'broader topic'
          WHEN bool_or(lower(value->>'parent')=$3) THEN 'more specific topic' ELSE 'mentioned together' END AS relation,
     count(*)::int AS reports,count(DISTINCT family)::int AS publishers,s.origins,
     bool_or(jsonb_typeof(value)='object') AS structured_kind
     FROM links l JOIN support s USING(key) GROUP BY l.key,s.origins
     ORDER BY structured_kind DESC,s.origins DESC,publishers DESC,reports DESC,l.key LIMIT $4),
   neighbors AS MATERIALIZED (
     SELECT key FROM ranked ORDER BY structured_kind DESC,origins DESC,publishers DESC,reports DESC,key LIMIT $5),
   sample AS MATERIALIZED (
     SELECT terms,origin,copy_key FROM matched ORDER BY published_at DESC,item_id DESC LIMIT 512),
   pairs AS (
     SELECT a.key AS "left",b.key AS "right",count(*)::int AS reports,count(DISTINCT m.origin)::int AS origins
     FROM neighbors a JOIN neighbors b ON a.key<b.key
     JOIN sample m ON m.terms ? a.key AND m.terms ? b.key
     GROUP BY a.key,b.key HAVING count(DISTINCT m.origin)>=2 AND count(DISTINCT m.copy_key)>=2
     ORDER BY origins DESC,reports DESC,a.key,b.key LIMIT 20)
   SELECT coalesce((SELECT jsonb_agg(to_jsonb(r)-'structured_kind' ORDER BY r.structured_kind DESC,r.origins DESC,r.publishers DESC,r.reports DESC,r.key)
     FROM ranked r),'[]'::jsonb) AS links,
     coalesce((SELECT jsonb_agg(p ORDER BY p.origins DESC,p.reports DESC,p."left",p."right") FROM pairs p),'[]'::jsonb) AS pairs
   `,[...base,key,limit,graphNeighborLimit])).rows[0];
  const connections=(linkResult.links as ConnectionRow[]).map(({kind,parent,...row})=>({...row,group:semanticGroup(kind,parent)}));
  const pairConnections=linkResult.pairs as PairConnection[];
  if(overview)return {...result,connections,pairConnections,aliases:[],evidence:[]};
  const cursor=parseBriefingCursor(before);
  const rows=(await db.query(`WITH matched AS MATERIALIZED (
     SELECT d.item_id,d.title,d.url,d.published_at,d.publisher,d.terms->$3 AS term,d.terms->$4 AS related
     ${from} AND ($4='' OR d.terms ? $4) AND ($5::timestamptz IS NULL OR (d.published_at,d.item_id)<($5,$6)))
     SELECT d.item_id AS id,d.title,d.url,d.published_at,d.publisher,
     to_char(d.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')||'~'||d.item_id AS cursor,
     d.term,d.related FROM matched d
     ORDER BY d.published_at DESC,d.item_id DESC LIMIT 13`,[...base,key,other,cursor?.time??null,cursor?.id??null])).rows;
  const unpack=(value:any)=>Array.isArray(value)?{phrase:value[0],field:value[1],kind:'word'}:value;
  const evidence=rows.slice(0,12).map(({cursor:_cursor,term,related,...row})=>({...row,term:unpack(term),related:unpack(related)}));
  const aliases:string[]=terms[0].term_aliases??[];
  return {...result,connections,pairConnections,aliases,evidence,nextEvidence:rows.length>12?rows[11].cursor:null};
}


// The dormant publisher uses the same visibility predicate as the scorer.
// Return only the next entry/exit candidates and exact bounded focus times.
export async function readSemanticOverviewMembership(db:ReaderDb){
 return (await db.query<{oldest_us:string|null;enter_us:string|null}>(`SELECT
  (SELECT (extract(epoch FROM d.published_at)*1000000)::bigint::text ${documents}${publicationFilter('72h')}
       ORDER BY d.published_at LIMIT 1) AS oldest_us,
  (SELECT (extract(epoch FROM d.published_at)*1000000)::bigint::text ${documents}${current}
       AND d.published_at>now() ORDER BY d.published_at LIMIT 1) AS enter_us`,[semanticFormat,null])).rows[0];
}
export async function readSemanticOverviewFocus(db:ReaderDb,window:SemanticWindow,focus:string){
 return (await db.query<{at_us:string}>(`SELECT (extract(epoch FROM d.published_at)*1000000)::bigint::text AS at_us
   ${documents}${publicationFilter(window)} AND d.terms ? $3
   ORDER BY d.published_at,d.item_id LIMIT 4097`,[semanticFormat,null,focus])).rows;
}
