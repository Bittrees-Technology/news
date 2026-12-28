import type {TranslationClockAuthority} from './briefing-listing-translation-schedule';
import type {createBriefingListingJournal} from './briefing-listing-journal';
import {exactBriefingClock,publicBriefingClock} from './briefing-listing-clock';
import {briefingListingUrl} from './news-briefing-listing.mjs';
import {canonical} from './news-publication-authority.mjs';
import {createPublicationFence} from './news-publication-fence.mjs';

type Source=ReturnType<typeof createBriefingListingJournal>['source'];
type Plan=Parameters<Source['installIfCurrent']>[0]['plan'];
type Manifest=NonNullable<Plan['heads'][string]['manifest']>;
export type BriefingListingEvidence={
 operationId:string;sourceRevision:string;sourcePosition:number;selectionThrough:string;
 nextBoundary:string|null;manifest:Manifest;artifact:Manifest;
};
type Record=({phase:'pending';operation:Plan}|{phase:'current';operation?:Plan;sourceRevision:string;heads:Plan['heads']})&
 {evidence?:BriefingListingEvidence};
type Read={revision:string;observedAt:string;value:Record};
type Window={from:string;until:string|null};
type Store={
 // Both the observation and the conditional write use the independent
 // store's clock. A client-side timestamp cannot substitute for either.
 read(input:{signal:AbortSignal}):Promise<Read>;
 compareAndSwap(input:{revision:string;next:Record;window:Window|null;signal:AbortSignal}):Promise<boolean>;
};
const unavailable=()=>Error('Briefing listing pending release is unavailable');
const equal=(a:unknown,b:unknown)=>canonical(a)===canonical(b);

function windowFor(plan:Plan,evidence?:BriefingListingEvidence):Window|null {
 const head=plan.heads[briefingListingUrl];
 if(!head)throw unavailable();
 if(head.status==='withheld'){
  if(evidence!==undefined)throw unavailable();
  return null;
 }
 if(!evidence||evidence.operationId!==plan.operationId||evidence.sourceRevision!==plan.sourceRevision||
    !Number.isSafeInteger(evidence.sourcePosition)||evidence.sourcePosition<0||
    !exactBriefingClock(evidence.selectionThrough)||
    (evidence.nextBoundary!==null&&(!exactBriefingClock(evidence.nextBoundary)||evidence.nextBoundary<=evidence.selectionThrough))||
    !equal(evidence.manifest,head.manifest))throw unavailable();
 const from=publicBriefingClock(evidence.selectionThrough).replace('Z','000Z');
 if(evidence.nextBoundary!==null&&evidence.nextBoundary<=from)throw unavailable();
 return {from,until:evidence.nextBoundary};
}

const inside=(at:string,window:Window|null)=>exactBriefingClock(at)&&
 (!window||(at>=window.from&&(window.until===null||at<window.until)));

