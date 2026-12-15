import {createBriefingReleaseReader,type ReleaseDependency} from './briefing-release-reader';
import {briefingPath} from './briefing-links';
const headers={'Cache-Control':'private, no-store','Vercel-CDN-Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const escape=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const unavailable=()=>new Response('Approved briefing temporarily unavailable',{status:503,headers:{...headers,'Retry-After':'10'}});

// Design spike only. No public route/flag binds this function. Full buffering owns
// status before output; deliberately no Next client hydration or RSC representation.
export async function finalBriefingResponse(request:Request,id:string,dependency:ReleaseDependency|undefined,enabled=false){
 if(!enabled)return unavailable();
 if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405,headers:{...headers,Allow:'GET, HEAD'}});
 const cookie=request.headers.get('cookie')||'';
 if(/(?:^|;\s*)(?:__Host-news-session|news-session)=/.test(cookie)||
  request.headers.has('rsc')||request.headers.has('next-router-prefetch')||request.headers.has('next-router-state-tree')||
  /text\/x-component/i.test(request.headers.get('accept')||''))return unavailable();
 try{
  if(!dependency)return unavailable();
  const read=await createBriefingReleaseReader(dependency).read(id);
  if(!read.item)return new Response('Briefing not available',{status:404,headers:{...headers,'X-Robots-Tag':'noindex'}});
  const i=read.item,b=i.document.briefing,canonical='https://news.bittrees.org'+briefingPath(i);
  // Every byte is prepared before the last fresh authority decision. No renderer,
  // callback, provider request or asynchronous stream follows that decision here.
  const html='<!doctype html><html lang="en"><head><meta charset="utf-8"><title>'+escape(i.title)+' | TBN</title><link rel="canonical" href="'+escape(canonical)+'"></head><body><main><article><h1>'+escape(i.title)+'</h1><p>'+escape(i.publication||'Source publication')+'</p><p>'+escape((i.authors||[]).join(', ')||'Author not supplied')+'</p><a href="'+escape(i.url)+'" rel="noreferrer">Original report</a><p>'+escape(b.overview)+'</p><h2>Key points</h2><ul>'+b.points.map(p=>'<li>'+escape(p)+'</li>').join('')+'</ul>'+(b.context?'<h2>Context</h2><p>'+escape(b.context)+'</p>':'')+'<h2>Limitations</h2><p>'+escape(b.limitations)+'</p></article></main></body></html>';
  const bytes=new TextEncoder().encode(html);
  if(bytes.length>256*1024)return unavailable();
  await read.confirm();
  return new Response(request.method==='HEAD'?null:bytes,{status:200,headers:{...headers,'Content-Type':'text/html; charset=utf-8','Content-Length':String(bytes.length),'Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'"}});
 }catch{return unavailable();}
}
