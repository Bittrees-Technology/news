import {after} from 'next/server';
import {refreshSemanticIndex} from '@/lib/semantic-index';
import {revalidateTag} from 'next/cache';
import {api,apiWithReviewReceipt} from '@/lib/api';
export const dynamic='force-dynamic';
export const maxDuration=300;
const publicationChanges=new Set([
  '/api/editor/story/result','/api/editor/story/pinned','/api/editor/translation/result',
  '/api/staff/briefing-semantic-reviews','/api/staff/translation-reviews','/api/staff/coverage',
]);
async function handle(request:Request){
  let reviewedItem:string|undefined;
  const response=await apiWithReviewReceipt(request,id=>{reviewedItem=id;});
  const path=new URL(request.url).pathname;
  const published=request.method==='POST' && publicationChanges.has(path);
  if(response.ok && published){
    // Publication has committed. A cache outage must never prompt a duplicate write.
    try{revalidateTag('public-watch-desk',{expire:0});}
    catch{console.warn('Watch desk invalidation deferred to cache expiry');}
  }
  if(response.ok && (published||path==='/api/jobs/collect')){
    after(async()=>{
      try{
        // A busy lock leaves this revision pending for the normal bounded collector.
        // Never start a second global batch for this review.
        if(path==='/api/staff/briefing-semantic-reviews'){
          if(reviewedItem)await refreshSemanticIndex([reviewedItem]);
        }else await refreshSemanticIndex();
      }
      catch{console.warn('Semantic index refresh deferred');}
    });
  }
  return response;
}
export {handle as GET,handle as POST};
export const DELETE=api;
