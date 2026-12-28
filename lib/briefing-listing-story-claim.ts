import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {briefingApprovedSql,englishSourceIds} from './briefing-semantic-review';
import {publicJob,publicJobSchema} from './job-contract';
import {failureSql} from './feed-safeguards';
import {previewStoryClaim,claimStory,storyClaimPhaseSchema,type StoryClaimPhase} from './story-documents';
import {canonical} from './news-publication-authority.mjs';

export const storyClaimDeliverySchema=`
 CREATE TABLE news_briefing_story_claim_streams(
  worker_id uuid PRIMARY KEY,
  last_sequence integer NOT NULL CHECK (last_sequence>0)
 );
 CREATE TABLE news_briefing_story_claim_receipts(
  worker_id uuid NOT NULL REFERENCES news_briefing_story_claim_streams(worker_id),
  sequence integer NOT NULL CHECK (sequence>0),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  lease uuid NOT NULL UNIQUE REFERENCES public_job_claims(lease) ON DELETE CASCADE,
  deadline timestamptz NOT NULL,
  queue_wait_ms double precision CHECK (queue_wait_ms>=0),
  PRIMARY KEY(worker_id,sequence)
 );
 CREATE INDEX news_briefing_story_claim_receipt_expiry ON news_briefing_story_claim_receipts(deadline);
`;
const receiptLimit=256;
const streamLimit=16;
const maximumSequence=2_147_483_647;
const sha=z.string().regex(/^[a-f0-9]{64}$/).length(64);
export const storyWorkerGrantSchema=z.strictObject({workerId:z.uuid(),grantId:z.uuid()});
export type StoryWorkerGrant=z.infer<typeof storyWorkerGrantSchema>;
export const plannedStoryClaimSchema=z.strictObject({
 workerId:z.uuid(),grantId:z.uuid(),publisherOperation:z.uuid(),sequence:z.number().int().positive().max(maximumSequence),
 requestPhase:storyClaimPhaseSchema,
 expected:z.strictObject({itemId:sha,lane:z.enum(['generation','archive']),revision:sha}),
});
type PlannedStoryClaim=z.infer<typeof plannedStoryClaimSchema>;
type ClaimRow=Awaited<ReturnType<typeof previewStoryClaim>>;
type Authority={worker:StoryWorkerGrant;publisherOperation:string};
type Receipt={request_digest:string;lease:string;queue_wait_ms:number|null};
const unavailable=()=>Error('Briefing claim or delivery is unavailable');
const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');

function workerInput(row:NonNullable<ClaimRow>){
 return {item_id:row.item_id,source_id:row.source_id,kind:row.kind,title:row.title,
  source_context:row.source_context,excerpt:row.excerpt,document:row.document};
}

function selected(row:ClaimRow):PlannedStoryClaim['expected']|null {
 if(!row||row.source_id.startsWith('private:'))return null;
 const input=workerInput(row);
 const bytes=canonical(input);
 if(Buffer.byteLength(bytes)>64*1024)throw unavailable();
 return {itemId:row.item_id,lane:row.document?'archive':'generation',revision:digest(input)};
}
const laneMatches=(plan:PlannedStoryClaim)=>plan.requestPhase==='both'||plan.requestPhase===plan.expected.lane;

async function stream(db:PoolClient,workerId:string){
 return (await db.query<{last_sequence:number}>(
  'SELECT last_sequence FROM news_briefing_story_claim_streams WHERE worker_id=$1',[workerId])).rows[0]?.last_sequence??0;
}
async function receipt(db:PoolClient,plan:PlannedStoryClaim){
 return (await db.query<Receipt>(`SELECT request_digest,lease,queue_wait_ms FROM news_briefing_story_claim_receipts
  WHERE worker_id=$1 AND sequence=$2 AND deadline>clock_timestamp()`,[plan.workerId,plan.sequence])).rows[0];
}
function matchesAuthority(plan:PlannedStoryClaim,authority:Authority){
 return plan.workerId===authority.worker.workerId&&plan.grantId===authority.worker.grantId&&
  plan.publisherOperation===authority.publisherOperation&&laneMatches(plan);
}

export async function previewListingStoryClaim(db:PoolClient,phase:StoryClaimPhase,authority:Authority){
 const next=(await stream(db,authority.worker.workerId))+1;
 const expected=selected(await previewStoryClaim(db,phase));
 if(!expected)return null;
 return plannedStoryClaimSchema.parse({...authority.worker,publisherOperation:authority.publisherOperation,
  sequence:next,requestPhase:phase,expected});
}

