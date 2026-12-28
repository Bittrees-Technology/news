import {completedBriefings,publishedReaderItems} from './completed-briefings';
import {englishDigestItems} from './digest-language';
import {newsRssResponse} from './news-rss-response';
import {publicReaderSnapshot,type ReaderDb} from './public-reader-snapshot';
import {latestEdition} from './publish';
import {recentPublicRanked} from './ranking';
import {scoreVisibility} from './roles';
import {siteDescription,siteName,siteUrl} from './seo';
import {readPublicTranslations} from './translation';

const scope='https://news.bittrees.org';
const noStore={'Cache-Control':'no-store'};
const validRequest=(request:Request,url:URL,path:string)=>url.origin===scope&&url.pathname===path&&
 request.method==='GET'&&!request.headers.has('cookie')&&!request.headers.has('authorization');
type Snapshot=<T>(fn:(db:ReaderDb)=>Promise<T>)=>Promise<T>;

// Publication-time/qualification entry point. The legacy Next route is
// unchanged by construction. Real delivery will use a compiled release
// behind current publication authority, never this database on a GET.
export async function readPublicNewsRss(request:Request,snapshot=publicReaderSnapshot,at?:string){
 const url=new URL(request.url);
 if(!validRequest(request,url,'/rss.xml')||url.searchParams.size)
  return new Response('Public feed unavailable',{status:404,headers:noStore});
 try{
  return await snapshot(async db=>{
   const items=await recentPublicRanked(at,db);
   const completed=await completedBriefings(items.slice(0,100),db);
   const translated=await readPublicTranslations(completed,db);
   return newsRssResponse(request,{title:siteName,description:siteDescription,url:siteUrl,
    self:new URL('/rss.xml',siteUrl).href,items:englishDigestItems(translated)},'no-store');
  });
 }catch{return new Response('Public feed temporarily unavailable',{status:503,headers:noStore});}
}

export async function readPublicEdition(request:Request,snapshot:Snapshot=publicReaderSnapshot){
 const url=new URL(request.url);
 if(!validRequest(request,url,'/api/edition')||url.searchParams.size>1||
    [...url.searchParams.keys()].some(key=>key!=='id'))
  return new Response('Public edition unavailable',{status:404,headers:noStore});
 try{
  return await snapshot(async db=>{
   const edition=await latestEdition(url.searchParams.get('id')||undefined,db);
   if(edition)edition.data.items=await publishedReaderItems(await readPublicTranslations(edition.data.items,db),db);
   return Response.json(scoreVisibility(edition),{headers:noStore});
  });
 }catch{return new Response('Public edition temporarily unavailable',{status:503,headers:noStore});}
}
