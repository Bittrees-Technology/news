import type {PoolClient} from 'pg';
import {briefingClockTranslationPage,exactBriefingClock,exactTransactionClock,nextBriefingClockBoundary} from './briefing-listing-clock';
import {wakeListingTranslations} from './briefing-listing-translation-producer';
import {canonical} from './news-publication-authority.mjs';

export const translationClockBatch=16;
const receiptLimit=4096;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha=/^[a-f0-9]{64}$/;
export type TranslationClockAuthority={
 installOperation:string;incarnation:string;generation:number;epoch:number;policyDigest:string;
 manifestDigest:string;sourceRevision:string;sourcePosition:number;selectionThrough:string;nextBoundary:string|null;
};
type ScheduleState={
 authority:TranslationClockAuthority;scannedThrough:string;nextBoundary:string|null;windowThrough:string|null;afterId:string|null;
};
type SweepReceipt={
 authorityOperation:string;scannedThrough:string;windowThrough:string|null;nextWake:string|null;
 examined:number;heldLegacyOrigins:boolean;
};
const unavailable=()=>Error('Translation clock authority or checkpoint is unavailable');

export const listingTranslationScheduleSchema=`
 CREATE TABLE news_briefing_translation_schedule(
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  marker jsonb NOT NULL
 );
 CREATE TABLE news_briefing_translation_sweeps(
  operation_id uuid PRIMARY KEY,
  receipt jsonb NOT NULL
 );
`;

function validMarker(marker:ScheduleState){
 return exactBriefingClock(marker.scannedThrough)&&
  (marker.nextBoundary===null||exactBriefingClock(marker.nextBoundary)&&marker.nextBoundary>marker.scannedThrough)&&
  (marker.windowThrough===null?marker.afterId===null:
    exactBriefingClock(marker.windowThrough)&&marker.windowThrough>marker.scannedThrough&&
    typeof marker.afterId==='string'&&sha.test(marker.afterId));
}

export function validTranslationClockAuthority(authority:TranslationClockAuthority){
 return uuid.test(authority.installOperation)&&uuid.test(authority.incarnation)&&
  [authority.generation,authority.epoch].every(n=>Number.isSafeInteger(n)&&n>0)&&
  [authority.policyDigest,authority.manifestDigest,authority.sourceRevision].every(v=>typeof v==='string'&&v.length===64&&sha.test(v))&&
  Number.isSafeInteger(authority.sourcePosition)&&authority.sourcePosition>=0&&
  exactBriefingClock(authority.selectionThrough)&&
  (authority.nextBoundary===null||exactBriefingClock(authority.nextBoundary)&&authority.nextBoundary>authority.selectionThrough);
}

// The journal must hold its singleton lock and freshly verify current
// independent publisher authority before calling this. The sweep writes only
// publisher scheduling metadata. Queue creation remains separately fenced.
export async function sweepListingTranslationClock(db:PoolClient,operationId:string,authority:TranslationClockAuthority,
 confirmAuthority:()=>Promise<void>){
 const previous=(await db.query<{receipt:SweepReceipt}>(
  'SELECT receipt FROM news_briefing_translation_sweeps WHERE operation_id=$1',[operationId])).rows[0]?.receipt;
 if(previous){
  if(previous.authorityOperation!==authority.installOperation)throw unavailable();
  return {...previous,replayed:true};
 }

 const saved=(await db.query<{marker:ScheduleState}>('SELECT marker FROM news_briefing_translation_schedule WHERE singleton')).rows[0]?.marker;
 if(saved&&(!validMarker(saved)||!validTranslationClockAuthority(saved.authority)))throw unavailable();
 let marker:ScheduleState=saved??{authority,scannedThrough:authority.selectionThrough,nextBoundary:authority.nextBoundary,
  windowThrough:null,afterId:null};
 const advanced=!!saved&&saved.authority.installOperation!==authority.installOperation;
 if(advanced){
  const before=marker.authority;
  if(before.incarnation!==authority.incarnation||authority.generation<=before.generation||authority.epoch<before.epoch||
     authority.sourcePosition<before.sourcePosition||authority.selectionThrough<marker.scannedThrough)throw unavailable();
  // A new release may alter a frozen page. Resume from the last fully swept
  // cut, never the later release time. Already due rows are coalesced.
  marker={authority,scannedThrough:marker.scannedThrough,nextBoundary:await nextBriefingClockBoundary(db,marker.scannedThrough),
   windowThrough:null,afterId:null};
 }else if(canonical(marker.authority)!==canonical(authority))throw unavailable();

 const now=await exactTransactionClock(db);
 if(now<authority.selectionThrough||now<marker.scannedThrough||(marker.windowThrough!==null&&now<marker.windowThrough))throw unavailable();
 const due=marker.nextBoundary!==null&&marker.nextBoundary<=now;
 let examined=0,heldLegacyOrigins=false;
 if(due||marker.windowThrough!==null){
  const upper=marker.windowThrough??now;
  const page=await briefingClockTranslationPage(db,marker.scannedThrough,upper,marker.afterId,translationClockBatch);
  if(page.ids.some(id=>id.length!==64||!sha.test(id)))throw unavailable();
  examined=page.ids.length;
  heldLegacyOrigins=page.held;
  marker=page.more?{...marker,windowThrough:upper,afterId:page.ids.at(-1)!}:
   {authority,scannedThrough:upper,nextBoundary:await nextBriefingClockBoundary(db,upper),windowThrough:null,afterId:null};
  // This changes no release pointer, active lease, queue contents or approval.
  await wakeListingTranslations(db,operationId,page.ids,true);
 }
 const receipt:SweepReceipt={authorityOperation:authority.installOperation,scannedThrough:marker.scannedThrough,
  windowThrough:marker.windowThrough,nextWake:marker.windowThrough??marker.nextBoundary,examined,heldLegacyOrigins};
 if(saved&&!advanced&&!due&&saved.windowThrough===null)return {...receipt,replayed:false};
 const count=(await db.query<{n:number}>('SELECT count(*)::int AS n FROM news_briefing_translation_sweeps')).rows[0].n;
 if(count>=receiptLimit)throw Error('Translation clock receipt capacity exhausted');
 await confirmAuthority();
 await db.query(`INSERT INTO news_briefing_translation_schedule(marker) VALUES($1)
  ON CONFLICT(singleton) DO UPDATE SET marker=EXCLUDED.marker`,[JSON.stringify(marker)]);
 await db.query('INSERT INTO news_briefing_translation_sweeps(operation_id,receipt) VALUES($1,$2)',[operationId,JSON.stringify(receipt)]);
 return {...receipt,replayed:false};
}
