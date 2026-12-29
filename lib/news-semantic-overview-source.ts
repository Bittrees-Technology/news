import type {ReaderDb} from './public-reader-snapshot';
import {publicReaderSnapshot} from './public-reader-snapshot';
import {exactTransactionClock} from './briefing-listing-clock';
import {readSemanticCoverage,readSemanticIndexState,readSemanticMap,readSemanticOverviewFocus,
 readSemanticOverviewMembership,type SemanticWindow} from './semantic-map';
import {semanticFormat} from './semantic-index';
import {semanticArchiveUrl,semanticRecentUrl,semanticArchiveValidThrough} from './news-semantic-archive-scope.mjs';
import {compileRecentSemanticOverview} from './news-semantic-recent-compiler.mjs';
import {canonical,describeFile,digest,publicationRoute} from './news-publication-authority.mjs';

const encoder=new TextEncoder();
const hash=(value:unknown)=>typeof value==='string'&&value.length===64&&/^[a-f0-9]{64}$/.test(value);
const positive=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
const unavailable=()=>Error('Approved semantic publication source is unavailable');
const microseconds=(value:string|null)=>value===null?null:/^\d{1,16}$/.test(value)&&positive(Number(value))?Number(value):NaN;

type ApprovalCut={
 status:'approved'|'withheld';sourceRevision:string;policyDigest:string;
 policyValidThrough:number;approvalValidThroughUs:number|null;translationValidThroughUs:number|null;
};
export type ReadSemanticApprovalCut=(db:ReaderDb)=>Promise<ApprovalCut>;

export const semanticOverviewSourceRevision=(sourceRevision:string,indexRevision:string,indexUpdatedAtMs:number)=>
 digest(encoder.encode(canonical([sourceRevision,indexRevision,indexUpdatedAtMs])));

// The source owner must supply a current journal record for both semantic
// scopes on this exact connection. The derived index is not source authority.
export async function readSemanticOverviewPair(readApprovalCut:ReadSemanticApprovalCut){
 return publicReaderSnapshot(async db=>{
  await db.query("SET LOCAL statement_timeout='5s'");
  const through=await exactTransactionClock(db);
  const snapshotAtMs=Date.parse(through.slice(0,23)+'Z');
  const snapshotAtUs=snapshotAtMs*1000+Number(through.slice(23,26));
  const approval=await readApprovalCut(db);
  if(approval?.status!=='approved'||!hash(approval.sourceRevision)||!hash(approval.policyDigest)||
     !positive(approval.policyValidThrough)||approval.policyValidThrough<=snapshotAtMs)throw unavailable();
  const deadlines=[approval.approvalValidThroughUs,approval.translationValidThroughUs];
  if(deadlines.some(at=>at!==null&&(!positive(at)||at<=snapshotAtUs)))throw unavailable();
  const index=await readSemanticIndexState(db,true);
  const indexUpdatedAtMs=new Date(index?.updated_at??'').valueOf();
  if(!index?.revision||index.data?.format!==semanticFormat||index.data.caughtUp!==true||
     !positive(indexUpdatedAtMs)||indexUpdatedAtMs>snapshotAtMs||snapshotAtMs-indexUpdatedAtMs>=600000)throw unavailable();
  const sourceRevision=await semanticOverviewSourceRevision(approval.sourceRevision,index.revision,indexUpdatedAtMs);
  const membership=await readSemanticOverviewMembership(db);
  if(!membership)throw unavailable();
  const policyValidThrough=Math.min(approval.policyValidThrough,...deadlines.filter(at=>at!==null).map(at=>Math.floor(at/1000)));

  async function readOverview(window:SemanticWindow){
   const {focus,...coverage}=await readSemanticCoverage(db,null,window);
   const map=focus?await readSemanticMap(db,index,snapshotAtMs,null,'',focus,'','','',false,true,window):null;
   const displayed=map?.terms[0]??null;
   // A selected focus with no evidence in this cut is not publishable.
   if(focus&&!displayed)throw unavailable();
   const reports=displayed?.reports??0;
   if(!Number.isSafeInteger(reports)||reports<0||reports>4096)throw unavailable();
   const focusTimes=focus?(await readSemanticOverviewFocus(db,window,focus)).map(row=>microseconds(row.at_us)??NaN):[];
   if(focusTimes.length!==reports||focusTimes.some(at=>!positive(at)))throw unavailable();
   const ready=map?.ready??false;
   const body=encoder.encode(JSON.stringify({window,coverage,focus:displayed,connections:map?.connections??[],
    pairConnections:map?.pairConnections??[],ready}));
   if(!body.length||body.length>60000)throw unavailable();
   const common={snapshotAtUs,policyValidThrough,ready,indexUpdatedAtMs};
   if(window==='all'){
    const validThrough=semanticArchiveValidThrough({...common,focusReports:reports,focusPublishedAtUs:focusTimes});
    if(validThrough===null)throw unavailable();
    return {scope:publicationRoute(semanticArchiveUrl),validThrough,artifact:await describeFile(body),body};
   }
   return compileRecentSemanticOverview(async()=>({...common,url:semanticRecentUrl,sourceRevision,body,
    approvalValidThroughUs:approval.approvalValidThroughUs,translationValidThroughUs:approval.translationValidThroughUs,
    membership:{snapshotAtUs,count:coverage.briefings,oldestPublishedAtUs:microseconds(membership.oldest_us),
     nextPublishedAtUs:microseconds(membership.enter_us)},focus:{snapshotAtUs,reports,publishedAtUs:focusTimes}}));
  }

  const archive=await readOverview('all');
  const recent=await readOverview('72h');
  return {sourceRevision,policyDigest:approval.policyDigest,snapshotAtUs,
   validThrough:Math.min(archive.validThrough,recent.validThrough),views:[archive,recent]};
 });
}