// Only the serialized publisher journal calls this with live worker and
// current publication authority. A replay never executes the selector again.
export async function commitListingStoryClaim(db:PoolClient,plan:PlannedStoryClaim,authority:Authority,confirm:()=>Promise<void>){
 if(!matchesAuthority(plan,authority))throw unavailable();
 const last=await stream(db,plan.workerId);
 const requestDigest=digest(plan);
 if(plan.sequence<=last){
  if((await receipt(db,plan))?.request_digest!==requestDigest)throw unavailable();
  return;
 }
 if(plan.sequence!==last+1)throw unavailable();
 const active=(await db.query(`SELECT 1 FROM news_briefing_story_claim_receipts r
  JOIN story_documents s ON s.lease=r.lease WHERE r.worker_id=$1 AND r.deadline>clock_timestamp()
  AND s.cid IS NULL AND s.claimed_at>clock_timestamp()-interval '30 minutes' LIMIT 1`,[plan.workerId])).rowCount;
 if(active)throw unavailable();

 await db.query(`DELETE FROM news_briefing_story_claim_receipts WHERE (worker_id,sequence) IN
  (SELECT worker_id,sequence FROM news_briefing_story_claim_receipts
   WHERE deadline<=clock_timestamp() ORDER BY deadline LIMIT 16)`);
 const caps=(await db.query<{receipts:number;streams:number}>(`SELECT
  (SELECT count(*)::int FROM news_briefing_story_claim_receipts) AS receipts,
  (SELECT count(*)::int FROM news_briefing_story_claim_streams) AS streams`)).rows[0];
 if(caps.receipts>=receiptLimit||(!last&&caps.streams>=streamLimit))throw Error('Briefing claim receipt capacity exhausted');
 const claim=await claimStory({phase:plan.requestPhase},fn=>fn(db),row=>{
  if(canonical(selected(row))!==canonical(plan.expected))throw Error('Briefing claim selection changed before commit');
 });
 if(!claim)throw unavailable();
 const job=publicJobSchema.parse(claim.job);
 await confirm();
 await db.query(`INSERT INTO news_briefing_story_claim_streams(worker_id,last_sequence) VALUES($1,$2)
  ON CONFLICT(worker_id) DO UPDATE SET last_sequence=EXCLUDED.last_sequence`,[plan.workerId,plan.sequence]);
 await db.query(`INSERT INTO news_briefing_story_claim_receipts(worker_id,sequence,request_digest,lease,deadline,queue_wait_ms)
  VALUES($1,$2,$3,$4,$5,$6)`,[plan.workerId,plan.sequence,requestDigest,job.lease,job.deadline,claim.queue_wait_ms]);
}

// Delivery is a separate after-commit read. Never send stored worker source
// text: rehydrate the active row and recheck the complete planned projection.
export async function readListingStoryClaim(db:PoolClient,plan:PlannedStoryClaim,authority:Authority,confirm:()=>Promise<void>){
 if(!matchesAuthority(plan,authority))throw unavailable();
 const record=await receipt(db,plan);
 if(!record||record.request_digest!==digest(plan))throw unavailable();
 const row=(await db.query(`SELECT s.item_id,s.document,i.source_id,i.kind,i.title,i.source_context,i.excerpt,c.envelope
  FROM story_documents s JOIN items i ON i.id=s.item_id JOIN public_job_claims c ON c.lease=s.lease
  WHERE s.item_id=$1 AND s.lease=$2 AND i.owner_id IS NULL AND i.source_id NOT LIKE 'private:%'
  AND c.task='briefing' AND c.artifact_id=s.item_id AND c.phase=$3 AND c.deadline>clock_timestamp()
  AND s.cid IS NULL AND s.claimed_at>clock_timestamp()-interval '30 minutes'
  AND NOT ${failureSql("coalesce(nullif(i.source_context,''),i.excerpt)")}
  AND ((s.document IS NULL AND $3='generation') OR (s.document IS NOT NULL AND $3='archive' AND ${briefingApprovedSql('i','s.document','$4')}))
  AND NOT EXISTS (SELECT 1 FROM public_job_events e WHERE e.lease=c.lease AND e.event<>'deadline_unreported')
  FOR UPDATE OF s,i`,[plan.expected.itemId,record.lease,plan.expected.lane,englishSourceIds])).rows[0];
 if(!row||canonical(selected(row))!==canonical(plan.expected))throw unavailable();
 const job=publicJobSchema.parse(row.envelope);
 const expected=publicJob('briefing',row.item_id,[row.title,row.source_context||row.excerpt],record.lease);
 if(job.task!=='briefing'||job.artifactId!==row.item_id||job.contentRevision!==expected.contentRevision||job.lease!==record.lease)throw unavailable();
 await confirm();
 const current=await receipt(db,plan);
 if(current?.request_digest!==record.request_digest||current.lease!==record.lease)throw unavailable();
 return {...workerInput(row),lease:record.lease,job,queue_wait_ms:record.queue_wait_ms};
}
