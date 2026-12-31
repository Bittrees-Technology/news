import {observeReaderResponse} from '@/lib/briefing-reader-appearance';
import {briefingItemId,validBriefingCursor} from '@/lib/briefing-cursor';
import {briefingPath} from '@/lib/briefing-links';
import {briefingMetadata} from '@/lib/briefing-seo';
import {briefingReaderEntry} from '@/lib/briefing-reader-display';
import {cache} from 'react';
import {notFound} from 'next/navigation';
import {briefingBatch,latestReader} from '@/lib/briefing-feed';
import {BriefingReader} from '@/components/briefing-reader';
import {pageMetadata} from '@/lib/seo';
export const dynamic='force-dynamic';

const batchFor=cache((before:string|null,story:string|null,snapshot?:string)=>
 !before&&!story&&!snapshot?latestReader():briefingBatch(before,story,snapshot));
export async function generateMetadata({searchParams}:{searchParams:Promise<{story?:string;before?:string;snapshot?:string}>}){
 const {story,before}=await searchParams;
 if(before&&!validBriefingCursor(before))return {title:"Briefing unavailable",robots:{index:false}};
 if(story){
  const id=story;if(!briefingItemId(id))return {title:'Briefing unavailable',robots:{index:false}};
  const batch=await batchFor(null,id,undefined);const item=batch.entries.find(item=>item.id===id);
  return item?briefingMetadata(item,briefingPath(item)):{title:'Briefing unavailable',robots:{index:false}};
 }
 return pageMetadata('Briefings','Read TBN briefings from all public sources in publication order.',before?'/briefings?before='+before:'/briefings');
}
export default async function Page({searchParams}:{searchParams:Promise<{story?:string;before?:string;snapshot?:string}>}){
 const {story,before,snapshot}=await searchParams;
 if((story&&!briefingItemId(story))||(before&&!validBriefingCursor(before)))notFound();
 if(snapshot&&(!Number.isFinite(Date.parse(snapshot))||Date.parse(snapshot)>Date.now()))notFound();
 const batch=await batchFor(before||null,story||null,snapshot?new Date(snapshot).toISOString():undefined);
 if(story&&batch.entries[0]?.id!==story)notFound();
 observeReaderResponse(batch.entries.slice(0,1));
 return <BriefingReader key={story||before||'latest'} initial={{...batch,entries:batch.entries.map(briefingReaderEntry)}}/>;
}
