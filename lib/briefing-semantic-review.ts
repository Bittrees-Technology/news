import {briefingLooksPortuguese} from './language-guard';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {allSources} from './catalog';
import {pool,tx} from './db';
import {failureSql,isFeedFailure} from './feed-safeguards';
import {HttpError} from './model';
import {queueScoreSql} from './editorial-priority';

export const englishSourceIds=allSources.filter(s=>s.language==='en').map(s=>s.id);
// The server stamps newly saved drafts. Existing drafts and immutable versions
// retain the publication policy in effect when they were written.
export const firstDraftPolicy='first-draft-v1';
export function requiresFullTranslation(document:{publicationPolicy?:string},sourceId:string) {
 return document.publicationPolicy===firstDraftPolicy && !englishSourceIds.includes(sourceId);
}
export const firstDraftSql=(doc:string)=>`coalesce(${doc}->>'publicationPolicy'='${firstDraftPolicy}',false)`;
export const noBriefingReviewRequiredSql=(source:string,doc:string,englishParameter:string)=>
 `(${firstDraftSql(doc)} OR coalesce(${source}=ANY(${englishParameter}::text[]),false))`;
// PostgreSQL hashes the exact stored document and the evidence currently available to the reviewer.
export const briefingFingerprintSql=(item:string,doc:string)=>`encode(sha256(convert_to(jsonb_build_array(${item}.id,${doc},${item}.title,coalesce(nullif(${item}.source_context,''),${item}.excerpt,''))::text,'UTF8')),'hex')`;
// An explicit hold or an obsolete approval takes precedence over either policy.
export const briefingApprovedSql=(item:string,doc:string,englishParameter:string,allowFirstDraft=false)=>`coalesce((
  SELECT coalesce(qr.category='briefing_approved' AND left(qr.note,64)=${briefingFingerprintSql(item,doc)},false)
  FROM quality_reviews qr WHERE qr.task='briefing_semantics' AND qr.artifact_id=${item}.id
),${allowFirstDraft?noBriefingReviewRequiredSql(item+'.source_id',doc,englishParameter):`coalesce(${item}.source_id=ANY(${englishParameter}::text[]),false)`})`;

