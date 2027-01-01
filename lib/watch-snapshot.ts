import {createHash} from 'node:crypto';
import {unstable_cache} from 'next/cache';
import {briefingBatch} from './briefing-feed';
import {reviewedCoverage} from './coverage-store';
import {watchStories} from './watch-desk';

export async function watchPage(before:string|null=null,sourceId?:string) {
  const now=new Date();
  // Only the Wire and RSS head can record first appearances.
  const recordAppearance=before===null;
  const {entries,next}=await briefingBatch(before,null,now.toISOString(),'watch',sourceId,recordAppearance);
  const byId=new Map((await reviewedCoverage(entries,'web')).map(i=>[i.id,i.coverage]));
  const stories=watchStories(entries.map(i=>({...i,coverage:byId.get(i.id)})),now.valueOf());
  if(!recordAppearance)return {stories,next,appearances:[]};
  const releases=new Map(entries.map(i=>[i.id,{id:i.id,draft:i.briefing_drafted_at,approval:i.briefing_published_at}]));
  const appearances=stories.flatMap(s=>{
    const release=releases.get(s.id);
    // Archived legacy copies can lack the original draft time.
    return release?.draft?[release]:[];
  });
  return {stories,next,appearances};
}

type WatchPage=Awaited<ReturnType<typeof watchPage>>;
// Entries written before the validator was introduced can still be read.
type WatchSnapshot=WatchPage & {wireEtag?:string};

export function watchWire({stories,next}:WatchPage) {
  return JSON.stringify({stories,next});
}
export function watchEtag(body:string) {
  return '"'+createHash('sha256').update(body).digest('hex')+'"';
}

export const watchSnapshot=unstable_cache(async(sourceId:string|null):Promise<WatchSnapshot>=>{
  const page=await watchPage(null,sourceId||undefined);
  return {...page,wireEtag:watchEtag(watchWire(page))};
},['public-watch-desk-page-v3'],{revalidate:30,tags:['public-watch-desk']});
