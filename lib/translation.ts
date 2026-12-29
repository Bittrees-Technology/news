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
type TranslationStatusRow = Parameters<typeof isTranslationApproved>[0] & {status:string};

const checkedStatus = (row:TranslationStatusRow) =>
  row.status==='done' && row.result && !isTranslationApproved(row)
    ? {key:row.key,status:'review',result:null}
    : {key:row.key,status:row.status,result:row.result?.language==='en'
      ? {language:'en',model:row.result.model}
      : row.result};

export async function translationStatus(keys: string[],db?:Pick<import('pg').Pool,'query'>) {
  if (!keys.length) return [];
  return (
    await (db??pool()).query(
      `SELECT t.key,t.status,t.payload,t.result,q.category AS review_category,q.note AS review_note
       FROM translations t LEFT JOIN quality_reviews q ON q.task='translation' AND q.artifact_id=t.key
       WHERE t.key=ANY($1::text[])`,
      [keys],
    )
  ).rows.map(checkedStatus);
}

// The public reader already has each candidate's source text. Reuse it only
// when the stored payload is exactly the two strings covered by its key.
// Stale or extended payloads still reach the existing fingerprint verifier.
export async function readerTranslationStatus(items:Item[],db?:Pick<import('pg').Pool,'query'>){
  const wanted=new Map(items.map(item=>[translationKey(item),item]));
  if(!wanted.size)return [];
  const {rows}=await (db??pool()).query<TranslationStatusRow & {reuse_payload:boolean}>(`
    WITH input AS (
      SELECT t.key,t.status,t.payload,t.result,q.category AS review_category,q.note AS review_note,w.item_id,
        t.status COLLATE "C"='done' AND t.result IS NOT NULL AND
          CASE WHEN (t.result->>'language') COLLATE "C"='en'
            THEN q.category COLLATE "C" IS DISTINCT FROM 'translation_rejected'
            ELSE q.category COLLATE "C"='translation_approved' AND coalesce(q.note,'') COLLATE "C"<>'' END AS needs_payload
      FROM jsonb_to_recordset($1::jsonb) AS w(key text,item_id text)
      JOIN translations t ON t.key=w.key
      LEFT JOIN quality_reviews q ON q.task='translation' AND q.artifact_id=t.key
    ), checked AS MATERIALIZED (
      SELECT *,CASE WHEN needs_payload
        AND jsonb_typeof(payload->'title')='string' AND jsonb_typeof(payload->'summary')='string'
        AND payload=jsonb_build_object('title',payload->'title','summary',payload->'summary')
        THEN key=encode(sha256(convert_to(array_to_json(ARRAY['en-v1',item_id,payload->>'title',payload->>'summary'])::text,'UTF8')),'hex')
        ELSE false END AS reuse_payload
      FROM input
    )
    SELECT key,status,result,review_category,review_note,reuse_payload,
      CASE WHEN needs_payload AND NOT reuse_payload THEN payload END AS payload
    FROM checked`,[JSON.stringify([...wanted].map(([key,item])=>({key,item_id:item.id})))]);
  return rows.map(row=>{
    const item=wanted.get(row.key)!;
    return checkedStatus(row.reuse_payload
      ? {...row,payload:{title:item.title,summary:item.summary||item.excerpt}}
      : row);
  });
}

