import {after} from 'next/server';
import {refreshSemanticIndex} from '@/lib/semantic-index';
import {revalidateTag} from 'next/cache';
import {api} from '@/lib/api';
export const dynamic='force-dynamic';
export const maxDuration=300;
const publicationChanges=new Set([
  '/api/editor/story/result','/api/editor/story/pinned','/api/editor/translation/result',
  '/api/staff/briefing-semantic-reviews','/api/staff/translation-reviews','/api/staff/coverage',
]);
async function handle(...args:Parameters<typeof api>){
  const response=await api(...args);
  const path=new URL(args[0].url).pathname;
  const published=args[0].method==='POST' && publicationChanges.has(path);
  if(response.ok && published){
    // Publication has committed. A cache outage must never prompt a duplicate write.
    try{revalidateTag('public-watch-desk',{expire:0});}
    catch{console.warn('Watch desk invalidation deferred to cache expiry');}
  }
  if(response.ok && (published||path==='/api/jobs/collect')){
    after(async()=>{
      try{await refreshSemanticIndex();}
      catch{console.warn('Semantic index refresh deferred');}
    });
  }
  return response;
}
export {handle as GET,handle as POST};
export const DELETE=api;
