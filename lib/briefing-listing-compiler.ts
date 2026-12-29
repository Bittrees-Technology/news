import {briefingCursor,briefingItemId,parseBriefingCursor} from './briefing-cursor';
import {briefingPath} from './briefing-links';
import {exactBriefingClock,publicBriefingClock} from './briefing-listing-clock';
import {approvedBriefingListingDisplay} from './briefing-release-reader';
import {briefingListingUrl,listingContinuation} from './news-briefing-listing.mjs';
import {canonical,describeFile,digest,publicationRoute} from './news-publication-authority.mjs';

export const briefingListingBounds={changes:128,rows:8192,scannedRows:65536,bytes:32*1024*1024} as const;
const pageSize=8,fanout=64;
const sha=(value:string)=>value.length===64&&/^[a-f0-9]+$/.test(value);
const allocationError=()=>Error('Briefing listing exceeds compiler capacity');
type FileRef={cid:string;digest:string;bytes:number};
type Display=ReturnType<typeof approvedBriefingListingDisplay>;
type Row={id:string;cid:string|null;revision:number;publicationId:string;sourceRevision:string;briefing_published_at:string};
type Entry={row:Row;display:Display;displayDigest:string;step:FileRef};
type RegistryEntry={id:string;snapshot:string;first:FileRef;directory:FileRef|null};
type View={registry:RegistryEntry;files:FileRef[]};
type State={cut:BriefingListingCut;entries:Map<string,Entry>;views:View[];artifact:FileRef};
export type BriefingListingCut={
 sourceRevision:string;priorSourceRevision:string|null;sequence:number;policyDigest:string;snapshot:string;selectionThrough:string;
 // A formerly public decision closed during this cut, even if reapproved before the snapshot.
 invalidateRetained:boolean;
 // null is a complete bootstrap; a delta must include every ID affected by this cut.
 changedIds:readonly string[]|null;
};
type SourceSnapshot={cut:BriefingListingCut;entries:readonly unknown[]};
type PageForRenderer={listing:string;snapshot:string;after:string|null;entries:readonly Display[];
 paths:readonly string[];nextPage:string|null};
type Renderer=(page:PageForRenderer)=>Promise<{html:Uint8Array;rsc?:Uint8Array}>|{html:Uint8Array;rsc?:Uint8Array};
const jsonBytes=(value:unknown)=>Buffer.from(canonical(value));

function stableId(hex:string){
 return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20,32);
}

function pick(value:Record<string,unknown>,keys:string[]){
 return Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
}

function project(raw:unknown){
 // The source is publishedBriefingEntries on one public reader snapshot. This
 // allowlist is a second boundary. Never persist the input item or source context.
 const item=raw as Record<string,any>;
 if(item.owner_id!=null||item.quality_issue||item.publication_ready!==true||String(item.source_id).startsWith('private:'))
  throw Error('Ineligible briefing projection');
 const document=item.document;
 const display={
  ...pick(item,['id','cid','title','kind','source_id','url','authors','publication','published_at','briefing_published_at',
   'topic','tags','excerpt','summary','summary_kind','briefing_preview','evidence','evidence_label','publication_ready']),
  document:{
   ...pick(document,['version','id','title','kind','url','generatedAt','model','notice','publicationPolicy','evidence','briefing']),
   source:{...pick(document.source,['url','authors','publication','publishedAt','license']),
    ...(document.source.attribution?.affiliation?{attribution:{affiliation:document.source.attribution.affiliation}}:{})},
  },
 };
 const checked=approvedBriefingListingDisplay(JSON.parse(JSON.stringify(display)),
  {id:item.id,cid:item.cid,briefing_published_at:item.briefing_published_at});
 // The consumer checks this again when decoding each step.
 if(!parseBriefingCursor(briefingCursor(checked)))throw Error('Invalid briefing publication position');
 return checked;
}

