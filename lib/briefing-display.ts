import {completeReaderBriefing} from './story-documents';
import {englishReaderItem} from './english-reader';
import {requiresFullTranslation,reviewedBriefingItems} from './briefing-semantic-review';
import {failedEvidence,cleanFailureText} from './feed-safeguards';
import {prostStoryId,briefingSearchNote,correctProstDisplay} from './briefing-search-review';
import {sourceIsEnglish,translationNumbersSupported,translationKey,translationStatus} from './translation';
import {sourceEvidence,evidenceLabel} from './source-evidence';

// The review fingerprint and source evidence both fall back to the excerpt.
// Drop only byte-identical duplicate context, before sending rows to the reader.
export const readerDisplayJoin=`CROSS JOIN LATERAL jsonb_populate_record(i,
 CASE WHEN i.source_context COLLATE "C"=i.excerpt COLLATE "C"
 THEN '{"source_context":null}'::jsonb ELSE '{}'::jsonb END) display`;

export async function publishedBriefingEntries(items:any[],db?:Pick<import('pg').Pool,'query'>){
 return (await inspectBriefingEntries(items,db)).entries;
}
export async function inspectBriefingEntries(items:any[],db?:Pick<import('pg').Pool,'query'>){
 return inspectReviewedBriefingEntries(await reviewedBriefingItems(items,db),db);
}

// The reader's candidate query checks review presence in the same snapshot.
// Only an absent review can use the default. Every stored review still checks the
// exact client-side document and evidence through the normal verifier.
export async function publishedOpeningEntries(rows:(Record<string,any>&{id:string;opening_default_approval?:boolean|null})[],db:Pick<import('pg').Pool,'query'>){
 const requiresReview=rows.filter(row=>typeof row.opening_default_approval!=='boolean');
 const checked=await reviewedBriefingItems(requiresReview,db);
 const byId=new Map(checked.map(row=>[row.id,row.briefing_semantic_approved]));
 const entries=rows.map(({opening_default_approval,...row})=>({
  ...row,briefing_semantic_approved:typeof opening_default_approval==='boolean'?opening_default_approval:byId.get(row.id)===true,
 }));
 return (await inspectReviewedBriefingEntries(entries,db)).entries;
}

function prepareReviewedBriefingEntries(checked:any[]){
 return checked.filter(raw=>raw.briefing_semantic_approved && raw.document &&
  !briefingSearchNote(raw.cid) && !failedEvidence(raw) &&
  raw.document.evidence?.revision===sourceEvidence(raw).revision &&
  completeReaderBriefing(raw.document,raw.cid) &&
  (!raw.cid||typeof raw.document.source?.url==='string')).map(raw=>{
   const {source_context,...display}=raw;
   const evidence=raw.document.evidence;
   return cleanFailureText(correctProstDisplay({
    ...display,...(raw.cid?archivedBriefingDisplay(raw):{}),evidence,evidence_label:evidenceLabel(evidence.kind),
    requires_full_translation:requiresFullTranslation(raw.document,raw.source_id),
   }));
  });
}

// The compiler uses the exact archived/current display passage for its trusted origin lookup.
export async function briefingTranslationInput(row:any,db:Pick<import('pg').Pool,'query'>){
 const [item]=prepareReviewedBriefingEntries(await reviewedBriefingItems([row],db));
 if(!item||sourceIsEnglish(item))return null;
 return {key:translationKey(item),payload:{title:item.title as string,summary:(item.summary||item.excerpt) as string}};
}

async function inspectReviewedBriefingEntries(checked:any[],db?:Pick<import('pg').Pool,'query'>){
 const prepared=prepareReviewedBriefingEntries(checked);
 const keys=new Map(prepared.filter(i=>!sourceIsEnglish(i)).map(i=>[i.id as string,translationKey(i)]));
 const translations=new Map((await translationStatus([...keys.values()],db)).map(row=>[row.key,row]));
 const entries=prepared.map(i=>{
  const row=translations.get(translationKey(i));
  const translation=row?.status==='done' && row.result && i.id!==prostStoryId &&
   !sourceIsEnglish(i) && translationNumbersSupported({title:i.title,summary:i.summary||i.excerpt},row.result)
   ? row.result : undefined;
  return englishReaderItem({...i,translation_key:translationKey(i),translation_reviewed:row?.status==='done'&&!!row.result,translation,translation_status:row?.status});
 }).filter(i=>i.publication_ready&&i.document&&!i.quality_issue);
 return {entries,keys};
}

function archivedBriefingDisplay(row:any){
 const d=row.document;
 const {source_context,...item}=row;
 const evidence=d.evidence||sourceEvidence(row);
 return {...item,title:d.title,kind:d.kind,url:d.source.url,authors:d.source.authors||[],publication:d.source.publication,published_at:d.source.publishedAt||row.published_at,evidence,evidence_label:evidenceLabel(evidence.kind)};
}
