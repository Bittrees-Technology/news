import {createHash} from 'node:crypto';
import {watchSnapshot} from '@/lib/watch-snapshot';
import {watchRss} from '@/lib/watch-desk';
export const dynamic='force-dynamic';

export async function GET(req:Request,{params}:{params:Promise<{asset?:string[]}>}) {
  const path=(await params).asset?.join('/');
  if(path==='robots.txt') return new Response('User-agent: *\nAllow: /\n',{headers:{'Content-Type':'text/plain'}});
  if(path!=='wire.json'&&path!=='rss.xml') return new Response('Not found',{status:404,headers:{'Cache-Control':'no-store'}});
  try {
    const stories=await watchSnapshot();
    const body=path==='rss.xml'?watchRss(stories):JSON.stringify({stories});
    const etag='"'+createHash('sha256').update(body).digest('hex')+'"';
    const headers={'Content-Type':path==='rss.xml'?'application/rss+xml; charset=utf-8':'application/json; charset=utf-8',
      'Cache-Control':'public, max-age=0, must-revalidate','Vercel-CDN-Cache-Control':'public, s-maxage=2, must-revalidate','ETag':etag};
    if(req.headers.get('if-none-match')?.split(',').some(t=>t.trim().replace(/^W\//,'')===etag))return new Response(null,{status:304,headers});
    return new Response(body,{headers});
  } catch {
    return new Response('The watch desk is temporarily unavailable',{status:503,headers:{'Cache-Control':'no-store','Retry-After':'10'}});
  }
}
