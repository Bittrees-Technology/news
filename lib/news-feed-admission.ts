import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {exactBriefingClock} from './briefing-listing-clock';
import {canonical,publicationRoute,type createFeedSourcePublicationScope} from './news-publication-authority.mjs';

const key=z.string().regex(/^[a-f0-9]{64}$/);
const cid=z.string().regex(/^bafybei[a-z2-7]{52}$/);
const uuid=z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const positive=z.number().int().positive();
const maximumAgeMs=3_600_000;
const maximumClockLeadMs=2_000;
const maximumTuples=48;
const fingerprint=(value:string)=>createHash('sha256').update(value,'utf8').digest('hex');
const unavailable=()=>Error('Feed admission commitment is unavailable');
const conflict=()=>Error('Conflicting Feed admission identity');

const offerSchema=z.object({
 version:z.literal(1),url:z.string().max(512),incarnation:uuid,
 generation:positive,epoch:positive,policyDigest:key,releaseId:uuid,
 manifestCid:cid,manifestDigest:key,variant:z.enum(['wire','rss']),
 cid,digest:key,bytes:positive.max(60_000),servedAt:positive,operationId:key,
}).strict();
const tuplesSchema=z.array(z.object({id:key,draft:z.string().refine(exactBriefingClock),
 approval:z.string().refine(exactBriefingClock)}).strict()).max(maximumTuples);

type FeedAdmission=z.infer<typeof offerSchema>;
type FeedSourceScope=ReturnType<typeof createFeedSourcePublicationScope>;
const readRoute=publicationRoute as (url:string,scope?:FeedSourceScope)=>ReturnType<typeof publicationRoute>;
type Transaction=<T>(fn:(db:PoolClient)=>Promise<T>)=>Promise<T>;
type History={
 identity:string;source_cut:string;tuple_digest:string;tuples:unknown;
 admitted_from_ms:string;certified_through_ms:string;valid_through_ms:string;withdrawn_at_ms:string|null;
};
type Stored={envelope:string;history_key:string;source_cut:string};

// Match the Feed sender's field order. The original decision time is part of the ID.
function identity({version,url,incarnation,generation,epoch,policyDigest,releaseId,
 manifestCid,manifestDigest,variant,cid,digest,bytes,servedAt}:FeedAdmission){
 const artifact={version,url,incarnation,generation,epoch,policyDigest,releaseId,
  manifestCid,manifestDigest,variant,cid,digest,bytes};
 return {envelope:JSON.stringify({...artifact,servedAt}),artifact:JSON.stringify(artifact)};
}
const admission=(receipt:FeedAdmission)=>({status:'committed-admission' as const,receipt});
const millis=(value:string)=>positive.parse(Number(value));

// Disposable fixture only. In deployment, only the approved publication
// authority would populate history with the exact projection and an immutable
// certified prefix. Intake uses an ordinary SELECT and has no history write capability.
export const feedAdmissionFixtureSchema=`
 CREATE TABLE news_feed_admission_history(
  history_key text PRIMARY KEY,identity text NOT NULL,source_cut text NOT NULL,
  tuple_digest text NOT NULL,tuples jsonb NOT NULL,
  admitted_from_ms bigint NOT NULL,certified_through_ms bigint NOT NULL,
  valid_through_ms bigint NOT NULL,withdrawn_at_ms bigint
 );
 CREATE TABLE news_feed_admissions(
  operation_id text PRIMARY KEY,envelope text NOT NULL,
  history_key text NOT NULL REFERENCES news_feed_admission_history(history_key),source_cut text NOT NULL
 );
 CREATE TABLE news_feed_earliest_admission(
  item_id text NOT NULL,draft_at timestamptz NOT NULL,approved_at timestamptz NOT NULL,
  admitted_at_ms bigint NOT NULL,operation_id text NOT NULL REFERENCES news_feed_admissions(operation_id),
  PRIMARY KEY(item_id,draft_at,approved_at),CHECK(draft_at<=approved_at)
 );`;

