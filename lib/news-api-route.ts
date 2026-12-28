import {apiWithReviewReceipt} from './api';
import type {FencedSemanticReview} from './briefing-listing-editorial-route';

const publicationChanges=new Set([
 '/api/editor/story/result','/api/editor/story/pinned','/api/editor/translation/result',
 '/api/staff/briefing-semantic-reviews','/api/staff/translation-reviews','/api/staff/coverage',
]);
type RouteEffects={
 after(callback:()=>Promise<void>):void;
 invalidateWatch():void;
 refreshIndex(ids?:string[]):Promise<unknown>;
 projectPublicEdition?:(request:Request)=>Promise<Response>;
 fencedSemanticReview?:FencedSemanticReview;
};

export function newsApiRoute({after,invalidateWatch,refreshIndex,projectPublicEdition,fencedSemanticReview}:RouteEffects){
 return async function handle(request:Request){
  let reviewedItem:string|undefined;
  const response=await apiWithReviewReceipt(request,id=>{reviewedItem=id;},projectPublicEdition,fencedSemanticReview);
  const path=new URL(request.url).pathname;
  // The enrolled candidate's durable source journal owns publication and
  // downstream delivery. A replay must not schedule legacy callbacks.
  if(fencedSemanticReview&&request.method==='POST'&&path==='/api/staff/briefing-semantic-reviews')return response;
  const published=request.method==='POST' && publicationChanges.has(path);
  if(response.ok && published){
   // Publication has committed. A cache outage must never prompt a duplicate write.
   try{invalidateWatch();}
   catch{console.warn('Watch desk invalidation deferred to cache expiry');}
  }
  if(response.ok && (published||path==='/api/jobs/collect')){
   after(async()=>{
    try{
     if(path==='/api/staff/briefing-semantic-reviews'){
      if(reviewedItem)await refreshIndex([reviewedItem]);
     }else await refreshIndex();
    }
    catch{console.warn('Semantic index refresh deferred');}
   });
  }
  return response;
 };
}
