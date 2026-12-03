import {unstable_cache} from 'next/cache';
import {briefingBatch} from './briefing-feed';
import {reviewedCoverage} from './coverage-store';
import {watchStories} from './watch-desk';

export const watchSnapshot=unstable_cache(async()=>{
  const now=new Date();
  const {entries}=await briefingBatch(null,null,now.toISOString(),'watch');
  const byId=new Map((await reviewedCoverage(entries,'web')).map(i=>[i.id,i.coverage]));
  return watchStories(entries.map(i=>({...i,coverage:byId.get(i.id)})),now.valueOf());
},['public-watch-desk-v1'],{revalidate:30,tags:['public-watch-desk']});
