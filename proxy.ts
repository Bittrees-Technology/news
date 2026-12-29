import {NextResponse,type NextRequest} from 'next/server';
import {briefingReleaseDependency} from '@/lib/briefing-release-dependency';
import {briefingResponseGate} from '@/lib/briefing-response-gate';

export async function proxy(request:NextRequest){
 // Keep the dormant pilot boundary: native-cookie requests and the Feed host
 // retain their existing reader. No request header grants release authority.
 if(process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED!=='1'||
    request.nextUrl.hostname==='feed.bittrees.org'||
    request.cookies.has('__Host-news-session')||request.cookies.has('news-session')||
    !['GET','HEAD'].includes(request.method))return NextResponse.next();
 const id=request.nextUrl.pathname.split('/')[2];
 let status:200|404|503=503;
 try{status=await briefingResponseGate(id,briefingReleaseDependency());}catch{/* Unavailable dependency construction is retryable too. */}
 if(status===200)return NextResponse.next();
 const headers:Record<string,string>={'Cache-Control':'private, no-store','Vercel-CDN-Cache-Control':'no-store'};
 if(status===503)headers['Retry-After']='10';else headers['X-Robots-Tag']='noindex';
 return new NextResponse(status===503?'Approved briefing temporarily unavailable':'Briefing not available',{status,headers});
}
export const config={matcher:['/briefings/:shortId']};
