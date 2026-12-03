import {revalidateTag} from 'next/cache';
import {api} from '@/lib/api';
export const dynamic='force-dynamic';
export const maxDuration=300;
const publicationChanges=new Set([
  '/api/editor/story/result','/api/editor/story/pinned','/api/editor/translation/result',
  '/api/staff/briefing-semantic-reviews','/api/staff/translation-reviews','/api/staff/coverage',
]);
export const GET=api;
export async function POST(...args:Parameters<typeof api>){
  const response=await api(...args);
  if(response.ok && publicationChanges.has(new URL(args[0].url).pathname)){
    // Publication has committed. A cache outage must never prompt a duplicate write.
    try{revalidateTag('public-watch-desk',{expire:0});}
    catch{console.warn('Watch desk invalidation deferred to cache expiry');}
  }
  return response;
}
export const DELETE=api;
