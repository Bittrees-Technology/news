import {briefingSchema} from './story-documents';
import {englishReaderItem} from './english-reader';
import {reviewedBriefingItems} from './briefing-semantic-review';
import {failedEvidence,cleanFailureText} from './feed-safeguards';
import {prostStoryId,briefingSearchNote,correctProstDisplay} from './briefing-search-review';
import {sourceIsEnglish,translationNumbersSupported,translationKey,translationStatus} from './translation';
import {sourceEvidence,evidenceLabel} from './source-evidence';
export async function publishedBriefingEntries(items:any[]){
 const checked=await reviewedBriefingItems(items);
 const prepared=checked.filter(raw=>raw.briefing_semantic_approved && raw.document &&
  !briefingSearchNote(raw.cid) && !failedEvidence(raw) &&
  raw.document.evidence?.revision===sourceEvidence(raw).revision &&
  briefingSchema.safeParse(raw.document.briefing).success &&
  (!raw.cid||typeof raw.document.source?.url==='string')).map(raw=>{
   const {source_context,...display}=raw;
   const evidence=raw.document.evidence;
   return cleanFailureText(correctProstDisplay({
    ...display,...(raw.cid?archivedBriefingDisplay(raw):{}),evidence,evidence_label:evidenceLabel(evidence.kind),
   }));
  });
 const translations=new Map((await translationStatus(prepared.filter(i=>!sourceIsEnglish(i)).map(translationKey))).map(row=>[row.key,row]));
 return prepared.map(i=>{
  const row=translations.get(translationKey(i));
  const translation=row?.status==='done' && row.result && i.id!==prostStoryId &&
   !sourceIsEnglish(i) && translationNumbersSupported({title:i.title,summary:i.summary||i.excerpt},row.result)
   ? row.result : undefined;
  return englishReaderItem({...i,translation_key:translationKey(i),translation_reviewed:row?.status==='done'&&!!row.result,translation,translation_status:row?.status});
 }).filter(i=>i.publication_ready&&i.document&&!i.quality_issue);
}

function archivedBriefingDisplay(row:any){
 const d=row.document;
 const {source_context,...item}=row;
 const evidence=d.evidence||sourceEvidence(row);
 return {...item,title:d.title,kind:d.kind,url:d.source.url,authors:d.source.authors||[],publication:d.source.publication,published_at:d.source.publishedAt||row.published_at,evidence,evidence_label:evidenceLabel(evidence.kind)};
}
