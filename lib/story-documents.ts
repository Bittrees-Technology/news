import {briefingLooksPortuguese,looksPortuguese} from './language-guard';
import {briefingApprovedSql,englishSourceIds,firstDraftPolicy,reviewedBriefingItems} from './briefing-semantic-review';
import {failedEvidence,failureSql,isFeedFailure} from './feed-safeguards';
import {prostStoryId} from './briefing-search-review';
import {queueScoreSql} from './editorial-priority';
import {recordClaim,recordOutcome} from "./job-ledger";
import {sourceEvidence} from "./source-evidence";
import {publicJob} from "./job-contract";
import {z} from 'zod';
import {pool,tx} from './db';
import {HttpError} from './model';
import {sourceLicense,sourceName} from './catalog';
// Archived v1 documents stored context and limitations in a single field.
const v1BriefingSchema=z.object({
 overview:z.string().min(40).max(2200),
 points:z.array(z.string().min(10).max(500)).min(1).max(4),
 limitations:z.string().min(10).max(600),
});
export const briefingSchema=v1BriefingSchema.extend({context:z.string().min(10).max(600)}).refine(
 b=>b.context.trim().toLowerCase()!==b.limitations.trim().toLowerCase(),{message:'Context and limitations must be distinct'});
const archivedV1Schema=v1BriefingSchema.strict();
export function completeReaderBriefing(document:{version?:number;briefing?:unknown},cid?:string|null){
 if(document.version===1)return !!cid&&archivedV1Schema.safeParse(document.briefing).success;
 return briefingSchema.safeParse(document.briefing).success;
}
export const storyClaimPhaseSchema=z.enum(['generation','archive','both']);
export type StoryClaimPhase=z.infer<typeof storyClaimPhaseSchema>;
type StorySelector=Pick<import('pg').PoolClient,'query'>;
const storyScheduler='scheduler-briefing-slots';
async function selectStoryClaim(db:StorySelector,slots:{generation?:number;archive?:number},phase:StoryClaimPhase,lock:boolean){
 return (await db.query(`SELECT s.*,${queueScoreSql('briefing')} AS dispatch_priority,i.title,i.url,i.kind,i.source_id,i.published_at,i.authors,i.publication,i.source_context,i.excerpt
   FROM story_documents s JOIN items i ON i.id=s.item_id
   WHERE i.owner_id IS NULL AND s.cid IS NULL
   AND NOT ${failureSql("coalesce(nullif(i.source_context,''),i.excerpt)")}
   AND (s.document IS NULL OR ${briefingApprovedSql('i','s.document','$4')})
   AND (s.document IS NOT NULL OR s.attempts<3 OR s.claimed_at<now()-interval '30 minutes')
   AND ($2='both' OR ($2='generation' AND s.document IS NULL) OR ($2='archive' AND s.document IS NOT NULL))
   AND s.available_at<=now() AND (s.claimed_at IS NULL OR s.claimed_at<now()-interval '30 minutes')
   ORDER BY (s.document IS NOT NULL) DESC,
     CASE WHEN (s.document IS NULL AND $1) OR (s.document IS NOT NULL AND $3) THEN coalesce(s.enqueued_at,i.fetched_at) END ASC NULLS LAST,
     (i.published_at>=now()-interval '24 hours') DESC,dispatch_priority DESC,i.published_at DESC,s.item_id
   ${lock?'FOR UPDATE OF s SKIP LOCKED':''} LIMIT 1`,[slots.generation===9,phase,slots.archive===9,englishSourceIds])).rows[0];
}
export async function previewStoryClaim(db:StorySelector,phase:StoryClaimPhase){
 const row=(await db.query('SELECT data FROM worker_state WHERE id=$1',[storyScheduler])).rows[0];
 return selectStoryClaim(db,row?.data??{},phase,false);
}
export async function claimStory(input:unknown={},transaction:typeof tx=tx,
 selectExact?:(row:Awaited<ReturnType<typeof previewStoryClaim>>)=>void){
 const {phase}=z.object({phase:storyClaimPhaseSchema.default('both')}).parse(input);
 return transaction(async d=>{
 // Serialize the slot decision and advance only after a real claim in this transaction.
 await d.query("INSERT INTO worker_state(id) VALUES($1) ON CONFLICT DO NOTHING",[storyScheduler]);
 const slots=(await d.query('SELECT data FROM worker_state WHERE id=$1 FOR UPDATE',[storyScheduler])).rows[0].data;
 const row=await selectStoryClaim(d,slots,phase,true);
 selectExact?.(row);
 if(!row)return null;
 const lane=row.document?'archive':'generation';
 slots[lane]=((slots[lane]||0)+1)%10;
 await d.query('UPDATE worker_state SET data=$2,updated_at=now() WHERE id=$1',[storyScheduler,JSON.stringify(slots)]);
 const claim=(await d.query('UPDATE story_documents SET claimed_at=now(),lease=gen_random_uuid(),attempts=CASE WHEN claimed_at<now()-interval \'30 minutes\' THEN attempts ELSE least(attempts+1,12) END WHERE item_id=$1 RETURNING lease',[row.item_id])).rows[0];
 const job=await recordClaim(d,publicJob('briefing',row.item_id,[row.title,row.source_context||row.excerpt],claim.lease,row.dispatch_priority),row.document?'archive':'generation');
 return {...row,queue_wait_ms:row.enqueued_at?Math.max(0,Date.now()-new Date(row.enqueued_at).getTime()):null,lease:claim.lease,job};
 });}
