import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {briefingCursor} from '../../lib/briefing-cursor';
import {approvedBriefingListingDisplay} from '../../lib/briefing-release-reader';
import {briefingListingUrl,createBriefingListingResponse} from '../../lib/news-briefing-listing.mjs';
import {canonical,createPublicationObserver,describeFile,digest,domains,publicationRoute} from '../../lib/news-publication-authority.mjs';
import {briefingReleaseFixture,inlineRelease} from '../../tests/briefing-release-fixture';

type State = {listing?: 'ready'|'late-withdrawal'|'outage'|'withdrawn'|'retired'};
type Metric = (type:string, extra?:Record<string,unknown>)=>void;
type FileRef = {cid:string;digest:string;bytes:number};
export const titleForListingStep = (position:number) => 'Synthetic approved English briefing — listing item '+position;

// Only the existing loopback CI Next application imports this synthetic transport.
export function listingNextFixture(state:()=>State,metric:Metric) {
 const scope={version:1,issuer:'https://news.bittrees.org',...publicationRoute(briefingListingUrl)};
 const pair=generateKeyPairSync('ed25519'),publicKeySpki=pair.publicKey.export({format:'der',type:'spki'});
 const mirrors=['fixture-acer','fixture-offsite'];
 const snapshot='2026-12-14T12:00:00.000Z';
 const now=Date.parse(snapshot),incarnation=randomUUID();
 const files=new Map<string,{bytes:Buffer;type:string}>();
 const prepared=(async()=>{
  const keyId=await digest(publicKeySpki);
  const seal=(domain:string,value:unknown)=>Buffer.from(canonical({keyId,value,
   signature:sign(null,Buffer.from(domain+canonical(value)),pair.privateKey).toString('base64')}));
  async function pin(value:unknown,type:string):Promise<FileRef>{
   const bytes=Buffer.from(canonical(value));
   const ref=await describeFile(bytes);
   files.set(ref.cid,{bytes,type});
   return ref;
  }
  const template=briefingReleaseFixture().payload.display;
  const entries=await Promise.all(Array.from({length:10},async(_,index)=>{
   const position=index+1,id=(100-index).toString(16).padStart(64,'0');
   const cid=position===2?null:inlineRelease(Buffer.from('Synthetic original listing item '+position)).cid;
   const row={id,cid,revision:1,publicationId:randomUUID(),sourceRevision:'1'.repeat(64),briefing_published_at:template.briefing_published_at};
   const title=titleForListingStep(position);
   const original='https://example.invalid/listing/'+position;
   const display={...template,id,cid,title,url:original,document:{...template.document,id,title,source:{url:original}}};
   return {row,display,step:await pin({identity:row,display},'display')};
  }));
  // These placeholders satisfy the shared page schema. This test renders actual
  // Next HTML and Flight, and reads only the separate approved step projections.
  const unopened=await pin({fixture:'not a serving representation'},'unopened');
  const links={html:unopened,json:unopened,rsc:null};
  const boundary=briefingCursor(entries[7].row);
  const policyDigest='b'.repeat(64);
  async function buildHead(generation:number){
   const version=randomUUID(),releaseId=randomUUID();
   function page(after:string|null,next:string|null,items:typeof entries){
    return pin({version:1,listing:version,snapshot,after,next,rows:items.map(e=>e.row),
     files:links,steps:items.map(e=>e.step)},'page');
   }
   const first=await page(null,boundary,entries.slice(0,8));
   const older=await page(boundary,null,entries.slice(8));
   const directory=await pin({version:1,listing:version,leaf:true,entries:[{through:boundary,file:older}]},'index');
   const artifact=await pin({version:1,listings:[{id:version,snapshot,first,directory}]},'registry');
   const identity={incarnation,generation,epoch:1,policyDigest,releaseId};
   const bytes=seal(domains.manifest,{...scope,...identity,kind:'news-publication-manifest',artifact,custody:mirrors});
   const manifest=await describeFile(bytes);
   files.set(manifest.cid,{bytes,type:'manifest'});
   return {...identity,manifest,status:'published'};
  }
  return {seal,policyDigest,active:await buildHead(1),replacement:await buildHead(2),
   legacy:{entries:entries.slice(0,8).map(entry=>approvedBriefingListingDisplay(entry.display,entry.row)),next:null,snapshot}};
 })();
 async function respond(request:Request){
  const {seal,active,replacement,policyDigest}=await prepared;
  let displayRead=false;
  const current=()=>{
   const behavior=state().listing;
   if(behavior==='outage')throw Error('Fixture listing authority temporarily unavailable');
   if(behavior==='withdrawn'||(behavior==='late-withdrawal'&&displayRead)){
    return {incarnation,generation:2,epoch:2,policyDigest,releaseId:null,manifest:null,status:'withheld'};
   }
   return behavior==='retired'?replacement:active;
  };
  const observe=await createPublicationObserver({url:briefingListingUrl,publicKeySpki,mirrors,clock:()=>now,
   async readCurrent({nonce}:{nonce:string}){
    metric('listingAuthority');const head=current();
    return seal(domains.current,{...scope,...head,kind:'news-current-publication',nonce,issuedAt:now,expiresAt:now+1000,
     availableMirrors:head.status==='withheld'?[]:mirrors});
   },
   async readFence(){metric('listingFence');return current();},
   async readManifest({cid}:{cid:string}){metric('listingManifest');return files.get(cid)?.bytes;},
  });
  const serve=createBriefingListingResponse({observe,parseDisplay:approvedBriefingListingDisplay,
   async readPinned({file}:{file:FileRef}){
    const ref=files.get(file.cid);
    if(ref?.type==='display'){metric('listingDisplay');displayRead=true;}
    else if(ref?.type==='unopened')throw Error('Fixture renderer placeholder must never be requested');
    return ref?.bytes??null;
   },
  });
  const response=await serve(request,'step');
  metric(request.url===briefingListingUrl?'listingInitial':'listingStep',{status:response.status});
  return response;
 }
 return {
  start:()=>respond(new Request(briefingListingUrl)),
  legacyOpening:async()=>(await prepared).legacy,
  step(request:Request){
   const query=new URL(request.url).search;
   return respond(new Request('https://news.bittrees.org/api/briefings'+query,{method:request.method}));
  },
 };
}
