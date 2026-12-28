import { call } from './browser-api';
export type ReadingState = Record<string,{is_read:boolean;saved:boolean}>;
export function guestReading(): ReadingState {
  const parsed=JSON.parse(localStorage.getItem('bittrees-news-reading')||'{}');
  return parsed && typeof parsed==='object' && !Array.isArray(parsed) ? parsed : {};
}
export async function loadReading(signed:boolean):Promise<ReadingState> {
  if(!signed)return guestReading();
  return Object.fromEntries((await call('reading')).map((r:{item_id:string;is_read:boolean;saved:boolean})=>[r.item_id,r]));
}
export async function writeReading(signed:boolean,id:string,field:'saved'|'is_read',value:boolean,origin?:object){
  if(signed)await call('reading',{id,field,value});
  else {
    const current=guestReading();
    current[id]={...(current[id]||{is_read:false,saved:false}),[field]:value};
    localStorage.setItem('bittrees-news-reading',JSON.stringify(current));
  }
  // Cross-tab signal contains no account identifiers or article history.
  try{localStorage.setItem('tbn-reading-change',String(Date.now())+Math.random());}catch{}
  window.dispatchEvent(new CustomEvent('news-reading',{detail:origin}));
}
export function watchReading(refresh:()=>void,{deferHiddenStorage=false,sourceWrite}:{
  deferHiddenStorage?:boolean; sourceWrite?:{origin:object;onCommitted:()=>void};
}={}){
  let pendingStorage=false;
  let resumeFrame:number|undefined;
  const refreshNow=()=>{
    if(resumeFrame!==undefined)window.cancelAnimationFrame(resumeFrame);
    resumeFrame=undefined;
    pendingStorage=false;
    refresh();
  };
  const storage=(event:StorageEvent)=>{
    if(event.key!=='bittrees-news-reading'&&event.key!=='tbn-reading-change')return;
    if(deferHiddenStorage&&document.hidden){
      pendingStorage=true;
      return;
    }
    refreshNow();
  };
  const resume=()=>{
    if(document.hidden||!pendingStorage||resumeFrame!==undefined)return;
    // Allow the existing focus handler to consume the refresh in the same frame.
    resumeFrame=window.requestAnimationFrame(()=>{
      resumeFrame=undefined;
      if(!document.hidden&&pendingStorage)refreshNow();
    });
  };
  const localWrite=(event:Event)=>{
    if(sourceWrite&&event instanceof CustomEvent&&event.detail===sourceWrite.origin)sourceWrite.onCommitted();
    else refreshNow();
  };
  window.addEventListener('news-reading',localWrite);
  window.addEventListener('storage',storage);
  window.addEventListener('focus',refreshNow);
  window.addEventListener('pageshow',refreshNow);
  if(deferHiddenStorage)document.addEventListener('visibilitychange',resume);
  return()=>{
    if(resumeFrame!==undefined)window.cancelAnimationFrame(resumeFrame);
    window.removeEventListener('news-reading',localWrite);
    window.removeEventListener('storage',storage);
    window.removeEventListener('focus',refreshNow);
    window.removeEventListener('pageshow',refreshNow);
    if(deferHiddenStorage)document.removeEventListener('visibilitychange',resume);
  };
}