export const storyRetrySchema=z.object({id:z.string().regex(/^[a-f0-9]{64}$/),lease:z.uuid(),busy:z.boolean().default(false),error:z.string().max(100)});
export async function retryStory(input:unknown,transaction:typeof tx=tx){return transaction(async d=>{
 const b=storyRetrySchema.parse(input);
 const r=await d.query("UPDATE story_documents SET claimed_at=NULL,lease=NULL,attempts=greatest(0,attempts-CASE WHEN $3 THEN 1 ELSE 0 END),available_at=now()+CASE WHEN $3 THEN interval '30 seconds' ELSE interval '5 minutes'*least(attempts,12) END,error=$4 WHERE item_id=$1 AND lease=$2 AND cid IS NULL AND claimed_at>now()-interval '30 minutes' RETURNING item_id,attempts,document",[b.id,b.lease,b.busy,b.error]);
 if(!r.rowCount)throw new HttpError(409,'Briefing lease is no longer active');await recordOutcome(d,b.lease,b.busy?'deferred':!r.rows[0].document&&r.rows[0].attempts>=3?'review':'retry');return {ok:true};
 });}
export const storyResultSchema=z.object({id:z.string().regex(/^[a-f0-9]{64}$/),lease:z.uuid(),briefing:briefingSchema,release:z.boolean().default(false),model:z.string().max(100)});
export async function saveStory(input:unknown,transaction:typeof tx=tx){return transaction(async d=>{
 const b=storyResultSchema.parse(input);
 const i=(await d.query('SELECT * FROM items WHERE id=$1 AND owner_id IS NULL',[b.id])).rows[0];
 if(!i)throw new HttpError(404,'Public story not found');
 if(briefingLooksPortuguese(b.briefing))throw new HttpError(422,'Briefing must be in English; output held for review.');
 if(isFeedFailure(i.source_context?.trim() || i.excerpt)) throw new HttpError(422,'Source evidence is an error message; briefing held for review');
 const payload={version:2,publicationPolicy:firstDraftPolicy,evidence:sourceEvidence(i),id:i.id,title:i.title,kind:i.kind,source:{url:i.url,license:sourceLicense(i.source_id),authors:i.authors,attribution:i.attribution||undefined,publication:i.publication||sourceName(i.source_id),publishedAt:i.published_at},briefing:b.briefing,model:b.model,generatedAt:new Date().toISOString(),url:`https://news.bittrees.org/story/${i.id}`,notice:'Bittrees briefing generated from publisher-provided feed evidence. Not the original full article; consult the linked source.'};
 const r=await d.query('UPDATE story_documents SET document=coalesce(document,$2),generated_at=coalesce(generated_at,now()),error=NULL,claimed_at=CASE WHEN $4 THEN NULL ELSE claimed_at END,lease=CASE WHEN $4 THEN NULL ELSE lease END,attempts=CASE WHEN $4 THEN 0 ELSE attempts END,available_at=CASE WHEN $4 THEN now() ELSE available_at END WHERE item_id=$1 AND cid IS NULL AND lease=$3 AND claimed_at>now()-interval \'30 minutes\' RETURNING item_id,document',[b.id,JSON.stringify(payload),b.lease,b.release]);if(!r.rowCount)throw new HttpError(409,'Briefing lease is no longer active');await recordOutcome(d,b.lease,'generated');return r.rows[0].document;
 });}
export const storyPinSchema=z.object({id:z.string().regex(/^[a-f0-9]{64}$/),lease:z.uuid(),cid:z.string().regex(/^b[a-z2-7]{30,120}$/)});
export async function saveStoryCid(input:unknown,transaction:typeof tx=tx){return transaction(async d=>{const b=storyPinSchema.parse(input);const r=await d.query(`UPDATE story_documents s SET cid=$2,pinned_at=now(),error=NULL FROM items i WHERE s.item_id=$1 AND i.id=s.item_id AND i.owner_id IS NULL AND s.document IS NOT NULL AND ${briefingApprovedSql('i','s.document','$4')} AND (s.cid IS NULL OR s.cid=$2) AND s.lease=$3 AND s.claimed_at>now()-interval '30 minutes' RETURNING s.item_id`,[b.id,b.cid,b.lease,englishSourceIds]);if(!r.rowCount)throw new HttpError(404,'Public briefing not found');await d.query('INSERT INTO briefing_versions(short_id,cid,item_id,document) SELECT right(cid,20),cid,item_id,document FROM story_documents WHERE item_id=$1 ON CONFLICT(cid) DO NOTHING',[b.id]);await recordOutcome(d,b.lease,'archived');return {ok:true};});}

export async function withBriefings<T extends {id:string;owner_id?:string|null}>(items:T[]){
 const rows=(await pool().query("SELECT s.item_id,s.document,i.title,i.kind,i.source_id,i.source_context,i.excerpt,i.fetched_at FROM story_documents s JOIN items i ON i.id=s.item_id WHERE s.item_id=ANY($1::text[]) AND i.owner_id IS NULL AND s.document IS NOT NULL",[items.map(i=>i.id)])).rows;
 const reviewed=await reviewedBriefingItems(rows.map(r=>({...r,id:r.item_id})),undefined,false);
 const summaries=new Map(reviewed.filter(r=>r.briefing_semantic_approved&&!failedEvidence(r)&&!looksPortuguese(r.document.briefing.overview)).map(r=>[r.item_id,r.document.briefing.overview]));
 return items.map(i=>({...i,...(!i.owner_id&&i.id!==prostStoryId&&summaries.has(i.id)?{briefing_preview:summaries.get(i.id).slice(0,600)}:{})}));
}
