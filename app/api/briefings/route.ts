import {observeReaderResponse} from '@/lib/briefing-reader-appearance';
import {validBriefingCursor} from '@/lib/briefing-cursor';
import {briefingBatch} from '@/lib/briefing-feed';
export const dynamic='force-dynamic';
export async function GET(request:Request){
 const p=new URL(request.url).searchParams,before=p.get('before'),snapshot=p.get('snapshot');
 if(!before||!validBriefingCursor(before)||!snapshot||!Number.isFinite(Date.parse(snapshot))||Date.parse(snapshot)>Date.now())return Response.json({error:'Invalid briefing cursor'},{status:400});
 try{
  const batch=await briefingBatch(before,null,new Date(snapshot).toISOString());
  const response=Response.json(batch,{headers:{'Cache-Control':'no-store'}});
  observeReaderResponse(batch.entries);
  return response;
 }catch{return Response.json({error:'Could not load briefings'},{status:503});}
}