export async function withTranslations(items: Item[]): Promise<Item[]> {
  items = items.map(i => ({...cleanFailureText(correctProstDisplay(i)), translation:undefined, translation_reviewed:false}));
  try {
    return await attachTranslations(items);
  } catch {
    console.warn("Translation cache unavailable; serving original source text");
    return items;
  }
}
async function attachTranslations(items: Item[]): Promise<Item[]> {
  // The public editorial worker only receives public-source text, never private curation or account data.
  const candidates = items.filter((i) => !i.owner_id && i.id !== prostStoryId && !sourceIsEnglish(i));
  if (!candidates.length) return items.map(knownEnglish);
  const originals = (
    await pool().query(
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
  if (!publicItems.length) return items;
  const keys = publicItems.map(translationKey);
  const rows = await translationStatus(keys);
  const found = new Map(rows.map((r) => [r.key, r]));
  if (publicItems.length)
    await pool().query(
      `INSERT INTO translations(key,payload,priority,item_published_at) SELECT key,payload,priority,item_published_at FROM jsonb_to_recordset($1::jsonb) AS x(key text,payload jsonb,priority numeric,item_published_at timestamptz) ON CONFLICT(key) DO UPDATE SET priority=EXCLUDED.priority,item_published_at=EXCLUDED.item_published_at WHERE (translations.priority,translations.item_published_at) IS DISTINCT FROM (EXCLUDED.priority,EXCLUDED.item_published_at)`,
      [
        JSON.stringify(
          publicItems.map((i) => ({
            key: translationKey(i),
            priority: editorialBase(byId.get(i.id)!),
            item_published_at: byId.get(i.id)!.published_at,
            payload: { title: i.title, summary: i.summary || i.excerpt },
          })),
        ),
      ],
    );
  return items.map((i) => {
    if (!publicItems.includes(i)) return knownEnglish(i);
    const key = translationKey(i),
      row = found.get(key);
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
function knownEnglish(i: Item): Item {
  if (!sourceIsEnglish(i)) return i;
  return {...i, translation_key:translationKey(i), translation_status:'done',
    translation:{language:'en',model:'source language'}};
}
export async function claimTranslation() {return tx(async d=>{
  // A separate outbound worker can retry a failed item without blocking an edition.
  await d.query(
    "UPDATE translations SET status='failed' WHERE status='working' AND attempts>=3 AND claimed_at<now()-interval '40 minutes'",
  );
  const r = await d.query(`WITH turn AS (INSERT INTO worker_state(id,data) VALUES('scheduler-translation','{"claims":1}') ON CONFLICT(id) DO UPDATE SET data=jsonb_build_object('claims',coalesce((worker_state.data->>'claims')::bigint,0)+1),updated_at=now() RETURNING (data->>'claims')::bigint AS n), candidate AS (
    SELECT key,${queueScoreSql("translation")} AS dispatch_priority FROM translations WHERE (status='pending' OR status='working' AND claimed_at<now()-interval '40 minutes') AND attempts<3 AND available_at<=now() ORDER BY CASE WHEN (SELECT n%10=0 FROM turn) THEN created_at END ASC NULLS LAST,(coalesce(item_published_at,created_at)>=now()-interval '24 hours') DESC,dispatch_priority DESC,created_at DESC,key FOR UPDATE SKIP LOCKED LIMIT 1
  ) UPDATE translations t SET status='working',claimed_at=now(),lease=gen_random_uuid(),attempts=attempts+1 FROM candidate c WHERE t.key=c.key RETURNING t.key,t.lease,t.payload,c.dispatch_priority AS priority,t.created_at`);
  const row=r.rows[0];if(!row)return null;
  const job=await recordClaim(d,publicJob('translation',row.key,row.payload,row.lease,row.priority));
  return {...row,queue_wait_ms:Math.max(0,Date.now()-new Date(row.created_at).getTime()),job};
 });}
export async function saveTranslation(
  b: z.infer<typeof translationResultSchema>,
) {return tx(async d=>{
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
    if(!r.rowCount)throw new HttpError(409,'Translation lease is no longer active');await recordOutcome(d,b.lease,'deferred');return {ok:true};
  }
  const rejected = !!b.error || (b.language !== 'en' && !translationNumbersSupported(active.payload, b));
  const result = rejected ? null : translatedResult(b, active.payload);
  const r = await d.query(
    `UPDATE translations SET status=CASE WHEN $3::boolean THEN CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END ELSE 'done' END,result=$4,completed_at=now(),available_at=CASE WHEN $3::boolean THEN now()+interval '5 minutes'*attempts ELSE available_at END WHERE key=$1 AND lease=$2 AND status='working' AND claimed_at>now()-interval '40 minutes' RETURNING key,status`,
    [b.key, b.lease, rejected, result ? JSON.stringify(result) : null],
  );
  if (!r.rowCount)
    throw new HttpError(409, "Translation lease is no longer active");
  await recordOutcome(d,b.lease,rejected?(r.rows[0].status==='failed'?'review':'retry'):'translated');
  return { ok: true };
 });}
