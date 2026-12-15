import {NextResponse,type NextRequest} from 'next/server';
import {briefingReleaseDependency} from './lib/briefing-release-dependency';
import {briefingResponseGate} from './lib/briefing-response-gate';

export async function proxy(request:NextRequest){
 // Keep the dormant pilot boundary: native-cookie requests and the Feed host
 // retain their existing reader. No request header grants release authority.
 if(process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED!=='1'||
    request.nextUrl.hostname==='feed.bittrees.org'||
    request.cookies.has('__Host-news-session')||request.cookies.has('news-session')||
    !['GET','HEAD'].includes(request.method))return NextResponse.next();
 const id=request.nextUrl.pathname.split('/')[2];
 const status=await briefingResponseGate(id,briefingReleaseDependency());
 if(status===200)return NextResponse.next();
 const headers={'Cache-Control':'private, no-store','Vercel-CDN-Cache-Control':'no-store',
  ...(status===503?{'Retry-After':'10'}:{'X-Robots-Tag':'noindex'})};
 return new NextResponse(status===503?'Approved briefing temporarily unavailable':'Briefing not available',{status,headers});
}
export const config={matcher:['/briefings/:shortId']};
