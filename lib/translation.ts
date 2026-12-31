import {translationNumbersSupported} from './translation-integrity';
import {isTranslationApproved} from './translation-review';
import {sourceLanguage} from './catalog';
import {cleanFailureText} from './feed-safeguards';
import {prostStoryId,correctProstDisplay} from './briefing-search-review';
import {editorialBase,queueScoreSql} from './editorial-priority';
import {rankingColumns} from './ranking-projection';
import {recordClaim,recordOutcome} from "./job-ledger";
import {publicJob} from "./job-contract";
import { createHash } from "node:crypto";
import { isSourcePassage } from "./grounding";
import { z } from "zod";
import { pool,tx } from "./db";
import { HttpError, type Item } from "./model";
export function sourceIsEnglish(item: Pick<Item, "source_id" | "owner_id">) {
  return !item.owner_id && sourceLanguage(item.source_id) === "en";
}
export const translationKey = (item: Item) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        "en-v1",
        item.id,
        item.title,
        item.summary || item.excerpt,
      ]),
    )
    .digest("hex");
export {translationNumbersSupported} from './translation-integrity';
export const translationResultSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  lease: z.uuid(),
  language: z.string().regex(/^[a-z]{2,3}$/),
  title: z.string().min(1).max(600).optional(),
  summary: z.string().max(1800).optional(),
  model: z.string().min(1).max(100),
  error: z.boolean().optional(),
  deferred: z.boolean().optional(),
});
export function translatedResult(
  b: z.infer<typeof translationResultSchema>,
  original?: { title: string; summary: string },
) {
  if (b.language === "en") return { language: "en", model: b.model };
  if (!b.title || b.summary === undefined)
    throw new HttpError(400, "Translated title and summary are required");
  if (
    original &&
    b.title.trim() === original.title.trim() &&
    b.summary.trim() === original.summary.trim()
  )
    throw new HttpError(400, "Source text was not translated");
  return {
    language: b.language,
    title: b.title,
    summary: b.summary,
    model: b.model,
  };
}
// The existing verifier only reads the source payload for a completed result
// which can still pass review. The public feed can omit it for the other rows.
const readerPayload=`CASE WHEN t.status COLLATE "C"='done' AND t.result IS NOT NULL THEN
  CASE WHEN q.category COLLATE "C"='translation_approved' AND q.note COLLATE "C"<>''
    THEN t.payload
    WHEN q.category COLLATE "C" IS DISTINCT FROM 'translation_rejected' AND (t.result->>'language') COLLATE "C"='en'
    THEN t.payload END END`;

export function translationStatus(keys:string[],db?:Pick<import('pg').Pool,'query'>){
  return queryTranslationStatus(keys,db,'t.payload');
}

export function readerTranslationStatus(items:Item[],db?:Pick<import('pg').Pool,'query'>){
  return queryTranslationStatus(items.map(translationKey),db,readerPayload);
}

async function queryTranslationStatus(keys:string[],db:Pick<import('pg').Pool,'query'>|undefined,payloadSql:string) {
  if (!keys.length) return [];
  return (
    await (db??pool()).query(
      `SELECT t.key,t.status,${payloadSql} AS payload,t.result,q.category AS review_category,q.note AS review_note
       FROM translations t LEFT JOIN quality_reviews q ON q.task='translation' AND q.artifact_id=t.key
       WHERE t.key=ANY($1::text[])`,
      [keys],
    )
  ).rows.map(row => row.status==='done' && row.result && !isTranslationApproved(row)
    ? {key:row.key,status:'review',result:null}
    : {key:row.key,status:row.status,result:row.result?.language==='en'
      ? {language:'en',model:row.result.model}
      : row.result});
}
const cleanTranslationItems=(items:Item[])=>items.map(i=>({
 ...cleanFailureText(correctProstDisplay(i)),translation:undefined,translation_reviewed:false,
}));
export async function withTranslations(items: Item[]): Promise<Item[]> {
  const clean=cleanTranslationItems(items);
  try {
    return await attachTranslations(clean,undefined,true);
  } catch {
    console.warn("Translation cache unavailable; serving original source text");
    return clean;
  }
}

