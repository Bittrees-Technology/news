import {observeReaderResponse} from '@/lib/briefing-reader-appearance';
import {briefingCursor} from '@/lib/briefing-cursor';
import {notFound} from 'next/navigation';
import {BriefingReader} from '@/components/briefing-reader';
import {briefingVersion} from '@/lib/briefing-versions';
import {briefingPath} from '@/lib/briefing-links';
import {briefingMetadata,briefingSchema,schemaJson} from '@/lib/briefing-seo';
import {cache} from 'react';
export const dynamic='force-dynamic';
const version=cache(briefingVersion);
export async function generateMetadata({params}:{params:Promise<{shortId:string}>}){
 const {shortId}=await params;const item=await version(shortId);
 return item?briefingMetadata(item,briefingPath(item)):{title:'Briefing unavailable',robots:{index:false}};
}
export default async function Page({params}:{params:Promise<{shortId:string}>}){
 const {shortId}=await params;const item=await version(shortId);if(!item)notFound();
 // An explicit Next request starts at the archive cursor and establishes whether any older story is eligible.
 const snapshot=new Date().toISOString();
 const schema=briefingSchema(item,briefingPath(item));
 observeReaderResponse([item]);
 return <>{schema&&<script type="application/ld+json" dangerouslySetInnerHTML={{__html:schemaJson(schema)}}/>}<BriefingReader key={shortId} archiveBefore={briefingCursor(item)} initial={{entries:[item],selectedId:item.id,snapshot,next:null}}/></>;
}
