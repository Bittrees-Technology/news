import {isFeedFailure} from './feed-safeguards';
import {saveAnnotations} from './persist-annotations';
import {rankingColumns,uniqueChangedIds} from "./ranking-projection";
import {annualObservation} from "./data-dates";
import {editorialBase} from "./editorial-priority";
import {articleTags} from "./tags";
import {feedParser,feedAuthors} from "./feed-attribution";
import { createHash } from "node:crypto";
import {collectionMinutes,retryMinutes,nextSourcePoll} from "./collection-policy";
import {withTranslations} from "./translation";
import { safeFetchResponse,type FetchValidators,SourceFetchError } from "./safe-fetch";
import { isOfficialReportKind, isLiveReportKind, sources, type Source } from "./catalog";
import { officialReports } from "./official-alerts";
import { liveReports } from "./live-reports";
import { pool, tx } from "./db";
import type { Item } from "./model";
const parser = feedParser;
export const clean = (t: string = "", max = 600) =>
  t
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|amp|quot|lt|gt);/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
export function itemId(url: string, owner = "") {
  return createHash("sha256")
    .update(owner + "|" + url)
    .digest("hex");
}
function item(
  s: Source,
  title: string,
  url: string,
  excerpt: string,
  date: string,
  owner?: string,
): Item | null {
  try {
    const u = new URL(url);
    if (!["https:", "http:"].includes(u.protocol)) return null;
  } catch {
    return null;
  }
  const time = new Date(date);
  if (!title || !Number.isFinite(time.getTime())) return null;
  return {
    id: itemId(url, owner),
    source_id: s.id,
    topic: s.topic,
    kind: s.type,
    title: clean(title, 250),
    url,
    excerpt: clean(excerpt),
    source_context: clean(excerpt,12000),
    authors: [],
    publication:s.name,
    summary_kind: "excerpt",
    published_at: time.toISOString(),
    owner_id: owner || null,
  };
}
function withObservation(i:Item|null,dates:ReturnType<typeof annualObservation>):Item|null{return i?{...i,...dates}:null;}
export async function fetchSource(s:Source,owner?:string):Promise<Item[]>{return (await fetchSourceSnapshot(s,owner)).items || [];}
export async function fetchSourceSnapshot(s: Source, owner?: string, previousHash?:string,validators:FetchValidators={}): Promise<{hash:string;items?:Item[];etag:string|null;lastModified:string|null;bytes:number;notModified:boolean}> {
  // Catalogue feeds often include years of episodes. Keep custom endpoints on
  // the smaller limit and enforce a hard byte limit on every response.
  const catalogued =
    !owner ? sources.find((entry) => entry.id === s.id && entry.url === s.url) : undefined;
  const response = await safeFetchResponse(s.url, catalogued?.maxResponseBytes ?? (catalogued ? 32_000_000 : 2_000_000),previousHash?validators:{});
  if(response.notModified && previousHash)return {...response,hash:previousHash};
  const {body}=response;
  const hash=createHash("sha256").update(body).digest("hex");
  if(hash===previousHash)return {...response,hash};
  const now = new Date().toISOString();
  const list: (Item | null)[] = [];
  if (catalogued && isLiveReportKind(catalogued.kind)) {
    const reports = isOfficialReportKind(catalogued.kind)
      ? await officialReports(catalogued,body,Date.parse(now))
      : liveReports(catalogued,body,Date.parse(now));
    for (const r of reports) {
      const row = item(s,r.title,r.url,r.evidence,new Date(r.occurred).toISOString());
      if (row) list.push({...row,authors:r.issuer?[r.issuer]:[],observation_period:r.period??null, released_at:new Date(r.updated).toISOString(), retrieved_at:now, date_basis:'provider_revision'});
    }
  } else if (s.kind === "hfpapers") {
    const data = JSON.parse(body);
    for (const d of data.slice(0, 15))
      list.push(
        item(
          s,
          d.paper?.title,
          `https://huggingface.co/papers/${d.paper?.id}`,
          d.paper?.summary || "",
          d.publishedAt || now,
          owner,
        ),
      );
  } else if (s.kind === "worldbank") {
    for (const d of JSON.parse(body)[1] || [])
      if (d.value !== null)
        list.push(
          withObservation(item(
            s,
            `${d.country.value}: GDP growth ${Number(d.value).toFixed(1)}% (${d.date})`,
            `https://data.worldbank.org/indicator/${d.indicator.id}?locations=${d.countryiso3code}&date=${d.date}`,
            `World Bank annual GDP growth observation for ${d.date}: ${Number(d.value).toFixed(2)} percent. Historical annual observation; release date not supplied.`,
            now,
            owner,
          ), annualObservation(String(d.date),now)),
        );
  } else if (s.kind === "github") {
    for (const d of JSON.parse(body).slice(0, 5))
      list.push(
        item(
          s,
          d.name || d.tag_name,
          d.html_url,
          d.body || "",
          d.published_at || now,
          owner,
        ),
      );
  } else if (s.kind === "defillama") {
    const data = JSON.parse(body)
      .filter((d: { tvl: number }) => d.tvl > 0)
      .sort((a: { tvl: number }, b: { tvl: number }) => b.tvl - a.tvl)
      .slice(0, 5);
    for (const d of data)
      list.push(
        item(
          s,
          `${d.name}: $${(d.tvl / 1e9).toFixed(2)} billion total value locked`,
          `https://defillama.com/protocol/${d.slug}`,
          `DeFiLlama reports $${Math.round(d.tvl).toLocaleString("en-US")} in total value locked for ${d.name}, classified as ${d.category}. Snapshot retrieved ${now.slice(0, 10)}; not a price forecast.`,
          now,
          owner,
        ),
      );
  } else {
    list.push(...await rssItems(s, body, now, owner, catalogued));
  }
  return {...response,hash,items:list
    .filter((i): i is Item => !!i)
    .filter(
      (i) =>
        new Date(i.date_basis === 'provider_revision' ? i.released_at! : i.published_at).getTime() >
          Date.now() - (s.type === "podcast" ? 30 : 14) * 86400000 ||
        s.type === "data",
    )};
}
function isBrazilEducationReport(link: URL, authors: string[]) {
  const staffByline = /^(?:Agência Brasil|[\p{L}][\p{L} .’'-]+ [-–—] Repórter da Agência Brasil)$/iu;
  return link.pathname.startsWith('/educacao/noticia/') && authors.length > 0 &&
    authors.every(name => staffByline.test(name) && !/\b(?:Reuters|AFP|Associated Press)\b/iu.test(name));
}

// This publisher syndicates a plain subheadline, sometimes followed by a photo.
function linkingSubheadline(description: unknown) {
  if (typeof description !== 'string') return '';
  const text = description.replace(/<figure\b[^>]*>[\s\S]*?<\/figure>\s*$/i, '').trim();
  if (text.length > 400 || /<[^>]+>|[\r\n]/.test(text)) return '';
  return text;
}

export async function rssItems(s: Source, body: string, now: string, owner?: string, catalogued?: Source) {
  const feed = await parser.parseString(body);
  const items: Item[] = [];
  const scanLimit = Math.max(15, catalogued?.maxItems ?? 0);
  for (const entry of (feed.items || []).slice(0, scanLimit)) {
    if (!entry.link || !entry.title) continue;
    const date = entry.isoDate || entry.pubDate;
    let syndicated = catalogued?.id === 'times-of-israel'
      ? linkingSubheadline(entry.tbnDescription)
      : entry.tbnDescription ? entry.contentSnippet : entry.summary;
    // PLOS places the syndicated abstract after a byline in Atom content.
    // A byline alone is common on correction notices.
    if (catalogued?.id === 'plos-one') {
      syndicated = entry.content?.replace(/^\s*<p>\s*by\s+[\s\S]*?<\/p>/i, '');
    }
    const evidence = catalogued?.feedDescriptionOnly
      ? clean(syndicated || "", 1200)
      : entry["content:encodedSnippet"] || entry.contentSnippet || entry.summary || entry.content || "";
    const row = item(s, entry.title, entry.link, evidence, date || now, owner);
    if (!row || isFeedFailure(row.excerpt)) continue;
    if (catalogued?.articlePathPrefix && entry.tbnUpdated && !entry.tbnPublished) {
      row.date_basis = 'source_update';
    }
    row.authors = feedAuthors(entry);
    if (catalogued?.feedDescriptionOnly && !row.excerpt) continue;
    if (catalogued?.requiresByline && !row.authors.length) continue;
    row.publication = catalogued?.publication || (catalogued?.maxItems || catalogued?.feedDescriptionOnly
      ? catalogued.name : clean(typeof feed.title === 'string' && feed.title || s.name, 200));
    if (catalogued?.maxItems) {
      const link = new URL(row.url);
      const age = Date.parse(now) - Date.parse(row.published_at);
      if (!date || age < 0 || age >= 14 * 86400000 || !row.excerpt ||
        link.username || link.password || link.origin !== new URL(catalogued.homepage).origin) continue;
      if (catalogued.articlePathPrefix && !link.pathname.startsWith(catalogued.articlePathPrefix)) continue;
      if (catalogued.id === 'plos-one' && (link.pathname !== '/plosone/article' ||
        !/^10\.1371\/journal\.pone\.\d+$/.test(link.searchParams.get('id') || ''))) continue;
      if (catalogued.id === 'agencia-brasil-education' && !isBrazilEducationReport(link, row.authors)) continue;
      if (catalogued.id === 'curia-media-en' && !/\b(?:judgments?|orders?|opinions?)\b/i.test(row.title)) continue;
      if (catalogued.id === 'factly' && (entry.categories || []).some(c => /^videos?$/i.test(String(c)))) continue;
      if (catalogued.id === 'techdirt' && /^(?:daily deals?|sponsored(?: post)?):/i.test(row.title)) continue;
      if (items.some(i => i.id === row.id)) continue;
    }
    items.push(row);
    if (catalogued?.maxItems && items.length >= catalogued.maxItems) break;
  }
  return items;
}
export async function storeItems(items: Item[],transaction:typeof tx=tx) {
  if (!items.length) return {publicIds:[],privateWrite:false};
  return transaction(async db => {
    const annotations = new Map<string,Item>();
    let privateWrite=false;
    const priorities = new Map<string, number>();
    // Lock shared article URLs in the same order across concurrent source batches.
    for (const i of [...items].sort((a,b) => a.id.localeCompare(b.id))) {
      const tags = articleTags(i);
      const stored = await db.query<Item>(
        `INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at,owner_id,tags,authors,publication,source_context,observation_period,released_at,retrieved_at,date_basis) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT(id) DO UPDATE SET observation_period=EXCLUDED.observation_period,released_at=EXCLUDED.released_at,retrieved_at=EXCLUDED.retrieved_at,date_basis=EXCLUDED.date_basis,published_at=CASE
           WHEN EXCLUDED.date_basis='observation' OR (EXCLUDED.date_basis='provider_revision' AND EXCLUDED.source_id='usgs-significant-earthquakes') THEN EXCLUDED.published_at
           ELSE items.published_at END,fetched_at=CASE WHEN (items.title,items.excerpt,items.source_context) IS DISTINCT FROM (EXCLUDED.title,EXCLUDED.excerpt,EXCLUDED.source_context) THEN now() ELSE items.fetched_at END,summary=CASE WHEN (items.title,items.excerpt) IS DISTINCT FROM (EXCLUDED.title,EXCLUDED.excerpt) THEN NULL ELSE items.summary END,excerpt=EXCLUDED.excerpt,title=EXCLUDED.title,tags=EXCLUDED.tags,topic=EXCLUDED.topic,authors=CASE WHEN items.attribution IS NOT NULL THEN items.authors ELSE EXCLUDED.authors END,publication=EXCLUDED.publication,source_context=EXCLUDED.source_context
         WHERE (items.date_basis <> 'provider_revision' AND EXCLUDED.date_basis <> 'provider_revision')
            OR (items.source_id = EXCLUDED.source_id AND EXCLUDED.date_basis = 'provider_revision'
                AND (items.released_at IS NULL OR EXCLUDED.released_at > items.released_at))
         RETURNING ${rankingColumns}`,
        [
          i.id,
          i.source_id,
          tags[0],
          i.kind,
          i.title,
          i.url,
          i.excerpt,
          i.published_at,
          i.owner_id,
          tags,i.authors||[],i.publication||null,i.source_context||i.excerpt,i.observation_period||null,i.released_at||null,i.retrieved_at||null,i.date_basis||'publication',
        ],
      );
      const original = stored.rows[0];
      if (!original) continue; // An older or identical provider revision lost the upsert.
      if(original.owner_id)privateWrite=true;
      if (process.env.NEWS_SHADOW_ANNOTATIONS==='1' && !original.owner_id && original.kind==='article')
        annotations.set(original.id,{...original,source_context:i.source_context||i.excerpt});
      if (!original.owner_id) priorities.set(original.id,editorialBase(original));
    }
    if (annotations.size) await saveAnnotations(db,[...annotations.values()]);
    if (!priorities.size) return {publicIds:[],privateWrite};
    await db.query(`INSERT INTO story_documents(item_id,priority,content_key) SELECT i.id,p.score,md5(i.title||'|'||coalesce(i.source_context,i.excerpt)) FROM unnest($1::text[],$2::numeric[]) AS p(id,score) JOIN items i ON i.id=p.id WHERE i.owner_id IS NULL ON CONFLICT(item_id) DO UPDATE SET priority=EXCLUDED.priority,content_key=EXCLUDED.content_key,enqueued_at=CASE WHEN story_documents.content_key IS NULL THEN story_documents.enqueued_at ELSE now() END,document=CASE WHEN story_documents.content_key IS NULL THEN story_documents.document ELSE NULL END,cid=CASE WHEN story_documents.content_key IS NULL THEN story_documents.cid ELSE NULL END,generated_at=CASE WHEN story_documents.content_key IS NULL THEN story_documents.generated_at ELSE NULL END,pinned_at=CASE WHEN story_documents.content_key IS NULL THEN story_documents.pinned_at ELSE NULL END,claimed_at=NULL,lease=NULL,attempts=0,available_at=now(),error=NULL WHERE story_documents.content_key IS DISTINCT FROM EXCLUDED.content_key`,[[...priorities.keys()],[...priorities.values()]]);
    // A re-seen item can adopt the new score without resetting its lease or content.
    await db.query(`UPDATE story_documents s SET priority=p.score FROM unnest($1::text[],$2::numeric[]) AS p(id,score) WHERE s.item_id=p.id AND s.cid IS NULL AND s.priority IS DISTINCT FROM p.score`,[[...priorities.keys()],[...priorities.values()]]);
    return {publicIds:[...priorities.keys()],privateWrite};
  });
}
async function recentPublicWork(ids:string[]){
 if(!ids.length)return [];
 const rows=(await pool().query(`SELECT ${rankingColumns} FROM items WHERE id=ANY($1::text[]) AND owner_id IS NULL AND published_at>=now()-interval '24 hours' AND published_at<=now() ORDER BY published_at DESC LIMIT 2000`,[uniqueChangedIds(ids)])).rows as Item[];
 return rows;
}
async function claimSources(ids:string[],limit:number){
 return (await pool().query(`WITH candidate AS (
    SELECT id FROM sources WHERE id=ANY($1::text[]) AND next_poll_at<=now() AND (collection_lease_until IS NULL OR collection_lease_until<now()) ORDER BY next_poll_at,id FOR UPDATE SKIP LOCKED LIMIT $2
   ), leased AS (
    UPDATE sources s SET collection_lease=gen_random_uuid(),collection_lease_until=now()+interval '10 minutes'
    FROM candidate c WHERE s.id=c.id RETURNING s.*
   ) SELECT * FROM leased ORDER BY next_poll_at,id`,[ids,limit])).rows;
}
export async function claimSource(ids:string[]){
 return (await claimSources(ids,1))[0];
}
// A publisher can move a feed while its old URL is in backoff. Discard only
// the old endpoint's schedule and validators. A check after the dated change
// (including a failure) uses the normal retry policy.
export async function scheduleCatalogSources(catalog:Source[],db:Pick<import('pg').Pool,'query'>=pool()) {
 const entries=catalog.map(s=>({
   id:s.id, changed_at:s.endpointChangedAt || null,
   next_poll_at:nextSourcePoll(s.id,isOfficialReportKind(s.kind) || s.id === 'curia-media-en' ? 5 : collectionMinutes(s)),
 }));
 await db.query(`WITH catalog AS (
   SELECT * FROM jsonb_to_recordset($1::jsonb) AS c(id text,next_poll_at timestamptz,changed_at timestamptz)
 ), moved AS (
   UPDATE sources s SET etag=NULL,last_modified=NULL,body_hash=NULL,next_poll_at=least(s.next_poll_at,now())
   FROM catalog c WHERE s.id=c.id AND s.checked_at<c.changed_at AND c.changed_at<=now()
   AND (s.collection_lease_until IS NULL OR s.collection_lease_until<=now())
   AND (s.next_poll_at>now() OR s.etag IS NOT NULL OR s.last_modified IS NOT NULL OR s.body_hash IS NOT NULL)
 )
 INSERT INTO sources(id,next_poll_at) SELECT id,next_poll_at FROM catalog ON CONFLICT DO NOTHING`,[JSON.stringify(entries)]);
}
export async function collect() {
 const started=Date.now(),ids=sources.map(s=>s.id);
 await scheduleCatalogSources(sources);
 let ok=0,failed=0,unchanged=0;
 const changedIds:string[]=[];
 // Reserve the existing three initial slots together. Empty slots still count
 // toward the same claim budget. Later turns keep the existing due check.
 const initialSlots=3;
 const first=Date.now()-started<45000?await claimSources(ids,initialSlots):[];
 let claimed=initialSlots;
 await Promise.all(first.map(async initial=>{
  let row=initial;
  while(row){
   const source=sources.find(s=>s.id===row.id)!,minutes=collectionMinutes(source);
   try{
    const result=await fetchSourceSnapshot(source,undefined,row.body_hash,{etag:row.etag,lastModified:row.last_modified});
    if(result.items){await storeItems(result.items);changedIds.push(...result.items.map(i=>i.id));}else unchanged++;
    await pool().query("WITH completed AS (UPDATE sources SET status='healthy',checked_at=now(),error=NULL,item_count=coalesce($3,item_count),body_hash=$4,etag=$6,last_modified=$7,transferred_bytes=transferred_bytes+$8,conditional_hits=conditional_hits+CASE WHEN $9 THEN 1 ELSE 0 END,completed_checks=completed_checks+1,collected_items=collected_items+coalesce($3,0),failures=0,next_poll_at=$5::timestamptz,collection_lease=NULL,collection_lease_until=NULL WHERE id=$1 AND collection_lease=$2 RETURNING id,checked_at,status) INSERT INTO source_observations(source_id,observed_at,status) SELECT id,checked_at,status FROM completed ON CONFLICT DO NOTHING",[row.id,row.collection_lease,result.items?.length??null,result.hash,nextSourcePoll(source.id,minutes,Math.max(Date.now()+1,new Date(row.next_poll_at).getTime()+minutes*60_000)),result.etag,result.lastModified,result.bytes,result.notModified]);
    ok++;
   }catch(e){
    const message=e instanceof Error?e.message:'Source unavailable';
    const delay=retryMinutes(minutes,row.failures+1,e instanceof SourceFetchError?e.status:undefined,e instanceof SourceFetchError?e.retryAfterSeconds:0);
    await pool().query("WITH completed AS (UPDATE sources SET status='unavailable',checked_at=now(),error=$3,failures=failures+1,next_poll_at=now()+$4*interval '1 minute',collection_lease=NULL,collection_lease_until=NULL WHERE id=$1 AND collection_lease=$2 RETURNING id,checked_at,status) INSERT INTO source_observations(source_id,observed_at,status) SELECT id,checked_at,status FROM completed ON CONFLICT DO NOTHING",[row.id,row.collection_lease,message.slice(0,200),delay]);
    failed++;
   }
   if(Date.now()-started>=45000||claimed>=12)return;
   claimed++;
   row=await claimSource(ids);
  }
 }));
 const work=changedIds.length?await recentPublicWork(changedIds):[];
 if(changedIds.length)await withTranslations(work);
 const stats={ok,failed,unchanged,seconds:Math.round((Date.now()-started)/1000)};
 // Recorded alongside existing source-check totals. Seen IDs can include repeats
 // across runs and IDs that an upsert intentionally left unchanged.
 const stages={version:1,distinctSeenItemIds:new Set(changedIds).size,publicRankingCandidates:work.length};
 await pool().query("INSERT INTO worker_state(id,data) VALUES('collection',$1) ON CONFLICT(id) DO UPDATE SET updated_at=now(),data=EXCLUDED.data",[JSON.stringify({...stats,stages})]);
 return stats;
}
