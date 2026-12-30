import {completedBriefings} from './completed-briefings';
import {reviewedCoverage} from './coverage-store';
import {groupCoverage} from './coverage';
import {unstable_cache} from 'next/cache';
import {pool} from './db';
import type {Item} from './model';
import {translationKey,translationStatus} from './translation';
import {englishDigestItems} from './digest-language';
import {rankingColumns} from './ranking-projection';
import {feedDisplay} from './public-feed';
import {chooseEditorialLeads,rankEditorialCandidates,selectRankedTopThree,type EditionPreference} from './top-three';
import {readInterestLearning} from './top-three-learning-db';
export const hourlyTopCandidates=unstable_cache(async(hour:string)=>{
 const at=new Date(hour);
 return (await pool().query(`SELECT ${rankingColumns} FROM items WHERE owner_id IS NULL AND kind='article' AND published_at>$1::timestamptz-interval '24 hours' AND published_at<=$1 AND fetched_at<=$1 ORDER BY published_at DESC,id`,[at])).rows;
},['top-three-hourly-candidates-v1'],{revalidate:3600});
// Shared minute cache: local discovery only, no extra publisher/model requests.
const liveCandidates=unstable_cache(async(snapshot:string)=>{
 return (await pool().query(`SELECT ${rankingColumns} FROM items WHERE owner_id IS NULL AND kind='article' AND published_at>$1::timestamptz-interval '24 hours' AND published_at<=$1 AND fetched_at<=$1 ORDER BY published_at DESC,id`,[snapshot])).rows;
},['top-three-live-candidates-v3'],{revalidate:60});
export const publicInterestLearning=unstable_cache(readInterestLearning,['top-three-interest-v1'],{revalidate:300});
export async function publicLeadCandidates(preference:EditionPreference,at=new Date()){
 const snapshot=new Date(Math.floor(+at/60000)*60000).toISOString();
 const [items,learning]=await Promise.all([liveCandidates(snapshot),publicInterestLearning().catch(()=>undefined)]);
 const shortlist=rankEditorialCandidates(items,preference,new Date(snapshot),learning).slice(0,120);
 return {shortlist,snapshot,learning};
}
export function displayedTopThree(preference:EditionPreference,{shortlist,snapshot,learning}:Awaited<ReturnType<typeof publicLeadCandidates>>,display:Item[]){
 const byId=new Map(display.map(i=>[i.id,i]));
 // Display approval removes entries without changing the rank or evidence of those that pass.
 const result=selectRankedTopThree(shortlist.filter(i=>byId.has(i.id)),preference,new Date(snapshot));
 return {...result,learning:{available:!!learning,windowDays:30,minReaders:5,minTopicVotes:20,maxAdjustment:6},items:result.items.map(i=>byId.get(i.id)!)};
}

export async function publicTopThree(preference:EditionPreference,at=new Date()){
 const candidates=await publicLeadCandidates(preference,at);
 return displayedTopThree(preference,candidates,await feedDisplay(candidates.shortlist));
}

export async function publicDailyEmailLeads(preference:EditionPreference,at:Date) {
 const snapshot=new Date(Math.floor(+at/60000)*60000).toISOString();
 const [items,learning]=await Promise.all([liveCandidates(snapshot),publicInterestLearning().catch(()=>undefined)]);
 const shortlist=await completedBriefings(rankEditorialCandidates(items,preference,new Date(snapshot),learning).slice(0,120));
 const receipts=new Map((await translationStatus(shortlist.map(translationKey))).map(r=>[r.key,r]));
 return readyDailyLeads(await reviewedCoverage(shortlist,'email'),receipts);
}

export function readyDailyLeads(shortlist:Item[],receipts:Map<string,{status:string,result:Item['translation']}>) {
 const ready=shortlist.flatMap(i=>{
  const key=translationKey(i), receipt=receipts.get(key);
  const [display]=englishDigestItems([{...i,translation_key:key,translation_status:receipt?.status,translation:receipt?.result,translation_reviewed:receipt?.status==='done' && !!receipt?.result}]);
  return display?[{...i,display}]:[];
 });
 // Compare publishers and events on original evidence before returning English copy.
 return chooseEditorialLeads(groupCoverage(ready)).selected.map(i=>({...i.display,coverage:i.coverage}));
}
