import {after} from 'next/server';
import {isDeepStrictEqual} from 'node:util';
import {pool} from './db';
import {semanticSourceRows} from './briefing-feed';
import {recordBriefingAppearances} from './briefing-appearance';

type ReaderEntry={id:string;document?:{evidence?:{revision?:string}};briefing_published_at?:string};
// Metadata requests and historical snapshots alone do not prove a public response.
const inspected=new Map<string,number>();
const versionKey=(item:ReaderEntry)=>[item.id,item.briefing_published_at,item.document?.evidence?.revision].join('|');
export function observeReaderResponse(entries:ReaderEntry[]){
  const at=Date.now();
  const candidates=entries.filter(item=>{
    const key=versionKey(item);
    if(!item.document||at<(inspected.get(key)??0))return false;
    inspected.set(key,at+60000);
    return true;
  });
  while(inspected.size>1024)inspected.delete(inspected.keys().next().value!);
  if(!candidates.length)return;
  after(async()=>{
    try {
      const current=await semanticSourceRows(pool(),candidates.map(i=>i.id),new Date(at).toISOString());
      const shown=new Map(candidates.map(i=>[i.id,i.document]));
      const releases=current.filter(i=>i.briefing_drafted_at&&isDeepStrictEqual(shown.get(i.id),i.document))
        .map(i=>({id:i.id,draft:i.briefing_drafted_at,approval:i.briefing_published_at}));
      if(await recordBriefingAppearances(releases,at)){
        const measured=new Set(releases.map(r=>r.id));
        for(const item of candidates){
          const key=versionKey(item);
          if(measured.has(item.id)&&inspected.has(key))inspected.set(key,at+3600000);
        }
      }
    } catch {console.warn('Briefing reader timing unavailable');}
  });
}