// Used on the same read-only connection as the candidate publication source.
// An unknown projection or origin must not trigger instruction or queue work.
export async function readPublicTranslations(items:Item[],db:Pick<import('pg').Pool,'query'>){
 return attachTranslations(cleanTranslationItems(items.filter(item=>!item.owner_id&&!item.source_id.startsWith('private:'))),db,false);
}
export async function selectPublicTranslationInputs(items:Item[],db?:Pick<import('pg').Pool,'query'>){
  // The public editorial worker only receives public-source text, never private curation or account data.
  const candidates = items.filter((i) => !i.owner_id && i.id !== prostStoryId && !sourceIsEnglish(i));
  if (!candidates.length) return {candidates,publicItems:[],byId:new Map<string,Item>()};
  const originals = (
    await (db??pool()).query(
      `SELECT ${rankingColumns} FROM items WHERE id=ANY($1::text[]) AND owner_id IS NULL`,
      [candidates.map((i) => i.id)],
    )
  ).rows;
  const byId = new Map<string,Item>(originals.map(o => [o.id,o]));
  const publicItems = candidates.filter((i) => {
    const original = byId.get(i.id),
      text = i.summary || i.excerpt;
    return (
      original &&
      i.title === original.title &&
      (text === (original.summary || original.excerpt) ||
        text === original.excerpt ||
        isSourcePassage(text, original.excerpt || original.title))
    );
  });
  return {candidates,publicItems,byId};
}
async function attachTranslations(items: Item[],db:Pick<import('pg').Pool,'query'>|undefined,enqueue:boolean): Promise<Item[]> {
  const {candidates,publicItems,byId}=await selectPublicTranslationInputs(items,db);
  if(!candidates.length)return items.map(knownEnglish);
  if (!publicItems.length) return items;
  const keys = publicItems.map(translationKey);
  const rows = await translationStatus(keys,db);
  const found = new Map(rows.map((r) => [r.key, r]));
  if(enqueue)await enqueuePublicTranslations(pool(),publicItems.map(i=>({
    key:translationKey(i),priority:editorialBase(byId.get(i.id)!),item_published_at:byId.get(i.id)!.published_at,
    payload:{title:i.title,summary:i.summary||i.excerpt},
  })));
  const origins=db?await readTranslationOrigins(db,publicItems.map(item=>({id:item.id,key:translationKey(item)}))):null;
  return items.map((i) => {
    if (!publicItems.includes(i)) return knownEnglish(i);
    const key = translationKey(i),
      row = origins&&!origins.has(i.id+":"+key)?undefined:found.get(key);
    const supported = !row?.result || translationNumbersSupported({title:i.title,summary:i.summary||i.excerpt},row.result);
    return {
      ...i,
      translation_key: key,
      translation_reviewed: supported && row?.status === 'done' && !!row.result,
      translation_status: supported ? row?.status || "pending" : "failed",
      translation: supported && row?.status === "done" ? row.result : undefined,
    };
  });
}
export async function readTranslationOrigins(db:Pick<import('pg').Pool,'query'>,items:readonly {id:string;key:string}[]){
 if(!items.length)return new Set<string>();
 const origins=await db.query<{item_id:string;translation_key:string}>(`SELECT o.item_id,o.translation_key FROM news_briefing_translation_origins o
  JOIN unnest($1::text[],$2::text[]) AS wanted(item_id,translation_key)
  ON o.item_id=wanted.item_id AND o.translation_key=wanted.translation_key`,
  [items.map(item=>item.id),items.map(item=>item.key)]);
 return new Set(origins.rows.map(row=>row.item_id+":"+row.translation_key));
}

function knownEnglish(i: Item): Item {
  if (!sourceIsEnglish(i)) return i;
  return {...i, translation_key:translationKey(i), translation_status:'done',
    translation:{language:'en',model:'source language'}};
}
export function enqueuePublicTranslations(db:Pick<import('pg').Pool,'query'>,jobs:readonly {
 key:string;payload:{title:string;summary:string};priority:number;item_published_at:string|Date;
}[],newOnly=false){
 return db.query<{key:string}>(`INSERT INTO translations(key,payload,priority,item_published_at) SELECT key,payload,priority,item_published_at
  FROM jsonb_to_recordset($1::jsonb) AS x(key text,payload jsonb,priority numeric,item_published_at timestamptz)
  ON CONFLICT(key) ${newOnly?'DO NOTHING RETURNING key':`DO UPDATE SET priority=EXCLUDED.priority,item_published_at=EXCLUDED.item_published_at
  WHERE (translations.priority,translations.item_published_at) IS DISTINCT FROM (EXCLUDED.priority,EXCLUDED.item_published_at)`}`,
  [JSON.stringify(jobs)]);
}

