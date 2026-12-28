import {createHash} from 'node:crypto';
import type {Item} from './model';
import {rssDocument} from './rss';

export function newsRssResponse(request:Request,snapshot:{
 title:string;description:string;url:string;self:string;items:Item[];
},cacheControl:string){
 const body=rssDocument({...snapshot,items:snapshot.items.slice(0,100)});
 const etag='"'+createHash('sha256').update(body).digest('hex')+'"';
 const headers={'Content-Type':'application/rss+xml; charset=utf-8','Cache-Control':cacheControl,
  'ETag':etag,'X-Content-Type-Options':'nosniff'};
 return request.headers.get('if-none-match')===etag?new Response(null,{status:304,headers}):new Response(body,{headers});
}
