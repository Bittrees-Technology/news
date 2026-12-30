import {completedBriefings} from './completed-briefings';
import {englishReaderItem} from './english-reader';
import {cleanFailureText} from './feed-safeguards';
import {prostStoryId,correctProstDisplay} from './briefing-search-review';
import {reviewedCoverage} from './coverage-store';
import {articleTags} from './tags';
import {allSources} from './catalog';
import {publisherFamily} from './diversity-shadow';
import {pool} from './db';
import type {Item} from './model';
import {sourceIsEnglish,translationNumbersSupported,translationKey,readerTranslationStatus} from './translation';
export type FeedCategory='all'|'news'|'podcasts'|'data';
export type FeedPage={next:string|null;snapshot:string;leadIds:string[];balanced?:boolean};
export async function feedDisplay(items:Item[]){
 return (await feedDisplays([items]))[0];
}

// Homepage leads and its opening feed can contain the same item. Share the
// authority reads without replacing either lane's original title or revision.
export async function feedDisplays(lanes:Item[][]){
 const items=await completedBriefings(lanes.flatMap((rows,lane)=>rows.map(item=>({...item,lane}))));
 const found=new Map((await readerTranslationStatus(items)).map(row=>[row.key,row]));
 const displays=lanes.map(()=>[] as Item[]);
 // Explicit projection: no source body, model payload or account data in the feed.
 for(const raw of await reviewedCoverage(items,'web')){
  const i=cleanFailureText(correctProstDisplay(raw));
  const key=translationKey(i),row=found.get(key);
  const tags = articleTags(i);
  const display=englishReaderItem({requires_full_translation:i.requires_full_translation,...(i.coverage?{coverage:i.coverage}:{}),id:i.id,source_id:i.source_id,authors:i.authors,topic:tags[0],tags,kind:i.kind,title:i.title,url:i.url,excerpt:i.excerpt,summary:i.summary,summary_kind:i.summary_kind,briefing_preview:i.briefing_preview,published_at:i.published_at,observation_period:i.observation_period,translation_key:key,translation_reviewed:row?.status==='done'&&!!row.result,translation_status:row?.status||'pending',translation:row?.status==='done' && row.result && i.id!==prostStoryId && !sourceIsEnglish(i) && translationNumbersSupported({title:i.title,summary:i.summary||i.excerpt},row.result)?row.result:undefined} as Item);
  if(display.publication_ready)displays[raw.lane].push(display);
 }
 return displays;
}
export async function publicFeedWindow(snapshot:string,before:string|null=null,category:FeedCategory='all',balanced=false){
 const families=Object.fromEntries(allSources.map(s=>[s.id,publisherFamily({source_id:s.id})]));
 // Apply publisher selection to the frozen window BEFORE the cursor, so a new
 // page cannot reset a publisher's allowance. This changes presentation, not scores.
 return (await pool().query<Item>(`WITH candidates AS (
 SELECT id,published_at,kind,row_number() OVER(PARTITION BY coalesce($5::jsonb->>source_id,source_id),date_trunc('hour',published_at AT TIME ZONE 'UTC'),kind ORDER BY published_at DESC,id DESC) AS publisher_position
 FROM items WHERE owner_id IS NULL AND published_at<=$1 AND fetched_at<=$1
 AND ($3='all' OR ($3='news' AND kind='article') OR ($3='podcasts' AND kind='podcast') OR ($3='data' AND kind NOT IN ('article','podcast')))
 ), selected AS (
 SELECT id,published_at FROM candidates WHERE (NOT $4::boolean OR kind<>'article' OR publisher_position<=2)
 AND ($2::text IS NULL OR (published_at,id)<(SELECT published_at,id FROM items WHERE id=$2 AND owner_id IS NULL))
 ORDER BY published_at DESC,id DESC LIMIT 121
 ) SELECT i.id,i.source_id,i.authors,i.topic,i.tags,i.kind,i.title,i.url,i.excerpt,i.summary,i.summary_kind,i.published_at,i.observation_period
 FROM selected x JOIN items i ON i.id=x.id ORDER BY x.published_at DESC,x.id DESC`,[snapshot,before,category,balanced,JSON.stringify(families)])).rows;
}
export function publicFeedPage(rows:Item[],ready:Item[],snapshot:string){
 const scanned=rows.slice(0,120);
 const items=ready.slice(0,30);
 const cursor=ready.length>=30?items.at(-1)?.id:scanned.at(-1)?.id;
 const hasMore=ready.length>30 || rows.length>120 || (ready.length===30 && scanned.at(-1)?.id!==cursor);
 return {items,next:hasMore?cursor||null:null,snapshot};
}

export async function publicFeedBatch(snapshot:string,before:string|null=null,category:FeedCategory='all',balanced=false){
 const rows=await publicFeedWindow(snapshot,before,category,balanced);
 return publicFeedPage(rows,await feedDisplay(rows.slice(0,120)),snapshot);
}
