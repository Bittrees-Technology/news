import {createHash} from 'node:crypto';
import {after} from 'next/server';
import {unstable_cache} from 'next/cache';
import {recordBriefingAppearances} from '@/lib/briefing-appearance';
import {allSources} from '@/lib/catalog';
import {parseBriefingCursor} from '@/lib/briefing-cursor';
import {watchPage,watchSnapshot} from '@/lib/watch-snapshot';
import {semanticCoverage,semanticMap} from '@/lib/semantic-map';
import {watchRss} from '@/lib/watch-desk';
import {servedFeedProbe} from '@/lib/served-feed-probe';
import {feedArtifactOriginParams,feedHistoryOriginParams,feedSemanticOriginParams} from '@/lib/feed-semantic-origin.mjs';
import {denyFeedRequest,feedNoStoreHeaders} from '@/edge/feed-wire.mjs';
export const dynamic='force-dynamic';

const archiveCoverage=unstable_cache(semanticCoverage,['watch-word-coverage-all-v3'],{revalidate:300});
const recentCoverage=unstable_cache(semanticCoverage,['watch-word-coverage-72h-v1'],{revalidate:60});

export async function GET(req:Request,{params}:{params:Promise<{asset?:string[]}>}) {
  const path=(await params).asset?.join('/');
  if(path==='observed-72h-wire.json'||path==='observed-72h-rss.json') {
    return servedFeedProbe.read(path==='observed-72h-wire.json'?'wire':'rss',req.headers.get('authorization'),Date.now());
  }
  if(path==='robots.txt') return new Response('User-agent: *\nAllow: /\nSitemap: https://feed.bittrees.org/sitemap.xml\n',{headers:{'Content-Type':'text/plain'}});
  if(path==='sources.json')return Response.json(allSources.map(({id,name,retired})=>({id,name,retired:!!retired})),{headers:{'Cache-Control':'public, max-age=300'}});
  const feedArtifact=path==='wire.json'||path==='rss.xml';
  if(!feedArtifact&&path!=='history.json'&&path!=='semantic.json') return new Response('Not found',{status:404,headers:{'Cache-Control':'no-store'}});
  try {
    const publicOrigin=feedArtifact?await feedArtifactOriginParams(req,path):
      path==='history.json'?await feedHistoryOriginParams(req):null;
    if(publicOrigin&&'status' in publicOrigin)return new Response(null,{status:publicOrigin.status,headers:feedNoStoreHeaders});
    const params=path==='semantic.json'?await feedSemanticOriginParams(req):publicOrigin?.params;
    if(params instanceof Response)return params;
    if(!params)return denyFeedRequest();
    const sourceId=params.get('source');
    if(sourceId!==null&&!allSources.some(s=>s.id===sourceId))return new Response('Unknown source',{
      status:404,headers:publicOrigin?.noStore?feedNoStoreHeaders:{'Cache-Control':'no-store'},
    });
    if(path==='semantic.json'){
      const window=params.get('window')??'all';
      if(window!=='72h'&&window!=='all')return new Response('Unknown word map period',{status:400});
      if(params.get('view')==='map'){
        const {focus,...coverage}=await (window==='72h'?recentCoverage:archiveCoverage)(sourceId,window);
        const data=focus?await semanticMap(sourceId,'',focus,'','','',false,true,window):null;
        return Response.json({window,coverage,focus:data?.terms[0]??null,connections:data?.connections??[],pairConnections:data?.pairConnections??[],ready:data?.ready??false},
          {headers:{'Cache-Control':'no-store'}});
      }
      const [search,term,related,after,before]=['q','term','related','after','before'].map(k=>(params.get(k)||'').trim());
      if([search,term,related,after].some(v=>v.length>80||/[\x00-\x1f]/.test(v))||(related&&!term)||(term&&(search||after))||(before&&(!term||!parseBriefingCursor(before)))){
        return new Response('Invalid word selection',{status:400,headers:{'Cache-Control':'no-store'}});
      }
      return Response.json(await semanticMap(sourceId,search,term,related,after,before,params.get('view')!=='vocabulary',false,window),{headers:{'Cache-Control':'no-store'}});
    }
    let page;
    if(path==='history.json'){
      const before=params.get('before');
      if(!before||!parseBriefingCursor(before))return new Response('Invalid archive position',{status:400,headers:{'Cache-Control':'no-store'}});
      page=await watchPage(before,sourceId||undefined);
    } else page=await watchSnapshot(sourceId);
    const body=path==='rss.xml'?watchRss(page.stories):JSON.stringify({stories:page.stories,next:page.next});
    const etag='"'+createHash('sha256').update(body).digest('hex')+'"';
    const headers={'Content-Type':path==='rss.xml'?'application/rss+xml; charset=utf-8':'application/json; charset=utf-8',
      ...(publicOrigin?.noStore?feedNoStoreHeaders:{
        'Cache-Control':'public, max-age=0, must-revalidate','Vercel-CDN-Cache-Control':'public, s-maxage=2, must-revalidate',
      }),ETag:etag};
    if(req.headers.get('if-none-match')?.split(',').some(t=>t.trim().replace(/^W\//,'')===etag))return new Response(null,{status:304,headers});
    const response=new Response(body,{headers});
    if(feedArtifact&&(!publicOrigin?.noStore||req.method==='GET')){
      const at=Date.now(), releases=page.appearances;
      after(()=>recordBriefingAppearances(releases,at));
      if(req.method==='GET' && req.headers.get('host')==='feed.bittrees.org' && sourceId===null) {
        servedFeedProbe.remember(path==='wire.json'?'wire':'rss',body,etag,at);
      }
    }
    return response;
  } catch {
    return new Response('The watch desk is temporarily unavailable',{status:503,headers:{'Cache-Control':'no-store','Retry-After':'10'}});
  }
}