export function createFeedAdmissionIntake({transaction,authorize,feedSourceScope,clock=Date.now}:{
 transaction:Transaction;authorize:(signal:AbortSignal)=>Promise<void>;
 feedSourceScope?:FeedSourceScope;clock?:()=>number;
}){
 async function committed(db:PoolClient,operationId:string){
  return (await db.query<Stored>(
   'SELECT envelope,history_key,source_cut FROM news_feed_admissions WHERE operation_id=$1',[operationId])).rows[0];
 }
 function readReceipt(operationId:string,row:Stored){
  const prior=offerSchema.parse({...JSON.parse(row.envelope),operationId});
  const proof=identity(prior);
  if(proof.envelope!==row.envelope||fingerprint(row.envelope)!==operationId||
     fingerprint(proof.artifact)!==row.history_key||!key.safeParse(row.source_cut).success)throw unavailable();
  return admission(prior);
 }
 async function authenticate(signal:AbortSignal){
  signal.throwIfAborted();
  await authorize(signal);
  signal.throwIfAborted();
 }
 return {
  async readCommitted(operationId:string,signal:AbortSignal){
   await authenticate(signal);
   key.parse(operationId);
   const answer=await transaction(async db=>{
    await db.query("SET LOCAL statement_timeout='2s'");
    const row=await committed(db,operationId);
    return row?readReceipt(operationId,row):null;
   });
   await authenticate(signal);
   return answer;
  },
  async submit(input:unknown,signal:AbortSignal){
   await authenticate(signal);
   const offer=offerSchema.parse(input);
   const {envelope,artifact}=identity(offer),{operationId,servedAt}=offer;
   if(Buffer.byteLength(envelope)>1536||fingerprint(envelope)!==operationId)throw conflict();
   const historyKey=fingerprint(artifact);
   const answer=await transaction(async db=>{
    await db.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='2s'");
    const prior=await committed(db,operationId);
    if(prior){
     if(prior.envelope!==envelope)throw conflict();
     return readReceipt(operationId,prior);
    }
    const now=positive.parse(clock());
    if(servedAt>now+maximumClockLeadMs||servedAt<=now-maximumAgeMs||
       readRoute(offer.url,feedSourceScope).variant!==offer.variant)throw unavailable();

    const row=(await db.query<History>(`SELECT identity,source_cut,tuple_digest,tuples,
      admitted_from_ms,certified_through_ms,valid_through_ms,withdrawn_at_ms
      FROM news_feed_admission_history WHERE history_key=$1`,[historyKey])).rows[0];
    if(!row||row.identity!==artifact||!key.safeParse(row.source_cut).success||
       servedAt<millis(row.admitted_from_ms)||servedAt>millis(row.certified_through_ms)||
       millis(row.certified_through_ms)>now||
       servedAt>=millis(row.valid_through_ms)||
       row.withdrawn_at_ms!==null&&servedAt>=millis(row.withdrawn_at_ms))throw unavailable();

    const tuples=tuplesSchema.parse(row.tuples);
    if(fingerprint(canonical(tuples))!==row.tuple_digest||
       new Set(tuples.map(tuple=>tuple.id)).size!==tuples.length)throw unavailable();
    const servedThrough=new Date(servedAt).toISOString().replace(/Z$/,'000Z');
    if(tuples.some(tuple=>tuple.draft>tuple.approval||tuple.approval>servedThrough))throw unavailable();

    await authenticate(signal);
    const inserted=await db.query(`INSERT INTO news_feed_admissions(operation_id,envelope,history_key,source_cut)
      VALUES($1,$2,$3,$4) ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id`,
     [operationId,envelope,historyKey,row.source_cut]);
    if(!inserted.rowCount){
     const raced=await committed(db,operationId);
     if(!raced||raced.envelope!==envelope)throw conflict();
     return readReceipt(operationId,raced);
    }
    // This is the earliest admitted decision, not a provider or client delivery.
    await db.query(`INSERT INTO news_feed_earliest_admission(item_id,draft_at,approved_at,admitted_at_ms,operation_id)
      SELECT r.id,r.draft,r.approval,$2,$3 FROM jsonb_to_recordset($1::jsonb)
        AS r(id text,draft timestamptz,approval timestamptz)
      ORDER BY r.id,r.draft,r.approval
      ON CONFLICT(item_id,draft_at,approved_at) DO UPDATE SET
        admitted_at_ms=EXCLUDED.admitted_at_ms,operation_id=EXCLUDED.operation_id
      WHERE (EXCLUDED.admitted_at_ms,EXCLUDED.operation_id)<
        (news_feed_earliest_admission.admitted_at_ms,news_feed_earliest_admission.operation_id)`,
     [JSON.stringify(tuples),servedAt,operationId]);
    signal.throwIfAborted();
    return admission(offer);
   });
   await authenticate(signal);
   return answer;
  },
 };
}