const terminalExpiry="status='working' AND attempts>=3 AND claimed_at<now()-interval '40 minutes'";
const translationClaimable="(status='pending' OR status='working' AND claimed_at<now()-interval '40 minutes') AND attempts<3 AND available_at<=now()";
const translationTurn=`INSERT INTO worker_state(id,data) VALUES('scheduler-translation','{"claims":1}') ON CONFLICT(id) DO UPDATE SET data=jsonb_build_object('claims',coalesce((worker_state.data->>'claims')::bigint,0)+1),updated_at=now() RETURNING (data->>'claims')::bigint AS n`;
export const translationClaimJournalLimit=128;
export async function claimTranslation(transaction:typeof tx=tx,scope?:{expiredKeys:readonly string[];claimedKey:string|null}) {
 return transaction(async d=>{
  // The dormant path checks the full expiry set before updating it. The
  // production path keeps its original queue/idle-turn behavior.
  if(scope&&scope.expiredKeys.length===0&&scope.claimedKey===null){
   // Administrative idle turns cannot write translations, even if a candidate
   // has arrived since planning. The normal worker continues on its usual CTE.
   const idle=(await d.query<{expired:boolean;claimable:boolean}>(`SELECT
    EXISTS(SELECT 1 FROM translations WHERE ${terminalExpiry} LIMIT 1) AS expired,
    EXISTS(SELECT 1 FROM translations WHERE ${translationClaimable} LIMIT 1) AS claimable`)).rows[0];
   if(idle.expired)throw Error('Translation expiry affected keys changed before commit');
   if(idle.claimable)throw Error('Translation claim changed before commit');
   await d.query(translationTurn);
   return null;
  }
  if(scope){
   const expired=(await d.query<{key:string}>(`SELECT key FROM translations WHERE ${terminalExpiry}
    ORDER BY key LIMIT $1 FOR UPDATE`,[translationClaimJournalLimit+1])).rows.map(row=>row.key);
   if(expired.length>translationClaimJournalLimit||JSON.stringify(expired)!==JSON.stringify(scope.expiredKeys))
    throw Error('Translation expiry affected keys changed before commit');
   if(expired.length)await d.query("UPDATE translations SET status='failed' WHERE key=ANY($1::text[])",[expired]);
  }else await d.query(`UPDATE translations SET status='failed' WHERE ${terminalExpiry}`);
  const r = await d.query(`WITH turn AS (${translationTurn}), candidate AS (
    SELECT key,${queueScoreSql("translation")} AS dispatch_priority FROM translations WHERE ${translationClaimable} ORDER BY CASE WHEN (SELECT n%10=0 FROM turn) THEN created_at END ASC NULLS LAST,(coalesce(item_published_at,created_at)>=now()-interval '24 hours') DESC,dispatch_priority DESC,created_at DESC,key FOR UPDATE SKIP LOCKED LIMIT 1
  ) UPDATE translations t SET status='working',claimed_at=now(),lease=gen_random_uuid(),attempts=attempts+1 FROM candidate c WHERE t.key=c.key RETURNING t.key,t.lease,t.payload,c.dispatch_priority AS priority,t.created_at`);
  const row=r.rows[0];
  if(scope&&(row?.key??null)!==scope.claimedKey)throw Error('Translation claim changed before commit');
  if(!row)return null;
  const job=await recordClaim(d,publicJob('translation',row.key,row.payload,row.lease,row.priority));
  return {...row,queue_wait_ms:Math.max(0,Date.now()-new Date(row.created_at).getTime()),job};
 });}
export type TranslationResultReceipt = {
  ok: true;
  disposition: "translated" | "retry" | "review" | "deferred";
};

export async function saveTranslation(
  b: z.infer<typeof translationResultSchema>,
  transaction:typeof tx=tx,
): Promise<TranslationResultReceipt> {return transaction(async d=>{
  const active = (
    await d.query(
      "SELECT payload FROM translations WHERE key=$1 AND lease=$2 AND status='working' AND claimed_at>now()-interval '40 minutes'",
      [b.key, b.lease],
    )
  ).rows[0];
  if (!active)
    throw new HttpError(409, "Translation lease is no longer active");
  if(b.deferred){
    const r=await d.query("UPDATE translations SET status='pending',attempts=greatest(0,attempts-1),lease=NULL,claimed_at=NULL,available_at=now()+interval '30 seconds' WHERE key=$1 AND lease=$2 AND status='working' AND claimed_at>now()-interval '40 minutes' RETURNING key",[b.key,b.lease]);
    if (!r.rowCount) throw new HttpError(409, "Translation lease is no longer active");
    await recordOutcome(d,b.lease,"deferred");
    return { ok: true, disposition: "deferred" };
  }
  const rejected = !!b.error || (b.language !== 'en' && !translationNumbersSupported(active.payload, b));
  const result = rejected ? null : translatedResult(b, active.payload);
  const r = await d.query(
    `UPDATE translations SET status=CASE WHEN $3::boolean THEN CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END ELSE 'done' END,result=$4,completed_at=now(),available_at=CASE WHEN $3::boolean THEN now()+interval '5 minutes'*attempts ELSE available_at END WHERE key=$1 AND lease=$2 AND status='working' AND claimed_at>now()-interval '40 minutes' RETURNING key,status`,
    [b.key, b.lease, rejected, result ? JSON.stringify(result) : null],
  );
  if (!r.rowCount)
    throw new HttpError(409, "Translation lease is no longer active");
  const disposition = rejected ? (r.rows[0].status === "failed" ? "review" : "retry") : "translated";
  await recordOutcome(d,b.lease,disposition);
  return { ok: true, disposition };
 });}
