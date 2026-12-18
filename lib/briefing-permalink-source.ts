import {cookies} from 'next/headers';
import {after} from 'next/server';
import {briefingVersion} from './briefing-versions';
import {observeReaderResponse} from './briefing-reader-appearance';
import {briefingReleaseDependency} from './briefing-release-dependency';
import {BriefingReleaseUnavailable,createBriefingReleaseReader,type ReleasedPermalink} from './briefing-release-reader';

type PermalinkRead={source:'sql';item:Awaited<ReturnType<typeof briefingVersion>>}|({source:'release'}&ReleasedPermalink);
export async function readBriefingPermalink(id:string):Promise<PermalinkRead>{
 if(process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED!=='1')return {source:'sql',item:await briefingVersion(id)};
 const jar=await cookies();
 // A native-cookie request stays outside this anonymous pilot, even when the cookie
 // later proves invalid. Presence grants no access; this is not session verification.
 if(jar.has('__Host-news-session')||jar.has('news-session'))return {source:'sql',item:await briefingVersion(id)};
 const dependency=briefingReleaseDependency();
 if(!dependency)throw new BriefingReleaseUnavailable();
 return {source:'release',...await createBriefingReleaseReader(dependency).read(id)};
}
export async function confirmBriefingPermalink(read:PermalinkRead){if(read.source==='release')await read.confirm();}
export function observeBriefingPermalink(read:PermalinkRead){
 if(!read.item)return;
 if(read.source==='sql'){observeReaderResponse([read.item]);return;}
 // This receipt is source-owned telemetry, never validation or publication. Without
 // an installed non-SQL journal, first-appearance coverage remains unknown.
 const servedAt=Date.now();
 if(read.recordServed)after(async()=>{try{await read.recordServed!(servedAt);}catch{console.warn('Briefing release timing unavailable');}});
}
