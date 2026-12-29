'use client';
import {canApprove} from '@/lib/permissions';
import {shouldPrefetchBriefings} from '@/lib/briefing-prefetch';
import {briefingPath} from '@/lib/briefing-links';
import {fetchBriefingListingStep,type BriefingListingNavigation} from '@/lib/briefing-listing-next';
import {useCallback,useEffect,useRef,useState} from 'react';
import {call} from './client';
import {ArticleFeedback} from './article-feedback';
import {BriefingLinks} from './briefing-links';
import {StoryContent} from './story-content';
import {loadReading,writeReading,watchReading,type ReadingState} from '@/lib/reading-sync';
type Batch={entries:any[];next:string|null;snapshot:string;selectedId?:string};
export function BriefingReader({initial,releaseListing,archiveBefore=initial.selectedId?initial.next??undefined:undefined}:{initial:Batch;archiveBefore?:string;releaseListing?:BriefingListingNavigation}){
 const [reviewAllowed,setReviewAllowed]=useState(false);
 const [flagNote,setFlagNote]=useState('');const flagDialog=useRef<HTMLDialogElement>(null);
 const [flagged,setFlagged]=useState(false),[flagReady,setFlagReady]=useState(false),[flagBusy,setFlagBusy]=useState(false);
 const [items,setItems]=useState(initial.entries),[next,setNext]=useState(archiveBefore??initial.next);
 const [reading,setReading]=useState<ReadingState>({}),[signed,setSigned]=useState(false),[ready,setReady]=useState(false),[busy,setBusy]=useState<string|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(false),[loadError,setLoadError]=useState('');
 const writeOrigin=useRef({}).current;
 const fetching=useRef<Promise<boolean>|null>(null),heading=useRef<HTMLHeadingElement>(null);
 const [listingNext,setListingNext]=useState(releaseListing?.next??null);
 const [listingRestart,setListingRestart]=useState(false);
 const current=items[0],listingId=releaseListing?.listing;
 const continuation=listingId?listingNext:next;

 useEffect(()=>{
  let active=true,version=0,pending=false;
  const load=async()=>{
   const request=++version;pending=true;
   try{
    const session=await call('session');const value=await loadReading(!!session.account);
    if(active&&request===version){setSigned(!!session.account);setReviewAllowed(canApprove(session.account?.role));setReading(value);setReady(true);setError('');}
   }catch{if(active&&request===version){setError('Could not load read and save controls.');setReady(false);}}
   finally{if(request===version)pending=false;}
  };
  // This reader already applies its own successful write. Reconcile if an
  // earlier full reading-state request could still overwrite that update.
  void load();const stop=watchReading(()=>void load(),{deferHiddenStorage:true,
   sourceWrite:{origin:writeOrigin,onCommitted:()=>{if(pending)void load();}}});window.addEventListener('news-auth',load);
  return()=>{active=false;stop();window.removeEventListener('news-auth',load);};
 },[writeOrigin]);
 const loadMore=useCallback(()=>{
  if(fetching.current)return fetching.current;
  if(!continuation||listingRestart)return Promise.resolve(false);
  setLoading(true);setLoadError('');
  const request=(async()=>{
   try{
    if(listingId){
     const result=await fetchBriefingListingStep(continuation,listingId,initial.snapshot,current?.id);
     if(result.kind==='restart'){
      setListingRestart(true);
      setLoadError('This briefing is no longer available. Open the latest briefings to continue.');
      return false;
     }
     setItems([result.item]);setListingNext(result.next);
     return true;
    }
    const params=new URLSearchParams({before:continuation,snapshot:initial.snapshot});
    const response=await fetch('/api/briefings?'+params,{cache:'no-store'});
    if(!response.ok)throw Error();
    const batch:Batch=await response.json();
    if(batch.next===continuation||batch.snapshot!==initial.snapshot||!Array.isArray(batch.entries)||
       (batch.next!==null&&typeof batch.next!=='string'))throw Error();
    // An older archive and the feed can refer to different versions of the same story.
    // Keep the opened CID on screen until there is a distinct, eligible story to advance to.
    const incoming=archiveBefore?batch.entries.filter(row=>row.id!==initial.selectedId):batch.entries;
    if(!incoming.length&&batch.next)throw Error();
    setItems(old=>[...new Map([...old,...incoming].map(i=>[i.id,i])).values()]);
    setNext(batch.next);
    return incoming.length>0;
   }catch{setLoadError('Could not load older briefings. Try again.');return false;}
   finally{fetching.current=null;setLoading(false);}
  })();
  fetching.current=request;
  return request;
 },[continuation,listingId,listingRestart,current?.id,initial.snapshot,archiveBefore,initial.selectedId]);
 const hasOlder=listingId?!!listingNext&&!listingRestart:items.length>1||!!next;
 const flagTarget=useRef<string|undefined>(undefined);flagTarget.current=current?.cid||current?.id;
 useEffect(()=>{
  let active=true;setFlagged(false);setFlagReady(false);setFlagNote('');flagDialog.current?.close();
  if(reviewAllowed&&current)void call('staff/flags?reference='+encodeURIComponent(current.cid||current.id)).then(d=>{if(active){setFlagged(d.flagged);setFlagReady(true);}}).catch(()=>{if(active)setError('Could not load the editorial flag. Reload to retry.');});
  return()=>{active=false;};
 },[reviewAllowed,current?.id,current?.cid]);
 async function flag(){
  if(!current||!reviewAllowed||!flagReady||flagBusy)return;
  setFlagBusy(true);setError('');const reference=current.cid||current.id;
  try{await call('staff/flags',{reference,note:flagNote});if(flagTarget.current===reference){setFlagged(true);setFlagNote('');flagDialog.current?.close();}}
  catch(e){setError((e as Error).message);}finally{setFlagBusy(false);}
 }
 useEffect(()=>{
  if(!listingId&&current)window.history.replaceState(window.history.state,'',briefingPath(current));
 },[listingId,current?.id,current?.cid]);
 // Fetch older batches only as the reader approaches the end; never poll for new posts.
 useEffect(()=>{
  if(!listingId&&!archiveBefore&&shouldPrefetchBriefings({loading,next,error:loadError,visible:items.length}))void loadMore();
 },[listingId,loading,loadError,next,items.length,loadMore,archiveBefore]);
 async function advance(id:string,mark:boolean){
  if(busy||fetching.current)return;setBusy(id);setError('');
  try{
   if(mark){await writeReading(signed,id,'is_read',true,writeOrigin);setReading(r=>({...r,[id]:{...(r[id]||{saved:false}),is_read:true}}));}
   if(listingId){if(listingNext&&!listingRestart)await loadMore();}
   else if(items.length>1||(next&&await loadMore()))setItems(old=>old[0]?.id===id?old.slice(1):old);
   requestAnimationFrame(()=>{heading.current?.focus({preventScroll:true});heading.current?.scrollIntoView({block:'start'});});
  }catch{setError('Could not save read status. This briefing has not been dismissed.');}
  finally{setBusy(null);}
 }
 async function save(id:string){
  if(busy||!signed)return;setBusy(id);setError('');
  const value=!reading[id]?.saved;
  try{await writeReading(signed,id,'saved',value,writeOrigin);setReading(r=>({...r,[id]:{...(r[id]||{is_read:false}),saved:value}}));}
  catch{setError('Could not save this briefing. Please try again.');}
  finally{setBusy(null);}
 }
 const preferences=current&&ready?<>
  {reviewAllowed&&<button disabled={!flagReady||flagBusy} aria-pressed={flagged} aria-label={flagged?"Add a note to this flagged briefing":"Flag for editorial review"} onClick={()=>{setFlagNote('');flagDialog.current?.showModal();}}><span aria-hidden="true">⚑</span> {flagged?"Flagged":"Flag"}</button>}
  <ArticleFeedback key={current.id} id={current.id}/>
  {signed&&<button disabled={!!busy} aria-pressed={!!reading[current.id]?.saved} onClick={()=>void save(current.id)}>{reading[current.id]?.saved?'★ Saved':'☆ Save'}</button>}
 </>:null;
 const navigation=current&&<>
  {ready&&!reading[current.id]?.is_read&&<button disabled={!!busy||flagBusy} onClick={()=>void advance(current.id,true)}>{hasOlder?'Mark as read & next':'Mark as read'}</button>}
  <button className="briefing-advance" disabled={!!busy||flagBusy||!hasOlder} onClick={()=>void advance(current.id,false)}>Next briefing <span aria-hidden="true">→</span></button>
 </>;
 return <section className="briefing-reader">
  {reviewAllowed&&<dialog ref={flagDialog} className="flag-dialog" aria-labelledby="flag-dialog-title" onCancel={e=>{if(flagBusy)e.preventDefault();}}>
   <form onSubmit={e=>{e.preventDefault();void flag();}}>
    <h2 id="flag-dialog-title">{flagged?'Add a flag note':'Flag for editorial review'}</h2>
    <p>{current?.translation?.title||current?.title}</p>
    <label htmlFor="flag-note">Note (optional)</label>
    <textarea id="flag-note" value={flagNote} maxLength={2000} rows={4} disabled={flagBusy} placeholder="What should the editorial team check?" onChange={e=>setFlagNote(e.target.value)}/>
    <small>{flagNote.length}/2000 · Visible to editorial staff</small>
    <div className="button-row"><button type="button" disabled={flagBusy} onClick={()=>{flagDialog.current?.close();setFlagNote('');}}>Cancel</button><button disabled={flagBusy||(flagged&&!flagNote.trim())}>{flagBusy?'Saving…':flagged?'Save note':'Submit flag'}</button></div>
    {error&&<p role="alert">{error}</p>}
   </form>
  </dialog>}
  <div className="briefing-toolbar">
   <h1 ref={heading} tabIndex={-1}>Briefings</h1>
   <div className="briefing-controls">
    {preferences}
    {navigation}
   </div>
  </div>
  {error&&<p role="alert">{error}</p>}
  <>
   {current&&<div className="briefing-entry" key={current.id}>
    <StoryContent item={current}/>
    <div className="briefing-navigation briefing-controls">
     {preferences}
     {navigation}
    </div>
   </div>}
   {current&&!hasOlder&&!listingRestart&&<p>You’ve reached the oldest available briefing.</p>}
   {!current&&!next&&!loading&&<p>No published briefings are available.</p>}
   {(!current||archiveBefore||listingId)&&loading&&<p role="status">Loading older briefings…</p>}
   {next&&!loading&&!loadError&&!current&&<button onClick={()=>void loadMore()}>Load older briefings</button>}
   {loadError&&<p role="alert">{loadError}</p>}
   {listingRestart&&<p><a href="/briefings">Open the latest briefings</a></p>}
   {loadError&&continuation&&!listingRestart&&<button disabled={loading||!!busy} onClick={()=>(archiveBefore||listingId)&&current?void advance(current.id,false):void loadMore()}>Retry loading older briefings</button>}
  </>
  <BriefingLinks entries={items} next={next} snapshot={initial.snapshot} currentId={current?.id}/>
 </section>;
}
