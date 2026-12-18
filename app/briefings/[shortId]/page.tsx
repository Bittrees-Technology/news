import {readBriefingPermalink,confirmBriefingPermalink,observeBriefingPermalink} from '@/lib/briefing-permalink-source';
import {briefingCursor} from '@/lib/briefing-cursor';
import {notFound} from 'next/navigation';
import {BriefingReader} from '@/components/briefing-reader';
import {briefingPath} from '@/lib/briefing-links';
import {briefingMetadata,briefingSchema,schemaJson} from '@/lib/briefing-seo';
import {cache} from 'react';
export const dynamic='force-dynamic';
const version=cache(readBriefingPermalink);
export async function generateMetadata({params}:{params:Promise<{shortId:string}>}){
 const {shortId}=await params;const read=await version(shortId);await confirmBriefingPermalink(read);const item=read.item;
 return item?briefingMetadata(item,briefingPath(item)):{title:'Briefing unavailable',robots:{index:false}};
}
export default async function Page({params}:{params:Promise<{shortId:string}>}){
 const {shortId}=await params;const read=await version(shortId);await confirmBriefingPermalink(read);const item=read.item;if(!item)notFound();
 // An explicit Next request starts at the archive cursor and establishes whether any older story is eligible.
 const snapshot=new Date().toISOString();
 const schema=briefingSchema(item,briefingPath(item));
 observeBriefingPermalink(read);
 return <>{schema&&<script type="application/ld+json" dangerouslySetInnerHTML={{__html:schemaJson(schema)}}/>}<BriefingReader key={shortId} archiveBefore={briefingCursor(item)} initial={{entries:[item],selectedId:item.id,snapshot,next:null}}/></>;
}