export async function reviewedBriefingItems<T extends {id:string;document?:any;source_id?:string;title?:string;source_context?:string|null;excerpt?:string|null}>(items:T[],db?:Pick<import('pg').Pool,'query'>,allowFirstDraft=true) {
 const inputs=items.filter(i=>i.document).map(({id,source_id,document,title,source_context,excerpt})=>({id,source_id,document,title,source_context,excerpt}));
 if(!inputs.length)return items.map(i=>({...i,briefing_semantic_approved:true}));
 const results=(await (db??pool()).query(`
   SELECT x.id,${briefingApprovedSql('x','x.document','$2',allowFirstDraft)} AS approved
   FROM jsonb_to_recordset($1::jsonb) AS x(id text,source_id text,document jsonb,title text,source_context text,excerpt text)
 `,[JSON.stringify(inputs),englishSourceIds])).rows;
 const approvals=new Map(results.map(r=>[r.id,r.approved===true]));
 return items.map(i=>({...i,briefing_semantic_approved:!i.document||approvals.get(i.id)===true}));
}
export async function briefingSemanticReviewQueue() {
 const fingerprint=briefingFingerprintSql('i','s.document');
 const rows=(await pool().query(`
   WITH candidates AS MATERIALIZED (
     SELECT i.id,i.first_collected_at,s.generated_at,${queueScoreSql('briefing')} AS priority,
       CASE WHEN q.artifact_id IS NULL OR left(q.note,64) IS DISTINCT FROM ${fingerprint} THEN
         CASE WHEN s.cid IS NULL AND NOT ${failureSql("coalesce(nullif(i.source_context,''),i.excerpt)")} THEN 0 ELSE 1 END
       ELSE 2 END AS review_class
     FROM story_documents s JOIN items i ON i.id=s.item_id
     LEFT JOIN quality_reviews q ON q.task='briefing_semantics' AND q.artifact_id=i.id
     WHERE i.owner_id IS NULL AND s.document IS NOT NULL AND (NOT (coalesce(i.source_id,'')=ANY($1::text[])) OR q.artifact_id IS NOT NULL)
       AND (q.artifact_id IS NULL OR left(q.note,64) IS DISTINCT FROM ${fingerprint} OR q.category IN ('briefing_approved','briefing_rejected'))
   ), recent AS (
     SELECT id,priority FROM candidates
     WHERE review_class=0 AND first_collected_at BETWEEN now()-interval '24 hours' AND now()
     ORDER BY priority DESC,generated_at,id LIMIT 18
   ), batch AS (
     SELECT c.*,r.id IS NOT NULL AS priority_pick FROM candidates c LEFT JOIN recent r USING(id)
     ORDER BY priority_pick DESC,c.review_class,CASE WHEN r.id IS NOT NULL THEN r.priority END DESC,
       c.generated_at,c.id LIMIT 20
   )
   SELECT i.id,i.title,i.source_context,i.excerpt,i.url,s.document,s.cid IS NULL AS unarchived,
          ${fingerprint} AS fingerprint,q.category,q.note,b.priority_pick,b.review_class
   FROM batch b JOIN items i ON i.id=b.id JOIN story_documents s ON s.item_id=b.id
   LEFT JOIN quality_reviews q ON q.task='briefing_semantics' AND q.artifact_id=b.id
   ORDER BY b.priority_pick DESC,b.review_class,CASE WHEN b.priority_pick THEN b.priority END DESC,b.generated_at,b.id`,[englishSourceIds])).rows;
 return rows.map(r=>({id:r.id,title:r.title,source:r.source_context?.trim()||r.excerpt,url:r.url,briefing:r.document.briefing,fingerprint:r.fingerprint,unarchived:r.unarchived,
   approved:r.category==='briefing_approved'&&r.note?.slice(0,64)===r.fingerprint,
   selection:r.priority_pick?'Editorial priority':r.review_class===0?'Waiting longest':null,
   held:r.category==='briefing_rejected'&&r.note?.slice(0,64)===r.fingerprint&&r.note?.slice(0,64)===r.fingerprint,
   failed:isFeedFailure(r.source_context?.trim()||r.excerpt)}));
}
export const briefingSemanticDecisionSchema=z.object({id:z.string().regex(/^[a-f0-9]{64}$/),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),decision:z.enum(['approve','reject']),note:z.string().trim().min(15).max(1500)}).strict();
export async function validateBriefingSemanticDecision(d:Pick<import('pg').PoolClient,'query'>,b:z.infer<typeof briefingSemanticDecisionSchema>){
 const row=(await d.query(`SELECT i.id,i.title,i.source_context,i.excerpt,s.document,${briefingFingerprintSql('i','s.document')} AS fingerprint FROM story_documents s JOIN items i ON i.id=s.item_id WHERE i.id=$1 AND i.owner_id IS NULL AND s.document IS NOT NULL FOR UPDATE OF i,s`,[b.id])).rows[0];
 if(!row)throw new HttpError(404,'Briefing is unavailable for review');
 if(row.fingerprint!==b.fingerprint)throw new HttpError(409,'The source or briefing changed. Reload before reviewing.');
 if(b.decision==='approve'&&briefingLooksPortuguese(row.document?.briefing))throw new HttpError(422,'The briefing appears to be Portuguese; English review is required.');
 if(b.decision==='approve'&&isFeedFailure(row.source_context?.trim()||row.excerpt))throw new HttpError(422,'The source is an error message and cannot support this briefing.');
 return row.id as string;
}
export async function reviewBriefingSemantics(actor:string,input:unknown,transaction:typeof tx=tx) {
 const b=briefingSemanticDecisionSchema.parse(input);
 return transaction(async d=>{
  const itemId=await validateBriefingSemanticDecision(d,b);
  await d.query(`INSERT INTO quality_reviews(task,artifact_id,actor,category,note) VALUES('briefing_semantics',$1,$2,$3,$4) ON CONFLICT(task,artifact_id) DO UPDATE SET actor=$2,category=$3,note=$4,reviewed_at=now()`,[b.id,actor,b.decision==='approve'?'briefing_approved':'briefing_rejected',b.fingerprint+':'+b.note]);
  await d.query("INSERT INTO news_staff_audit(id,actor,action,detail) VALUES($1,$2,'review_briefing_semantics',$3)",[randomUUID(),actor,JSON.stringify({item_id:b.id,fingerprint:b.fingerprint,decision:b.decision,note:b.note})]);
  return {ok:true,itemId};
 });
}