// Pure planning. The caller supplies one complete snapshot/cut and a reviewed
// publication-time renderer. The state belongs to the publisher, never a request.
// No artifact becomes current here and nothing opens a database or network connection.
export async function compileBriefingListing(snapshot:SourceSnapshot,render:Renderer,prior?:State){
 const cut=structuredClone(snapshot.cut);
 if(!sha(cut.sourceRevision)||!sha(cut.policyDigest)||!exactBriefingClock(cut.selectionThrough)||
    typeof cut.invalidateRetained!=='boolean'||
    !Number.isSafeInteger(cut.sequence)||cut.sequence<1||publicBriefingClock(cut.selectionThrough)!==cut.snapshot||
    (prior ? cut.priorSourceRevision!==prior.cut.sourceRevision||cut.sequence!==prior.cut.sequence+1||
     cut.selectionThrough<prior.cut.selectionThrough : cut.priorSourceRevision!==null||cut.changedIds!==null)||
    (prior&&cut.sourceRevision===prior.cut.sourceRevision&&
     (cut.selectionThrough<=prior.cut.selectionThrough||!cut.changedIds?.length))||
    (prior&&cut.changedIds!==null&&cut.policyDigest!==prior.cut.policyDigest))
  throw Error('Stale or incomplete briefing listing cut');
 if((cut.changedIds!==null&&(cut.changedIds.length>briefingListingBounds.changes||
   !cut.changedIds.every(briefingItemId)||new Set(cut.changedIds).size!==cut.changedIds.length))||
   snapshot.entries.length>briefingListingBounds.rows)throw allocationError();

 const emitted=new Map<string,Buffer>();
 let emittedBytes=0,displayReads=0,reusedSteps=0,newSteps=0;
 const known=new Map(prior?.views.flatMap(view=>view.files.map(file=>[file.cid,file] as const)));
 if(prior)known.set(prior.artifact.cid,prior.artifact);
 async function file(raw:Uint8Array){
  const bytes=Buffer.from(raw);
  if(!bytes.length||bytes.length>60_000)throw allocationError();
  const ref:FileRef=await describeFile(bytes);
  if(!emitted.has(ref.cid)&&!known.has(ref.cid)){
   emittedBytes+=bytes.length;
   if(emittedBytes>briefingListingBounds.bytes)throw allocationError();
   emitted.set(ref.cid,bytes);
  }
  return ref;
 }
 const object=(value:unknown)=>file(jsonBytes(value));

 const entries=cut.changedIds===null?new Map<string,Entry>():new Map(prior?.entries);
 const readIds=new Set(cut.changedIds??[]),seen=new Set<string>();
 for(const id of readIds)entries.delete(id);
 for(const raw of snapshot.entries){
  const display=project(raw),{id,cid,briefing_published_at,document}=display;
  displayReads++;
  if(seen.has(id)||(cut.changedIds!==null&&!readIds.has(id))||
      briefing_published_at>cut.selectionThrough)throw Error('Unexpected briefing in source cut');
  seen.add(id);
  const displayDigest=await digest(jsonBytes(display));
  const old=prior?.entries.get(id);
  if(!cut.invalidateRetained&&old?.displayDigest===displayDigest){entries.set(id,old);reusedSteps++;continue;}
  const row:Row={id,cid,revision:cut.sequence,publicationId:stableId(await digest(jsonBytes([cut.sourceRevision,id,displayDigest]))),
   sourceRevision:document.evidence.revision,briefing_published_at};
  entries.set(id,{row,display,displayDigest,step:await object({identity:row,display})});
  newSteps++;
 }
 if(entries.size>briefingListingBounds.rows)throw allocationError();
 const aliases=new Set<string>();
 for(const {row} of entries.values()){
  if(!row.cid)continue;
  const path=briefingPath(row);
  if(aliases.has(path))throw Error('Ambiguous briefing listing permalink');
  aliases.add(path);
 }
 const removesOrReplaces=!!prior&&(cut.invalidateRetained||[...prior.entries].some(([id,old])=>entries.get(id)!==old));
 const sameApprovalSet=prior&&!removesOrReplaces&&entries.size===prior.entries.size&&cut.policyDigest===prior.cut.policyDigest;
 const retain=prior&&!removesOrReplaces&&cut.policyDigest===prior.cut.policyDigest?prior.views.slice(0,1):[];
 let views:View[];
 let pagesRendered=0;
 if(sameApprovalSet){
  views=prior.views;
 }else{
  const ordered=[...entries.values()].sort((a,b)=>{
   const left=briefingCursor(a.row),right=briefingCursor(b.row);
   return left===right?0:left>right?-1:1;
  });
  const listing=stableId(await digest(jsonBytes(['briefing-listing-v1',cut.sourceRevision,cut.sequence,cut.policyDigest,cut.selectionThrough])));
  const files=new Map<string,FileRef>();
  const record=(ref:FileRef)=>{files.set(ref.cid,ref);return ref;};
  type IndexEntry={through:string;file:FileRef};
  const anchors:IndexEntry[]=[];
  let older:FileRef|null=null,first:FileRef|null=null;
  // Older pages supply the exact digest for the next-page Link in newer pages.
  for(let offset=Math.max(0,Math.floor((ordered.length-1)/pageSize)*pageSize);offset>=0;offset-=pageSize){
   const selected=ordered.slice(offset,offset+pageSize),rows=selected.map(entry=>entry.row);
   const after=offset?briefingCursor(ordered[offset-1].row):null;
   const next=older?briefingCursor(rows[rows.length-1]):null;
   const nextPage=older&&next?listingContinuation(listing,next,older.digest):null;
   const pageEntries=selected.map(entry=>entry.display);
   const {html,rsc}=await render({listing,snapshot:cut.snapshot,after,entries:structuredClone(pageEntries),
    paths:rows.map(briefingPath),nextPage});
   const links={
    html:record(await file(html)),
    json:record(await object({entries:pageEntries,next,snapshot:cut.snapshot})),
    rsc:rsc?record(await file(rsc)):null,
   };
   first=record(await object({version:1,listing,snapshot:cut.snapshot,after,rows,next,files:links,
    steps:selected.map(entry=>record(entry.step))}));
   if(after)anchors.push({through:after,file:first});
   older=first;
   pagesRendered++;
  }
  if(!first)throw Error('Missing opening briefing listing');
  let directory:FileRef|null=null;
  let level=anchors;
  for(let depth=0;level.length;depth++){
   if(depth>=4)throw allocationError();
   const parents:IndexEntry[]=[];
   for(let from=0;from<level.length;from+=fanout){
    const members=level.slice(from,from+fanout);
    const ref=record(await object({version:1,listing,leaf:depth===0,entries:members}));
    parents.push({through:members[members.length-1].through,file:ref});
   }
   if(parents.length===1){directory=parents[0].file;break;}
   level=parents;
  }
  views=[{registry:{id:listing,snapshot:cut.snapshot,first,directory},files:[...files.values()]},...retain];
 }

 const artifact=await object({version:1,listings:views.map(view=>view.registry)});
 const required=new Map(views.flatMap(view=>view.files.map(ref=>[ref.cid,ref] as const)));
 required.set(artifact.cid,artifact);
 if([...required.values()].reduce((total,ref)=>total+ref.bytes,0)>briefingListingBounds.bytes)throw allocationError();
 const releaseId=stableId(await digest(jsonBytes(['briefing-listing-release-v1',cut.sourceRevision,cut.sequence,
  cut.policyDigest,cut.selectionThrough])));
 return {
  state:{cut,entries,views,artifact},releaseId,artifact,required:[...required.values()],emitted,
  metrics:{displayReads,reusedSteps:reusedSteps+entries.size-seen.size,newSteps,pagesRendered,emittedBytes},
  manifestScope:{version:1,issuer:'https://news.bittrees.org',...publicationRoute(briefingListingUrl),
   kind:'news-publication-manifest',artifact},
 };
}

type CompiledListing=Awaited<ReturnType<typeof compileBriefingListing>>;
type PrivateReadback={id:string;read(ref:FileRef,signal:AbortSignal):Promise<Uint8Array|null>};

// Staging is deliberately external. The readback plan includes reused CIDs;
// retaining their descriptors alone never establishes independent custody.
export async function verifyBriefingListingCustody(compiled:CompiledListing,primary:PrivateReadback,mirror:PrivateReadback,signal:AbortSignal){
 if(!primary.id||!mirror.id||primary.id===mirror.id)throw Error('Independent briefing custody required');
 for(const store of [primary,mirror]){
  for(const ref of compiled.required){
   signal.throwIfAborted();
   const bytes=await store.read(ref,signal);
   signal.throwIfAborted();
   if(!bytes||bytes.length!==ref.bytes||canonical(await describeFile(bytes))!==canonical(ref))
    throw Error('Briefing listing custody readback mismatch');
  }
 }
 return {sourceRevision:compiled.state.cut.sourceRevision,artifact:compiled.artifact,
  custody:[primary.id,mirror.id],reads:compiled.required.length*2};
}
