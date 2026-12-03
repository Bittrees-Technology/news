import {unstable_cache} from 'next/cache';
import {briefingBatch} from './briefing-feed';
import {reviewedCoverage} from './coverage-store';
import {watchStories} from './watch-desk';

export async function watchPage(before:string|null=null,sourceId?:string) {
  const now=new Date();
  const {entries,next}=await briefingBatch(before,null,now.toISOString(),'watch',sourceId);
  const byId=new Map((await reviewedCoverage(entries,'web')).map(i=>[i.id,i.coverage]));
  const stories=watchStories(entries.map(i=>({...i,coverage:byId.get(i.id)})),now.valueOf());
  return {stories,next};
}

export const watchSnapshot=unstable_cache((sourceId:string|null)=>watchPage(null,sourceId||undefined),['public-watch-desk-page-v2'],
  {revalidate:30,tags:['public-watch-desk']});