// Listing-only control. Evidence is stored with the pending operation outside
// publisher restoration, never reconstructed from a staging receipt or a request.
// verifyPublished must freshly check the exact signed artifact, complete pinned
// set at both custodians, and the still-current source cut.
export function createBriefingListingPending({store,source,verifyPublished}:{
 store:Store;source:Source;verifyPublished(proof:BriefingListingEvidence,plan:Plan,signal:AbortSignal):Promise<boolean>;
}){
 async function read(signal:AbortSignal){
  signal.throwIfAborted();
  const row=await store.read({signal});
  signal.throwIfAborted();
  if(!row?.revision||!exactBriefingClock(row.observedAt))throw unavailable();
  return row;
 }

 async function verifiedPending(operationId:string,signal:AbortSignal){
  const first=await read(signal);
  const {value}=first;
  if(value.phase!=='pending'||value.operation.operationId!==operationId)return null;
  const window=windowFor(value.operation,value.evidence);
  if(!inside(first.observedAt,window))throw unavailable();
  if(value.evidence){
   if(!await verifyPublished(structuredClone(value.evidence),structuredClone(value.operation),signal))throw unavailable();
   const confirmed=await read(signal);
   if(confirmed.revision!==first.revision||!equal(confirmed.value,value)||!inside(confirmed.observedAt,window))throw unavailable();
  }
  return value;
 }

 function fence(evidence?:BriefingListingEvidence,first?:Read){
  return createPublicationFence({urls:[briefingListingUrl],store:{
   read:({signal}:{signal:AbortSignal})=>first?Promise.resolve(first):read(signal),
   async compareAndSwap({revision,next,signal}:{revision:string;next:Record;signal:AbortSignal}){
    if(!next.operation)throw unavailable();
    const window=windowFor(next.operation,evidence);
    if(next.phase==='current'){
     // Check after source installation as well. A lost source ACK does not
     // convert incomplete custody to permission. The store enforces the time
     // window atomically with the revision change, not with a later read.
     if(!await verifiedPending(next.operation.operationId,signal))throw unavailable();
     const current=await source.readCurrentInstall({operationId:next.operation.operationId,signal});
     if(!current||!equal(current,{operationId:next.operation.operationId,sourceRevision:next.sourceRevision,heads:next.heads}))
      throw unavailable();
    }
    const value=evidence?{...next,evidence:structuredClone(evidence)}:next;
    return store.compareAndSwap({revision,next:value,window,signal});
   },
  },source:{
   async readCurrentInstall(request:Parameters<Source['readCurrentInstall']>[0]){
    if(!await verifiedPending(request.operationId,request.signal))throw unavailable();
    return source.readCurrentInstall(request);
   },
   installIfCurrent:source.installIfCurrent,
  }});
 }

 async function producerAuthority(signal:AbortSignal,active:boolean):Promise<TranslationClockAuthority|null>{
   const row=await read(signal),value=row.value;
   if(value.phase!=='current'||!value.operation||!value.evidence)return null;
   const head=value.heads[briefingListingUrl],evidence=value.evidence;
   if(head?.status!=='published'||!equal(value.heads,value.operation.heads)||
      value.sourceRevision!==value.operation.sourceRevision)return null;
   const window=windowFor(value.operation,evidence);
   if(active&&!inside(row.observedAt,window))return null;
   return {installOperation:value.operation.operationId,incarnation:head.incarnation,generation:head.generation,
    epoch:head.epoch,policyDigest:head.policyDigest,manifestDigest:head.manifest.digest,sourceRevision:value.sourceRevision,
    sourcePosition:evidence.sourcePosition,selectionThrough:evidence.selectionThrough,nextBoundary:evidence.nextBoundary};
 }

 return {
  async readPending(operationId:string,signal:AbortSignal){
   const row=await verifiedPending(operationId,signal);
   return row?structuredClone(row.operation):null;
  },
  begin(plan:Plan,evidence:BriefingListingEvidence|undefined,signal:AbortSignal){
   // The exact approved plan and complete evidence are bound in one CAS.
   // Nothing can serve while this operation is pending.
   windowFor(plan,evidence);
   return fence(evidence&&structuredClone(evidence)).begin(plan,signal);
  },
  async reconcile(operationId:string,signal:AbortSignal){
   const row=await read(signal);
   if(row.value.operation?.operationId!==operationId)throw unavailable();
   if(row.value.phase==='current')return 'current';
   return fence(row.value.evidence).reconcile(operationId,signal);
  },
  async reconcileEditorialWithholding(operationId:string,sourceRevision:string,signal:AbortSignal){
   const {value}=await read(signal),op=value.operation;
   if(op?.operationId!==operationId||op.sourceRevision!==sourceRevision||
      op.heads[briefingListingUrl]?.status!=='withheld'||value.evidence!==undefined)throw unavailable();
   if(value.phase==='current'){
    if(value.sourceRevision!==sourceRevision||!equal(value.heads,op.heads))throw unavailable();
    return 'current';
   }
   return fence().reconcile(operationId,signal);
  },
  // The publisher scheduler needs the exact historical activation record even
  // when its time window has elapsed. This lookup cannot serve a public reply.
  readTranslationClockAuthority:(signal:AbortSignal)=>producerAuthority(signal,false),
  readStoryClaimAuthority:(signal:AbortSignal)=>producerAuthority(signal,true),
  async readFence(request:{url:string;signal:AbortSignal}){
   const row=await read(request.signal);
   if(row.value.phase!=='current')throw unavailable();
   const head=row.value.heads[briefingListingUrl];
   if(head?.status==='published'){
    if(!row.value.operation||!equal(row.value.heads,row.value.operation.heads)||
       row.value.sourceRevision!==row.value.operation.sourceRevision||
       !inside(row.observedAt,windowFor(row.value.operation,row.value.evidence)))throw unavailable();
   }
   return fence(undefined,row).readFence(request);
  },
 };
}
